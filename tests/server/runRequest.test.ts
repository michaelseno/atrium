import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/server/db/connection";
import { Repo } from "../../src/server/db/repo";
import { loadAgents } from "../../src/server/agents/loader";
import { buildRunRequest } from "../../src/server/engine/runRequest";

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
