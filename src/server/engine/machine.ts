/**
 * Pure task-level state machine. No I/O: given task state + event + pipeline, it
 * returns a Transition that the effects layer (Task 11) applies.
 *
 * Scope: task-level stages. The per-subtask loop inside `building` lives behind the
 * `enterBuilding` / `buildingTransition` seams below (Task 6).
 */
import type {
  AgentResult, DecisionCard, JobMode, JobSpec, Role, SubtaskSpec, SubtaskStage, TaskStage,
} from "../domain/types";
import type { PipelineDef, Step, TaskStageDef } from "../pipelines/schema";

export interface SubtaskState {
  id: string; key: string; stage: SubtaskStage; stepIndex: number; loopCount: number; spec: SubtaskSpec;
}
/**
 * Engine (T11) contract:
 * - `openDecision`/`openDecisionKind` mirror the task's open decision row. The engine stores the
 *   kind when it applies `Transition.decision`, and closes the decision when it dispatches
 *   owner_answered (escalation) or owner_approved / owner_sent_back (final_approval).
 * - `agentQuestionsThisStep` is persisted from `Transition.agentQuestionsThisStep` when set.
 */
export interface TaskState {
  stage: TaskStage; subtasks: SubtaskState[]; openDecision: boolean; agentQuestionsThisStep: number;
  openDecisionKind?: "escalation" | "final_approval";
}
export type JobRef = JobSpec & { id: string };

export type EngineEvent =
  | { type: "owner_message"; text: string }
  | { type: "owner_locked" }
  | { type: "job_finished"; job: JobRef; result: AgentResult }
  | { type: "job_unparseable"; job: JobRef; attempt: number }
  | { type: "verification"; subtaskId?: string; passed: boolean; output: string }
  /** `resumeJob` is the `decision.resumeJob` stored when the escalation was raised; the engine passes it back. */
  | { type: "owner_answered"; decisionId: string; answer: string; resumeJob?: JobSpec }
  | { type: "owner_approved" }
  | { type: "owner_sent_back"; notes: string }
  | { type: "pr_opened"; url: string };

export interface TransitionMessage { kind: string; from: string; to: string; body: string }
export interface Transition {
  stage?: TaskStage;
  subtaskPatches: { id: string; patch: Partial<SubtaskState> }[];
  newSubtasks?: SubtaskSpec[];
  jobs: JobSpec[];
  verify?: { subtaskId?: string };
  commit?: { subtaskId: string; message: string };
  decision?: {
    kind: "escalation" | "final_approval";
    subtaskId?: string;
    card: DecisionCard | { summaryMarkdown: string };
    /** The job to re-issue (with input.ownerAnswer) once the owner answers an escalation. */
    resumeJob?: JobSpec;
  };
  messages: TransitionMessage[];
  /** New value for TaskState.agentQuestionsThisStep, when it changes. */
  agentQuestionsThisStep?: number;
  ensureWorktree?: true;
  writeSpec?: true;
  openPr?: true;
  error?: string;
}

// ---------------------------------------------------------------- helpers

const none = (): Transition => ({ subtaskPatches: [], jobs: [], messages: [] });
const fail = (error: string): Transition => ({ ...none(), error });
const merge = (a: Transition, b: Partial<Transition>): Transition => ({
  ...a, ...b,
  subtaskPatches: [...a.subtaskPatches, ...(b.subtaskPatches ?? [])],
  jobs: [...a.jobs, ...(b.jobs ?? [])],
  messages: [...a.messages, ...(b.messages ?? [])],
});

/** Strip the job id and drop an undefined subtaskId. */
function spec(job: JobSpec): JobSpec {
  const s: JobSpec = { role: job.role, mode: job.mode, input: job.input };
  if (job.subtaskId !== undefined) s.subtaskId = job.subtaskId;
  return s;
}
function mkJob(role: Role, mode: JobMode, input: Record<string, unknown> = {}, subtaskId?: string): JobSpec {
  const j: JobSpec = { role, mode, input };
  if (subtaskId !== undefined) j.subtaskId = subtaskId;
  return j;
}

