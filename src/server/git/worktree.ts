import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import picomatch from "picomatch";
import type { ProjectSettings } from "../domain/types";
import { deniedGlobs, type Project } from "../projects/registry";
import { git } from "./git";
import { buildChildEnv } from "../runners/env";

const VERIFY_TIMEOUT_MS = 20 * 60 * 1000;
const OUTPUT_TAIL = 4000;
const DRAIN_GRACE_MS = 2000;
const SETUP_MARKER = "atrium-setup-done";

interface ShellResult { code: number | null; output: string; timedOut: boolean }

/**
 * Run an owner-configured project command (setup/test/lint) through the shell.
 * SECURITY: these strings come from the project's settings, which only the owner edits; agents never
 * supply them. That is the only reason a shell is acceptable here (the commands are e.g. "uv run pytest -q").
 * The child gets its own process group so a timeout kills the whole tree. Resolution does not depend on
 * pipe EOF: a descendant that keeps stdout open cannot hang us past the timeout or past a clean exit.
 */
function runShell(cmd: string, cwd: string, timeoutMs: number, projectEnv: string[] = []): Promise<ShellResult> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", cmd], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: buildChildEnv(projectEnv) });
    let output = "";
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    const take = (b: Buffer) => { output = (output + b.toString("utf8")).slice(-OUTPUT_TAIL * 4); };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const finish = (r: ShellResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer); clearTimeout(grace);
      child.stdout.destroy(); child.stderr.destroy();
      resolve(r);
    };
    timer = setTimeout(() => {
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
      finish({ code: null, output, timedOut: true });
    }, timeoutMs);
    child.on("error", (e) => finish({ code: null, output: output + `\nfailed to spawn: ${e.message}`, timedOut: false }));
    child.on("exit", (code, signal) => {
      if (done) return; // timeout/error already resolved
      clearTimeout(timer); // the command finished; a lingering background holder is not a timeout
      const code2 = code ?? (signal ? 1 : null);
      grace = setTimeout(() => finish({ code: code2, output, timedOut: false }), DRAIN_GRACE_MS);
      child.on("close", () => finish({ code: code2, output, timedOut: false }));
    });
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

/** `-c` overrides only for whichever of user.name / user.email the repo lacks. */
export async function identityArgs(wt: string): Promise<string[]> {
  const out: string[] = [];
  const name = await git(wt, ["config", "user.name"]);
  if (name.code !== 0 || !name.stdout.trim()) out.push("-c", "user.name=Atrium");
  const email = await git(wt, ["config", "user.email"]);
  if (email.code !== 0 || !email.stdout.trim()) out.push("-c", "user.email=atrium@localhost");
  return out;
}

/** Runs setup unless its marker (kept in the worktree's git dir, never in the working tree) exists. */
async function ensureSetup(wtPath: string, setup: string | undefined, projectEnv: string[] = []): Promise<void> {
  if (!setup) return;
  const gitDir = (await mustGit(wtPath, ["rev-parse", "--absolute-git-dir"])).trim();
  const marker = path.join(gitDir, SETUP_MARKER);
  if (fs.existsSync(marker)) return;
  const r = await runShell(setup, wtPath, VERIFY_TIMEOUT_MS, projectEnv);
  if (r.timedOut || r.code !== 0) {
    throw new Error(`setup command failed${r.timedOut ? " (timed out)" : ""}: ${r.output.slice(-OUTPUT_TAIL)}`);
  }
  fs.writeFileSync(marker, new Date().toISOString());
}

