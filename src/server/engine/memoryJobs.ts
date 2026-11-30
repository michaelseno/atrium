/**
 * Project memory triggers (design 2026-11-29 §10.1–10.2). Everything here runs INSIDE the caller's
 * SQLite transaction (milestone or job result), so a job / entry exists iff the milestone committed.
 * The file itself is written afterwards by MemoryStore.applyPending (idempotent via entry markers).
 *
 * memory_update jobs never reach the state machine (it rejects every event once a task is pr_opened /
 * cancelled) and never escalate: a failure becomes a deterministic fallback line.
 */
import type { Repo } from "../db/repo";
import type { EventBus } from "../events/bus";
import type { JobRow, MemoryTrigger, TaskRow } from "../domain/types";
import type { PipelineDef } from "../pipelines/schema";
import { renderEntry, type MemoryFields } from "../context/memory";

export type MilestoneTrigger = Exclude<MemoryTrigger, "init">;

export interface MemoryJobCtx {
  repo: Repo;
  bus: EventBus;
  now: () => Date;
  runnerFor: (role: JobRow["role"]) => string;
}

/** The pipeline's memory config for a trigger, or null when that milestone writes no memory. */
export function memoryRoleFor(p: PipelineDef, trigger: MilestoneTrigger): JobRow["role"] | null {
  return p.memory && (p.memory.on as readonly string[]).includes(trigger) ? p.memory.role : null;
}

/** Enqueue a `<role>/memory_update` job for the task (call inside the milestone transaction). */
export function enqueueMemoryJob(ctx: MemoryJobCtx, task: TaskRow, role: JobRow["role"], input: { trigger: MilestoneTrigger } & Record<string, unknown>): JobRow {
  const row = ctx.repo.insertJob({ taskId: task.id, role, mode: "memory_update", input, runner: ctx.runnerFor(role) });
  ctx.bus.append(task.id, "job_enqueued", { jobId: row.id, role: row.role, mode: row.mode, subtaskId: null });
  return row;
}

/** A deterministic engine line (no agent run), pending until applied to the file. */
export function insertEngineEntry(ctx: MemoryJobCtx, task: TaskRow, trigger: MilestoneTrigger, lines: string[], jobId: string | null = null): string {
  const id = ctx.repo.newMemoryEntryId();
  const at = ctx.now();
  const body = renderEntry({ id, date: at, title: task.title, trigger, taskId: task.id, source: "engine", lines });
  ctx.repo.insertMemoryEntry({ id, projectId: task.project_id, taskId: task.id, jobId, trigger, source: "engine", bodyMd: body, createdAt: at.toISOString() });
  return id;
}

/** The coordinator's structured entry (unique per job: a replayed result inserts nothing). */
export function insertAgentEntry(ctx: MemoryJobCtx, task: TaskRow, job: JobRow, fields: MemoryFields): boolean {
  const id = ctx.repo.newMemoryEntryId();
  const at = ctx.now();
  const trigger = triggerOf(job);
  const body = renderEntry({ id, date: at, title: task.title, trigger, taskId: task.id, source: "agent", fields });
  return ctx.repo.insertMemoryEntry({ id, projectId: task.project_id, taskId: task.id, jobId: job.id, trigger, source: "agent", bodyMd: body, createdAt: at.toISOString() });
}

/** Failure of a memory job: fallback line + event; never an escalation. Call inside a transaction. */
export function memoryFallback(ctx: MemoryJobCtx, task: TaskRow, job: JobRow, reason: string): void {
  const trigger = triggerOf(job);
  const short = reason.replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
  insertEngineEntry(ctx, task, trigger, [`${trigger}: summary unavailable (${short})`, ...extraLines(job)], job.id);
  ctx.bus.append(task.id, "memory_update_failed", { jobId: job.id, trigger, reason: short });
}

export function triggerOf(job: JobRow): MilestoneTrigger {
  const t = (JSON.parse(job.input_json) as { trigger?: unknown }).trigger;
  return t === "locked" || t === "approved" || t === "pr_opened" || t === "cancelled" ? t : "locked";
}

function extraLines(job: JobRow): string[] {
  const i = JSON.parse(job.input_json) as { prUrl?: unknown; stageAtCancel?: unknown };
  const out: string[] = [];
  if (typeof i.prUrl === "string") out.push(`PR: ${i.prUrl}`);
  if (typeof i.stageAtCancel === "string") out.push(`Cancelled in stage ${i.stageAtCancel}`);
  return out;
}