function stageDef(p: PipelineDef, stage: TaskStage): TaskStageDef | undefined {
  return p.task.find((s) => s.stage === stage);
}
/** Task-level steps of a stage; a stage with a bare `role` is a single step. */
function stageSteps(def: TaskStageDef): Step[] {
  if (def.steps) return def.steps;
  return def.role ? [{ role: def.role, ...(def.mode ? { mode: def.mode } : {}) }] : [];
}
const stepMode = (s: Step): JobMode => s.mode ?? "work";

function stepApplies(s: Step, subtasks: SubtaskSpec[]): boolean {
  if (!s.when) return true;
  const [kind, tag] = s.when.split(":") as ["anySubtaskTag" | "tag", "ui" | "security"];
  // `tag:` conditions are per-subtask (Task 6); at task level only anySubtaskTag applies.
  return kind === "anySubtaskTag" && subtasks.some((st) => st.tags.includes(tag));
}
function nextStepIndex(steps: Step[], from: number, subtasks: SubtaskSpec[]): number {
  for (let i = from; i < steps.length; i++) if (stepApplies(steps[i]!, subtasks)) return i;
  return -1;
}
function stepJob(s: Step, input: Record<string, unknown> = {}, mode?: JobMode): JobSpec {
  return mkJob(s.role as Role, mode ?? stepMode(s), input);
}

/**
 * Extract the architect's subtasks, or a rejection reason. Minimal shape check only;
 * Task 6 adds full DAG validation (validateSubtasks) here.
 */
function architectSubtasks(result: AgentResult): { ok: true; subtasks: SubtaskSpec[] } | { ok: false; reason: string } {
  const d = result.data as { subtasks?: unknown } | undefined;
  if (d?.subtasks === undefined) return { ok: false, reason: "architect output has no data.subtasks" };
  if (!Array.isArray(d.subtasks)) return { ok: false, reason: "architect data.subtasks is not an array" };
  if (d.subtasks.length === 0) return { ok: false, reason: "architect produced no subtasks" };
  return { ok: true, subtasks: d.subtasks as SubtaskSpec[] };
}

/**
 * Re-issue the architect job with `input.rejection`. Task 6 extends this with the
 * second-failure escalation.
 */
export function rejectArchitect(_state: TaskState, job: JobSpec, reason: string): Transition {
  return merge(none(), { jobs: [{ ...spec(job), input: { ...job.input, rejection: reason } }] });
}

// ---------------------------------------------------------------- stage entry

/**
 * Enter `stage`. `firstJobInput`/`firstJobMode` override the first step job
 * (e.g. architect/replan with notes when sent back to planning).
 */
export function enterStage(
  state: TaskState, stage: TaskStage, p: PipelineDef,
  opts: { firstJobInput?: Record<string, unknown>; firstJobMode?: JobMode; newSubtasks?: SubtaskSpec[] } = {},
): Transition {
  const t = merge(none(), { stage });
  if (stage === "pr_opened") return t;
  const def = stageDef(p, stage);
  if (!def) return fail(`pipeline ${p.id} has no stage ${stage}`);
  if (def.subtasks) return merge(t, enterBuilding(state, opts.newSubtasks ?? [], p));
  if (def.gate === "owner_approval") {
    const role = def.summaryRole ?? p.escalation.role;
    return merge(t, { jobs: [mkJob(role, "release_summary")] });
  }
  const steps = stageSteps(def);
  const known = [...state.subtasks.map((s) => s.spec), ...(opts.newSubtasks ?? [])];
  const i = nextStepIndex(steps, 0, known);
  if (i < 0) return merge(t, completeStepsOf(state, def, p, known));
  return merge(t, { jobs: [stepJob(steps[i]!, opts.firstJobInput ?? {}, opts.firstJobMode)] });
}

