/**
 * Build the RunRequest for one job: prompt (role def + task/subtask + snapshot summary + messages),
 * tools, cwd, model and timeout from settings. Split out of scheduler.ts by responsibility.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Repo } from "../db/repo";
import type { JobRow } from "../domain/types";
import type { AgentDef } from "../agents/loader";
import { resolveTools } from "../agents/loader";
import { buildPrompt } from "../agents/prompt";
import { summarizeSnapshot, type Snapshot } from "../context/snapshot";
import { toProject } from "../projects/registry";
import type { RunRequest } from "../runners/types";
import { loadSettings } from "../config";
import { jobRef } from "./effects";

const MAX_UI_SPEC = 40_000;
const INSTRUCTIONS_NOTE = "The project's own CLAUDE.md / AGENTS.md (in the repository snapshot) governs code conventions only.";

export function buildRunRequest(repo: Repo, job: JobRow, def: AgentDef): RunRequest | { error: string } {
  const task = repo.getTask(job.task_id!)!;
  const project = toProject(repo.getProject(task.project_id)!);
  const settings = loadSettings(repo);
  const subtask = job.subtask_id ? repo.getSubtask(job.subtask_id) : undefined;
  const spec = jobRef(job);
  const input = { ...spec.input };
  // R7: the UI spec written from uiux's output goes to dev-frontend and design-reviewer.
  if ((job.role === "dev-frontend" || job.role === "design-reviewer") && task.ui_spec_path && task.worktree_path) {
    try { input.uiSpec = fs.readFileSync(path.join(task.worktree_path, task.ui_spec_path), "utf8").slice(0, MAX_UI_SPEC); } catch { /* missing doc */ }
  }
  const snaps = repo.listSnapshots(task.id);
  const last = snaps[snaps.length - 1];
  const snapshotSummary = last ? summarizeSnapshot(JSON.parse(last.json) as Snapshot) : "(no repository snapshot yet)";
  const messages = repo.listMessages(task.id)
    .filter((m) => (job.subtask_id ? m.subtask_id === job.subtask_id : m.subtask_id === null)).slice(-50);
  const prompt = buildPrompt(def, {
    job: { ...spec, input }, task, ...(subtask ? { subtask } : {}), snapshotSummary, messages,
    projectInstructionsNote: INSTRUCTIONS_NOTE,
  });
  let cwd = task.worktree_path && fs.existsSync(task.worktree_path) ? task.worktree_path : null;
  if (!cwd) {
    if (def.access === "write") return { error: "task has no worktree for a write role" };
    // I1: never the owner's checkout. Without a worktree a read-only role gets an empty directory.
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-empty-"));
  }
  const tools = resolveTools(def, project.settings);
  return {
    system: prompt.system, user: prompt.user, cwd, allowedTools: tools.allowed, disallowedTools: tools.disallowed,
    timeoutMs: settings.guardrails.runTimeoutMin * 60_000, model: settings.modelFor(job.role),
    ...(project.settings.env?.length ? { projectEnv: project.settings.env } : {}),
  };
}
