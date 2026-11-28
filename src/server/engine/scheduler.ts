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
import fs from "node:fs";
import path from "node:path";
import type { Repo } from "../db/repo";
import type { EventBus } from "../events/bus";
import type { AgentResult, JobRow, PendingEffectRow, Role, TaskRow } from "../domain/types";
import type { Runner, RunOutcome } from "../runners/types";
import { nextBackoff } from "../runners/limits";
import { loadAgents, resolveTools, type AgentDef } from "../agents/loader";
import { buildPrompt } from "../agents/prompt";
import { parseResult } from "../agents/result";
import { defaultGh, summarizeSnapshot, type GhExec, type Snapshot } from "../context/snapshot";
import { guardedCommit, runVerification } from "../git/worktree";
import { toProject } from "../projects/registry";
import { loadPipeline, type PipelineDef } from "../pipelines/schema";
import { loadSettings, policyVersion, resolvePaths } from "../config";
import { transition, type EngineEvent, type Transition } from "./machine";
import {
  applyEffects, attemptOf, isCrash, jobRef, loadTaskState,
  type CommitFn, type EffectsCtx, type Feedback, type VerifyFn,
} from "./effects";
import { executeSideEffects } from "./sideEffects";
import { agentActivity, checkGuardrails, type AgentActivity } from "./usage";

export { agentActivity, checkGuardrails } from "./usage";
export type { AgentActivity, GuardrailResult } from "./usage";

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
}

export type DispatchResult = { ok: true } | { ok: false; error: string };

interface DispatchOpts {
  /** Runs inside the critical section before the transition; a string drops the event with that reason. */
  guard?: () => string | null;
  /** Runs inside the apply transaction (also when the transition is an error). */
  inTx?: (t: Transition) => void;
  /** Outbox row to mark done in the same transaction (feedback of that row's side effects). */
  effectId?: string;
}