/** All steps of a stage are done: verify, or move on to `next`. */
function completeStepsOf(state: TaskState, def: TaskStageDef, p: PipelineDef, newSubtasks: SubtaskSpec[]): Transition {
  if (def.verify) return merge(none(), { verify: {} });
  if (def.openPr) return merge(none(), { openPr: true });
  if (def.gate) return none(); // wait for the owner gate
  if (!def.next) return fail(`stage ${def.stage} has no next stage`);
  return enterStage(state, def.next, p, { newSubtasks });
}

// ---------------------------------------------------------------- building seams (Task 6)

/**
 * SEAM (Task 6): entering `building`. Should validate the subtask graph and emit the
 * first ready subtask's first job. Currently emits nothing.
 */
// NOTE (Task 6): when uiux ran after the architect, `newSubtasks` is [] here — read the
// architect's subtasks from `state.subtasks` (persisted from the earlier newSubtasks).
export function enterBuilding(_state: TaskState, _newSubtasks: SubtaskSpec[], _p: PipelineDef): Partial<Transition> {
  return {};
}

/**
 * SEAM (Task 6): `done` / `changes_requested` results and subtask `verification`
 * events while in `building`. Questions, blocked results, unparseable output and
 * escalations are handled generically before this is called. Currently a no-op.
 */
export function buildingTransition(_state: TaskState, _event: EngineEvent, _p: PipelineDef): Transition {
  return none();
}

// ---------------------------------------------------------------- escalation

function escalate(
  blocked: JobSpec, reason: string, p: PipelineDef, extra: Record<string, unknown> = {},
): Transition {
  const coordinator = p.escalation.role;
  if (blocked.role === coordinator && (blocked.mode === "summarize_blocker" || blocked.mode === "release_summary")) {
    // The coordinator itself failed: raise the decision directly rather than loop.
    const resumeJob = blocked.mode === "summarize_blocker" ? (blocked.input.blockedJob as JobSpec | undefined) : blocked;
    const card: DecisionCard = {
      title: "Coordinator could not summarize the blocker",
      context: reason, options: [], recommendation: "",
    };
    return merge(none(), { decision: decisionOf("escalation", card, resumeJob ?? spec(blocked)) });
  }
  return merge(none(), {
    jobs: [mkJob(coordinator, "summarize_blocker", { blockedJob: spec(blocked), reason, fromRole: blocked.role, ...extra },
      blocked.subtaskId)],
  });
}

function decisionOf(kind: "escalation", card: DecisionCard, resumeJob: JobSpec): NonNullable<Transition["decision"]> {
  const d: NonNullable<Transition["decision"]> = { kind, card, resumeJob };
  if (resumeJob.subtaskId !== undefined) d.subtaskId = resumeJob.subtaskId;
  return d;
}

// ---------------------------------------------------------------- job results

