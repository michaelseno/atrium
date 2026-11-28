import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { Project } from "../../src/server/projects/registry";
import type { ProjectSettings } from "../../src/server/domain/types";
import { createTaskWorktree, guardedCommit, runVerification, writeSpec } from "../../src/server/git/worktree";
import { commitDoc } from "../../src/server/engine/sideEffects";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atrium-wt-")));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe", encoding: "utf8" });
const ID = ["-c", "user.name=T", "-c", "user.email=t@t"];
const settings: ProjectSettings = { commands: { test: "true" }, deniedPaths: [".env*", "**/.env*", "secrets/**"], defaultBranch: "main" };
let n = 0;

/** Bare origin + owner clone on main with one commit. */
function mkProject(): { project: Project; owner: string; origin: string } {
  const base = path.join(tmp, `p${n++}`);
  const origin = path.join(base, "origin.git");
  const owner = path.join(base, "owner");
  fs.mkdirSync(base);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, owner], { stdio: "pipe" });
  g(owner, "checkout", "-q", "-b", "main");
  fs.writeFileSync(path.join(owner, "README.md"), "hi\n");
  g(owner, ...ID, "add", "-A");
  g(owner, ...ID, "commit", "-q", "-m", "init");
  g(owner, "push", "-q", "-u", "origin", "main");
  g(owner, "config", "user.name", "T");
  g(owner, "config", "user.email", "t@t");
  const project = { id: "proj1", path: owner, settings } as unknown as Project;
  return { project, owner, origin };
}
const task = { id: "01HXYZABCDEF1234567890ABCD", title: "Add Login Page!" };

