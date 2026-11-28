import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import picomatch from "picomatch";
import type { ProjectSettings } from "../domain/types";
import type { Project } from "../projects/registry";
import { git } from "./git";

const VERIFY_TIMEOUT_MS = 20 * 60 * 1000;
const OUTPUT_TAIL = 4000;

interface ShellResult { code: number | null; output: string; timedOut: boolean }

/**
 * Run an owner-configured project command (setup/test/lint) through the shell.
 * SECURITY: these strings come from the project's settings, which only the owner edits; agents never
 * supply them. That is the only reason a shell is acceptable here (the commands are e.g. "uv run pytest -q").
 * The child gets its own process group so a timeout kills the whole tree.
 */
function runShell(cmd: string, cwd: string, timeoutMs: number): Promise<ShellResult> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", cmd], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    const take = (b: Buffer) => { output = (output + b.toString("utf8")).slice(-OUTPUT_TAIL * 4); };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: null, output: output + `\nfailed to spawn: ${e.message}`, timedOut }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, output, timedOut }); });
  });
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "task";
}

async function mustGit(cwd: string, args: string[]): Promise<string> {
  const r = await git(cwd, args);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim() || r.stdout.trim()}`);
  return r.stdout;
}

export async function createTaskWorktree(
  project: Project,
  task: { id: string; title: string },
  dataDir: string,
): Promise<{ path: string; branch: string }> {
  const wtPath = path.resolve(dataDir, "worktrees", project.id, task.id);
  // Existing worktree (idempotent): return it as-is, do not re-run setup.
  if (fs.existsSync(path.join(wtPath, ".git"))) {
    const head = await git(wtPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (head.code === 0) return { path: wtPath, branch: head.stdout.trim() };
  }

  const branch = `feature/atrium-${task.id.slice(-6).toLowerCase()}-${slugify(task.title)}`;
  const def = project.settings.defaultBranch;
  const repo = project.path;

  // fetch only updates remote-tracking refs; it never touches the owner's checkout. Failure (no remote/offline) is non-fatal.
  const hasRemote = (await git(repo, ["remote", "get-url", "origin"])).code === 0;
  if (hasRemote) await git(repo, ["fetch", "--quiet", "origin", def]);
  const remoteRef = `refs/remotes/origin/${def}`;
  const base = (await git(repo, ["rev-parse", "--verify", "--quiet", remoteRef])).code === 0 ? `origin/${def}` : def;

  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  const branchExists = (await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
  if (branchExists) await mustGit(repo, ["worktree", "add", wtPath, branch]);
  else await mustGit(repo, ["worktree", "add", "--no-track", "-b", branch, wtPath, base]);

  const setup = project.settings.commands.setup;
  if (setup) {
    const r = await runShell(setup, wtPath, VERIFY_TIMEOUT_MS);
    if (r.code !== 0) throw new Error(`setup command failed${r.timedOut ? " (timed out)" : ""}: ${r.output.slice(-OUTPUT_TAIL)}`);
  }
  return { path: wtPath, branch };
}

/** Parse `git status --porcelain -z` into [status, path] entries (rename/copy sources become extra entries). */
function parseStatus(raw: string): { status: string; file: string }[] {
  const parts = raw.split("\0");
  const out: { status: string; file: string }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e) continue;
    const status = e.slice(0, 2);
    out.push({ status, file: e.slice(3) });
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      const orig = parts[++i];
      if (orig) out.push({ status, file: orig });
    }
  }
  return out;
}

function isInside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** True if the path (following symlinks, including via parent dirs) lands outside the worktree. */
function escapesWorktree(realRoot: string, file: string): boolean {
  const abs = path.join(realRoot, file);
  let st: fs.Stats;
  try { st = fs.lstatSync(abs); } catch { return false; } // deleted: nothing to resolve
  try {
    return !isInside(realRoot, fs.realpathSync(abs));
  } catch {
    // dangling symlink: judge by its literal target
    if (st.isSymbolicLink()) return !isInside(realRoot, path.resolve(path.dirname(abs), fs.readlinkSync(abs)));
    return true; // cannot resolve: fail closed
  }
}

export async function guardedCommit(
  wt: string,
  s: ProjectSettings,
  message: string,
): Promise<{ committed: boolean; blocked: string[] }> {
  const isDenied = picomatch(s.deniedPaths, { dot: true });
  const realRoot = fs.realpathSync(wt);
  const entries = parseStatus(await mustGit(wt, ["status", "--porcelain", "-z", "--untracked-files=all"]));
  if (entries.length === 0) return { committed: false, blocked: [] };

  const blocked = new Map<string, string>(); // file -> status
  for (const { status, file } of entries) {
    if (isDenied(file) || escapesWorktree(realRoot, file)) blocked.set(file, status);
  }

  if (blocked.size > 0) {
    for (const [file, status] of blocked) {
      if (status === "??") {
        fs.rmSync(path.join(wt, file), { force: true, recursive: true });
        continue;
      }
      const r = await git(wt, ["restore", "--staged", "--worktree", "--source=HEAD", "--", file]);
      if (r.code !== 0) {
        // not present in HEAD (newly added / rename target): drop from index and disk
        await git(wt, ["rm", "-rf", "--cached", "--quiet", "--ignore-unmatch", "--", file]);
        fs.rmSync(path.join(wt, file), { force: true, recursive: true });
      }
    }
    return { committed: false, blocked: [...blocked.keys()].sort() };
  }

  await mustGit(wt, ["add", "-A"]);
  const staged = await git(wt, ["diff", "--cached", "--quiet"]);
  if (staged.code === 0) return { committed: false, blocked: [] };

  const email = await git(wt, ["config", "user.email"]);
  const ident = email.code === 0 && email.stdout.trim() ? [] : ["-c", "user.name=Atrium", "-c", "user.email=atrium@localhost"];
  await mustGit(wt, [...ident, "commit", "--quiet", "-m", `atrium: ${message}`]);
  return { committed: true, blocked: [] };
}

/** Runs `test`, then `lint` if set and test passed. Output is the tail (4000 chars) of everything run. */
export async function runVerification(
  wt: string,
  s: ProjectSettings,
  opts: { timeoutMs?: number } = {},
): Promise<{ passed: boolean; output: string }> {
  const deadline = Date.now() + (opts.timeoutMs ?? VERIFY_TIMEOUT_MS);
  let output = "";
  const cmds = [s.commands.test, ...(s.commands.lint ? [s.commands.lint] : [])];
  let passed = true;
  for (const cmd of cmds) {
    const r = await runShell(cmd, wt, Math.max(1, deadline - Date.now()));
    output += `$ ${cmd}\n${r.output}\n`;
    if (r.timedOut) { output += "\n[verification timed out and was killed]\n"; passed = false; break; }
    if (r.code !== 0) { passed = false; break; }
  }
  return { passed, output: output.slice(-OUTPUT_TAIL) };
}

export async function writeSpec(wt: string, slug: string, md: string): Promise<string> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error(`invalid spec slug: ${slug}`);
  const date = new Date().toISOString().slice(0, 10);
  const rel = `docs/product/${date}-${slug}-spec.md`;
  fs.mkdirSync(path.join(wt, "docs/product"), { recursive: true });
  fs.writeFileSync(path.join(wt, rel), md);
  await mustGit(wt, ["add", "--", rel]);
  const email = await git(wt, ["config", "user.email"]);
  const ident = email.code === 0 && email.stdout.trim() ? [] : ["-c", "user.name=Atrium", "-c", "user.email=atrium@localhost"];
  await mustGit(wt, [...ident, "commit", "--quiet", "-m", `atrium: add product spec ${slug}`, "--", rel]);
  return rel;
}