function onJobFinished(state: TaskState, ev: Extract<EngineEvent, { type: "job_finished" }>, p: PipelineDef): Transition {
  const { job, result } = ev;
  const coordinator = p.escalation.role;

  // Coordinator outputs become decisions.
  if (job.role === coordinator && job.mode === "summarize_blocker" && result.status === "done") {
    const card = (result.data as { card?: DecisionCard } | undefined)?.card;
    const resumeJob = job.input.blockedJob as JobSpec | undefined;
    if (!card || !resumeJob) return escalate(job, "coordinator returned no decision card", p);
    return merge(none(), { decision: decisionOf("escalation", card, resumeJob) });
  }
  if (job.role === coordinator && job.mode === "release_summary" && result.status === "done") {
    if (stageDef(p, state.stage)?.gate !== "owner_approval") {
      return fail(`release_summary result not accepted in stage ${state.stage}`);
    }
    const md = (result.data as { summaryMarkdown?: unknown } | undefined)?.summaryMarkdown;
    return merge(none(), {
      decision: { kind: "final_approval", card: { summaryMarkdown: typeof md === "string" ? md : result.summary } },
    });
  }

  if (result.status === "question") {
    const q = result.question;
    if (!q) return escalate(job, result.summary, p);
    const extra = { question: q };
    // R6: in the owner-lock (refining) stage a question to the owner is chat; the reply
    // arrives as owner_message → po/refine.
    if (q.to === "owner" && stageDef(p, state.stage)?.gate === "owner_lock") {
      return merge(none(), { messages: [{ kind: "question", from: job.role, to: "owner", body: q.text }] });
    }
    if (q.to === "owner" || state.agentQuestionsThisStep >= p.escalation.maxAgentQuestionsPerStep) {
      return escalate(job, q.text, p, extra);
    }
    const input: Record<string, unknown> = { question: q.text, fromRole: job.role, askingJob: spec(job) };
    if (q.options) input.options = q.options;
    return merge(none(), {
      agentQuestionsThisStep: state.agentQuestionsThisStep + 1,
      jobs: [mkJob(q.to, "answer", input, job.subtaskId)],
      messages: [{ kind: "question", from: job.role, to: q.to, body: q.text }],
    });
  }
  if (result.status === "blocked") return escalate(job, result.summary, p);

  // An answer to an agent question: re-issue the asking job with the answer.
  if (job.mode === "answer") {
    const asking = job.input.askingJob as JobSpec | undefined;
    if (!asking) return fail("answer job has no askingJob");
    return merge(none(), {
      jobs: [{ ...spec(asking), input: { ...asking.input, answer: result.summary } }],
      messages: [{ kind: "answer", from: job.role, to: asking.role, body: result.summary }],
    });
  }

  if (state.stage === "building") return buildingTransition(state, ev, p);

  const def = stageDef(p, state.stage);
  if (!def) return fail(`no pipeline stage for ${state.stage}`);

  if (result.status === "changes_requested") {
    if (def.verify) {
      // Final review found problems: back to planning for a replan.
      return replan(state, p, { findings: result.findings });
    }
    return escalate(job, `unexpected changes_requested from ${job.role}: ${result.summary}`, p);
  }

  // status === 'done' on a task-level step.
  const steps = stageSteps(def);
  const idx = steps.findIndex((s) => s.role === job.role && stepMode(s) === modeForMatch(job, s));
  if (idx < 0) return fail(`job ${job.role}/${job.mode} is not a step of stage ${state.stage}`);

  const reset: Partial<Transition> = state.agentQuestionsThisStep > 0 ? { agentQuestionsThisStep: 0 } : {};
  let produced: SubtaskSpec[] | undefined;
  if (def.produces === "subtasks" && idx === 0) {
    const out = architectSubtasks(result);
    if (!out.ok) return rejectArchitect(state, job, out.reason);
    produced = out.subtasks;
  }
  const known = produced ?? state.subtasks.map((s) => s.spec);
  const base = merge(none(), { ...reset, ...(produced ? { newSubtasks: produced } : {}) });

  if (def.gate === "owner_lock") return base; // refining: wait for owner_locked

  const ni = nextStepIndex(steps, idx + 1, known);
  if (ni >= 0) return merge(base, { jobs: [stepJob(steps[ni]!)] });
  return merge(base, completeStepsOf(state, def, p, produced ?? []));
}

/** Replan / rework runs use a different mode than the step's default; match on role then. */
function modeForMatch(job: JobSpec, s: Step): JobMode {
  return job.mode === "replan" ? stepMode(s) : job.mode;
}

function replan(state: TaskState, p: PipelineDef, input: Record<string, unknown>): Transition {
  const target = p.task.find((s) => s.stage === "awaiting_approval")?.sendBackTo ?? "planning";
  return enterStage(state, target, p, { firstJobInput: input, firstJobMode: "replan" });
}

// ---------------------------------------------------------------- entry point

