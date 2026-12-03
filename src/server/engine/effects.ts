/**
 * Applying a machine Transition (Task 11).
 *
 * Two phases, called by the Engine inside one per-task critical section:
 *  1. `applyEffects` — synchronous DB writes, run inside ONE SQLite transaction by the caller:
 *     task patches, new subtasks (placeholder ids resolved), subtask patches, jobs, messages,
 *     decisions, role payloads and events. The side effects the transition asks for are written to
 *     the `pending_effects` outbox in the same transaction.
 *  2. `executeSideEffects` (./sideEffects) — the git / verification / GitHub work for one outbox row. Each step is
 *     idempotent so `recover()` can re-run a row the process died in the middle of. The outcome that
 *     must reach the machine (verification result, blocked commit, PR url) is returned as Feedback;
 *     the Engine dispatches it and marks the outbox row done in that same transaction.
 */
import type { Repo } from "../db/repo";
import type { EventBus } from "../events/bus";
import type {
  DecisionCard, JobRow, JobSpec, PendingEffectRow, ProjectSettings, SubtaskSpec, TaskRow,
} from "../domain/types";
import type { PipelineDef } from "../pipelines/schema";
import type { GhExec } from "../context/snapshot";
import type { EngineEvent, JobRef, TaskState, Transition } from "./machine";
import { newSubtaskKeyOf } from "./subtasks";
import { sanitizePrText } from "../release/release";
import { enqueueMemoryJob, insertEngineEntry, memoryRoleFor } from "./memoryJobs";

export type VerifyFn = (wt: string, s: ProjectSettings) => Promise<{ passed: boolean; output: string }>;
export type CommitFn = (wt: string, s: ProjectSettings, message: string) => Promise<{ committed: boolean; blocked: string[] }>;

export interface EffectsCtx {
  repo: Repo;
  bus: EventBus;
  now: () => Date;
  dataDir: string;
  gh: GhExec;
  verify: VerifyFn;
  commit: CommitFn;
  runnerFor: (role: JobSpec["role"]) => string;
  pipelineFor: (task: TaskRow) => PipelineDef;
  /** Test-only fault injection: called at named points; throwing SimulatedCrash there "kills" the process. */
  fault?: (point: "after_commit" | "after_commit_blocked") => void;
}

/** Thrown by fault injection to simulate the process dying: never caught as an ordinary failure. */
export class SimulatedCrash extends Error {
  constructor(point: string) { super(`simulated crash at ${point}`); this.name = "SimulatedCrash"; }
}
export const isCrash = (e: unknown): boolean => e instanceof SimulatedCrash;

/** Template decision card for engine-side failures (no coordinator run needed). */
export function engineErrorCard(what: string, error: string): DecisionCard {
  return {
    title: `Engine error: ${what}`,
    context: error,
    options: [
      { label: "Retry", tradeoffs: "Runs the failed step again once you have fixed the cause.", action: "retry" },
      { label: "Cancel task", tradeoffs: "Stops the task; its branch and worktree are kept.", action: "cancel" },
    ],
    recommendation: "Check the error; retry if the cause was transient or is fixed, otherwise cancel the task.",
  };
}

/** Side effects of one applied Transition, persisted in `pending_effects.payload_json`. */
export interface SideEffects {
  ensureWorktree?: true;
  writeSpec?: true;
  /** ISO time chosen on the first attempt; names the spec file so a re-run targets the same path. */
  specDate?: string;
  snapshot?: "planning" | "final_review";
  docs?: { kind: "design" | "ui" | "qa"; markdown: string }[];
  /** `jobId` is the dev job whose work is committed; `followUpJobIds` are the jobs enqueued after it. */
  /** `blocked`: paths a first attempt reverted, recorded before feedback so a crash cannot lose the finding. */
  commit?: { subtaskId: string; message: string; jobId: string; followUpJobIds: string[]; blocked?: string[] };
  verify?: { subtaskId?: string };
  openPr?: { prTitle: string; prBody: string; jobId: string | null };
}

/** What a side effect needs the machine (or the owner) to hear about. */
export type Feedback =
  | { kind: "event"; event: EngineEvent; supersede?: string[] }
  | {
    kind: "escalate"; card: DecisionCard; resumeJob: JobSpec; subtaskId?: string;
    resetStep?: { subtaskId: string; stepIndex: number }; supersede?: string[];
  };