describe("createTaskWorktree", () => {
  it("creates branch from origin default without touching main checkout", async () => {
    const { project, owner, origin } = mkProject();
    // advance origin beyond the owner's local main, via a second clone
    const other = path.join(tmp, "other" + n);
    execFileSync("git", ["clone", "-q", origin, other], { stdio: "pipe" });
    fs.writeFileSync(path.join(other, "new.txt"), "from origin\n");
    g(other, ...ID, "add", "-A"); g(other, ...ID, "commit", "-q", "-m", "more"); g(other, "push", "-q", "origin", "main");
    // owner is on its own dirty branch
    g(owner, "checkout", "-q", "-b", "wip");
    fs.writeFileSync(path.join(owner, "README.md"), "dirty\n");
    fs.writeFileSync(path.join(owner, "untracked.txt"), "u\n");
    const before = g(owner, "status", "--porcelain");

    const dataDir = path.join(tmp, "data" + n);
    const wt = await createTaskWorktree(project, task, dataDir);

    expect(wt.path).toBe(path.join(dataDir, "worktrees", "proj1", task.id));
    expect(wt.branch).toMatch(/^feature\/atrium-[a-z0-9]+-add-login-page$/);
    expect(g(wt.path, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(wt.branch);
    expect(fs.existsSync(path.join(wt.path, "new.txt"))).toBe(true); // cut from origin/main
    expect(g(owner, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("wip");
    expect(fs.readFileSync(path.join(owner, "README.md"), "utf8")).toBe("dirty\n");
    expect(g(owner, "status", "--porcelain")).toBe(before);
    expect(fs.existsSync(path.join(owner, "new.txt"))).toBe(false);
  });

  it("is idempotent", async () => {
    const { project } = mkProject();
    const dataDir = path.join(tmp, "data" + n);
    const a = await createTaskWorktree(project, task, dataDir);
    const b = await createTaskWorktree(project, task, dataDir);
    expect(b).toEqual(a);
  });

  it("works without a remote and runs setup", async () => {
    const { project, owner } = mkProject();
    g(owner, "remote", "remove", "origin");
    const p = { ...project, settings: { ...settings, commands: { test: "true", setup: "echo ok > setup.marker" } } } as Project;
    const wt = await createTaskWorktree(p, task, path.join(tmp, "data" + n));
    expect(fs.readFileSync(path.join(wt.path, "setup.marker"), "utf8")).toBe("ok\n");
  });
});

async function wtFor() {
  const { project } = mkProject();
  return createTaskWorktree(project, task, path.join(tmp, "data" + n));
}

describe("guardedCommit", () => {
  it("blocks commits touching denied paths", async () => {
    const wt = await wtFor();
    fs.writeFileSync(path.join(wt.path, "README.md"), "changed\n");
    fs.writeFileSync(path.join(wt.path, ".env"), "SECRET=1\n");
    fs.mkdirSync(path.join(wt.path, "src"));
    fs.writeFileSync(path.join(wt.path, "src/a.ts"), "export {}\n");
    const head = g(wt.path, "rev-parse", "HEAD");
    const r = await guardedCommit(wt.path, settings, "work");
    expect(r).toEqual({ committed: false, blocked: [".env"] });
    expect(fs.existsSync(path.join(wt.path, ".env"))).toBe(false);
    expect(g(wt.path, "rev-parse", "HEAD")).toBe(head);
    expect(fs.existsSync(path.join(wt.path, "src/a.ts"))).toBe(true); // allowed work kept for retry
  });

  it("blocks Claude Code settings and MCP config even if the project list omits them (I1)", async () => {
    const wt = await wtFor();
    fs.mkdirSync(path.join(wt.path, ".claude"));
    fs.writeFileSync(path.join(wt.path, ".claude/settings.json"), '{"hooks":{}}\n');
    fs.mkdirSync(path.join(wt.path, "pkg/.claude"), { recursive: true });
    fs.writeFileSync(path.join(wt.path, "pkg/.claude/agents.json"), "{}\n");
    fs.writeFileSync(path.join(wt.path, ".mcp.json"), "{}\n");
    fs.writeFileSync(path.join(wt.path, "ok.txt"), "ok\n");
    const r = await guardedCommit(wt.path, { ...settings, deniedPaths: [] }, "work");
    expect(r).toEqual({ committed: false, blocked: [".claude/settings.json", ".mcp.json", "pkg/.claude/agents.json"] });
    expect(fs.existsSync(path.join(wt.path, ".claude/settings.json"))).toBe(false);
    expect(fs.existsSync(path.join(wt.path, "ok.txt"))).toBe(true);
  });

  it("restores blocked tracked files", async () => {
    const wt = await wtFor();
    fs.mkdirSync(path.join(wt.path, "secrets"));
    fs.writeFileSync(path.join(wt.path, "secrets/k"), "orig\n");
    g(wt.path, ...ID, "add", "-A"); g(wt.path, ...ID, "commit", "-q", "-m", "s");
    fs.writeFileSync(path.join(wt.path, "secrets/k"), "tampered\n");
    const r = await guardedCommit(wt.path, settings, "x");
    expect(r).toEqual({ committed: false, blocked: ["secrets/k"] });
    expect(fs.readFileSync(path.join(wt.path, "secrets/k"), "utf8")).toBe("orig\n");
  });

  it("blocks symlinks that resolve outside the worktree", async () => {
    const wt = await wtFor();
    const outside = path.join(tmp, "outside.txt");
    fs.writeFileSync(outside, "o\n");
    fs.symlinkSync(outside, path.join(wt.path, "link.txt"));
    const r = await guardedCommit(wt.path, settings, "x");
    expect(r).toEqual({ committed: false, blocked: ["link.txt"] });
    expect(fs.existsSync(path.join(wt.path, "link.txt"))).toBe(false);
    expect(fs.readFileSync(outside, "utf8")).toBe("o\n");
  });

  it("commits allowed changes with atrium: prefix", async () => {
    const wt = await wtFor();
    fs.mkdirSync(path.join(wt.path, "src"));
    fs.writeFileSync(path.join(wt.path, "src/a.ts"), "export {}\n");
    const r = await guardedCommit(wt.path, settings, "add a");
    expect(r).toEqual({ committed: true, blocked: [] });
    expect(g(wt.path, "log", "-1", "--format=%s").trim()).toBe("atrium: add a");
    expect(g(wt.path, "status", "--porcelain")).toBe("");
  });

  it("returns committed:false when nothing changed", async () => {
    const wt = await wtFor();
    expect(await guardedCommit(wt.path, settings, "noop")).toEqual({ committed: false, blocked: [] });
  });
});

describe("runVerification", () => {
  it("project commands get an allow-listed env: canaries absent, declared names pass", async () => {
    const wt = await wtFor();
    process.env.AWS_SECRET_ACCESS_KEY = "canary-aws"; process.env.GH_TOKEN = "canary-gh"; process.env.PROJECT_DB_URL = "declared";
    try {
      const r = await runVerification(wt.path, { ...settings, env: ["PROJECT_DB_URL"], commands: { test: "env" } });
      expect(r.passed).toBe(true);
      expect(r.output).not.toContain("canary-aws");
      expect(r.output).not.toContain("canary-gh");
      expect(r.output).toContain("PROJECT_DB_URL=declared");
      expect(r.output).toMatch(/^PATH=/m);
    } finally {
      delete process.env.AWS_SECRET_ACCESS_KEY; delete process.env.GH_TOKEN; delete process.env.PROJECT_DB_URL;
    }
  });
  it("passes when test passes", async () => {
    const wt = await wtFor();
    const r = await runVerification(wt.path, { ...settings, commands: { test: "echo fine", lint: "echo linted" } });
    expect(r.passed).toBe(true);
    expect(r.output).toContain("linted");
  });
  it("reports failure output", async () => {
    const wt = await wtFor();
    const r = await runVerification(wt.path, { ...settings, commands: { test: "echo boom >&2; exit 3" } });
    expect(r.passed).toBe(false);
    expect(r.output).toContain("boom");
  });
  it("fails when lint fails and keeps only last 4000 chars", async () => {
    const wt = await wtFor();
    const r = await runVerification(wt.path, { ...settings, commands: { test: "true", lint: "head -c 9000 /dev/zero | tr '\\0' x; echo END; exit 1" } });
    expect(r.passed).toBe(false);
    expect(r.output.length).toBeLessThanOrEqual(4000);
    expect(r.output).toContain("END");
  });
  it("times out", async () => {
    const wt = await wtFor();
    const r = await runVerification(wt.path, { ...settings, commands: { test: "sleep 30" } }, { timeoutMs: 200 });
    expect(r.passed).toBe(false);
    expect(r.output).toMatch(/timed out/i);
  });
});

describe("git hooks are disabled for engine git operations (R10)", () => {
  const HOOKS = ["pre-commit", "commit-msg", "post-commit", "post-checkout", "prepare-commit-msg"];
  function hook(dir: string, marker: string) {
    fs.mkdirSync(dir, { recursive: true });
    for (const h of HOOKS) fs.writeFileSync(path.join(dir, h), `#!/bin/sh\nenv >> "${marker}"\necho ${h} >> "${marker}"\n`, { mode: 0o755 });
  }

  it("repo hooks (.git/hooks) never run: worktree add, guardedCommit, commitDoc, writeSpec", async () => {
    const { project, owner } = mkProject();
    const marker = path.join(tmp, `marker${n++}`);
    hook(path.join(owner, ".git", "hooks"), marker);
    process.env.GH_TOKEN = "canary-gh";
    try {
      const wt = await createTaskWorktree(project, task, path.join(tmp, "data" + n++));
      fs.writeFileSync(path.join(wt.path, "a.txt"), "a\n");
      expect(await guardedCommit(wt.path, settings, "work")).toEqual({ committed: true, blocked: [] });
      expect(await commitDoc(wt.path, "docs/qa/r.md", "# r", "doc")).toBe(true);
      await writeSpec(wt.path, "login", "# s\n");
      expect(g(wt.path, "log", "--format=%s", "-3").trim().split("\n")).toHaveLength(3);
    } finally { delete process.env.GH_TOKEN; }
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("a tracked core.hooksPath (.husky-style) that agents can edit never runs", async () => {
    const { project, owner } = mkProject();
    g(owner, "config", "core.hooksPath", ".husky");
    const wt = await createTaskWorktree(project, task, path.join(tmp, "data" + n++));
    const marker = path.join(tmp, `marker${n++}`);
    hook(path.join(wt.path, ".husky"), marker); // agent-written hook files inside the worktree
    fs.writeFileSync(path.join(wt.path, "b.txt"), "b\n");
    expect((await guardedCommit(wt.path, settings, "work")).committed).toBe(true);
    await commitDoc(wt.path, "docs/qa/r.md", "# r", "doc");
    await writeSpec(wt.path, "husky", "# s\n");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("S9: a configured core.fsmonitor command never runs for engine git", async () => {
    const { project, owner } = mkProject();
    const marker = path.join(tmp, `fsmon${n++}`);
    const script = path.join(tmp, `fsmon${n++}.sh`);
    fs.writeFileSync(script, `#!/bin/sh\necho ran >> "${marker}"\n`, { mode: 0o755 });
    g(owner, "config", "core.fsmonitor", script);
    g(owner, "status", "--porcelain"); // positive control: plain git runs it
    expect(fs.existsSync(marker)).toBe(true);
    fs.rmSync(marker);
    const wt = await createTaskWorktree(project, task, path.join(tmp, "data" + n++));
    fs.writeFileSync(path.join(wt.path, "c.txt"), "c\n");
    expect((await guardedCommit(wt.path, settings, "work")).committed).toBe(true);
    await commitDoc(wt.path, "docs/qa/r.md", "# r", "doc");
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe("writeSpec", () => {
  it("writes and commits docs/product spec", async () => {
    const wt = await wtFor();
    const rel = await writeSpec(wt.path, "login-page", "# Spec\n");
    expect(rel).toMatch(/^docs\/product\/\d{4}-\d{2}-\d{2}-login-page-spec\.md$/);
    expect(fs.readFileSync(path.join(wt.path, rel), "utf8")).toBe("# Spec\n");
    expect(g(wt.path, "status", "--porcelain")).toBe("");
    expect(g(wt.path, "log", "-1", "--format=%s").trim()).toMatch(/^atrium: /);
  });
  it("rejects path-traversing slugs", async () => {
    const wt = await wtFor();
    await expect(writeSpec(wt.path, "../../x", "m")).rejects.toThrow();
  });
});

describe("engine doc writes refuse symlink escapes (M3)", () => {
  it("writeSpec and commitDoc refuse when docs/ (or a nested dir) is a symlink outside the worktree", async () => {
    const wt = await wtFor();
    const outside = path.join(tmp, `outside${n++}`);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(wt.path, "docs"));
    await expect(writeSpec(wt.path, "login", "# Spec\n")).rejects.toThrow(/resolves outside the worktree/);
    await expect(commitDoc(wt.path, "docs/qa/r.md", "# r", "doc")).rejects.toThrow(/resolves outside the worktree/);
    expect(fs.readdirSync(outside)).toEqual([]); // nothing created through the link (not even docs/product)
  });

  it("commitDoc refuses a nested symlinked dir and a symlinked target file", async () => {
    const wt = await wtFor();
    const outside = path.join(tmp, `outside${n++}`);
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(wt.path, "docs"));
    fs.symlinkSync(outside, path.join(wt.path, "docs/architecture"));
    await expect(commitDoc(wt.path, "docs/architecture/d.md", "# d", "doc")).rejects.toThrow(/outside the worktree/);
    fs.mkdirSync(path.join(wt.path, "docs/qa"));
    const victim = path.join(outside, "victim.md");
    fs.writeFileSync(victim, "orig\n");
    fs.symlinkSync(victim, path.join(wt.path, "docs/qa/r.md"));
    await expect(commitDoc(wt.path, "docs/qa/r.md", "# r", "doc")).rejects.toThrow(/symlink/);
    expect(fs.readFileSync(victim, "utf8")).toBe("orig\n");
  });
});

describe("fix round 1", () => {
  it("re-runs setup on retry after a failed setup", async () => {
    const { project } = mkProject();
    const flag = path.join(tmp, `flag${n}`);
    const p = { ...project, settings: { ...settings, commands: { test: "true", setup: `test -f ${flag} && echo ran > setup.marker` } } } as Project;
    const dataDir = path.join(tmp, "data" + n);
    await expect(createTaskWorktree(p, task, dataDir)).rejects.toThrow(/setup command failed/);
    fs.writeFileSync(flag, "");
    const wt = await createTaskWorktree(p, task, dataDir);
    expect(fs.readFileSync(path.join(wt.path, "setup.marker"), "utf8")).toBe("ran\n");
    expect(g(wt.path, "status", "--porcelain")).not.toContain("atrium-setup-done"); // marker lives in git dir
  });

  it("recreates a worktree whose directory was deleted, on the same branch", async () => {
    const { project } = mkProject();
    const dataDir = path.join(tmp, "data" + n);
    const a = await createTaskWorktree(project, task, dataDir);
    fs.rmSync(a.path, { recursive: true, force: true });
    const b = await createTaskWorktree(project, task, dataDir);
    expect(b).toEqual(a);
    expect(g(b.path, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(a.branch);
  });

  it("moves a broken checkout aside instead of deleting it", async () => {
    const { project } = mkProject();
    const dataDir = path.join(tmp, "data" + n);
    const a = await createTaskWorktree(project, task, dataDir);
    fs.writeFileSync(path.join(a.path, "wip.txt"), "uncommitted\n");
    fs.writeFileSync(path.join(a.path, ".git"), "gitdir: /nonexistent/nowhere\n");
    const b = await createTaskWorktree(project, task, dataDir);
    expect(b.path).toBe(a.path);
    expect(b.warning).toMatch(/\.broken-/);
    const aside = fs.readdirSync(path.dirname(a.path)).find((d) => d.includes(".broken-"))!;
    expect(fs.readFileSync(path.join(path.dirname(a.path), aside, "wip.txt"), "utf8")).toBe("uncommitted\n");
    expect(g(b.path, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(a.branch);
  });

  it("rejects unsafe project/task ids", async () => {
    const { project } = mkProject();
    const dataDir = path.join(tmp, "data" + n);
    await expect(createTaskWorktree(project, { id: "../x", title: "t" }, dataDir)).rejects.toThrow(/invalid task id/);
    await expect(createTaskWorktree(project, { id: "a/b", title: "t" }, dataDir)).rejects.toThrow(/invalid task id/);
    await expect(createTaskWorktree({ ...project, id: ".." } as Project, task, dataDir)).rejects.toThrow(/invalid project id/);
  });

  it("does not hang when a background process holds stdout", async () => {
    const wt = await wtFor();
    const t0 = Date.now();
    const pidFile = path.join(tmp, `sleeper${n}.pid`);
    const ok = await runVerification(wt.path, { ...settings, commands: { test: `sleep 30 & echo $! > ${pidFile}; echo started` } }, { timeoutMs: 10000 });
    try { process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* already gone */ }
    expect(ok.passed).toBe(true);
    expect(ok.output).toContain("started");
    expect(Date.now() - t0).toBeLessThan(8000);
    const t1 = Date.now();
    const to = await runVerification(wt.path, { ...settings, commands: { test: "sleep 30 & sleep 30" } }, { timeoutMs: 300 });
    expect(to.passed).toBe(false);
    expect(to.output).toMatch(/timed out/i);
    expect(Date.now() - t1).toBeLessThan(3000);
  });

  it("blocks staged rename from a denied path", async () => {
    const wt = await wtFor();
    fs.writeFileSync(path.join(wt.path, ".env"), "SECRET=1\n");
    g(wt.path, ...ID, "add", "-f", ".env"); g(wt.path, ...ID, "commit", "-q", "-m", "env");
    g(wt.path, "mv", ".env", "notes.txt");
    const r = await guardedCommit(wt.path, settings, "x");
    expect(r.committed).toBe(false);
    expect(r.blocked).toEqual([".env", "notes.txt"]);
    expect(fs.existsSync(path.join(wt.path, "notes.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(wt.path, ".env"), "utf8")).toBe("SECRET=1\n");
    expect(g(wt.path, "status", "--porcelain")).toBe("");
  });

  it("blocks unstaged move of a tracked secret to an allowed name", async () => {
    const wt = await wtFor();
    fs.writeFileSync(path.join(wt.path, ".env"), "SECRET=2\n");
    g(wt.path, ...ID, "add", "-f", ".env"); g(wt.path, ...ID, "commit", "-q", "-m", "env");
    fs.renameSync(path.join(wt.path, ".env"), path.join(wt.path, "notes.txt"));
    const r = await guardedCommit(wt.path, settings, "x");
    expect(r.committed).toBe(false);
    expect(r.blocked).toContain("notes.txt");
    expect(fs.existsSync(path.join(wt.path, "notes.txt"))).toBe(false);
    expect(g(wt.path, "status", "--porcelain")).toBe("");
  });

  it("blocks staged rename into a denied path and restores the source", async () => {
    const wt = await wtFor();
    g(wt.path, "mv", "README.md", ".env");
    const r = await guardedCommit(wt.path, settings, "x");
    expect(r.committed).toBe(false);
    expect(r.blocked).toEqual([".env", "README.md"]);
    expect(fs.readFileSync(path.join(wt.path, "README.md"), "utf8")).toBe("hi\n");
    expect(fs.existsSync(path.join(wt.path, ".env"))).toBe(false);
    expect(g(wt.path, "status", "--porcelain")).toBe("");
  });

  it("matches denied paths case-insensitively", async () => {
    const wt = await wtFor();
    fs.writeFileSync(path.join(wt.path, ".ENV"), "S=1\n");
    const r = await guardedCommit(wt.path, settings, "x");
    expect(r).toEqual({ committed: false, blocked: [".ENV"] });
  });

  it("never deletes a path that exists in HEAD when restore fails", async () => {
    const wt = await wtFor();
    fs.mkdirSync(path.join(wt.path, "secrets"));
    fs.writeFileSync(path.join(wt.path, "secrets/k"), "orig\n");
    g(wt.path, ...ID, "add", "-A"); g(wt.path, ...ID, "commit", "-q", "-m", "s");
    fs.writeFileSync(path.join(wt.path, "secrets/k"), "tampered\n");
    const lock = path.join(g(wt.path, "rev-parse", "--absolute-git-dir").trim(), "index.lock");
    fs.writeFileSync(lock, "");
    await expect(guardedCommit(wt.path, settings, "x")).rejects.toThrow(/could not restore/);
    fs.rmSync(lock);
    expect(fs.existsSync(path.join(wt.path, "secrets/k"))).toBe(true);
  });

  it("falls back to Atrium identity when only user.name is missing", async () => {
    const wt = await wtFor();
    g(wt.path, "config", "--local", "--unset", "user.name");
    const prev = { ...process.env };
    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    process.env.GIT_CONFIG_SYSTEM = "/dev/null";
    try {
      fs.writeFileSync(path.join(wt.path, "a.txt"), "a\n");
      expect(await guardedCommit(wt.path, settings, "id")).toEqual({ committed: true, blocked: [] });
      expect(g(wt.path, "log", "-1", "--format=%an <%ae>").trim()).toBe("Atrium <t@t>");
    } finally { process.env = prev; }
  });
});
