import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { Project } from "../../src/server/projects/registry";
import type { ProjectSettings } from "../../src/server/domain/types";
import { createTaskWorktree, guardedCommit, runVerification, writeSpec } from "../../src/server/git/worktree";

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
