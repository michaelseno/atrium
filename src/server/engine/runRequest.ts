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
import { projectCommands, resolveTools } from "../agents/loader";
import { buildPrompt, type PromptAttachment } from "../agents/prompt";
import { summarizeSnapshot, type Snapshot } from "../context/snapshot";
import { toProject } from "../projects/registry";
import type { RunRequest } from "../runners/types";
import { loadSettings, resolvePaths } from "../config";
import { pathFor } from "../attachments/store";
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

/** Inline-text budget for the product owner: per file and per prompt (newest message first). */
export const MAX_INLINE_ATTACHMENT = 24 * 1024;
export const MAX_INLINE_TOTAL = 64 * 1024;

/**
 * Attachment refs for the prompt's message window: absolute path lines for every role; for `po` also
 * the file text (UTF-8, bounded), newest message first. Images / PDFs are path-only.
 */
export function attachmentsForPrompt(repo: Repo, taskId: string, role: string, messages: { id: string }[], root: string): Map<string, PromptAttachment[]> {
  const inWindow = new Set(messages.map((m) => m.id));
  const rows = repo.listAttachments(taskId).filter((a) => a.message_id !== null && inWindow.has(a.message_id));
  const out = new Map<string, PromptAttachment[]>();
  const byMsg = new Map<string, typeof rows>();
  for (const r of rows) byMsg.set(r.message_id!, [...(byMsg.get(r.message_id!) ?? []), r]);
  let budget = MAX_INLINE_TOTAL;
  for (const m of [...messages].reverse()) { // newest first, so the budget favours the latest messages
    const list: PromptAttachment[] = [];
    for (const r of byMsg.get(m.id) ?? []) {
      const p = pathFor(root, r);
      const ref: PromptAttachment = { name: r.name, kind: r.kind, sizeBytes: r.size_bytes, path: p };
      if (!fs.existsSync(p)) ref.missing = true;
      else if (role === "po" && r.kind === "text" && budget > 0) {
        const cap = Math.min(MAX_INLINE_ATTACHMENT, budget);
        const buf = Buffer.alloc(Math.min(cap, r.size_bytes));
        let n = 0;
        try { const fd = fs.openSync(p, "r"); try { n = fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); } } catch { ref.missing = true; }
        if (!ref.missing) {
          ref.text = buf.subarray(0, n).toString("utf8").replace(/\uFFFD$/, "");
          if (r.size_bytes > n) ref.truncated = true;
          budget -= n;
        }
      }
      list.push(ref);
    }
    if (list.length) out.set(m.id, list);
  }
  return out;
}

/** Prompt context prepared asynchronously by the engine (project memory, live GitHub context). */
export interface PromptExtras { projectMemory: string | null; github: string }

export function buildRunRequest(repo: Repo, job: JobRow, def: AgentDef, dataDir?: string, extras?: PromptExtras): RunRequest | { error: string } {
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
  // The live GitHub section carries open issues / PRs; the snapshot keeps merged PRs, CI and warnings.
  const snapshotSummary = snap ? summarizeSnapshot(snap, { includeGithubLists: !extras }) : "(no repository snapshot yet)";
  const messages = repo.listMessages(task.id)
    .filter((m) => (job.subtask_id ? m.subtask_id === job.subtask_id : m.subtask_id === null)).slice(-50);
  const wt = task.worktree_path && fs.existsSync(task.worktree_path) ? task.worktree_path : null;
  const prompt = buildPrompt(def, {
    job: { ...spec, input }, task, ...(subtask ? { subtask } : {}), snapshotSummary, messages,
    attachments: attachmentsForPrompt(repo, task.id, job.role, messages, resolvePaths(dataDir).attachments),
    projectInstructions: readProjectInstructions(wt, snap?.local.instructions ?? null),
    allowedCommands: projectCommands(def, project.settings),
    ...(extras ? { projectMemory: extras.projectMemory, github: extras.github } : {}),
  });
  let cwd = task.worktree_path && fs.existsSync(task.worktree_path) ? task.worktree_path : null;
  if (!cwd) {
    if (def.access === "write") return { error: "task has no worktree for a write role" };
    // I1: never the owner's checkout. Without a worktree a read-only role gets an empty directory.
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-empty-"));
  }
  // The run's own worktree stays writable; sibling worktrees and the data dir's own state are denied.
  const tools = resolveTools(def, project.settings, { dataDir: resolvePaths(dataDir).dataDir, worktree: wt });
  return {
    system: prompt.system, user: prompt.user, cwd, allowedTools: tools.allowed, disallowedTools: tools.disallowed,
    timeoutMs: settings.guardrails.runTimeoutMin * 60_000, model: settings.modelFor(job.role),
    ...(project.settings.env?.length ? { projectEnv: project.settings.env } : {}),
  };
}
