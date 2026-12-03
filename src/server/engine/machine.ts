/**
 * Pure task-level state machine. No I/O: given task state + event + pipeline, it
 * returns a Transition that the effects layer (Task 11) applies.
 *
 * Scope: task-level stages, plus the per-subtask review loop inside `building`
 * (`enterBuilding` / `buildingTransition`; graph helpers in ./subtasks).
 */
import type {
  AgentResult, DecisionCard, JobMode, JobSpec, Role, SubtaskSpec, SubtaskStage, TaskStage,
} from "../domain/types";
import type { PipelineDef, Step, TaskStageDef } from "../pipelines/schema";
import { applicableSteps, newSubtaskRef, nextReadySubtask, validateSubtasks } from "./subtasks";
import { COMMAND_DENIAL_NOTE } from "../agents/prompt";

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

/**
 * Shell commands a run tried that the permission layer denied (`denied`, verbatim), and the exact project
 * commands the role's allowlist permits (`allowed`, loader.projectCommands). Set by the engine on
 * job_finished / job_unparseable only when `denied` is non-empty.
 */
export interface CommandDenials { denied: string[]; allowed: string[] }

export type EngineEvent =
  | { type: "owner_message"; text: string }
  | { type: "owner_locked" }
  | { type: "job_finished"; job: JobRef; result: AgentResult; commandDenials?: CommandDenials }
  | { type: "job_unparseable"; job: JobRef; attempt: number; commandDenials?: CommandDenials }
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
  /** A subtask step was re-run (or, at the loop cap, escalated) because its shell commands were denied. */
  /** `loopCount`: the subtask's loop count, or for a task-level step its consecutive denial re-runs. */
  commandDenied?: CommandDenials & { subtaskId?: string; role: Role; loopCount: number; maxLoops: number; escalated: boolean };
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
 * Extract the architect's subtasks, or a rejection reason: a shape check, then full
 * DAG validation (empty list, duplicate keys, unknown dependencies, cycles).
 */
function architectSubtasks(
  result: AgentResult, existingKeys: string[],
): { ok: true; subtasks: SubtaskSpec[] } | { ok: false; reason: string } {
  const d = result.data as { subtasks?: unknown } | undefined;
  if (d?.subtasks === undefined) return { ok: false, reason: "architect output has no data.subtasks" };
  if (!Array.isArray(d.subtasks)) return { ok: false, reason: "architect data.subtasks is not an array" };
  const subtasks = d.subtasks as SubtaskSpec[];
  const v = validateSubtasks(subtasks, existingKeys);
  return v.ok ? { ok: true, subtasks } : v;
}

/**
 * Re-issue the architect job with `input.rejection`. If the job already carried a
 * rejection (its previous output was rejected too), escalate instead of re-asking.
 */