export function transition(state: TaskState, event: EngineEvent, p: PipelineDef): Transition {
  const t = transitionInner(state, event, p);
  // Entering a new stage starts a new step: reset the agent-question counter.
  if (t.stage !== undefined && !t.error && state.agentQuestionsThisStep > 0 && t.agentQuestionsThisStep === undefined) {
    return { ...t, agentQuestionsThisStep: 0 };
  }
  return t;
}

function transitionInner(state: TaskState, event: EngineEvent, p: PipelineDef): Transition {
  if (state.stage === "pr_opened" || state.stage === "cancelled") {
    return fail(`task is ${state.stage}; ${event.type} ignored`);
  }
  const decisionEvent = event.type === "owner_answered" || event.type === "owner_approved" || event.type === "owner_sent_back";
  const finalApprovalOpen = state.openDecision && state.openDecisionKind === "final_approval";
  if (state.openDecision && !decisionEvent) {
    return fail(`a decision is open; ${event.type} ignored`);
  }

  switch (event.type) {
    case "owner_message":
      if (state.stage !== "refining") return fail(`owner_message is only accepted in refining (stage ${state.stage})`);
      return merge(none(), { jobs: [mkJob(refiningRole(p), "refine", { ownerMessage: event.text })] });

    case "owner_locked": {
      const def = stageDef(p, state.stage);
      if (def?.gate !== "owner_lock" || !def.next) return fail(`owner_locked not valid in stage ${state.stage}`);
      return merge(enterStage(state, def.next, p), { writeSpec: true, ensureWorktree: true });
    }

    case "job_finished":
      return onJobFinished(state, event, p);

    case "job_unparseable":
      if (event.attempt < 2) return merge(none(), { jobs: [spec(event.job)] });
      return escalate(event.job, `agent output could not be parsed after ${event.attempt} attempts`, p);

    case "verification": {
      if (state.stage === "building") return buildingTransition(state, event, p);
      const def = stageDef(p, state.stage);
      if (!def?.verify || event.subtaskId !== undefined) return fail(`verification not expected in stage ${state.stage}`);
      if (!event.passed) return replan(state, p, { verificationOutput: event.output });
      if (!def.next) return fail(`stage ${state.stage} has no next stage`);
      return enterStage(state, def.next, p);
    }

    case "owner_answered": {
      if (!state.openDecision || state.openDecisionKind !== "escalation") {
        return fail("owner_answered but no escalation decision is open");
      }
      if (!event.resumeJob) return fail(`decision ${event.decisionId} has no job to resume`);
      const j = event.resumeJob;
      return merge(none(), { jobs: [{ ...spec(j), input: { ...j.input, ownerAnswer: event.answer } }] });
    }

    case "owner_approved": {
      if (!finalApprovalOpen) return fail("owner_approved but no final_approval decision is open");
      const def = stageDef(p, state.stage);
      if (def?.gate !== "owner_approval" || !def.next) return fail(`owner_approved not valid in stage ${state.stage}`);
      return enterStage(state, def.next, p);
    }

    case "owner_sent_back": {
      if (!finalApprovalOpen) return fail("owner_sent_back but no final_approval decision is open");
      const def = stageDef(p, state.stage);
      if (def?.gate !== "owner_approval" || !def.sendBackTo) return fail(`owner_sent_back not valid in stage ${state.stage}`);
      return enterStage(state, def.sendBackTo, p, { firstJobInput: { notes: event.notes }, firstJobMode: "replan" });
    }

    case "pr_opened": {
      const def = stageDef(p, state.stage);
      if (!def?.openPr || !def.next) return fail(`pr_opened not valid in stage ${state.stage}`);
      return merge(none(), { stage: def.next });
    }
  }
}

function refiningRole(p: PipelineDef): Role {
  const def = stageDef(p, "refining");
  return (def && stageSteps(def)[0]?.role as Role) ?? "po";
}
