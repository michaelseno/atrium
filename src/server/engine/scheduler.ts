/**
 * The Engine (Task 11): loads task state, calls the pure machine, applies the Transition, and runs
 * agent jobs through the injected Runner under concurrency, runner-pause and usage guardrails.
 *
 * Invariants:
 * - One dispatch at a time per task (an in-process per-task lock). Machine + DB writes of one
 *   dispatch happen in ONE SQLite transaction; side effects follow via the `pending_effects` outbox.
 * - A task with a running job, an in-flight dispatch, or a pending/failed outbox row gets no new job.
 * - A job result is applied only while its job row is still `running` with the same run id
 *   (superseded / recovered runs are dropped).
 */
import type { Repo } from "../db/repo";
import type { EventBus } from "../events/bus";
import type { AgentResult, DecisionCard, JobRow, JobSpec, PendingEffectRow, Role, RunnerStateRow, TaskRow } from "../domain/types";
import type { ModelTokens, Runner, RunOutcome } from "../runners/types";
import { nextBackoff } from "../runners/limits";
import { loadAgents, projectCommands, type AgentDef } from "../agents/loader";
import { parseResult } from "../agents/result";
import { defaultGh, type GhExec } from "../context/snapshot";
import { guardedCommit, runVerification } from "../git/worktree";
import { loadPipeline, type PipelineDef } from "../pipelines/schema";
import { loadSettings, policyVersion, resolvePaths } from "../config";
import { transition, type CommandDenials, type EngineEvent, type Transition } from "./machine";
import {
  applyEffects, attemptOf, engineErrorCard, isCrash, jobRef, loadTaskState, stripId,
  type CommitFn, type EffectsCtx, type Feedback, type VerifyFn,
} from "./effects";
import { executeSideEffects } from "./sideEffects";
import { buildRunRequest, type PromptExtras } from "./runRequest";
import { toProject } from "../projects/registry";
import { MemoryStore, type MemoryFields } from "../context/memory";
import { extractReferences, GitHubContext, githubAudience, renderGitHubForPrompt, sanitizeReason, validateRepo, type GhRefItem } from "../context/github";
import { enqueueMemoryJob, insertAgentEntry, insertEngineEntry, memoryFallback, memoryRoleFor, triggerOf } from "./memoryJobs";
import { agentActivity, checkGuardrails, type AgentActivity } from "./usage";

export { agentActivity, checkGuardrails } from "./usage";
export type { AgentActivity, GuardrailResult, WaitReason } from "./usage";

/** Thrown inside the owner-message transaction to roll it back when an attachment cannot be claimed. */
class AttachmentClaimError extends Error {}

export interface EngineOptions {
  repo: Repo;
  bus: EventBus;
  runner: Runner;
  dataDir: string;
  gh?: GhExec;
  now?: () => Date;
  agents?: Map<Role, AgentDef>;
  pipelines?: (id: string) => PipelineDef;
  /** Poll interval of start(); default 2000 ms. */
  pollMs?: number;
  verify?: VerifyFn;
  commit?: CommitFn;
  /** Test-only fault injection (see effects.SimulatedCrash). */
  fault?: EffectsCtx["fault"];
  /** Shared with the HTTP routes (one mutex per project file). Default: built from dataDir. */
  memory?: MemoryStore;
  /** Shared with the HTTP routes (one cache / single-flight). Default: built with `gh`. */
  github?: GitHubContext;
}

export type DispatchResult = { ok: true } | { ok: false; error: string };

/** recover() re-queues an interrupted job at most this many times, then escalates. */
const MAX_RECOVERIES = 3;

interface DispatchOpts {
  /** Runs inside the critical section before the transition; a string drops the event with that reason. */
  guard?: () => string | null;
  /** Runs inside the apply transaction (also when the transition is an error). */
  inTx?: (t: Transition) => void;
  /** Outbox row to mark done in the same transaction (feedback of that row's side effects). */
  effectId?: string;
  /**
   * Run the side effects after this call returns (still under the task lock) instead of awaiting them:
   * the approve request must not hang on the network push + PR creation (M4). The outbox row is
   * already committed, so a crash meanwhile is recovered like any other pending row.
   */
  deferEffects?: boolean;
}


export class Engine {
  private readonly repo: Repo;
  private readonly bus: EventBus;
  private readonly runner: Runner;
  private readonly gh: GhExec;
  private readonly now: () => Date;
  private readonly agents: Map<Role, AgentDef>;
  private readonly pipelineCache = new Map<string, PipelineDef>();
  private readonly ctx: EffectsCtx;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly pending = new Map<string, number>();
  private readonly active = new Map<string, { taskId: string; mode: JobRow["mode"]; runner: JobRow["runner"]; promise: Promise<void>; abort: AbortController }>();
  readonly memory: MemoryStore;
  readonly github: GitHubContext;
  private timer: NodeJS.Timeout | undefined;
  private started = false;
  private wakePending = false;

