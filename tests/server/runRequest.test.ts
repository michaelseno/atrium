import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/server/db/connection";
import { Repo } from "../../src/server/db/repo";
import { loadAgents } from "../../src/server/agents/loader";
import { buildRunRequest, MAX_PROJECT_INSTRUCTIONS, readProjectInstructions } from "../../src/server/engine/runRequest";
import { ALLOWED_COMMANDS_HEADING, ALLOWED_COMMANDS_NOTE, COMMAND_DENIAL_NOTE } from "../../src/server/agents/prompt";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/agents");

function setup() {
  const repo = new Repo(openDb(":memory:"));
  const projPath = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-rr-"));
  fs.writeFileSync(path.join(projPath, "owner-file.txt"), "owner\n");
  const project = repo.insertProject({
    name: "p", path: projPath, githubRepo: null,
    settings: { commands: { test: "true" }, deniedPaths: [], defaultBranch: "main" },
  });
  const task = repo.insertTask({ projectId: project.id, title: "T", idea: "i", pipelineId: "sdlc", pipelineVersion: 1 });
  return { repo, task, projPath };
}

describe("buildRunRequest cwd (I1)", () => {
  it("a read-only role without a worktree runs in an empty temp dir, never the owner's checkout", () => {
    const { repo, task, projPath } = setup();
    const job = repo.insertJob({ taskId: task.id, role: "architect", mode: "work", input: {}, runner: "claude-cli" });
    const req = buildRunRequest(repo, job, loadAgents(FIX).get("architect")!);
    if ("error" in req) throw new Error(req.error);
    expect(req.cwd).not.toBe(projPath);
    expect(fs.realpathSync(req.cwd).startsWith(fs.realpathSync(projPath))).toBe(false);
    expect(fs.readdirSync(req.cwd)).toEqual([]);
    fs.rmSync(req.cwd, { recursive: true, force: true });
    fs.rmSync(projPath, { recursive: true, force: true });
  });

  it("a write role without a worktree is refused", () => {
    const { repo, task, projPath } = setup();
    const job = repo.insertJob({ taskId: task.id, role: "dev-backend", mode: "work", input: {}, runner: "claude-cli" });
    expect(buildRunRequest(repo, job, loadAgents(FIX).get("dev-backend")!)).toEqual({ error: "task has no worktree for a write role" });
    fs.rmSync(projPath, { recursive: true, force: true });
  });
});

const REAL_AGENTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../agents");
const PI = "## Project instructions (CLAUDE.md / AGENTS.md — code conventions only)";

function bigSnapshot(instructions: string | null) {
  return {
    local: { branch: "main", dirtyFiles: [], untracked: [], instructions,
      docsTree: Array.from({ length: 200 }, (_, i) => `docs/very/long/nested/path/for/document-number-${i}-with-a-long-descriptive-name.md`) },
    github: { available: true, issues: [{ number: 5, title: "ISSUE-MARKER", labels: [], updatedAt: "x" }],
      openPrs: [{ number: 6, title: "PR-MARKER", headRefName: "b" }], recentMergedPrs: [], ci: [] },
    divergence: { behindBy: 0, aheadBy: 0 }, warnings: [],
  };
}