export function rejectArchitect(_state: TaskState, job: JobSpec, reason: string, p: PipelineDef): Transition {
  const reissue: JobSpec = { ...spec(job), input: { ...job.input, rejection: reason } };
  if (job.input.rejection !== undefined) {
    return escalate(reissue, `architect output rejected twice: ${reason}`, p);
  }
  return merge(none(), { jobs: [reissue] });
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
  if (def.subtasks) {
    if (!opts.newSubtasks?.length && state.subtasks.length > 0) {
      // Defensive (uiux -> building): re-check the persisted graph; escalate, staying in this stage.
      const v = validateSubtasks(state.subtasks.map((s) => s.spec));
      if (!v.ok) return invalidPersistedGraph(v.reason, p);
    }
    const b = enterBuilding(state, opts.newSubtasks ?? [], p);
    return b.error ? fail(b.error) : merge(t, b);
  }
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

// ---------------------------------------------------------------- building (per-subtask loop)

/**
 * Entering `building`: start the first ready subtask's first step.
 *
 * With `newSubtasks` (architect output in this same Transition, not yet persisted) the
 * subtasks are addressed by `newSubtaskRef(key)` in `subtaskPatches[].id` and
 * `jobs[].subtaskId`; the engine (T11) swaps in the real ids after inserting them.
 * New subtasks are appended to the persisted `state.subtasks` (replan appends; with no
 * `newSubtasks`, e.g. uiux ran after the architect, only the persisted ones are used).
 * New subtasks were validated against the existing keys when the architect's output was accepted.
 */
export function enterBuilding(state: TaskState, newSubtasks: SubtaskSpec[], p: PipelineDef): Partial<Transition> {
  // A replan APPENDS (R9): existing subtasks keep their stage; the next ready one is
  // chosen over existing + new, in that order.
  const subtasks: SubtaskState[] = [
    ...state.subtasks,
    ...newSubtasks.map((s): SubtaskState => (
      { id: newSubtaskRef(s.key), key: s.key, stage: "pending", stepIndex: 0, loopCount: 0, spec: s })),
  ];
  if (subtasks.length === 0) return { error: "building has no subtasks" };
  return startNextSubtask({ ...state, subtasks }, p);
}

/** The persisted subtask graph is invalid: escalate with an architect replan as the job to resume. */
function invalidPersistedGraph(reason: string, p: PipelineDef): Transition {
  const planning = p.task.find((s) => s.produces === "subtasks");
  const role = (planning && stageSteps(planning)[0]?.role as Role) ?? "architect";
  return escalate(mkJob(role, "replan", { rejection: reason }), `persisted subtask graph is invalid: ${reason}`, p);
}

/** Start the next ready subtask; when every subtask is done, move on to the next stage. */
function startNextSubtask(state: TaskState, p: PipelineDef): Transition {
  const ready = nextReadySubtask(state.subtasks);
  if (ready) {
    const first = applicableSteps(ready.spec, p)[0]!;
    return merge(none(), {
      subtaskPatches: [{ id: ready.id, patch: { stage: "in_progress", stepIndex: 0 } }],
      jobs: [mkJob(first.role as Role, stepMode(first), {}, ready.id)],
    });
  }
  if (state.subtasks.every((s) => s.stage === "done")) {
    const next = stageDef(p, "building")?.next;
    if (!next) return fail("stage building has no next stage");
    return enterStage({ ...state, stage: "building" }, next, p);
  }
  return none(); // the rest waits on an in-progress or escalated subtask
}

type SubtaskStep = { sub: SubtaskState; steps: Step[]; step: Step };

/** The in-progress subtask `subtaskId` and its current step, or why the event is stale. */
function currentSubtaskStep(state: TaskState, subtaskId: string | undefined, p: PipelineDef): SubtaskStep | { error: string } {
  if (subtaskId === undefined) return { error: "building event has no subtaskId" };
  const sub = state.subtasks.find((s) => s.id === subtaskId);
  if (!sub) return { error: `unknown subtask ${subtaskId}` };
  if (sub.stage !== "in_progress") return { error: `subtask ${sub.key} is ${sub.stage}; stale event ignored` };
  const steps = applicableSteps(sub.spec, p);
  const step = steps[sub.stepIndex];
  if (!step) return { error: `subtask ${sub.key} has no step ${sub.stepIndex}` };
  return { sub, steps, step };
}

/** A subtask step job must be the subtask's current step (role and mode). */
function checkSubtaskJob(state: TaskState, job: JobSpec, p: PipelineDef): SubtaskStep | { error: string } {
  const cur = currentSubtaskStep(state, job.subtaskId, p);
  if ("error" in cur) return cur;
  if (job.role !== cur.step.role || job.mode !== stepMode(cur.step)) {
    return { error: `job ${job.role}/${job.mode} is not the current step of subtask ${cur.sub.key}; stale event ignored` };
  }
  return cur;
}

/** Jobs exempt from the subtask step check: coordinator escalation jobs and answer jobs. */
function isSubtaskStepJob(job: JobSpec, p: PipelineDef): boolean {
  if (job.mode === "answer") return false;
  return !(job.role === p.escalation.role && (job.mode === "summarize_blocker" || job.mode === "release_summary"));
}

const resetQuestions = (state: TaskState): Partial<Transition> =>
  state.agentQuestionsThisStep > 0 ? { agentQuestionsThisStep: 0 } : {};

/** The implementation (dev) step a rework loop returns to. */
function devStepIndex(steps: Step[]): number {
  const i = steps.findIndex((s) => s.role.startsWith("dev-"));
  return i < 0 ? 0 : i;
}

/** Back to the dev step with `input` (findings / verificationOutput), or escalate at the loop cap. */
function rework(
  state: TaskState, cur: SubtaskStep, input: Record<string, unknown>, fromRole: string, why: string, p: PipelineDef,
): Transition {
  const { sub, steps } = cur;
  const loopCount = sub.loopCount + 1;
  const di = devStepIndex(steps);
  // S1: the dev job names the role whose findings / failed verification it addresses.
  const devJob = mkJob(steps[di]!.role as Role, stepMode(steps[di]!), { ...input, from: fromRole }, sub.id);
  if (loopCount >= p.subtask.maxLoops) {
    const reason = `review loop cap (${p.subtask.maxLoops}) reached for subtask ${sub.key}: ${why}`;
    return merge(escalate(devJob, reason, p, { fromRole, loopCount }), {
      ...resetQuestions(state),
      subtaskPatches: [{ id: sub.id, patch: { stage: "escalated", loopCount } }],
    });
  }
  return merge(none(), {
    ...resetQuestions(state),
    subtaskPatches: [{ id: sub.id, patch: { stepIndex: di, loopCount } }],
    jobs: [devJob],
  });
}

/**
 * A step ended blocked / unparseable after shell commands were denied. Atrium cannot widen the allowlist,
 * so asking the coordinator (whose options would include "allow the command") only loops. Instead re-run
 * the same step with the denied and allowed commands as remediation input (`input.commandDenials`).
 * Budget, then one engine-written configuration-problem decision (no coordinator run):
 * - subtask steps (building): each re-run counts toward the subtask's `loopCount` (shared with review
 *   rework); the decision is raised when it reaches `maxLoops`;
 * - task-level steps: `input.commandDenials.retries` counts consecutive denial re-runs of that step (the
 *   job row persists it, so it survives a restart); up to `maxLoops` re-runs, the next denial decides.
 * Either way the resumed job carries no remediation input, so an owner answer starts a fresh budget.
 * Returns null when the job is not a pipeline step (answer / coordinator jobs keep their normal handling).
 */
function commandDeniedRetry(state: TaskState, job: JobSpec, d: CommandDenials | undefined, p: PipelineDef): Transition | null {
  if (!d?.denied.length || !isSubtaskStepJob(job, p)) return null;
  const { commandDenials: previous, ...base } = job.input;
  const remediation = (extra: Record<string, unknown> = {}): JobSpec =>
    ({ ...spec(job), input: { ...base, commandDenials: { denied: d.denied, allowed: d.allowed, note: COMMAND_DENIAL_NOTE, ...extra } } });
  const resumeJob: JobSpec = { ...spec(job), input: base };
  const maxLoops = p.subtask.maxLoops;

  if (job.subtaskId !== undefined) {
    if (state.stage !== "building") return null;
    const cur = checkSubtaskJob(state, job, p);
    if ("error" in cur) return fail(cur.error);
    const { sub } = cur;
    const loopCount = sub.loopCount + 1;
    const info = { denied: d.denied, allowed: d.allowed, subtaskId: sub.id, role: job.role, loopCount, maxLoops };
    if (loopCount >= maxLoops) {
      return merge(none(), {
        ...resetQuestions(state),
        subtaskPatches: [{ id: sub.id, patch: { stage: "escalated", loopCount } }],
        decision: decisionOf("escalation", commandConfigCard(`subtask ${sub.key}`, job.role, d, loopCount), resumeJob),
        commandDenied: { ...info, escalated: true },
      });
    }
    return merge(none(), {
      ...resetQuestions(state),
      subtaskPatches: [{ id: sub.id, patch: { loopCount } }],
      jobs: [remediation()],
      commandDenied: { ...info, escalated: false },
    });
  }

  const prev = (previous as { retries?: unknown } | undefined)?.retries;
  const retries = (typeof prev === "number" && Number.isInteger(prev) && prev > 0 ? prev : 0) + 1;
  const info = { denied: d.denied, allowed: d.allowed, role: job.role, loopCount: retries, maxLoops };
  if (retries > maxLoops) {
    return merge(none(), {
      ...resetQuestions(state),
      decision: decisionOf("escalation", commandConfigCard(`the ${state.stage} stage`, job.role, d, retries), resumeJob),
      commandDenied: { ...info, escalated: true },
    });
  }
  return merge(none(), { ...resetQuestions(state), jobs: [remediation({ retries })], commandDenied: { ...info, escalated: false } });
}

/**
 * Denials for a job_unparseable event: the run's own, or, when this run was itself a denial re-run (its
 * input carries `commandDenials`), the previous run's, so the unreadable retry stays on the denial path
 * and its budget instead of going straight to the coordinator.
 */
function unparseableDenials(ev: Extract<EngineEvent, { type: "job_unparseable" }>): CommandDenials | undefined {
  if (ev.commandDenials?.denied.length) return ev.commandDenials;
  const prev = ev.job.input.commandDenials as { denied?: unknown; allowed?: unknown } | undefined;
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const denied = strs(prev?.denied);
  return denied.length ? { denied, allowed: strs(prev?.allowed) } : undefined;
}

const list = (xs: string[]) => (xs.length ? xs.map((x) => `\`${x}\``).join(", ") : "none");

/** The loop-cap card for repeated command denials: a project configuration problem, never a permission grant. */
function commandConfigCard(where: string, role: Role, d: CommandDenials, attempts: number): DecisionCard {
  return {
    title: `Fix the project's registered commands for ${where}?`,
    context: `This is a configuration problem, not a code problem. ${role} in ${where} was stopped ${attempts} times `
      + `because it ran shell commands outside its allowlist. Denied: ${list(d.denied)}. Allowed (the project's registered `
      + `test / lint / setup commands): ${list(d.allowed)}. Atrium cannot grant extra commands to a run; the allowlist `
      + "comes only from the project's registered commands.",
    options: [
      { label: "Fix the project commands, then retry",
        tradeoffs: "Change the registered test / lint / setup commands (`npm run atrium -- project ...` or project settings) "
          + "so they match how this repository runs its checks, then answer to re-run the step with a fresh loop budget." },
      { label: "Retry with guidance",
        tradeoffs: "Re-runs the step unchanged with your answer as guidance (for example, which allowed command to use). "
          + "Fails again if the agent still needs a command that is not registered." },
    ],
    recommendation: "Fix the project commands, then retry: the denials repeat until the registered commands match the repository.",
  };
}

/** Subtask finished its last step: mark done and start the next ready one. */
function completeSubtask(state: TaskState, sub: SubtaskState, p: PipelineDef): Transition {
  const subtasks = state.subtasks.map((s) => (s.id === sub.id ? { ...s, stage: "done" as const } : s));
  return merge(merge(none(), { subtaskPatches: [{ id: sub.id, patch: { stage: "done" } }] }),
    startNextSubtask({ ...state, subtasks }, p));
}

/**
 * `done` / `changes_requested` results and subtask `verification` events while in
 * `building`. Questions, blocked results, unparseable output and escalations are
 * handled generically before this is called (after the same stale-event check).
 */
export function buildingTransition(state: TaskState, event: EngineEvent, p: PipelineDef): Transition {
  if (event.type === "verification") {
    const cur = currentSubtaskStep(state, event.subtaskId, p);
    if ("error" in cur) return fail(cur.error);
    if (!cur.step.verify) return fail(`verification not expected at step ${cur.step.role} of subtask ${cur.sub.key}`);
    if (!event.passed) {
      return rework(state, cur, { verificationOutput: event.output }, cur.step.role, "verification failed", p);
    }
    return merge(merge(none(), resetQuestions(state)), completeSubtask(state, cur.sub, p));
  }
  if (event.type !== "job_finished") return fail(`${event.type} not handled in building`);

  const { job, result } = event;
  const cur = checkSubtaskJob(state, job, p);
  if ("error" in cur) return fail(cur.error);
  const { sub, steps, step } = cur;

  if (result.status === "changes_requested") {
    if (sub.stepIndex === devStepIndex(steps)) {
      return escalate(job, `unexpected changes_requested from ${job.role}: ${result.summary}`, p);
    }
    return rework(state, cur, { findings: result.findings }, job.role, result.summary, p);
  }

  // status === 'done': the step is complete.
  let t = merge(none(), resetQuestions(state));
  if (step.commit) {
    const message = sub.loopCount > 0
      ? `${sub.key}: ${sub.spec.title} (rework ${sub.loopCount})`
      : `${sub.key}: ${sub.spec.title}`;
    t = merge(t, { commit: { subtaskId: sub.id, message } });
  }
  if (step.verify) return merge(t, { verify: { subtaskId: sub.id } });
  const ni = sub.stepIndex + 1;
  if (ni < steps.length) {
    const next = steps[ni]!;
    return merge(t, {
      subtaskPatches: [{ id: sub.id, patch: { stepIndex: ni } }],
      jobs: [mkJob(next.role as Role, stepMode(next), recheckInput(job, next), sub.id)],
    });
  }
  return merge(t, completeSubtask(state, sub, p));
}

type Recheck = { from: string; findings: unknown[] };
/**
 * S1: after rework, the reviewer that raised the findings gets them back as `previousFindings`.
 * Steps in between pass them along as `recheck` (reviewers that pass do not consume them).
 */
function recheckInput(job: JobSpec, next: Step): Record<string, unknown> {
  const i = job.input;
  let carry: Recheck | undefined;
  if (typeof i.from === "string" && Array.isArray(i.findings) && i.findings.length) carry = { from: i.from, findings: i.findings };
  else if (i.recheck && typeof i.recheck === "object") carry = i.recheck as Recheck;
  if (!carry) return {};
  return next.role === carry.from ? { previousFindings: carry.findings } : { recheck: carry };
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

  // Stale-event safety: a subtask step job must be its subtask's current step, whatever its status.
  if (state.stage === "building" && isSubtaskStepJob(job, p)) {
    const cur = checkSubtaskJob(state, job, p);
    if ("error" in cur) return fail(cur.error);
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
  if (result.status === "blocked") return commandDeniedRetry(state, job, ev.commandDenials, p) ?? escalate(job, result.summary, p);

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
    const out = architectSubtasks(result, state.subtasks.map((s) => s.key));
    if (!out.ok) return rejectArchitect(state, job, out.reason, p);
    produced = out.subtasks;
  }
  const known = produced ?? state.subtasks.map((s) => s.spec);
  const base = merge(none(), { ...reset, ...(produced ? { newSubtasks: produced } : {}) });

  if (def.gate === "owner_lock") {
    // Refining: po's summary is its chat reply (answer + open questions); then wait for owner_locked.
    if (job.role === "po" && job.mode === "refine" && result.summary.trim() !== "") {
      return merge(base, { messages: [{ kind: "reply", from: "po", to: "owner", body: result.summary }] });
    }
    return base;
  }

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
      // I1: no agent ever runs in the owner's checkout. The task worktree is created (idempotently)
      // with the first refinement message, before the po job can start (the outbox row runs first).
      return merge(none(), { jobs: [mkJob(refiningRole(p), "refine", { ownerMessage: event.text })], ensureWorktree: true });

    case "owner_locked": {
      const def = stageDef(p, state.stage);
      if (def?.gate !== "owner_lock" || !def.next) return fail(`owner_locked not valid in stage ${state.stage}`);
      return merge(enterStage(state, def.next, p), { writeSpec: true, ensureWorktree: true });
    }

    case "job_finished":
      return onJobFinished(state, event, p);

    case "job_unparseable":
      if (state.stage === "building" && isSubtaskStepJob(event.job, p)) {
        const cur = checkSubtaskJob(state, event.job, p);
        if ("error" in cur) return fail(cur.error);
      }
      {
        const denied = commandDeniedRetry(state, event.job, unparseableDenials(event), p);
        if (denied) return denied;
      }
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
      const resume = merge(none(), { jobs: [{ ...spec(j), input: { ...j.input, ownerAnswer: event.answer } }] });
      // A loop-capped subtask resumes at the resumed job's step with a fresh loop budget.
      const sub = state.stage === "building" && j.subtaskId !== undefined
        ? state.subtasks.find((s) => s.id === j.subtaskId) : undefined;
      if (sub?.stage === "escalated") {
        const i = applicableSteps(sub.spec, p).findIndex((s) => s.role === j.role && stepMode(s) === j.mode);
        return merge(resume, {
          subtaskPatches: [{ id: sub.id, patch: { stage: "in_progress", stepIndex: Math.max(i, 0), loopCount: 0 } }],
        });
      }
      return resume;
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