// ---------------------------------------------------------------- state

export function loadTaskState(repo: Repo, taskId: string): TaskState {
  const task = repo.getTask(taskId);
  if (!task) throw new Error(`task not found: ${taskId}`);
  const subtasks = repo.listSubtasks(taskId).map((s) => ({
    id: s.id, key: s.key, stage: s.stage, stepIndex: s.step_index, loopCount: s.loop_count,
    spec: JSON.parse(s.spec_json) as SubtaskSpec,
  }));
  const open = repo.listDecisions({ taskId, status: "open" });
  const last = open[open.length - 1];
  const state: TaskState = {
    stage: task.stage, subtasks, openDecision: open.length > 0,
    agentQuestionsThisStep: task.agent_questions_this_step ?? 0,
  };
  if (last) state.openDecisionKind = last.kind === "final_approval" ? "final_approval" : "escalation";
  return state;
}

export function jobRef(j: JobRow): JobRef {
  const r: JobRef = { id: j.id, role: j.role, mode: j.mode, input: JSON.parse(j.input_json) as Record<string, unknown> };
  if (j.subtask_id) r.subtaskId = j.subtask_id;
  return r;
}

/** 1 for a first run, 2 for the reissue after one unparseable output, ... */
export function attemptOf(repo: Repo, j: JobRow): number {
  let n = 1;
  let cur: JobRow | undefined = j;
  while (cur?.retry_of && n < 100) { n++; cur = repo.getJob(cur.retry_of); }
  return n;
}

export function slugOf(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "task";
}
export const dateOf = (d: Date) => d.toISOString().slice(0, 10);

export function stripId(r: JobRef): JobSpec {
  const s: JobSpec = { role: r.role, mode: r.mode, input: r.input };
  if (r.subtaskId) s.subtaskId = r.subtaskId;
  return s;
}

// ---------------------------------------------------------------- phase 1: DB

/** The task row (as loaded before the transition) and the event the transition answers. */
export interface ApplyInput {
  task: TaskRow;
  event: EngineEvent;
}

/**
 * Apply the DB part of `t`. MUST be called inside a SQLite transaction. Returns the outbox row
 * holding the side effects still to execute, or null when there are none.
 */
