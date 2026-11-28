import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { openDb } from "../../src/server/db/connection";
import { Repo } from "../../src/server/db/repo";
import { toProject } from "../../src/server/projects/registry";
import type { GhExec } from "../../src/server/context/snapshot";
import { openPullRequest, PR_FOOTER, sanitizePrText } from "../../src/server/release/release";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atrium-rel-")));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe", encoding: "utf8" });
const BRANCH = "feature/atrium-login";
const URL = "https://github.com/me/app/pull/7";
let n = 0;

interface Opts { defaultBranch?: string; foreignProject?: boolean; stage?: string; approve?: unknown; noDecision?: boolean; githubRepo?: string | null; branch?: string }

function setup(opts: Opts = {}) {
  const base = path.join(tmp, `p${n++}`);
  const origin = path.join(base, "origin.git");
  const owner = path.join(base, "owner");
  const wt = path.join(base, "wt");
  fs.mkdirSync(base);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, owner], { stdio: "pipe" });
  g(owner, "checkout", "-q", "-b", "main");
  g(owner, "config", "user.name", "T"); g(owner, "config", "user.email", "t@t");
  fs.writeFileSync(path.join(owner, "a.txt"), "a\n");
  g(owner, "add", "-A"); g(owner, "commit", "-q", "-m", "init"); g(owner, "push", "-q", "-u", "origin", "main");
  const branch = opts.branch ?? BRANCH;
  g(owner, "worktree", "add", "-q", "-b", /^(main|feature\/atrium-x:main|-.*)$/.test(branch) || branch.includes("..") ? "tmp-wt" : branch, wt, "main");
  fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
  g(wt, "add", "-A"); g(wt, "commit", "-q", "-m", "work");

  const repo = new Repo(openDb(":memory:"));
  const pr = repo.insertProject({ name: "app", path: owner, githubRepo: opts.githubRepo === undefined ? "me/app" : opts.githubRepo,
    settings: { commands: { test: "true" }, deniedPaths: [], defaultBranch: opts.defaultBranch ?? "main" } });
  const t = repo.insertTask({ projectId: pr.id, title: "T", idea: "i", pipelineId: "p", pipelineVersion: 1 });
  repo.updateTask(t.id, { stage: (opts.stage ?? "releasing") as never, branch, worktreePath: wt });
  if (!opts.noDecision) {
    const d = repo.insertDecision({ taskId: t.id, kind: "final_approval", card: { title: "x", context: "", options: [], recommendation: "" },
      reviewedSha: g(wt, "rev-parse", "HEAD").trim() });
    repo.updateDecision(d.id, { status: "answered", answer: "approve" in opts ? opts.approve : { approved: true }, answeredAt: "now" });
  }
  return { repo, project: toProject(repo.getProject(pr.id)!), task: repo.getTask(t.id)!, origin, branch };
}
const prArgs = { prTitle: "Add login", prBody: "Body text" };
function fakeGh(existing = "[]", createOut = URL + "\n", createCode = 0) {
  const calls: string[][] = []; let body = ""; let bodyFile = "";
  const gh: GhExec = async (args) => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "list") return { stdout: existing, code: 0 };
    if (args[0] === "pr" && args[1] === "create") {
      bodyFile = args[args.indexOf("--body-file") + 1]!;
      body = fs.readFileSync(bodyFile, "utf8");
      expect(fs.statSync(bodyFile).mode & 0o777).toBe(0o600);
      return { stdout: createOut, code: createCode };
    }
    return { stdout: "", code: 1 };
  };
  return { gh, calls, body: () => body, bodyFile: () => bodyFile };
}