export async function createTaskWorktree(
  project: Project,
  task: { id: string; title: string },
  dataDir: string,
): Promise<{ path: string; branch: string; warning?: string }> {
  const SAFE_ID = /^[A-Za-z0-9_-]+$/;
  if (!SAFE_ID.test(project.id)) throw new Error(`invalid project id: ${project.id}`);
  if (!SAFE_ID.test(task.id)) throw new Error(`invalid task id: ${task.id}`);
  const wtPath = path.resolve(dataDir, "worktrees", project.id, task.id);
  const setup = project.settings.commands.setup;
  let warning: string | undefined;

  // Existing healthy worktree: reuse it (idempotent), re-running setup only if it never completed.
  if (fs.existsSync(path.join(wtPath, ".git"))) {
    const head = await git(wtPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (head.code === 0) {
      await ensureSetup(wtPath, setup, project.settings.env);
      return { path: wtPath, branch: head.stdout.trim() };
    }
    // Possibly transient (moved repo, dubious ownership) and may hold uncommitted agent work: never delete, move aside.
    const aside = `${wtPath}.broken-${Date.now()}`;
    fs.renameSync(wtPath, aside);
    warning = `worktree at ${wtPath} was unusable; moved aside to ${aside} and recreated`;
  }

  const branch = `feature/atrium-${task.id.slice(-6).toLowerCase()}-${slugify(task.title)}`;
  const def = project.settings.defaultBranch;
  const repo = project.path;

  // fetch only updates remote-tracking refs; it never touches the owner's checkout. Failure (no remote/offline) is non-fatal.
  const hasRemote = (await git(repo, ["remote", "get-url", "origin"])).code === 0;
  if (hasRemote) await git(repo, ["fetch", "--quiet", "origin", def], { env: "inherit" });
  const base = (await git(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${def}`])).code === 0 ? `origin/${def}` : def;

  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  // Drop registrations whose directory vanished, otherwise `worktree add` refuses the branch/path forever.
  await git(repo, ["worktree", "prune"]);
  const branchExists = (await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
  if (branchExists) await mustGit(repo, ["worktree", "add", wtPath, branch]);
  else await mustGit(repo, ["worktree", "add", "--no-track", "-b", branch, wtPath, base]);

  await ensureSetup(wtPath, setup, project.settings.env);
  return warning ? { path: wtPath, branch, warning } : { path: wtPath, branch };
}

interface StatusEntry { status: string; files: string[] } // files[0] = path, files[1] = rename/copy source

/** Parse `git status --porcelain -z`. A rename/copy is ONE entry carrying both paths. */
function parseStatus(raw: string): StatusEntry[] {
  const parts = raw.split("\0");
  const out: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e) continue;
    const status = e.slice(0, 2);
    const files = [e.slice(3)];
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      const orig = parts[++i];
      if (orig) files.push(orig);
    }
    out.push({ status, files });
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

/**
 * Undo a change to one path: restore from HEAD if HEAD has it, otherwise remove it from index and disk.
 * Never deletes a path that exists in HEAD: if the restore itself fails we throw instead.
 */
async function neutralize(wt: string, file: string, untracked: boolean): Promise<void> {
  if (untracked) { fs.rmSync(path.join(wt, file), { force: true, recursive: true }); return; }
  const probe = await git(wt, ["cat-file", "-e", `HEAD:${file}`]);
  const absent = probe.code === 1 ||
    (probe.code === 128 && /does not exist|exists on disk, but not in/.test(probe.stderr));
  if (probe.code !== 0 && !absent) throw new Error(`could not inspect HEAD for ${file}: ${probe.stderr.trim()}`);
  if (!absent) {
    const r = await git(wt, ["restore", "--staged", "--worktree", "--source=HEAD", "--", file]);
    if (r.code !== 0) throw new Error(`could not restore blocked path ${file}: ${r.stderr.trim()}`);
    return;
  }
  await git(wt, ["rm", "-rf", "--cached", "--quiet", "--ignore-unmatch", "--", file]);
  fs.rmSync(path.join(wt, file), { force: true, recursive: true });
}

export async function guardedCommit(
  wt: string,
  s: ProjectSettings,
  message: string,
): Promise<{ committed: boolean; blocked: string[] }> {
  // nocase: macOS filesystems are case-insensitive, so `.ENV` is the same file as `.env`.
  const isDenied = picomatch(deniedGlobs(s), { dot: true, nocase: true });
  const realRoot = fs.realpathSync(wt);
  const entries = parseStatus(await mustGit(wt, ["status", "--porcelain", "-z", "--untracked-files=all"]));
  if (entries.length === 0) return { committed: false, blocked: [] };

  const blockedEntries = new Set<StatusEntry>();
  for (const e of entries) {
    if (e.files.some((f) => isDenied(f) || escapesWorktree(realRoot, f))) blockedEntries.add(e);
  }

  // Unstaged `mv .env notes.txt` shows as a deletion plus an untracked file; catch the copy by content.
  const deletedBlobs = new Set<string>();
  for (const e of blockedEntries) {
    if (e.status.includes("D") && e.files.length === 1) {
      const h = await git(wt, ["rev-parse", `HEAD:${e.files[0]}`]);
      if (h.code === 0) deletedBlobs.add(h.stdout.trim());
    }
  }
  if (deletedBlobs.size > 0) {
    for (const e of entries) {
      if (e.status !== "??" || blockedEntries.has(e)) continue;
      const h = await git(wt, ["hash-object", "--", e.files[0]!]);
      if (h.code === 0 && deletedBlobs.has(h.stdout.trim())) blockedEntries.add(e);
    }
  }

  if (blockedEntries.size > 0) {
    const blocked = new Set<string>();
    for (const e of blockedEntries) {
      for (const f of e.files) {
        blocked.add(f);
        await neutralize(wt, f, e.status === "??");
      }
    }
    return { committed: false, blocked: [...blocked].sort() };
  }

  await mustGit(wt, ["add", "-A"]);
  const staged = await git(wt, ["diff", "--cached", "--quiet"]);
  if (staged.code === 0) return { committed: false, blocked: [] };

  await mustGit(wt, [...(await identityArgs(wt)), "commit", "--quiet", "-m", `atrium: ${message}`]);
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
    const r = await runShell(cmd, wt, Math.max(1, deadline - Date.now()), s.env);
    output += `$ ${cmd}\n${r.output}\n`;
    if (r.timedOut) { output += "\n[verification timed out and was killed]\n"; passed = false; break; }
    if (r.code !== 0) { passed = false; break; }
  }
  return { passed, output: output.slice(-OUTPUT_TAIL) };
}

/**
 * M3: create the parent directory of an engine-written file `rel` and return its absolute path, refusing
 * if that directory (following symlinks, e.g. an agent-planted `docs -> /elsewhere`) resolves outside the
 * worktree, or if the file itself is a symlink. Checked before mkdir (which would follow the link) and after.
 */
export function safeEngineWritePath(wt: string, rel: string): string {
  const root = fs.realpathSync(wt);
  const abs = path.join(wt, rel);
  const parent = path.dirname(abs);
  const refuse = (why: string) => new Error(`refusing to write ${rel}: ${why}`);
  let probe = parent;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  if (!isInside(root, fs.realpathSync(probe))) throw refuse("its directory resolves outside the worktree");
  fs.mkdirSync(parent, { recursive: true });
  if (!isInside(root, fs.realpathSync(parent))) throw refuse("its directory resolves outside the worktree");
  let st: fs.Stats | undefined;
  try { st = fs.lstatSync(abs); } catch { st = undefined; }
  if (st?.isSymbolicLink()) throw refuse("the target is a symlink");
  return abs;
}

/** `date` (default: now) names the file; the engine passes its clock so a retried write targets the same path. */
export async function writeSpec(wt: string, slug: string, md: string, date: Date = new Date()): Promise<string> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error(`invalid spec slug: ${slug}`);
  const day = date.toISOString().slice(0, 10);
  const rel = `docs/product/${day}-${slug}-spec.md`;
  fs.writeFileSync(safeEngineWritePath(wt, rel), md);
  await mustGit(wt, ["add", "--", rel]);
  await mustGit(wt, [...(await identityArgs(wt)), "commit", "--quiet", "-m", `atrium: add product spec ${slug}`, "--", rel]);
  return rel;
}
