import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { openDb } from "../../src/server/db/connection";
import { Repo } from "../../src/server/db/repo";
import { registerProject, listProjects, NotAGitRepoError, DuplicateProjectError, splitDenyList } from "../../src/server/projects/registry";

describe("splitDenyList (S4: CLI --deny)", () => {
  it("splits on commas outside braces only", () => {
    expect(splitDenyList("src/{a,b}/**, .secrets/**,,config/*.{yml,yaml}")).toEqual(["src/{a,b}/**", ".secrets/**", "config/*.{yml,yaml}"]);
    expect(splitDenyList("{a,{b,c}},d")).toEqual(["{a,{b,c}}", "d"]);
    expect(splitDenyList("one")).toEqual(["one"]);
    expect(splitDenyList(" , ")).toEqual([]);
  });
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-reg-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" });
let n = 0;
function mkRepo(opts: { origin?: string } = {}): string {
  const dir = path.join(tmp, `r${n++}`);
  fs.mkdirSync(dir);
  sh(dir, "init", "-q", "-b", "main");
  if (opts.origin) sh(dir, "remote", "add", "origin", opts.origin);
  return dir;
}
const mkRegistry = () => new Repo(openDb(":memory:"));
const settings = { commands: { test: "npm test" } };

describe("registry", () => {
  it("detects github remote", async () => {
    const r = mkRegistry();
    const a = await registerProject(r, { path: mkRepo({ origin: "git@github.com:me/x.git" }), settings });
    expect(a.github_repo).toBe("me/x");
    const b = await registerProject(r, { path: mkRepo({ origin: "https://github.com/me/y" }), settings });
    expect(b.github_repo).toBe("me/y");
    const c = await registerProject(r, { path: mkRepo({ origin: "https://github.com/me/z.git" }), settings });
    expect(c.github_repo).toBe("me/z");
  });

  it("detects default branch from origin/HEAD, falling back to main", async () => {
    const bare = path.join(tmp, "bare.git");
    sh(tmp, "init", "-q", "--bare", "-b", "trunk", bare);
    const seed = mkRepo();
    sh(seed, "checkout", "-q", "-b", "trunk");
    sh(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "i");
    sh(seed, "remote", "add", "origin", bare);
    sh(seed, "push", "-q", "origin", "trunk");
    sh(seed, "remote", "set-head", "origin", "trunk");
    const r = mkRegistry();
    const p = await registerProject(r, { path: seed, settings });
    expect(p.settings.defaultBranch).toBe("trunk");
    const q = await registerProject(r, { path: mkRepo(), settings });
    expect(q.settings.defaultBranch).toBe("main");
  });

  it("rejects non-git path", async () => {
    const dir = path.join(tmp, "plain"); fs.mkdirSync(dir);
    await expect(registerProject(mkRegistry(), { path: dir, settings })).rejects.toBeInstanceOf(NotAGitRepoError);
    await expect(registerProject(mkRegistry(), { path: path.join(tmp, "nope"), settings })).rejects.toBeInstanceOf(NotAGitRepoError);
  });

  it("rejects duplicate path", async () => {
    const r = mkRegistry(); const dir = mkRepo();
    await registerProject(r, { path: dir, settings });
    await expect(registerProject(r, { path: dir, settings })).rejects.toBeInstanceOf(DuplicateProjectError);
  });

  it("always denies secrets", async () => {
    const r = mkRegistry();
    const p = await registerProject(r, { path: mkRepo(), settings: { ...settings, deniedPaths: ["infra/**"] } });
    expect(p.settings.deniedPaths).toEqual(expect.arrayContaining([".env*", "**/.env*", ".claude/settings.local.json", "infra/**"]));
    const q = await registerProject(r, { path: mkRepo(), settings });
    expect(q.settings.deniedPaths).toEqual(expect.arrayContaining([".env*", "**/.env*", ".claude/settings.local.json"]));
  });

  it("no remote is allowed", async () => {
    const r = mkRegistry();
    expect(listProjects(r)).toEqual([]);
    const p = await registerProject(r, { path: mkRepo(), settings });
    expect(p.github_repo).toBeNull();
  });

  it("requires a test command", async () => {
    await expect(registerProject(mkRegistry(), { path: mkRepo(), settings: { commands: {} as never } })).rejects.toThrow(/test/);
  });

  it("lists registered projects with parsed settings and default name", async () => {
    const r = mkRegistry(); const dir = mkRepo();
    await registerProject(r, { path: dir, settings });
    const p = listProjects(r)[0]!;
    expect(p.name).toBe(path.basename(dir));
    expect(p.settings.commands.test).toBe("npm test");
  });
});