describe("openPullRequest", () => {
  it("refuses without approved decision", async () => {
    const cases: Opts[] = [{ noDecision: true }, { approve: { approved: false } }, { stage: "awaiting_approval" }, { approve: "yes" }, { approve: { approved: "true" } }];
    for (const o of cases) {
      const s = setup(o); const f = fakeGh();
      await expect(openPullRequest(s.repo, s.project, s.task, prArgs, f.gh)).rejects.toThrow(/approv|stage/i);
      expect(f.calls).toHaveLength(0);
      expect(execFileSync("git", ["branch", "--list"], { cwd: s.origin, encoding: "utf8" })).not.toContain("atrium");
    }
  });

  it("refuses when HEAD moved after review", async () => {
    const s = setup(); const f = fakeGh();
    fs.writeFileSync(path.join(s.task.worktree_path!, "late.txt"), "x\n");
    g(s.task.worktree_path!, "add", "-A"); g(s.task.worktree_path!, "commit", "-q", "-m", "late");
    await expect(openPullRequest(s.repo, s.project, s.task, prArgs, f.gh)).rejects.toThrow(/reviewed commit/);
    expect(f.calls).toHaveLength(0);
    expect(execFileSync("git", ["branch", "--list"], { cwd: s.origin, encoding: "utf8" })).not.toContain("atrium");
  });

  it("refuses a dirty worktree", async () => {
    const s = setup(); const f = fakeGh();
    fs.writeFileSync(path.join(s.task.worktree_path!, "b.txt"), "changed\n");
    await expect(openPullRequest(s.repo, s.project, s.task, prArgs, f.gh)).rejects.toThrow(/uncommitted/);
    expect(f.calls).toHaveLength(0);
  });

  it("refuses an approval without reviewed_sha, an invalidated one, or one superseded by a newer card", async () => {
    const card = { title: "x", context: "", options: [], recommendation: "" };
    const a = setup({ noDecision: true });
    const d = a.repo.insertDecision({ taskId: a.task.id, kind: "final_approval", card });
    a.repo.updateDecision(d.id, { status: "answered", answer: { approved: true }, answeredAt: "now" });
    await expect(openPullRequest(a.repo, a.project, a.task, prArgs, fakeGh().gh)).rejects.toThrow(/approv/i);

    const b = setup();
    const old = b.repo.listDecisions({ taskId: b.task.id })[0]!;
    b.repo.updateDecision(old.id, { status: "invalidated" });
    await expect(openPullRequest(b.repo, b.project, b.task, prArgs, fakeGh().gh)).rejects.toThrow(/approv/i);

    const c = setup(); // approved earlier, then a newer card (after a send-back) is still open
    c.repo.insertDecision({ taskId: c.task.id, kind: "final_approval", card, reviewedSha: old.reviewed_sha });
    await expect(openPullRequest(c.repo, c.project, c.task, prArgs, fakeGh().gh)).rejects.toThrow(/approv/i);
  });

  it("refuses an unanswered decision", async () => {
    const s = setup({ noDecision: true });
    s.repo.insertDecision({ taskId: s.task.id, kind: "final_approval", card: { title: "x", context: "", options: [], recommendation: "" } });
    await expect(openPullRequest(s.repo, s.project, s.task, prArgs, fakeGh().gh)).rejects.toThrow(/approv/i);
  });

  it("pushes branch and creates PR", async () => {
    const s = setup(); const f = fakeGh();
    const r = await openPullRequest(s.repo, s.project, s.task, prArgs, f.gh);
    expect(r.url).toBe(URL);
    expect(g(s.origin, "rev-parse", `refs/heads/${s.branch}`).trim()).toBe(g(s.task.worktree_path!, "rev-parse", "HEAD").trim());
    const create = f.calls.find((c) => c[1] === "create")!;
    expect(create.slice(0, 2)).toEqual(["pr", "create"]);
    expect(create).toEqual(expect.arrayContaining(["-R", "me/app", "--base", "main", "--head", s.branch, `--title=Add login`]));
    expect(create).toContain("--body-file");
    expect(create).not.toContain("--body");
    expect(f.body()).toBe(`Body text\n\n${PR_FOOTER}\n`);
    expect(PR_FOOTER).toBe("🤖 Generated with [Claude Code](https://claude.com/claude-code)");
    expect(fs.existsSync(f.bodyFile())).toBe(false);
  });

  it("push runs with hooks disabled (pre-push from .git/hooks or core.hooksPath never fires)", async () => {
    const s = setup(); const f = fakeGh();
    const marker = path.join(tmp, `marker${n++}`);
    const hooksDir = path.join(s.task.worktree_path!, ".husky");
    fs.mkdirSync(hooksDir);
    const commonHooks = g(s.task.worktree_path!, "rev-parse", "--git-common-dir").trim();
    for (const dir of [hooksDir, path.join(path.resolve(s.task.worktree_path!, commonHooks), "hooks")]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "pre-push"), `#!/bin/sh\nenv >> "${marker}"\n`, { mode: 0o755 });
    }
    g(s.task.worktree_path!, "config", "core.hooksPath", ".husky");
    // .husky is untracked in the worktree: commit it so the worktree is clean and HEAD is reviewed
    g(s.task.worktree_path!, "add", "-A"); g(s.task.worktree_path!, "commit", "-q", "-m", "husky");
    const head = g(s.task.worktree_path!, "rev-parse", "HEAD").trim();
    s.repo.db.prepare("UPDATE decisions SET reviewed_sha = ? WHERE task_id = ?").run(head, s.task.id);
    const r = await openPullRequest(s.repo, s.project, s.task, prArgs, f.gh);
    expect(r.url).toBe(URL);
    expect(g(s.origin, "rev-parse", `refs/heads/${s.branch}`).trim()).toBe(head);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("returns existing PR instead of duplicating", async () => {
    const s = setup(); const f = fakeGh(JSON.stringify([{ url: "https://github.com/me/app/pull/3" }]));
    const r = await openPullRequest(s.repo, s.project, s.task, prArgs, f.gh);
    expect(r.url).toBe("https://github.com/me/app/pull/3");
    expect(f.calls.some((c) => c[1] === "create")).toBe(false);
    const list = f.calls.find((c) => c[1] === "list")!;
    expect(list).toEqual(expect.arrayContaining(["-R", "me/app", "--head", s.branch, "--json", "url"]));
  });

  it("never force pushes", async () => {
    const s = setup(); const f = fakeGh();
    const shimDir = path.join(tmp, `shim${n++}`); fs.mkdirSync(shimDir);
    const log = path.join(shimDir, "log");
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(shimDir, "git"), `#!/bin/sh\necho "$@" >> "${log}"\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const old = process.env.PATH; process.env.PATH = `${shimDir}:${old}`;
    try { await openPullRequest(s.repo, s.project, s.task, prArgs, f.gh); } finally { process.env.PATH = old; }
    const pushes = fs.readFileSync(log, "utf8").split("\n").filter((l) => /(^| )push( |$)/.test(l));
    // M1: the reviewed SHA explicitly, to the task branch ref.
    const sha = g(s.task.worktree_path!, "rev-parse", "HEAD").trim();
    expect(pushes).toEqual([`-c core.hooksPath=/dev/null -c core.fsmonitor=false push -u origin ${sha}:refs/heads/${s.branch}`]);
    for (const l of pushes) expect(l).not.toMatch(/--force|--force-with-lease| -f\b/);
  });

  it("no github remote -> error surfaced for escalation", async () => {
    const s = setup({ githubRepo: null }); const f = fakeGh();
    await expect(openPullRequest(s.repo, s.project, s.task, prArgs, f.gh)).rejects.toThrow(/github/i);
    expect(f.calls).toHaveLength(0);
  });

  it("rejects malformed repo and non-atrium branches before running anything", async () => {
    const cases: Opts[] = [{ githubRepo: "me/app; rm -rf" }, { githubRepo: "-x/y z" }, { branch: "main" }, { branch: "feature/other" }, { branch: "feature/atrium-x:main" }, { branch: "feature/atrium-a..b" }, { branch: "-feature/atrium-x" }, { defaultBranch: "--evil" }, { defaultBranch: "a..b" }, { defaultBranch: "main x" }];
    for (const o of cases) {
      const s = setup(o); const f = fakeGh();
      await expect(openPullRequest(s.repo, s.project, s.task, prArgs, f.gh)).rejects.toThrow();
      expect(f.calls).toHaveLength(0);
    }
  });

  it("surfaces push failure without calling gh", async () => {
    const s = setup(); const f = fakeGh();
    fs.rmSync(s.origin, { recursive: true });
    await expect(openPullRequest(s.repo, s.project, s.task, prArgs, f.gh)).rejects.toThrow(/push/i);
    expect(f.calls).toHaveLength(0);
  });

  it("throws with context on gh failure and still removes temp file", async () => {
    const s = setup(); const f = fakeGh("[]", "boom: no auth", 1);
    await expect(openPullRequest(s.repo, s.project, s.task, prArgs, f.gh)).rejects.toThrow(/boom: no auth/);
    expect(fs.existsSync(f.bodyFile())).toBe(false);
  });

  it("throws if gh output has no PR URL", async () => {
    const s = setup(); const f = fakeGh("[]", "created something");
    await expect(openPullRequest(s.repo, s.project, s.task, prArgs, f.gh)).rejects.toThrow(/URL/);
  });

  it("refuses a task from a different project", async () => {
    const s = setup(); const other = setup(); const f = fakeGh();
    await expect(openPullRequest(s.repo, other.project, s.task, prArgs, f.gh)).rejects.toThrow(/project/i);
    expect(f.calls).toHaveLength(0);
  });

  it("rejects empty or multiline titles", async () => {
    for (const prTitle of ["", "  ", "a\nb"]) {
      const s = setup(); const f = fakeGh();
      await expect(openPullRequest(s.repo, s.project, s.task, { prTitle, prBody: "b" }, f.gh)).rejects.toThrow(/title/i);
      expect(f.calls).toHaveLength(0);
    }
  });

  it("does not duplicate the footer; ignores non-PR urls in existing list", async () => {
    const s = setup(); const f = fakeGh(JSON.stringify([{ url: "javascript:x" }]));
    await openPullRequest(s.repo, s.project, s.task, { prTitle: "t", prBody: `B\n\n${PR_FOOTER}` }, f.gh);
    expect(f.body()).toBe(`B\n\n${PR_FOOTER}\n`);
  });
});

describe("sanitizePrText (M4)", () => {
  it("breaks @mentions, neutralizes closing keywords for unlinked issues, keeps linked ones, is idempotent", () => {
    const s = sanitizePrText("Fixes #1, resolves: #2 and closed #3 by @bob (bob@example.com)", [2]);
    expect(s).toBe("Refs #1, resolves: #2 and Refs #3 by @​bob (bob@example.com)");
    expect(sanitizePrText(s, [2])).toBe(s);
    expect(sanitizePrText("FIX https://github.com/a/b/issues/4")).toBe("Refs https://github.com/a/b/issues/4");
    expect(sanitizePrText("prefix suffixes #5 hotfix #6")).toBe("prefix suffixes #5 hotfix #6");
  });
  it("openPullRequest publishes sanitized text even if given raw agent text", async () => {
    const s = setup(); const f = fakeGh();
    await openPullRequest(s.repo, s.project, s.task, { prTitle: "ping @carol", prBody: "Closes #8" }, f.gh);
    expect(f.calls.find((c) => c[1] === "create")).toContain("--title=ping @​carol");
    expect(f.body().startsWith("Refs #8")).toBe(true);
  });
});