export function applyEffects(t: Transition, ctx: EffectsCtx & ApplyInput): PendingEffectRow | null {
  const { repo, bus, task, event } = ctx;
  const taskId = task.id;
  if (t.error) {
    bus.append(taskId, "transition_error", { event: event.type, error: t.error, ...jobIdOf(event) });
    return null;
  }

  closeDecision(ctx);

  if (t.stage !== undefined && t.stage !== task.stage) {
    repo.updateTask(taskId, { stage: t.stage });
    bus.append(taskId, "stage_changed", { from: task.stage, to: t.stage });
  }
  if (t.agentQuestionsThisStep !== undefined) repo.updateTask(taskId, { agentQuestionsThisStep: t.agentQuestionsThisStep });

  // New subtasks FIRST, then resolve `new:<key>` placeholders in patches and jobs.
  const idByKey = new Map<string, string>();
  for (const spec of t.newSubtasks ?? []) {
    const row = repo.insertSubtask({ taskId, spec });
    idByKey.set(spec.key, row.id);
    bus.append(taskId, "subtask_created", { subtaskId: row.id, key: spec.key, title: spec.title, area: spec.area, tags: spec.tags });
  }
  const resolve = (id: string | undefined): string | undefined => {
    if (id === undefined) return undefined;
    const key = newSubtaskKeyOf(id);
    if (key === null) return id;
    const real = idByKey.get(key);
    if (!real) throw new Error(`unresolved subtask placeholder ${id}`);
    return real;
  };

  for (const { id, patch } of t.subtaskPatches) {
    repo.updateSubtask(resolve(id)!, { stage: patch.stage, stepIndex: patch.stepIndex, loopCount: patch.loopCount });
  }

  const retryOf = event.type === "job_unparseable" ? event.job.id : null;
  const inserted: JobRow[] = [];
  for (const j of t.jobs) {
    const row = repo.insertJob({
      taskId, subtaskId: resolve(j.subtaskId) ?? null, role: j.role, mode: j.mode, input: j.input,
      runner: ctx.runnerFor(j.role), retryOf: retryOf && sameJob(j, event) ? retryOf : null,
    });
    inserted.push(row);
    bus.append(taskId, "job_enqueued", { jobId: row.id, role: row.role, mode: row.mode, subtaskId: row.subtask_id });
  }

  if (t.commandDenied) {
    const c = t.commandDenied;
    bus.append(taskId, c.escalated ? "command_denied_escalated" : "command_denied_retry", {
      ...(c.subtaskId ? { subtaskId: c.subtaskId } : {}), stage: task.stage, role: c.role, denied: c.denied, allowed: c.allowed, loopCount: c.loopCount, maxLoops: c.maxLoops,
      ...(inserted[0] ? { retryJobId: inserted[0].id } : {}),
    });
  }

  const msgSubtask = "job" in event ? event.job.subtaskId ?? null : null;
  for (const m of t.messages) {
    repo.insertMessage({ taskId, subtaskId: msgSubtask, kind: m.kind, fromRole: m.from, toRole: m.to, body: m.body });
    bus.append(taskId, "message", { kind: m.kind, from: m.from, to: m.to });
  }

  if (t.decision) {
    const open = repo.listDecisions({ taskId, status: "open" });
    if (open.length > 0) {
      bus.append(taskId, "warning", { message: "a decision is already open; new decision not raised", decisionId: open[0]!.id });
    } else {
      const d = t.decision;
      const resumeJob = d.resumeJob ? { ...d.resumeJob, ...(d.resumeJob.subtaskId ? { subtaskId: resolve(d.resumeJob.subtaskId) } : {}) } : null;
      const cur = repo.getTask(taskId);
      const reviewedSha = d.kind === "final_approval" ? cur?.verified_sha ?? null : null;
      // M4: the approval card carries the PR text the owner approves; releasing publishes exactly that.
      const card = d.kind === "final_approval"
        ? { ...d.card, prTitle: cur?.pr_title || task.title, prBody: cur?.pr_body ?? "" }
        : d.card;
      const row = repo.insertDecision({ taskId, subtaskId: resolve(d.subtaskId) ?? null, kind: d.kind, card, resumeJob, reviewedSha });
      bus.append(taskId, "decision_opened", { decisionId: row.id, kind: d.kind });
    }
  }

  memoryTriggers(ctx);

  const fx: SideEffects = {};
  if (t.ensureWorktree) fx.ensureWorktree = true;
  if (t.writeSpec) fx.writeSpec = true;
  if (t.stage === "planning" || t.stage === "final_review") fx.snapshot = t.stage;
  rolePayload(ctx, fx);
  if (t.commit && event.type === "job_finished") {
    const subtaskId = resolve(t.commit.subtaskId)!;
    fx.commit = {
      subtaskId, message: t.commit.message, jobId: event.job.id,
      followUpJobIds: inserted.filter((j) => j.subtask_id === subtaskId).map((j) => j.id),
    };
  }
  if (t.verify) fx.verify = t.verify.subtaskId ? { subtaskId: resolve(t.verify.subtaskId)! } : {};
  if (t.openPr) {
    // M4: the text shown on the approved final_approval card (closed as answered above, same transaction).
    const finals = repo.listDecisions({ taskId }).filter((d) => d.kind === "final_approval");
    const approved = finals[finals.length - 1];
    const card = (approved ? JSON.parse(approved.card_json) : {}) as { prTitle?: unknown; prBody?: unknown };
    fx.openPr = {
      prTitle: typeof card.prTitle === "string" && card.prTitle ? card.prTitle : task.title,
      prBody: typeof card.prBody === "string" ? card.prBody : "",
      jobId: null,
    };
  }
  if (Object.keys(fx).length === 0) return null;
  const jobId = "job" in event ? event.job.id : null;
  return repo.insertEffect({ taskId, jobId, payload: fx });
}

/**
 * Project memory milestones (§10.1), in the same transaction as the milestone itself: lock and
 * pr_opened enqueue a coordinator memory_update job; approval is a deterministic engine line.
 * (Cancellation is handled by Engine.cancelTask, which bypasses the machine.)
 */