  constructor(private readonly opts: EngineOptions) {
    this.repo = opts.repo;
    this.bus = opts.bus;
    this.runner = opts.runner;
    this.gh = opts.gh ?? defaultGh;
    this.now = opts.now ?? (() => new Date());
    this.agents = opts.agents ?? loadAgents(resolvePaths(opts.dataDir).agentsDir);
    this.ctx = {
      repo: this.repo, bus: this.bus, now: this.now, dataDir: opts.dataDir, gh: this.gh,
      verify: opts.verify ?? ((wt, s) => runVerification(wt, s)),
      commit: opts.commit ?? guardedCommit,
      runnerFor: (role) => loadSettings(this.repo).runnerFor(role),
      pipelineFor: (task) => this.pipeline(task.pipeline_id),
      ...(opts.fault ? { fault: opts.fault } : {}),
    };
    this.memory = opts.memory ?? new MemoryStore({ repo: this.repo, bus: this.bus, projectsDir: resolvePaths(opts.dataDir).projects, now: this.now });
    this.github = opts.github ?? new GitHubContext({ repo: this.repo, bus: this.bus, now: this.now, ...(opts.gh ? { exec: opts.gh } : {}) });
  }

  // ---------------------------------------------------------------- lifecycle

  /** Poll every `pollMs` (default 2s); enqueues also wake the loop immediately. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.timer = setInterval(() => this.wake(), this.opts.pollMs ?? 2000);
    this.wake();
  }

  /** Stop polling and wait for in-flight jobs to settle. */
  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await Promise.allSettled([...this.active.values()].map((a) => a.promise));
    await Promise.allSettled([...this.locks.values()]);
  }

  private wake(): void {
    if (!this.started || this.wakePending) return;
    this.wakePending = true;
    setImmediate(() => {
      this.wakePending = false;
      this.tick().catch((e) => this.engineError("tick", e));
    });
  }

  /**
   * Boot recovery: jobs left `running` by a dead process go back to `queued` (attempts+1) and their
   * runs are marked interrupted; outbox rows that never completed are re-executed.
   */
  async recover(): Promise<void> {
    const at = this.now().toISOString();
    this.repo.db.transaction(() => {
      for (const j of this.repo.listJobs({ status: "running" })) {
        if (this.active.has(j.id)) continue; // our own live run
        for (const r of this.repo.listRuns(j.id)) {
          if (r.status === "running") this.repo.updateRun(r.id, { status: "interrupted", endedAt: at });
        }
        // memory_update jobs outlive a cancel (they summarise it) and never escalate (failAndEscalate falls back).
        if (j.mode !== "memory_update" && j.task_id && this.repo.getTask(j.task_id)?.stage === "cancelled") {
          this.repo.updateJob(j.id, { status: "failed", waitReason: "cancelled", runId: null, finishedAt: at });
          continue;
        }
        if (j.attempts >= MAX_RECOVERIES) {
          // Interrupted again and again: stop retrying and ask the owner.
          this.failAndEscalate(j, j.run_id ?? null, `${j.role}/${j.mode}`, `job was interrupted ${j.attempts + 1} times (crash or restart mid-run)`);
          continue;
        }
        this.repo.updateJob(j.id, { status: "queued", attempts: j.attempts + 1, runId: null });
        this.bus.append(j.task_id, "job_recovered", { jobId: j.id, role: j.role, attempts: j.attempts + 1 });
      }
    })();
    for (const row of this.repo.listEffects({ status: "pending" })) {
      if (this.repo.getTask(row.task_id)?.stage === "cancelled") { this.repo.finishEffect(row.id, "cancelled"); continue; }
      await this.withTaskLock(row.task_id, () => this.runEffect(row));
    }
    // Memory entries committed before a crash but not yet in the file (idempotent via markers).
    await this.memory.applyPending();
  }

  // ---------------------------------------------------------------- scheduling

  /** Start up to `concurrency` eligible jobs and wait for the ones started here to finish. */
  async tick(): Promise<void> {
    const settings = loadSettings(this.repo);
    const now = this.now();
    const nowIso = now.toISOString();
    const slots = settings.concurrency - this.active.size;
    if (slots <= 0) return;

    const active = [...this.active.values()];
    const busy = new Set(active.map((a) => a.taskId));
    const runningRunners = new Set(active.map((a) => a.runner));
    for (const id of this.pending.keys()) busy.add(id);
    for (const j of this.repo.listJobs({ status: "running" })) {
      if (j.task_id) busy.add(j.task_id);
      runningRunners.add(j.runner);
    }
    for (const e of [...this.repo.listEffects({ status: "pending" }), ...this.repo.listEffects({ status: "failed" })]) busy.add(e.task_id);

    const candidates = [...this.repo.listJobs({ status: "queued" }), ...this.repo.listJobs({ status: "waiting_runner" })]
      .filter((j) => !j.not_before || j.not_before <= nowIso)
      // memory_update first: a short read-only run that keeps the entry close to its milestone.
      .sort((a, b) => Number(b.mode === "memory_update") - Number(a.mode === "memory_update") || a.id.localeCompare(b.id));

    const started: Promise<void>[] = [];
    for (const job of candidates) {
      if (started.length >= slots) break;
      if (!job.task_id || busy.has(job.task_id)) continue;
      const rs = this.repo.getRunnerState(job.runner);
      if (rs?.paused_until) {
        if (rs.paused_until > nowIso) {
          this.wait(job, "limit", rs.paused_until);
          continue;
        }
        // An expired pause allows one probe after any earlier work has settled.
        if (runningRunners.has(job.runner)) continue;
      }
      const g = checkGuardrails(this.repo, job, now);
      if (!g.ok) { this.wait(job, g.reason, g.until.toISOString()); continue; }
      busy.add(job.task_id);
      runningRunners.add(job.runner);
      const p = this.startJob(job, rs);
      started.push(p);
    }
    await Promise.all(started);
  }

  /** Tick until nothing is runnable (tests, CLI). */
  async runUntilIdle(maxTicks = 500): Promise<void> {
    for (let i = 0; i < maxTicks; i++) {
      const before = this.progressMark();
      await this.tick();
      await Promise.all([...this.locks.values()]);
      if (this.progressMark() === before && this.active.size === 0) return;
    }
    throw new Error("runUntilIdle: no quiescence");
  }
  private progressMark(): string {
    const r = this.repo.db.prepare("SELECT (SELECT COUNT(*) FROM runs) || ':' || (SELECT COALESCE(MAX(id),0) FROM events) AS m").get() as { m: string };
    return r.m;
  }

  private wait(job: JobRow, reason: string, until: string): void {
    if (job.status === "waiting_runner" && job.wait_reason === reason && job.not_before === until) return;
    this.repo.updateJob(job.id, { status: "waiting_runner", waitReason: reason, notBefore: until });
    this.bus.append(job.task_id, "job_waiting", { jobId: job.id, role: job.role, reason, notBefore: until });
  }

  /** Mark running and record the run synchronously (guardrails count it), then run in the background. */
  private startJob(job: JobRow, runnerState: RunnerStateRow | undefined): Promise<void> {
    const startedAt = this.now().toISOString();
    const def = this.agents.get(job.role);
    const run = this.repo.db.transaction(() => {
      const r = this.repo.insertRun({
        jobId: job.id, runner: job.runner, promptVersion: def?.version ?? null, startedAt,
        modelRequested: loadSettings(this.repo).modelFor(job.role), policyVersion: policyVersion(this.repo),
      });
      this.repo.updateJob(job.id, { status: "running", waitReason: null, notBefore: null, runId: r.id });
      this.bus.append(job.task_id, "job_started", { jobId: job.id, role: job.role, mode: job.mode, runId: r.id });
      return r;
    })();
    const abort = new AbortController();
    let interrupted = false;
    const promise = this.execute(job, run.id, def, abort.signal, runnerState?.pause_generation ?? 0)
      .catch((e) => {
        this.engineError(`job ${job.id}`, e);
        interrupted = isCrash(e);
        if (interrupted) return; // simulated process death: a dead process writes nothing
        // The result could not be applied (the transaction rolled back): don't leave the job running.
        try {
          this.failAndEscalate(job, run.id, `${job.role}/${job.mode}`, (e as Error)?.message ?? String(e));
        } catch (e2) { this.engineError(`escalating job ${job.id}`, e2); }
      })
      .then(() => {
        if (!interrupted && runnerState?.paused_until) this.backOffUnconfirmedProbe(job.runner, runnerState);
      })
      .finally(() => { this.active.delete(job.id); this.wake(); });
    this.active.set(job.id, { taskId: job.task_id!, mode: job.mode, runner: job.runner, promise, abort });
    return promise;
  }

  private pauseRunner(runner: string, level: number, resetAt: Date | null): string {
    const now = this.now().getTime();
    const deadline = resetAt && resetAt.getTime() > now ? resetAt : new Date(now + nextBackoff(level) * 60_000);
    return this.repo.setRunnerState(runner, { pausedUntil: deadline.toISOString(), backoffLevel: level + 1 });
  }

  private backOffUnconfirmedProbe(runner: string, dispatched: RunnerStateRow): void {
    this.repo.db.transaction(() => {
      const current = this.repo.getRunnerState(runner);
      // A successful probe clears the pause and a rate-limited probe advances the generation.
      if (!current?.paused_until || current.pause_generation !== dispatched.pause_generation) return;
      const until = this.pauseRunner(runner, current.backoff_level, null);
      this.bus.append(null, "runner_paused", { runner, until });
    })();
  }

  private async execute(job: JobRow, runId: string, def: AgentDef | undefined, signal: AbortSignal, pauseGeneration: number): Promise<void> {
    const outcome = await this.invokeRunner(job, def, signal);
    const cliVersion = this.runner.cliVersion ? await this.runner.cliVersion().catch(() => null) : null;
    const taskId = job.task_id!;
    const ref = jobRef(job);
    const stillCurrent = () => {
      const cur = this.repo.getJob(job.id);
      return cur?.status === "running" && cur.run_id === runId ? null : "job superseded (recovered or re-run)";
    };
    // Tokens spent by this run (ok and error outcomes; a limit outcome has none).
    const modelUsage = outcome.kind === "limit" ? undefined : outcome.modelUsage;
    // Every run-ending path goes through endRun (inside the caller's transaction), so usage commits with the run.
    const endRun = (p: Parameters<Repo["updateRun"]>[1]) => {
      this.repo.updateRun(runId, {
        endedAt: this.now().toISOString(), cliVersion,
        modelObserved: outcome.kind === "ok" ? outcome.modelObserved ?? null : null, ...p,
      });
      if (p.status !== "limit") this.recordUsage(runId, modelUsage);
    };

    if (outcome.kind === "limit") {
      await this.withTaskLock(taskId, async () => {
        if (stillCurrent()) return this.dropped(job, runId); // a limit run records no usage
        this.repo.db.transaction(() => {
          const rs = this.repo.getRunnerState(job.runner);
          const until = this.pauseRunner(job.runner, rs?.backoff_level ?? 0, outcome.resetAt);
          endRun({ status: "limit", rawOutput: outcome.raw });
          this.repo.updateJob(job.id, { status: "waiting_runner", waitReason: "limit", notBefore: until, runId: null });
          this.bus.append(null, "runner_paused", { runner: job.runner, until });
          this.bus.append(taskId, "job_waiting", { jobId: job.id, role: job.role, reason: "limit", notBefore: until });
        })();
      });
      return;
    }

    let result: AgentResult | { error: string };
    if (outcome.kind === "error") result = { error: outcome.message };
    else result = parseResult(outcome.text, job.role, job.mode);

    const resetRunner = () => {
      if (outcome.kind === "ok") this.repo.clearRunnerPause(job.runner, pauseGeneration);
    };
    const usage = outcome.kind === "ok" ? outcome.usage : undefined;
    // Denied shell commands travel with the event; the allowlist itself is never changed by them.
    const commandDenials = outcome.deniedCommands?.length ? { commandDenials: this.commandDenials(job, def, outcome.deniedCommands) } : {};

    if (job.mode === "memory_update") {
      await this.finishMemoryJob(job, runId, { runnerError: outcome.kind === "error", raw: outcome.raw, result, usage, modelUsage, endRun, resetRunner, stillCurrent });
      return;
    }

    if ("error" in result) {
      const err = result.error;
      await this.dispatchLocked(taskId, { type: "job_unparseable", job: ref, attempt: attemptOf(this.repo, job), ...commandDenials }, {
        guard: stillCurrent,
        inTx: () => {
          endRun({ status: outcome.kind === "error" ? "error" : "unparseable", rawOutput: outcome.raw, ...(usage ? { usage } : {}) });
          this.repo.updateJob(job.id, { status: "failed", finishedAt: this.now().toISOString() });
          this.bus.append(taskId, "job_unparseable", { jobId: job.id, role: job.role, error: err });
          resetRunner();
        },
      }, () => this.dropped(job, runId, modelUsage));
      return;
    }
    const res = result;
    await this.dispatchLocked(taskId, { type: "job_finished", job: ref, result: res, ...commandDenials }, {
      guard: stillCurrent,
      inTx: () => {
        endRun({ status: "ok", rawOutput: outcome.raw, result: res, ...(usage ? { usage } : {}) });
        this.repo.updateJob(job.id, { status: "done", finishedAt: this.now().toISOString() });
        this.bus.append(taskId, "job_finished", { jobId: job.id, role: job.role, mode: job.mode, status: res.status, summary: res.summary });
        resetRunner();
      },
    }, () => this.dropped(job, runId, modelUsage));
  }

  /** Denied commands of a run plus the exact project commands the role is allowed (same source as its allowlist). */
  private commandDenials(job: JobRow, def: AgentDef | undefined, denied: string[]): CommandDenials {
    let allowed: string[] = [];
    const task = job.task_id ? this.repo.getTask(job.task_id) : undefined;
    const project = task ? this.repo.getProject(task.project_id) : undefined;
    try {
      if (def && project) allowed = projectCommands(def, toProject(project).settings);
    } catch { /* unreadable settings: the remediation names no allowed command */ }
    return { denied, allowed };
  }

  /** A superseded run: its result is not applied, but tokens it spent are still recorded (owner decision). */
  private dropped(job: JobRow, runId: string, modelUsage?: ModelTokens[]): void {
    this.repo.db.transaction(() => {
      this.repo.updateRun(runId, { status: "superseded", endedAt: this.now().toISOString() });
      this.recordUsage(runId, modelUsage);
    })();
    this.bus.append(job.task_id, "stale_result_dropped", { jobId: job.id, runId });
  }

  /**
   * Token rows for a run that just ended. Runs in a savepoint inside the caller's transaction: a failure
   * is logged and rolled back alone, so usage accounting can never change a job/run state transition.
   */
  private recordUsage(runId: string, modelUsage: ModelTokens[] | undefined): void {
    if (!modelUsage?.length) return;
    try {
      this.repo.replaceRunUsage(runId, modelUsage);
    } catch (e) {
      console.error(`[engine] recording token usage for run ${runId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * memory_update result (§10.2): bypasses the machine. One transaction ends the run, finishes the job
   * and records the entry (unique per job) — or, after a second unparseable output, a runner error or a
   * non-`done` result, a fallback line. Never escalates. Then the entry is projected into the file.
   */
  private async finishMemoryJob(job: JobRow, runId: string, o: {
    runnerError: boolean; raw: string; result: AgentResult | { error: string }; usage: unknown; modelUsage?: ModelTokens[];
    endRun: (p: Parameters<Repo["updateRun"]>[1]) => void; resetRunner: () => void; stillCurrent: () => string | null;
  }): Promise<void> {
    const taskId = job.task_id!;
    const task = this.repo.getTask(taskId);
    await this.withTaskLock(taskId, async () => {
      if (o.stillCurrent() || !task) return this.dropped(job, runId, o.modelUsage);
      const at = this.now().toISOString();
      const usage = o.usage === undefined ? {} : { usage: o.usage };
      this.repo.db.transaction(() => {
        const r = o.result;
        if ("error" in r) {
          o.endRun({ status: o.runnerError ? "error" : "unparseable", rawOutput: o.raw, ...usage });
          this.repo.updateJob(job.id, { status: "failed", finishedAt: at });
          this.bus.append(taskId, "job_unparseable", { jobId: job.id, role: job.role, error: r.error });
          o.resetRunner();
          if (!o.runnerError && attemptOf(this.repo, job) < 2) {
            const retry = this.repo.insertJob({ taskId, role: job.role, mode: job.mode, input: JSON.parse(job.input_json) as Record<string, unknown>, runner: this.ctx.runnerFor(job.role), retryOf: job.id });
            this.bus.append(taskId, "job_enqueued", { jobId: retry.id, role: retry.role, mode: retry.mode, subtaskId: null });
          } else {
            memoryFallback(this.ctx, task, job, o.runnerError ? `runner error: ${r.error}` : `unparseable output: ${r.error}`);
          }
          return;
        }
        o.endRun({ status: "ok", rawOutput: o.raw, result: r, ...usage });
        this.repo.updateJob(job.id, { status: "done", finishedAt: at });
        this.bus.append(taskId, "job_finished", { jobId: job.id, role: job.role, mode: job.mode, status: r.status, summary: r.summary });
        o.resetRunner();
        const entry = (r.data as { memoryEntry?: MemoryFields } | undefined)?.memoryEntry;
        if (r.status === "done" && entry) {
          if (insertAgentEntry(this.ctx, task, job, entry)) this.bus.append(taskId, "memory_entry_recorded", { jobId: job.id, trigger: triggerOf(job) });
        } else {
          memoryFallback(this.ctx, task, job, `${r.status}: ${r.summary}`);
        }
      })();
    });
    if (task) await this.memory.applyPending(task.project_id);
  }

  /** Engine-side failure of a memory job: fallback line instead of an escalation (job still `running` with runId). */
  private failMemoryJob(job: JobRow, runId: string | null, error: string): void {
    const task = job.task_id ? this.repo.getTask(job.task_id) : undefined;
    if (!task) return;
    this.repo.db.transaction(() => {
      const cur = this.repo.getJob(job.id);
      if (cur?.status !== "running" || (cur.run_id ?? null) !== runId) return;
      if (runId) this.repo.updateRun(runId, { status: "error", endedAt: this.now().toISOString() });
      this.repo.updateJob(job.id, { status: "failed", runId: null, finishedAt: this.now().toISOString() });
      this.bus.append(task.id, "job_failed", { jobId: job.id, role: job.role, error });
      memoryFallback(this.ctx, task, job, error);
    })();
    void this.memory.applyPending(task.project_id);
  }

  /** Project memory + live GitHub context for a prompt. Never throws: GitHub problems become text. */
  private async promptExtras(job: JobRow, def: AgentDef): Promise<PromptExtras> {
    const task = job.task_id ? this.repo.getTask(job.task_id) : undefined;
    const project = task ? this.repo.getProject(task.project_id) : undefined;
    if (!task || !project) return { projectMemory: null, github: "GitHub unavailable: project not found" };
    let projectMemory: string | null = null;
    try { projectMemory = this.memory.renderForPrompt(project.id); } catch (e) { this.engineError(`memory for job ${job.id}`, e); }
    try {
      const st = await this.github.get(project);
      const t = validateRepo(project.github_repo);
      let refs: GhRefItem[] = [];
      if (t && (st.status === "ok" || st.status === "stale")) {
        // R3: #N is expanded only from owner-authored text (title, idea, owner messages), never agent messages.
        const owner = this.repo.listMessages(task.id).filter((m) => m.from_role === "owner").slice(-50);
        const numbers = extractReferences([task.title, task.idea, ...owner.map((m) => m.body)].join("\n"), t);
        if (numbers.length) refs = await this.github.referenced(project, numbers);
      }
      return { projectMemory, github: renderGitHubForPrompt(project, st, refs, this.now(), undefined, githubAudience(def)) };
    } catch (e) {
      return { projectMemory, github: `GitHub unavailable: ${sanitizeReason((e as Error)?.message ?? String(e)) || "unknown error"}` };
    }
  }

  private async invokeRunner(job: JobRow, def: AgentDef | undefined, signal: AbortSignal): Promise<RunOutcome> {
    try {
      if (!def) return { kind: "error", message: `no agent definition for role ${job.role}`, raw: "" };
      const extras = await this.promptExtras(job, def);
      const req = buildRunRequest(this.repo, job, def, this.opts.dataDir, extras);
      if ("error" in req) return { kind: "error", message: req.error, raw: "" };
      return await this.runner.run({ ...req, signal });
    } catch (e) {
      return { kind: "error", message: `runner failed: ${(e as Error).message}`, raw: "" };
    }
  }

  // ---------------------------------------------------------------- dispatch

  /** Load state → transition → apply (one transaction) → side effects → feedback events. */
  async dispatch(taskId: string, event: EngineEvent): Promise<void> {
    await this.dispatchLocked(taskId, event, {});
  }

  private dispatchLocked(taskId: string, event: EngineEvent, o: DispatchOpts, onDrop?: () => void): Promise<DispatchResult> {
    return this.withTaskLock(taskId, () => this.dispatchInLock(taskId, event, o, onDrop));
  }

  private async dispatchInLock(taskId: string, event: EngineEvent, o: DispatchOpts, onDrop?: () => void): Promise<DispatchResult> {
    const drop = o.guard?.();
    if (drop) { onDrop?.(); return { ok: false, error: drop }; }
    const task = this.repo.getTask(taskId);
    if (!task) return { ok: false, error: `task not found: ${taskId}` };
    const pipeline = this.pipeline(task.pipeline_id);
    const t = transition(loadTaskState(this.repo, taskId), event, pipeline);
    const row = this.repo.db.transaction(() => {
      o.inTx?.(t);
      if (o.effectId) this.repo.finishEffect(o.effectId, "done");
      return applyEffects(t, { ...this.ctx, task, event });
    })();
    if (this.repo.listPendingMemoryEntries(task.project_id).length) await this.memory.applyPending(task.project_id);
    if (row && o.deferEffects) {
      void this.withTaskLock(taskId, () => this.runEffect(row)).catch((e) => this.engineError(`effect ${row.id}`, e));
    } else if (row) await this.runEffect(row);
    this.wake();
    return t.error ? { ok: false, error: t.error } : { ok: true };
  }

  /** Execute one outbox row (caller holds the task lock) and feed its outcome back. */
  private async runEffect(row: PendingEffectRow): Promise<void> {
    let fb: Feedback | null;
    try {
      fb = await executeSideEffects(row, this.ctx);
    } catch (e) {
      if (isCrash(e)) throw e; // simulated process death: leave the row pending for recover()
      this.effectFailed(row, (e as Error).message);
      return;
    }
    // Applying the outcome can fail too (its transaction rolls back, the row stays pending): handle it
    // here like a side-effect failure, so it never reaches the job's catch (the job is already done).
    try {
      if (!fb) { this.repo.finishEffect(row.id, "done"); return; }
      if (fb.kind === "event") {
        const supersede = fb.supersede ?? [];
        await this.dispatchInLock(row.task_id, fb.event, { effectId: row.id, inTx: () => this.supersede(supersede) });
        return;
      }
      const f = fb;
      this.repo.db.transaction(() => {
        this.repo.finishEffect(row.id, "done");
        this.supersede(f.supersede ?? []);
        if (f.resetStep) this.repo.updateSubtask(f.resetStep.subtaskId, { stepIndex: f.resetStep.stepIndex });
        this.openEscalation(row.task_id, f.card, f.resumeJob, f.subtaskId);
      })();
    } catch (e) {
      if (isCrash(e)) throw e;
      const cur = this.repo.listEffects({ taskId: row.task_id }).find((r) => r.id === row.id);
      if (cur?.status === "pending") this.effectFailed(row, `applying the outcome failed: ${(e as Error).message}`);
      else this.engineError(`effect ${row.id} follow-up`, e); // the row's own dispatch committed; a nested row handles itself
    }
  }

  /** Mark an outbox row failed and open a retry/cancel escalation (answering Retry re-runs the row). */
  private effectFailed(row: PendingEffectRow, msg: string): void {
    this.repo.db.transaction(() => {
      this.repo.finishEffect(row.id, "failed", msg);
      this.repo.updateTask(row.task_id, { warning: `side effect failed: ${msg}` });
      this.bus.append(row.task_id, "effect_failed", { effectId: row.id, error: msg });
      this.openEscalation(row.task_id, engineErrorCard("a side effect failed", msg), null);
    })();
  }

  /** Open an escalation decision unless one is already open (one card at a time). Call inside a transaction. */
  private openEscalation(taskId: string, card: DecisionCard, resumeJob: JobSpec | null, subtaskId?: string): void {
    if (this.repo.getTask(taskId)?.stage === "cancelled") return; // never ask about a cancelled task
    if (this.repo.listDecisions({ taskId, status: "open" }).length > 0) {
      this.bus.append(taskId, "warning", { message: "a decision is already open; escalation not raised", card: card.title });
      return;
    }
    const d = this.repo.insertDecision({ taskId, subtaskId: subtaskId ?? resumeJob?.subtaskId ?? null, kind: "escalation", card, resumeJob });
    this.bus.append(taskId, "decision_opened", { decisionId: d.id, kind: "escalation" });
  }

  /**
   * Engine-side failure of a job: mark it failed and escalate with a template card resuming the job —
   * only while the job row is still `running` with `runId` (a job whose result already committed, or
   * that was recovered / cancelled meanwhile, is left alone).
   */
  private failAndEscalate(job: JobRow, runId: string | null, what: string, error: string): void {
    if (!job.task_id) return;
    if (job.mode === "memory_update") return this.failMemoryJob(job, runId, error); // never an owner decision
    this.repo.db.transaction(() => {
      const cur = this.repo.getJob(job.id);
      if (cur?.status !== "running" || (cur.run_id ?? null) !== runId) {
        this.bus.append(job.task_id, "warning", { message: `engine error after job ${job.id} completed; job left as ${cur?.status}`, error });
        return;
      }
      if (runId) this.repo.updateRun(runId, { status: "error", endedAt: this.now().toISOString() });
      this.repo.updateJob(job.id, { status: "failed", runId: null, finishedAt: this.now().toISOString() });
      this.bus.append(job.task_id, "job_failed", { jobId: job.id, role: job.role, error });
      this.openEscalation(job.task_id!, engineErrorCard(what, error), stripId(jobRef(job)));
    })();
  }

  private supersede(jobIds: string[]): void {
    for (const id of jobIds) {
      const j = this.repo.getJob(id);
      if (!j || j.status !== "queued") continue;
      this.repo.updateJob(id, { status: "failed", waitReason: "superseded", finishedAt: this.now().toISOString() });
      this.bus.append(j.task_id, "job_superseded", { jobId: id });
    }
  }

  /** Retry a task's failed side effects (e.g. the worktree could not be created). */
  async retryEffects(taskId: string): Promise<void> {
    await this.withTaskLock(taskId, () => this.retryEffectsInLock(taskId));
    this.wake();
  }
  private async retryEffectsInLock(taskId: string): Promise<void> {
    for (const row of this.repo.listEffects({ taskId, status: "failed" })) {
      this.repo.db.prepare("UPDATE pending_effects SET status = 'pending', error = NULL WHERE id = ?").run(row.id);
      await this.runEffect({ ...row, status: "pending" });
    }
  }

  /** Serialize work per task. `pending` counts queued + running critical sections (scheduler skips those tasks). */
  private withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(taskId) ?? Promise.resolve();
    this.pending.set(taskId, (this.pending.get(taskId) ?? 0) + 1);
    const release = () => {
      const left = (this.pending.get(taskId) ?? 1) - 1;
      if (left <= 0) { this.pending.delete(taskId); this.locks.delete(taskId); } else this.pending.set(taskId, left);
    };
    const next = prev.then(fn, fn).finally(release);
    this.locks.set(taskId, next.catch(() => undefined));
    return next;
  }

  // ---------------------------------------------------------------- owner API (HTTP layer, Task 13)

  /** Create a task in `refining` and start refinement with the idea as the first owner message. */
  async createTask(i: { projectId: string; title: string; idea: string; pipelineId?: string }): Promise<TaskRow> {
    const p = this.pipeline(i.pipelineId ?? "sdlc");
    if (!this.repo.getProject(i.projectId)) throw new Error(`project not found: ${i.projectId}`);
    const task = this.repo.insertTask({ projectId: i.projectId, title: i.title, idea: i.idea, pipelineId: p.id, pipelineVersion: p.version });
    this.bus.append(task.id, "task_created", { title: i.title });
    await this.ownerMessage(task.id, i.idea);
    return this.repo.getTask(task.id)!;
  }

  /**
   * Owner chat message. `attachmentIds` (staged uploads of this task) are claimed in the same transaction
   * as the message and job; if any id is no longer claimable the whole transaction rolls back (409).
   */
  async ownerMessage(taskId: string, text: string, attachmentIds: string[] = []): Promise<DispatchResult> {
    try {
      return await this.dispatchLocked(taskId, { type: "owner_message", text }, {
        inTx: (t) => {
          if (t.error) return;
          const m = this.repo.insertMessage({ taskId, kind: "owner", fromRole: "owner", toRole: "po", body: text });
          if (attachmentIds.length === 0) return;
          const n = this.repo.claimAttachments(taskId, m.id, attachmentIds, this.now().toISOString());
          if (n !== attachmentIds.length) throw new AttachmentClaimError("an attachment is no longer available; re-attach and send again");
        },
      });
    } catch (e) {
      if (e instanceof AttachmentClaimError) return { ok: false, error: e.message };
      throw e;
    }
  }

  lock(taskId: string): Promise<DispatchResult> {
    return this.dispatchLocked(taskId, { type: "owner_locked" }, {});
  }

  /**
   * Answer an open escalation decision. `answer` is free text, an option label, or an option `action`
   * id. Engine-error cards carry actions: 'cancel' cancels the task; 'retry' (or any other answer)
   * re-queues the blocked job with `input.ownerAnswer`, or re-runs the failed side effects.
   */
  async answerDecision(decisionId: string, answer: string): Promise<DispatchResult> {
    const d = this.repo.getDecision(decisionId);
    if (!d) return { ok: false, error: `decision not found: ${decisionId}` };
    if (d.status !== "open") return { ok: false, error: `decision ${decisionId} is ${d.status}` };
    if (d.kind !== "escalation") return { ok: false, error: "use approve/sendBack for a final_approval decision" };
    const options = (JSON.parse(d.card_json) as Partial<DecisionCard>).options ?? [];
    // M5: on an engine-error card (options carry `action`) only an exact action id acts; an option label
    // or free text never triggers retry/cancel.
    const actions = options.map((o) => o.action).filter((x): x is NonNullable<typeof x> => !!x);
    let action: (typeof actions)[number] | undefined;
    if (actions.length > 0) {
      action = actions.find((x) => x === answer);
      if (!action) return { ok: false, error: `answer with one of this card's actions: ${actions.join(", ")}` };
    }
    if (action === "cancel") return this.cancelTask(d.task_id);
    if (!d.resume_job_json) {
      // Engine escalation for failed side effects: close it and retry them under the task lock.
      return this.withTaskLock(d.task_id, async () => {
        const cur = this.repo.getDecision(decisionId);
        if (cur?.status !== "open") return { ok: false, error: `decision ${decisionId} is ${cur?.status}` } as DispatchResult;
        this.repo.db.transaction(() => {
          this.repo.updateDecision(decisionId, { status: "answered", answer: { answer }, answeredAt: this.now().toISOString() });
          this.repo.insertMessage({ taskId: d.task_id, kind: "owner_answer", fromRole: "owner", body: answer });
          this.bus.append(d.task_id, "decision_answered", { decisionId, event: "owner_answered" });
        })();
        await this.retryEffectsInLock(d.task_id);
        this.wake();
        return { ok: true } as DispatchResult;
      });
    }
    const ev: EngineEvent = { type: "owner_answered", decisionId, answer };
    if (d.resume_job_json) ev.resumeJob = JSON.parse(d.resume_job_json);
    return this.dispatchLocked(d.task_id, ev, {});
  }

  /**
   * Cancel a task: stage `cancelled`; open decisions closed; queued/waiting/running jobs failed
   * (a running agent process is killed); pending/failed outbox rows cancelled. Branch and worktree are kept.
   */
  cancelTask(taskId: string): Promise<DispatchResult> {
    return this.withTaskLock(taskId, async () => {
      const t = this.repo.getTask(taskId);
      if (!t) return { ok: false, error: `task not found: ${taskId}` };
      if (t.stage === "pr_opened" || t.stage === "cancelled") return { ok: false, error: `task is ${t.stage}` };
      const at = this.now().toISOString();
      this.repo.db.transaction(() => {
        for (const d of this.repo.listDecisions({ taskId, status: "open" })) {
          this.repo.updateDecision(d.id, { status: "answered", answer: { cancelled: true }, answeredAt: at });
          this.bus.append(taskId, "decision_answered", { decisionId: d.id, event: "cancelled" });
        }
        for (const st of ["queued", "waiting_runner", "running"] as const) {
          for (const j of this.repo.listJobs({ taskId, status: st })) {
            if (j.mode === "memory_update") continue; // memory jobs survive the cancel (§10.2)
            this.repo.updateJob(j.id, { status: "failed", waitReason: "cancelled", finishedAt: at });
            this.bus.append(taskId, "job_cancelled", { jobId: j.id, role: j.role, wasRunning: st === "running" });
          }
        }
        for (const st of ["pending", "failed"] as const) {
          for (const e of this.repo.listEffects({ taskId, status: st })) this.repo.finishEffect(e.id, "cancelled");
        }
        this.repo.updateTask(taskId, { stage: "cancelled" });
        this.bus.append(taskId, "stage_changed", { from: t.stage, to: "cancelled" });
        // Memory (§10.1): after the cancel loop so the new job is not failed by it.
        const role = memoryRoleFor(this.pipeline(t.pipeline_id), "cancelled");
        if (role) {
          if (this.repo.countTaskRuns(taskId) > 0) enqueueMemoryJob(this.ctx, t, role, { trigger: "cancelled", stageAtCancel: t.stage });
          else insertEngineEntry(this.ctx, t, "cancelled", [`Cancelled in ${t.stage} before any agent run.`]);
        }
      })();
      // Kill the running agent (its late result is dropped: the job row is no longer `running`). Memory runs continue.
      for (const a of this.active.values()) if (a.taskId === taskId && a.mode !== "memory_update") a.abort.abort();
      await this.memory.applyPending(t.project_id);
      this.wake();
      return { ok: true } as DispatchResult;
    });
  }

  /**
   * Approve the release (M2). The owner's request names the decision and the commit they reviewed;
   * both must match the task's open final_approval decision (checked inside the task lock), else the
   * approval is refused, e.g. when the card was replaced after a send-back while the dialog was open.
   */
  approve(taskId: string, b: { decisionId: string; reviewedSha: string }): Promise<DispatchResult> {
    return this.dispatchLocked(taskId, { type: "owner_approved" }, {
      deferEffects: true,
      guard: () => {
        const open = this.repo.listDecisions({ taskId, status: "open" }).find((d) => d.kind === "final_approval");
        if (!open) return "no open final_approval decision for this task";
        if (open.id !== b.decisionId) return `decision ${b.decisionId} is not the open final_approval decision`;
        if (!open.reviewed_sha || open.reviewed_sha !== b.reviewedSha) {
          return `reviewed commit ${b.reviewedSha} does not match the decision's reviewed commit ${open.reviewed_sha ?? "(none)"}`;
        }
        return null;
      },
    });
  }

  sendBack(taskId: string, notes: string): Promise<DispatchResult> {
    return this.dispatchLocked(taskId, { type: "owner_sent_back", notes }, {});
  }

  agentActivity(): AgentActivity {
    return agentActivity(this.repo, this.now());
  }

  // ---------------------------------------------------------------- helpers

  private pipeline(id: string): PipelineDef {
    let p = this.pipelineCache.get(id);
    if (!p) { p = (this.opts.pipelines ?? loadPipeline)(id); this.pipelineCache.set(id, p); }
    return p;
  }

  private engineError(where: string, e: unknown): void {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[engine] ${where}: ${msg}`);
    try { this.bus.append(null, "engine_error", { where, error: msg }); } catch { /* db closed */ }
  }
}
