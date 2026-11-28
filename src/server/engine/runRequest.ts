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
/** N1: bound on the project instructions section (bytes of UTF-8). */
export const MAX_PROJECT_INSTRUCTIONS = 16 * 1024;
const INSTRUCTION_FILES = ["CLAUDE.md", "AGENTS.md"] as const;

/**
 * N1: CLAUDE.md / AGENTS.md from the task worktree root (fallback: the snapshot's copy). Agent runs
 * load no setting sources, so the CLI never reads these itself. Only regular files whose real path
 * stays inside the worktree are read (an agent-planted symlink cannot pull in a file from HOME).
 * Bounded at MAX_PROJECT_INSTRUCTIONS with a visible marker.
 */
export function readProjectInstructions(worktree: string | null, snapshotInstructions: string | null): string | null {
  const parts: string[] = [];
  if (worktree) {
    let root: string | null = null;
    try { root = fs.realpathSync(worktree); } catch { root = null; }
    for (const f of root ? INSTRUCTION_FILES : []) {
      const abs = path.join(root!, f);
      try {
        const st = fs.lstatSync(abs);
        if (!st.isFile()) continue;
        if (path.dirname(fs.realpathSync(abs)) !== root) continue;
        parts.push(`# ${f}\n\n${fs.readFileSync(abs, "utf8").trim()}`);
      } catch { /* absent */ }
    }
  }
  let text = parts.length ? parts.join("\n\n") : snapshotInstructions?.trim() || null;
  if (!text) return null;
  const buf = Buffer.from(text, "utf8");
  if (buf.length > MAX_PROJECT_INSTRUCTIONS) {
    text = `${buf.subarray(0, MAX_PROJECT_INSTRUCTIONS).toString("utf8").replace(/�$/, "")}\n\n…[project instructions truncated at ${MAX_PROJECT_INSTRUCTIONS} bytes of ${buf.length}]`;
  }
  return text;
}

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
  const snap = last ? JSON.parse(last.json) as Snapshot : null;
  const snapshotSummary = snap ? summarizeSnapshot(snap) : "(no repository snapshot yet)";
  const messages = repo.listMessages(task.id)
    .filter((m) => (job.subtask_id ? m.subtask_id === job.subtask_id : m.subtask_id === null)).slice(-50);
  const wt = task.worktree_path && fs.existsSync(task.worktree_path) ? task.worktree_path : null;
  const prompt = buildPrompt(def, {
    job: { ...spec, input }, task, ...(subtask ? { subtask } : {}), snapshotSummary, messages,
    projectInstructions: readProjectInstructions(wt, snap?.local.instructions ?? null),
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