const MAX_UI_SPEC = 40_000;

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
  private readonly active = new Map<string, { taskId: string; promise: Promise<void> }>();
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
        this.repo.updateJob(j.id, { status: "queued", attempts: j.attempts + 1, runId: null });
        for (const r of this.repo.listRuns(j.id)) {
          if (r.status === "running") this.repo.updateRun(r.id, { status: "interrupted", endedAt: at });
        }
        this.bus.append(j.task_id, "job_recovered", { jobId: j.id, role: j.role, attempts: j.attempts + 1 });
      }
    })();
    for (const row of this.repo.listEffects({ status: "pending" })) {
      await this.withTaskLock(row.task_id, () => this.runEffect(row));
    }
  }

  // ---------------------------------------------------------------- scheduling

  /** Start up to `concurrency` eligible jobs and wait for the ones started here to finish. */
  async tick(): Promise<void> {
    const settings = loadSettings(this.repo);
    const now = this.now();
    const nowIso = now.toISOString();
    const slots = settings.concurrency - this.active.size;
    if (slots <= 0) return;

    const busy = new Set<string>([...this.active.values()].map((a) => a.taskId));
    for (const id of this.pending.keys()) busy.add(id);
    for (const j of this.repo.listJobs({ status: "running" })) if (j.task_id) busy.add(j.task_id);
    for (const e of [...this.repo.listEffects({ status: "pending" }), ...this.repo.listEffects({ status: "failed" })]) busy.add(e.task_id);

    const candidates = [...this.repo.listJobs({ status: "queued" }), ...this.repo.listJobs({ status: "waiting_runner" })]
      .filter((j) => !j.not_before || j.not_before <= nowIso)
      .sort((a, b) => a.id.localeCompare(b.id));

    const started: Promise<void>[] = [];
    for (const job of candidates) {
      if (started.length >= slots) break;
      if (!job.task_id || busy.has(job.task_id)) continue;
      const rs = this.repo.getRunnerState(job.runner);
      if (rs?.paused_until && rs.paused_until > nowIso) {
        this.wait(job, "limit", rs.paused_until);
        continue;
      }
      const g = checkGuardrails(this.repo, job, now);
      if (!g.ok) { this.wait(job, g.reason, g.until.toISOString()); continue; }
      busy.add(job.task_id);
      const p = this.startJob(job);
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
  private startJob(job: JobRow): Promise<void> {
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
    const promise = this.execute(job, run.id, def)
      .catch((e) => this.engineError(`job ${job.id}`, e))
      .finally(() => { this.active.delete(job.id); this.wake(); });
    this.active.set(job.id, { taskId: job.task_id!, promise });
    return promise;
  }

  private async execute(job: JobRow, runId: string, def: AgentDef | undefined): Promise<void> {
    const outcome = await this.invokeRunner(job, def);
    const cliVersion = this.runner.cliVersion ? await this.runner.cliVersion().catch(() => null) : null;
    const taskId = job.task_id!;
    const ref = jobRef(job);
    const stillCurrent = () => {
      const cur = this.repo.getJob(job.id);
      return cur?.status === "running" && cur.run_id === runId ? null : "job superseded (recovered or re-run)";
    };
    const endRun = (p: Parameters<Repo["updateRun"]>[1]) => this.repo.updateRun(runId, {
      endedAt: this.now().toISOString(), cliVersion,
      modelObserved: outcome.kind === "ok" ? outcome.modelObserved ?? null : null, ...p,
    });

    if (outcome.kind === "limit") {
      await this.withTaskLock(taskId, async () => {
        if (stillCurrent()) return this.dropped(job, runId);
        this.repo.db.transaction(() => {
          const rs = this.repo.getRunnerState(job.runner);
          const level = rs?.backoff_level ?? 0;
          const until = (outcome.resetAt ?? new Date(this.now().getTime() + nextBackoff(level) * 60_000)).toISOString();
          this.repo.setRunnerState(job.runner, { pausedUntil: until, backoffLevel: level + 1 });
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

    const okRun = outcome.kind === "ok";
    const resetRunner = () => {
      const rs = this.repo.getRunnerState(job.runner);
      if (okRun && rs && (rs.backoff_level > 0 || rs.paused_until)) this.repo.setRunnerState(job.runner, { pausedUntil: null, backoffLevel: 0 });
    };
    const usage = outcome.kind === "ok" ? outcome.usage : undefined;

    if ("error" in result) {
      const err = result.error;
      await this.dispatchLocked(taskId, { type: "job_unparseable", job: ref, attempt: attemptOf(this.repo, job) }, {
        guard: stillCurrent,
        inTx: () => {
          endRun({ status: outcome.kind === "error" ? "error" : "unparseable", rawOutput: outcome.raw, ...(usage ? { usage } : {}) });
          this.repo.updateJob(job.id, { status: "failed", finishedAt: this.now().toISOString() });
          this.bus.append(taskId, "job_unparseable", { jobId: job.id, role: job.role, error: err });
          resetRunner();
        },
      }, () => this.dropped(job, runId));
      return;
    }
    const res = result;
    await this.dispatchLocked(taskId, { type: "job_finished", job: ref, result: res }, {
      guard: stillCurrent,
      inTx: () => {
        endRun({ status: "ok", rawOutput: outcome.raw, result: res, ...(usage ? { usage } : {}) });
        this.repo.updateJob(job.id, { status: "done", finishedAt: this.now().toISOString() });
        this.bus.append(taskId, "job_finished", { jobId: job.id, role: job.role, mode: job.mode, status: res.status, summary: res.summary });
        resetRunner();
      },
    }, () => this.dropped(job, runId));
  }

  private dropped(job: JobRow, runId: string): void {
    this.repo.updateRun(runId, { status: "superseded", endedAt: this.now().toISOString() });
    this.bus.append(job.task_id, "stale_result_dropped", { jobId: job.id, runId });
  }

  private async invokeRunner(job: JobRow, def: AgentDef | undefined): Promise<RunOutcome> {
    try {
      if (!def) return { kind: "error", message: `no agent definition for role ${job.role}`, raw: "" };
      const task = this.repo.getTask(job.task_id!)!;
      const project = toProject(this.repo.getProject(task.project_id)!);
      const settings = loadSettings(this.repo);
      const subtask = job.subtask_id ? this.repo.getSubtask(job.subtask_id) : undefined;
      const spec = jobRef(job);
      const input = { ...spec.input };
      if ((job.role === "dev-frontend" || job.role === "design-reviewer") && task.ui_spec_path && task.worktree_path) {
        try { input.uiSpec = fs.readFileSync(path.join(task.worktree_path, task.ui_spec_path), "utf8").slice(0, MAX_UI_SPEC); } catch { /* missing doc */ }
      }
      const snaps = this.repo.listSnapshots(task.id);
      const last = snaps[snaps.length - 1];
      const snapshotSummary = last ? summarizeSnapshot(JSON.parse(last.json) as Snapshot) : "(no repository snapshot yet)";
      const messages = this.repo.listMessages(task.id)
        .filter((m) => (job.subtask_id ? m.subtask_id === job.subtask_id : m.subtask_id === null)).slice(-50);
      const prompt = buildPrompt(def, {
        job: { ...spec, input }, task, ...(subtask ? { subtask } : {}), snapshotSummary, messages,
        projectInstructionsNote: "The project's own CLAUDE.md / AGENTS.md (in the repository snapshot) governs code conventions only.",
      });
      let cwd = task.worktree_path && fs.existsSync(task.worktree_path) ? task.worktree_path : null;
      if (!cwd) {
        if (def.access === "write") return { kind: "error", message: "task has no worktree for a write role", raw: "" };
        cwd = project.path; // read-only roles before the worktree exists (refinement)
      }
      const tools = resolveTools(def, project.settings);
      return await this.runner.run({
        system: prompt.system, user: prompt.user, cwd, allowedTools: tools.allowed, disallowedTools: tools.disallowed,
        timeoutMs: settings.guardrails.runTimeoutMin * 60_000, model: settings.modelFor(job.role),
        ...(project.settings.env?.length ? { projectEnv: project.settings.env } : {}),
      });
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
    if (row) await this.runEffect(row);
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
      const msg = (e as Error).message;
      this.repo.db.transaction(() => {
        this.repo.finishEffect(row.id, "failed", msg);
        this.repo.updateTask(row.task_id, { warning: `side effect failed: ${msg}` });
        this.bus.append(row.task_id, "effect_failed", { effectId: row.id, error: msg });
      })();
      return;
    }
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
      if (this.repo.listDecisions({ taskId: row.task_id, status: "open" }).length > 0) {
        this.bus.append(row.task_id, "warning", { message: "a decision is already open; escalation not raised", card: f.card.title });
        return;
      }
      const d = this.repo.insertDecision({ taskId: row.task_id, subtaskId: f.subtaskId ?? null, kind: "escalation", card: f.card, resumeJob: f.resumeJob });
      this.bus.append(row.task_id, "decision_opened", { decisionId: d.id, kind: "escalation" });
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
    for (const row of this.repo.listEffects({ taskId, status: "failed" })) {
      this.repo.db.prepare("UPDATE pending_effects SET status = 'pending', error = NULL WHERE id = ?").run(row.id);
      await this.withTaskLock(taskId, () => this.runEffect({ ...row, status: "pending" }));
    }
    this.wake();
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

  ownerMessage(taskId: string, text: string): Promise<DispatchResult> {
    return this.dispatchLocked(taskId, { type: "owner_message", text }, {
      inTx: (t) => { if (!t.error) this.repo.insertMessage({ taskId, kind: "owner", fromRole: "owner", toRole: "po", body: text }); },
    });
  }

  lock(taskId: string): Promise<DispatchResult> {
    return this.dispatchLocked(taskId, { type: "owner_locked" }, {});
  }

  /** Answer an open escalation decision; the blocked job is re-queued with `input.ownerAnswer`. */
  async answerDecision(decisionId: string, answer: string): Promise<DispatchResult> {
    const d = this.repo.getDecision(decisionId);
    if (!d) return { ok: false, error: `decision not found: ${decisionId}` };
    if (d.status !== "open") return { ok: false, error: `decision ${decisionId} is ${d.status}` };
    if (d.kind !== "escalation") return { ok: false, error: "use approve/sendBack for a final_approval decision" };
    const ev: EngineEvent = { type: "owner_answered", decisionId, answer };
    if (d.resume_job_json) ev.resumeJob = JSON.parse(d.resume_job_json);
    return this.dispatchLocked(d.task_id, ev, {});
  }

  approve(taskId: string): Promise<DispatchResult> {
    return this.dispatchLocked(taskId, { type: "owner_approved" }, {});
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