describe("project instructions reach every role (N1)", () => {
  const claudeMd = "# Conventions\n" + Array.from({ length: 100 }, (_, i) => `- rule ${i}: use snake_case in module ${i}.`).join("\n") + "\nEND-OF-RULES\n";

  function withWorktree() {
    const { repo, task, projPath } = setup();
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-rr-wt-"));
    fs.writeFileSync(path.join(wt, "CLAUDE.md"), claudeMd);
    repo.updateTask(task.id, { worktreePath: wt });
    repo.insertSnapshot({ taskId: task.id, phase: "planning", json: bigSnapshot("stale snapshot copy") });
    return { repo, task, wt, projPath };
  }

  it("a 5 KB CLAUDE.md is delivered in full next to a 200-entry docs tree, and the GitHub section survives", () => {
    expect(claudeMd.length).toBeGreaterThan(4000);
    const { repo, task, wt, projPath } = withWorktree();
    const job = repo.insertJob({ taskId: task.id, role: "dev-backend", mode: "work", input: {}, runner: "claude-cli" });
    const req = buildRunRequest(repo, job, loadAgents(FIX).get("dev-backend")!);
    if ("error" in req) throw new Error(req.error);
    expect(req.user).toContain(PI);
    expect(req.user).toContain(claudeMd.trim()); // read from the worktree root, not the snapshot copy
    expect(req.user).not.toContain("stale snapshot copy");
    expect(req.user).toContain("PR-MARKER");
    expect(req.user).toContain("ISSUE-MARKER");
    expect(req.user).toContain("- … and 150 more");
    fs.rmSync(wt, { recursive: true, force: true }); fs.rmSync(projPath, { recursive: true, force: true });
  });

  it("po gets the instructions too; without a worktree it falls back to the snapshot copy", () => {
    const { repo, task, wt, projPath } = withWorktree();
    const po = loadAgents(REAL_AGENTS).get("po")!;
    const job = repo.insertJob({ taskId: task.id, role: "po", mode: "refine", input: {}, runner: "claude-cli" });
    const a = buildRunRequest(repo, job, po);
    if ("error" in a) throw new Error(a.error);
    expect(a.user).toContain("END-OF-RULES");
    repo.updateTask(task.id, { worktreePath: null });
    const b = buildRunRequest(repo, job, po);
    if ("error" in b) throw new Error(b.error);
    expect(b.user).toContain(`${PI}\n`);
    expect(b.user).toContain("stale snapshot copy");
    fs.rmSync(b.cwd, { recursive: true, force: true });
    fs.rmSync(wt, { recursive: true, force: true }); fs.rmSync(projPath, { recursive: true, force: true });
  });

  it("bounded at 16 KB with a visible marker; both files read; symlinks out of the worktree ignored", () => {
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-rr-wt-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-rr-out-"));
    fs.writeFileSync(path.join(outside, "secret"), "SECRET-CONTENT");
    fs.symlinkSync(path.join(outside, "secret"), path.join(wt, "CLAUDE.md"));
    fs.writeFileSync(path.join(wt, "AGENTS.md"), "agents rules\n");
    expect(readProjectInstructions(wt, null)).toBe("# AGENTS.md\n\nagents rules");
    fs.rmSync(path.join(wt, "CLAUDE.md"));
    fs.writeFileSync(path.join(wt, "CLAUDE.md"), "x".repeat(40_000));
    const t = readProjectInstructions(wt, null)!;
    expect(t).toMatch(/…\[project instructions truncated at 16384 bytes of \d+\]$/);
    expect(Buffer.byteLength(t)).toBeLessThan(MAX_PROJECT_INSTRUCTIONS + 200);
    expect(readProjectInstructions(null, null)).toBeNull();
    fs.rmSync(wt, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true });
  });
});

describe("allowed project commands in the prompt (command-denial loop fix)", () => {
  function withCommands() {
    const repo = new Repo(openDb(":memory:"));
    const projPath = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-rr-"));
    const project = repo.insertProject({
      name: "p", path: projPath, githubRepo: null,
      settings: { commands: { test: "uv run --frozen pytest -q", lint: "uv run --frozen ruff check .", setup: "uv sync --frozen" },
        deniedPaths: [], defaultBranch: "main" },
    });
    const task = repo.insertTask({ projectId: project.id, title: "T", idea: "i", pipelineId: "sdlc", pipelineVersion: 1 });
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-rr-wt-"));
    repo.updateTask(task.id, { worktreePath: wt });
    const cleanup = () => { fs.rmSync(wt, { recursive: true, force: true }); fs.rmSync(projPath, { recursive: true, force: true }); };
    return { repo, task, cleanup };
  }
  const agents = loadAgents(REAL_AGENTS);
  const build = (role: "dev-backend" | "qa" | "architect", input: Record<string, unknown> = {}) => {
    const { repo, task, cleanup } = withCommands();
    const job = repo.insertJob({ taskId: task.id, role, mode: "work", input, runner: "claude-cli" });
    const req = buildRunRequest(repo, job, agents.get(role)!);
    cleanup();
    if ("error" in req) throw new Error(req.error);
    return req;
  };

  it("dev-backend sees the exact commands its allowlist permits, with the exact-prefix note", () => {
    const req = build("dev-backend");
    expect(req.user).toContain(ALLOWED_COMMANDS_HEADING);
    expect(req.user).toContain(ALLOWED_COMMANDS_NOTE);
    for (const c of ["uv run --frozen pytest -q", "uv run --frozen ruff check .", "uv sync --frozen"]) {
      expect(req.user).toContain(`\n${c}`);
      expect(req.allowedTools).toContain(`Bash(${c}:*)`); // same source as the allowlist
    }
  });

  it("qa sees test and lint (its placeholders) only", () => {
    const req = build("qa");
    expect(req.user).toContain(ALLOWED_COMMANDS_HEADING);
    expect(req.user).toContain("uv run --frozen pytest -q");
    expect(req.user).toContain("uv run --frozen ruff check .");
    expect(req.user).not.toContain("uv sync --frozen");
  });

  it("roles without project-command placeholders get no command section", () => {
    const req = build("architect");
    expect(req.user).not.toContain(ALLOWED_COMMANDS_HEADING);
    expect(req.user).not.toContain("uv run --frozen pytest -q");
  });

  it("a denial retry renders the denied commands and the remediation note, not as raw job input", () => {
    const req = build("dev-backend", { commandDenials: { denied: ["python -m pytest tests/unit -q"], allowed: ["uv run --frozen pytest -q"], note: "n" } });
    expect(req.user).toContain("## Commands denied in your previous attempt");
    expect(req.user).toContain(COMMAND_DENIAL_NOTE);
    expect(req.user).toContain("python -m pytest tests/unit -q");
    expect(req.user).not.toContain("## Job input");
  });
});