function memoryTriggers(ctx: EffectsCtx & ApplyInput): void {
  const { repo, task, event } = ctx;
  const p = ctx.pipelineFor(task);
  if (event.type === "owner_locked") {
    const role = memoryRoleFor(p, "locked");
    if (role) enqueueMemoryJob(ctx, task, role, { trigger: "locked" });
  } else if (event.type === "owner_approved") {
    if (memoryRoleFor(p, "approved")) {
      const sha = repo.getTask(task.id)?.verified_sha;
      insertEngineEntry(ctx, task, "approved", [`Approved by owner (reviewed \`${sha ? sha.slice(0, 7) : "unknown"}\`); opening PR.`]);
    }
  } else if (event.type === "pr_opened") {
    const role = memoryRoleFor(p, "pr_opened");
    if (role) enqueueMemoryJob(ctx, task, role, { trigger: "pr_opened", prUrl: event.url });
  }
}

function jobIdOf(e: EngineEvent): { jobId?: string } {
  return "job" in e ? { jobId: e.job.id } : {};
}
function sameJob(j: JobSpec, e: EngineEvent): boolean {
  return "job" in e && e.job.role === j.role && e.job.mode === j.mode && (e.job.subtaskId ?? null) === (j.subtaskId ?? null);
}

/** Owner decision events close the open decision (escalation or final_approval). */
function closeDecision(ctx: EffectsCtx & ApplyInput): void {
  const { repo, bus, task, event } = ctx;
  const at = ctx.now().toISOString();
  const open = repo.listDecisions({ taskId: task.id, status: "open" });
  let target: string | undefined;
  let answer: unknown;
  if (event.type === "owner_answered") { target = event.decisionId; answer = { answer: event.answer }; }
  else if (event.type === "owner_approved") { target = open.find((d) => d.kind === "final_approval")?.id; answer = { approved: true }; }
  else if (event.type === "owner_sent_back") { target = open.find((d) => d.kind === "final_approval")?.id; answer = { approved: false, notes: event.notes }; }
  else return;
  if (!target) return;
  if (event.type === "owner_sent_back") {
    // A send-back invalidates this decision and any earlier approval: none can be reused (amendment 4).
    repo.updateDecision(target, { status: "invalidated", answer, answeredAt: at });
    for (const d of repo.listDecisions({ taskId: task.id, status: "answered" })) {
      if (d.kind === "final_approval") repo.updateDecision(d.id, { status: "invalidated" });
    }
    repo.updateTask(task.id, { verifiedSha: null });
  } else {
    repo.updateDecision(target, { status: "answered", answer, answeredAt: at });
  }
  const body = event.type === "owner_answered" ? event.answer : event.type === "owner_sent_back" ? `Sent back: ${event.notes}` : "Approved";
  repo.insertMessage({ taskId: task.id, kind: "owner_answer", fromRole: "owner", body });
  bus.append(task.id, "decision_answered", { decisionId: target, event: event.type });
}

/** R7: role documents from a completed job's data. po's spec is stored on the task now; files are side effects. */
function rolePayload(ctx: EffectsCtx & ApplyInput, fx: SideEffects): void {
  const { event, repo, task } = ctx;
  if (event.type !== "job_finished" || event.result.status !== "done") return;
  const { job } = event;
  const data = event.result.data as Record<string, unknown> | undefined;
  if (!data) return;
  const str = (k: string) => (typeof data[k] === "string" && (data[k] as string).length > 0 ? (data[k] as string) : undefined);
  const docs: NonNullable<SideEffects["docs"]> = [];
  if (job.role === "po" && job.mode === "refine") {
    const md = typeof data.specMarkdown === "string" ? data.specMarkdown : undefined;
    repo.updateTask(task.id, { specMd: md ?? task.spec_md, readyToLock: data.readyToLock === true ? 1 : 0 });
  } else if (job.role === "architect" && (job.mode === "work" || job.mode === "replan") && str("designMarkdown")) {
    docs.push({ kind: "design", markdown: str("designMarkdown")! });
  } else if (job.role === "uiux" && str("uiSpecMarkdown")) {
    docs.push({ kind: "ui", markdown: str("uiSpecMarkdown")! });
  } else if (job.role === "qa" && job.mode === "final" && str("reportMarkdown")) {
    docs.push({ kind: "qa", markdown: str("reportMarkdown")! });
  } else if (job.role === "release-manager") {
    // M4: written in final_review, before approval; the final_approval card carries exactly this text.
    const title = (str("prTitle") ?? task.title).replace(/[\r\n]+/g, " ").trim().slice(0, 200) || task.title;
    repo.updateTask(task.id, { prTitle: sanitizePrText(title), prBody: sanitizePrText(str("prBody") ?? "") });
  }
  if (docs.length) fx.docs = docs;
}
