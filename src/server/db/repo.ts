import { monotonicFactory } from "ulid";
import type { Db } from "./connection";
import type { ModelTokens } from "../runners/types";
import type {
  AttachmentRow, DecisionCard, GithubContextRow, MemoryEntryRow, MemoryTrigger, DecisionRow, EventRow, JobMode, JobRow, JobSpec, JobStatus, MessageRow, PendingEffectRow, ProjectRow, ProjectSettings,
  Role, RunnerStateRow, RunRow, SnapshotRow, SubtaskRow, SubtaskSpec, SubtaskStage, TaskRow, TaskStage,
} from "../domain/types";

/** Filter of token-usage reads. `from` inclusive, `to` exclusive, both UTC ISO (compared against run_usage.occurred_at). */
export interface UsageFilter { from?: string; to?: string; taskId?: string; role?: string }
/** Summed counters of run_usage rows; `runs` = distinct runs. */
export interface UsageSums { input: number; output: number; cacheRead: number; cacheCreation: number; runs: number }
/** One run_usage row, camelCase. */
export interface UsageRow { runId: string; model: string; provider: string; occurredAt: string; taskId: string | null; role: string;
  input: number; output: number; cacheRead: number; cacheCreation: number }
/** A run of a task with its job's role/mode (token view of TaskDetail). */
export interface TaskRunRow { runId: string; jobId: string; role: string; mode: string; startedAt: string; status: string }

const SUMS = `COALESCE(SUM(input_tokens),0) AS input, COALESCE(SUM(output_tokens),0) AS output,
  COALESCE(SUM(cache_read_tokens),0) AS cacheRead, COALESCE(SUM(cache_creation_tokens),0) AS cacheCreation, COUNT(DISTINCT run_id) AS runs`;
const usageCols = (t = "") => `${t}run_id AS runId, ${t}model AS model, ${t}provider AS provider, ${t}occurred_at AS occurredAt,
  ${t}task_id AS taskId, ${t}role AS role, ${t}input_tokens AS input, ${t}output_tokens AS output,
  ${t}cache_read_tokens AS cacheRead, ${t}cache_creation_tokens AS cacheCreation`;
const USAGE_COLS = usageCols();
/** WHERE clause from fixed fragments only (values are bound), so the time / task indexes stay usable. */
function usageWhere(f: UsageFilter): { sql: string; params: Record<string, string> } {
  const parts: string[] = [];
  const params: Record<string, string> = {};
  if (f.from !== undefined) { parts.push("occurred_at >= @from"); params.from = f.from; }
  if (f.to !== undefined) { parts.push("occurred_at < @to"); params.to = f.to; }
  if (f.taskId !== undefined) { parts.push("task_id = @taskId"); params.taskId = f.taskId; }
  if (f.role !== undefined) { parts.push("role = @role"); params.role = f.role; }
  return { sql: parts.length ? `WHERE ${parts.join(" AND ")}` : "", params };
}
/** Provider of a runner id (run_usage.provider): `claude-cli` -> `claude`; unknown runners keep their id. */
export function providerOfRunner(runner: string): string {
  return runner === "claude-cli" ? "claude" : runner;
}

// Monotonic so ids sort in insertion order even within the same millisecond.
const ulid = monotonicFactory();
const now = () => new Date().toISOString();
const json = (v: unknown) => JSON.stringify(v);

/** Build a parameterised UPDATE from a patch; keys map camelCase -> column via `cols` (whitelist). */
function patchSql(table: string, cols: Record<string, string>, patch: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    const col = cols[k];
    if (!col) throw new Error(`unknown ${table} field: ${k}`);
    sets.push(`${col} = ?`);
    vals.push(v);
  }
  for (const [col, v] of Object.entries(extra)) { sets.push(`${col} = ?`); vals.push(v); }
  return { sql: `UPDATE ${table} SET ${sets.join(", ")} WHERE id = ?`, vals, empty: sets.length === 0 };
}

export class Repo {
  constructor(readonly db: Db) {}

  private update(table: string, id: string, cols: Record<string, string>, patch: Record<string, unknown>, extra?: Record<string, unknown>) {
    const p = patchSql(table, cols, patch, extra);
    if (p.empty) return;
    const r = this.db.prepare(p.sql).run(...p.vals, id);
    if (r.changes === 0) throw new Error(`${table} not found: ${id}`);
  }

  // projects
  insertProject(i: { name: string; path: string; githubRepo: string | null; settings: ProjectSettings }): ProjectRow {
    const id = ulid();
    this.db.prepare("INSERT INTO projects(id,name,path,github_repo,settings_json,created_at) VALUES (?,?,?,?,?,?)")
      .run(id, i.name, i.path, i.githubRepo, json(i.settings), now());
    return this.getProject(id)!;
  }
  getProject(id: string): ProjectRow | undefined {
    return this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | undefined;
  }
  listProjects(): ProjectRow[] {
    return this.db.prepare("SELECT * FROM projects ORDER BY id").all() as ProjectRow[];
  }

  // tasks
  insertTask(i: { projectId: string; title: string; idea: string; pipelineId: string; pipelineVersion: number }): TaskRow {
    const id = ulid(); const t = now();
    this.db.prepare("INSERT INTO tasks(id,project_id,title,idea,pipeline_id,pipeline_version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, i.projectId, i.title, i.idea, i.pipelineId, i.pipelineVersion, t, t);
    return this.getTask(id)!;
  }
  getTask(id: string): TaskRow | undefined {
    return this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
  }
  listTasks(f: { projectId?: string; stage?: TaskStage } = {}): TaskRow[] {
    return this.db.prepare("SELECT * FROM tasks WHERE (@a IS NULL OR project_id = @a) AND (@b IS NULL OR stage = @b) ORDER BY id")
      .all({ a: f.projectId ?? null, b: f.stage ?? null }) as TaskRow[];
  }
  updateTask(id: string, p: {
    verifiedSha?: string | null;
    title?: string; stage?: TaskStage; branch?: string | null; worktreePath?: string | null; specMd?: string | null;
    agentQuestionsThisStep?: number; readyToLock?: number; warning?: string | null; designPath?: string | null;
    uiSpecPath?: string | null; qaReportPath?: string | null; specPath?: string | null; prUrl?: string | null;
    prTitle?: string | null; prBody?: string | null;
  }): void {
    this.update("tasks", id, {
      title: "title", stage: "stage", branch: "branch", worktreePath: "worktree_path", specMd: "spec_md",
      agentQuestionsThisStep: "agent_questions_this_step", readyToLock: "ready_to_lock", warning: "warning",
      designPath: "design_path", uiSpecPath: "ui_spec_path", qaReportPath: "qa_report_path", specPath: "spec_path", prUrl: "pr_url", verifiedSha: "verified_sha",
      prTitle: "pr_title", prBody: "pr_body",
    }, p, { updated_at: now() });
  }

  // subtasks
  insertSubtask(i: { taskId: string; spec: SubtaskSpec }): SubtaskRow {
    const id = ulid(); const s = i.spec;
    this.db.prepare("INSERT INTO subtasks(id,task_id,key,title,spec_json,area,tags_json,depends_on_json) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, i.taskId, s.key, s.title, json(s), s.area, json(s.tags), json(s.dependsOn));
    return this.getSubtask(id)!;
  }
  getSubtask(id: string): SubtaskRow | undefined {
    return this.db.prepare("SELECT * FROM subtasks WHERE id = ?").get(id) as SubtaskRow | undefined;
  }
  listSubtasks(taskId: string): SubtaskRow[] {
    return this.db.prepare("SELECT * FROM subtasks WHERE task_id = ? ORDER BY id").all(taskId) as SubtaskRow[];
  }
  updateSubtask(id: string, p: { stage?: SubtaskStage; stepIndex?: number; loopCount?: number }): void {
    this.update("subtasks", id, { stage: "stage", stepIndex: "step_index", loopCount: "loop_count" }, p);
  }

  // jobs
  insertJob(i: { taskId?: string | null; subtaskId?: string | null; role: Role; mode: JobMode; input: Record<string, unknown>; runner: string; notBefore?: string | null; retryOf?: string | null }): JobRow {
    const id = ulid();
    this.db.prepare("INSERT INTO jobs(id,task_id,subtask_id,role,mode,input_json,runner,not_before,created_at,retry_of) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(id, i.taskId ?? null, i.subtaskId ?? null, i.role, i.mode, json(i.input), i.runner, i.notBefore ?? null, now(), i.retryOf ?? null);
    return this.getJob(id)!;
  }
  getJob(id: string): JobRow | undefined {
    return this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined;
  }
  listJobs(f: { status?: JobStatus; taskId?: string } = {}): JobRow[] {
    return this.db.prepare("SELECT * FROM jobs WHERE (@a IS NULL OR status = @a) AND (@b IS NULL OR task_id = @b) ORDER BY id")
      .all({ a: f.status ?? null, b: f.taskId ?? null }) as JobRow[];
  }
  updateJob(id: string, p: { status?: JobStatus; attempts?: number; notBefore?: string | null; waitReason?: string | null; runner?: string;
    runId?: string | null; commitSha?: string | null; finishedAt?: string | null }): void {
    this.update("jobs", id, { status: "status", attempts: "attempts", notBefore: "not_before", waitReason: "wait_reason", runner: "runner",
      runId: "run_id", commitSha: "commit_sha", finishedAt: "finished_at" }, p);
  }

  // runs
  /** `startedAt` lets the engine use its injected clock (guardrails count runs by started_at). */
  insertRun(i: { jobId: string; runner: string; promptVersion?: string | null; startedAt?: string; modelRequested?: string | null; policyVersion?: string | null }): RunRow {
    const id = ulid();
    this.db.prepare("INSERT INTO runs(id,job_id,runner,prompt_version,started_at,model_requested,policy_version) VALUES (?,?,?,?,?,?,?)")
      .run(id, i.jobId, i.runner, i.promptVersion ?? null, i.startedAt ?? now(), i.modelRequested ?? null, i.policyVersion ?? null);
    return this.getRun(id)!;
  }
  getRun(id: string): RunRow | undefined {
    return this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
  }
  listRunsSince(startedAt: string): RunRow[] {
    return this.db.prepare("SELECT * FROM runs WHERE started_at >= ? ORDER BY started_at").all(startedAt) as RunRow[];
  }
  /** Runs started at or after `startedAt` with their task and job mode (for usage guardrails), oldest first. */
  listRunStartsSince(startedAt: string): { started_at: string; task_id: string | null; mode: JobMode }[] {
    return this.db.prepare("SELECT r.started_at, j.task_id, j.mode FROM runs r JOIN jobs j ON j.id = r.job_id WHERE r.started_at >= ? ORDER BY r.started_at")
      .all(startedAt) as { started_at: string; task_id: string | null; mode: JobMode }[];
  }
  /** Number of agent runs ever started for a task's jobs. */
  countTaskRuns(taskId: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM runs r JOIN jobs j ON j.id = r.job_id WHERE j.task_id = ?").get(taskId) as { n: number }).n;
  }
  listRuns(jobId: string): RunRow[] {
    return this.db.prepare("SELECT * FROM runs WHERE job_id = ? ORDER BY id").all(jobId) as RunRow[];
  }
  updateRun(id: string, p: { status?: string; endedAt?: string | null; exitCode?: number | null; rawOutput?: string | null; result?: unknown; usage?: unknown;
    modelObserved?: string | null; cliVersion?: string | null }): void {
    this.update("runs", id, { status: "status", endedAt: "ended_at", exitCode: "exit_code", rawOutput: "raw_output", result: "result_json", usage: "usage_json",
      modelObserved: "model_observed", cliVersion: "cli_version" },
      { ...p, result: p.result === undefined ? undefined : json(p.result), usage: p.usage === undefined ? undefined : json(p.usage) });
  }

  // run_usage (token accounting, design 2026-12-01 §7)
  /**
   * Replace the run's token rows (idempotent). task_id / role / occurred_at (= ended_at, else started_at)
   * are copied from the run and its job; task_id stays NULL for a job without task. Unknown run: no-op.
   * Runs in a savepoint when called inside the caller's transaction (the scheduler isolates failures).
   */
  replaceRunUsage(runId: string, rows: readonly ModelTokens[]): void {
    this.db.transaction(() => {
      const r = this.db.prepare(`SELECT r.runner, COALESCE(r.ended_at, r.started_at) AS occurred_at, j.task_id, j.role
        FROM runs r JOIN jobs j ON j.id = r.job_id WHERE r.id = ?`).get(runId) as
        { runner: string; occurred_at: string; task_id: string | null; role: string } | undefined;
      if (!r) return;
      this.db.prepare("DELETE FROM run_usage WHERE run_id = ?").run(runId);
      const merged = new Map<string, ModelTokens>();
      for (const x of rows) {
        const m = merged.get(x.model);
        merged.set(x.model, m ? { model: x.model, input: m.input + x.input, output: m.output + x.output,
          cacheRead: m.cacheRead + x.cacheRead, cacheCreation: m.cacheCreation + x.cacheCreation } : { ...x });
      }
      const ins = this.db.prepare(`INSERT INTO run_usage(run_id,model,provider,occurred_at,task_id,role,
        input_tokens,output_tokens,cache_read_tokens,cache_creation_tokens) VALUES (?,?,?,?,?,?,?,?,?,?)`);
      for (const m of merged.values()) {
        ins.run(runId, m.model, providerOfRunner(r.runner), r.occurred_at, r.task_id, r.role, m.input, m.output, m.cacheRead, m.cacheCreation);
      }
    })();
  }
  /** Token rows of one run, primary model first (same order as pickPrimaryModel). */
  listRunUsage(runId: string): UsageRow[] {
    return this.db.prepare(`SELECT ${USAGE_COLS} FROM run_usage WHERE run_id = ?
      ORDER BY output_tokens DESC, input_tokens + cache_read_tokens + cache_creation_tokens DESC, model`).all(runId) as UsageRow[];
  }
  /** Token rows matching the filter, oldest first (bucketing happens in TS, in local time). */
  usageRows(f: UsageFilter = {}): UsageRow[] {
    const w = usageWhere(f);
    return this.db.prepare(`SELECT ${USAGE_COLS} FROM run_usage ${w.sql} ORDER BY occurred_at, run_id, model`).all(w.params) as UsageRow[];
  }
  usageTotals(f: UsageFilter = {}): UsageSums {
    const w = usageWhere(f);
    return this.db.prepare(`SELECT ${SUMS} FROM run_usage ${w.sql}`).get(w.params) as UsageSums;
  }
  /** Sums per role (roles with usage only). */
  usageByRole(f: UsageFilter = {}): (UsageSums & { role: string })[] {
    const w = usageWhere(f);
    return this.db.prepare(`SELECT role, ${SUMS} FROM run_usage ${w.sql} GROUP BY role`).all(w.params) as (UsageSums & { role: string })[];
  }
  /** All runs of a task's jobs with role/mode, by start time. */
  listTaskRuns(taskId: string): TaskRunRow[] {
    return this.db.prepare(`SELECT r.id AS runId, r.job_id AS jobId, j.role, j.mode, r.started_at AS startedAt, r.status
      FROM runs r JOIN jobs j ON j.id = r.job_id WHERE j.task_id = ? ORDER BY r.started_at, r.id`).all(taskId) as TaskRunRow[];
  }
  /** Token rows of all runs of a task's jobs (joined through jobs, so it does not rely on the denormalised task_id). */
  usageRowsForTaskRuns(taskId: string): UsageRow[] {
    return this.db.prepare(`SELECT ${usageCols("u.")}
      FROM run_usage u JOIN runs r ON r.id = u.run_id JOIN jobs j ON j.id = r.job_id WHERE j.task_id = ?
      ORDER BY u.run_id, u.output_tokens DESC, u.input_tokens + u.cache_read_tokens + u.cache_creation_tokens DESC, u.model`).all(taskId) as UsageRow[];
  }

  // messages
  insertMessage(i: { taskId: string; subtaskId?: string | null; kind: string; fromRole?: string | null; toRole?: string | null; body: string }): MessageRow {
    const id = ulid();
    this.db.prepare("INSERT INTO messages(id,task_id,subtask_id,kind,from_role,to_role,body,created_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, i.taskId, i.subtaskId ?? null, i.kind, i.fromRole ?? null, i.toRole ?? null, i.body, now());
    return this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow;
  }
  listMessages(taskId: string): MessageRow[] {
    return this.db.prepare("SELECT * FROM messages WHERE task_id = ? ORDER BY created_at, id").all(taskId) as MessageRow[];
  }

  // attachments (chat uploads; message_id NULL = staged)
  newAttachmentId(): string { return ulid(); }
  insertAttachment(i: { id: string; taskId: string; name: string; kind: AttachmentRow["kind"]; mime: string; ext: string; sizeBytes: number; sha256: string }): AttachmentRow {
    this.db.prepare("INSERT INTO attachments(id,task_id,name,kind,mime,ext,size_bytes,sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(i.id, i.taskId, i.name, i.kind, i.mime, i.ext, i.sizeBytes, i.sha256, now());
    return this.getAttachment(i.id)!;
  }
  /** Insert unless the task already has `maxStaged` unsent attachments (check + insert in one transaction). Returns undefined when full. */
  insertAttachmentIfRoom(i: Parameters<Repo["insertAttachment"]>[0], maxStaged: number): AttachmentRow | undefined {
    return this.db.transaction(() => this.countStagedAttachments(i.taskId) >= maxStaged ? undefined : this.insertAttachment(i))();
  }
  getAttachment(id: string): AttachmentRow | undefined {
    return this.db.prepare("SELECT * FROM attachments WHERE id = ?").get(id) as AttachmentRow | undefined;
  }
  /** Claimed (sent) attachments of a task, oldest first; staged ones are excluded. */
  listAttachments(taskId: string): AttachmentRow[] {
    return this.db.prepare("SELECT * FROM attachments WHERE task_id = ? AND message_id IS NOT NULL ORDER BY id").all(taskId) as AttachmentRow[];
  }
  countStagedAttachments(taskId: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM attachments WHERE task_id = ? AND message_id IS NULL").get(taskId) as { n: number }).n;
  }
  /** Attach staged rows of `taskId` to `messageId`; returns how many were claimed (caller compares with ids.length). */
  claimAttachments(taskId: string, messageId: string, ids: string[], claimedAt: string = now()): number {
    if (ids.length === 0) return 0;
    const q = ids.map(() => "?").join(",");
    return this.db.prepare(`UPDATE attachments SET message_id = ?, claimed_at = ? WHERE task_id = ? AND message_id IS NULL AND id IN (${q})`)
      .run(messageId, claimedAt, taskId, ...ids).changes;
  }
  deleteAttachment(id: string): void {
    this.db.prepare("DELETE FROM attachments WHERE id = ?").run(id);
  }
  /** Staged rows created before `before`, or whose task is no longer refining. */
  listStaleStaged(before: string): AttachmentRow[] {
    return this.db.prepare(`SELECT a.* FROM attachments a JOIN tasks t ON t.id = a.task_id
      WHERE a.message_id IS NULL AND (a.created_at < ? OR t.stage <> 'refining') ORDER BY a.id`).all(before) as AttachmentRow[];
  }

  // decisions
  insertDecision(i: { taskId: string; subtaskId?: string | null; kind: string; card: DecisionCard | { summaryMarkdown: string }; resumeJob?: JobSpec | null; reviewedSha?: string | null }): DecisionRow {
    const id = ulid();
    this.db.prepare("INSERT INTO decisions(id,task_id,subtask_id,kind,card_json,created_at,resume_job_json,reviewed_sha) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, i.taskId, i.subtaskId ?? null, i.kind, json(i.card), now(), i.resumeJob ? json(i.resumeJob) : null, i.reviewedSha ?? null);
    return this.getDecision(id)!;
  }
  getDecision(id: string): DecisionRow | undefined {
    return this.db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as DecisionRow | undefined;
  }
  listDecisions(f: { status?: string; taskId?: string } = {}): DecisionRow[] {
    return this.db.prepare("SELECT * FROM decisions WHERE (@a IS NULL OR status = @a) AND (@b IS NULL OR task_id = @b) ORDER BY id")
      .all({ a: f.status ?? null, b: f.taskId ?? null }) as DecisionRow[];
  }
  updateDecision(id: string, p: { status?: string; answer?: unknown; answeredAt?: string | null }): void {
    this.update("decisions", id, { status: "status", answer: "answer_json", answeredAt: "answered_at" },
      { ...p, answer: p.answer === undefined ? undefined : json(p.answer) });
  }

  // events (appended only through EventBus)
  listEvents(taskId: string): EventRow[] {
    return this.db.prepare("SELECT * FROM events WHERE task_id = ? ORDER BY id").all(taskId) as EventRow[];
  }

  // snapshots
  insertSnapshot(i: { taskId: string; phase: string; json: unknown }): SnapshotRow {
    const id = ulid();
    this.db.prepare("INSERT INTO snapshots(id,task_id,phase,json,created_at) VALUES (?,?,?,?,?)")
      .run(id, i.taskId, i.phase, json(i.json), now());
    return this.db.prepare("SELECT * FROM snapshots WHERE id = ?").get(id) as SnapshotRow;
  }
  listSnapshots(taskId: string): SnapshotRow[] {
    return this.db.prepare("SELECT * FROM snapshots WHERE task_id = ? ORDER BY id").all(taskId) as SnapshotRow[];
  }

  // pending_effects (outbox)
  insertEffect(i: { taskId: string; jobId?: string | null; payload: unknown }): PendingEffectRow {
    const id = ulid();
    this.db.prepare("INSERT INTO pending_effects(id,task_id,job_id,payload_json,created_at) VALUES (?,?,?,?,?)")
      .run(id, i.taskId, i.jobId ?? null, json(i.payload), now());
    return this.db.prepare("SELECT * FROM pending_effects WHERE id = ?").get(id) as PendingEffectRow;
  }
  listEffects(f: { status?: string; taskId?: string } = {}): PendingEffectRow[] {
    return this.db.prepare("SELECT * FROM pending_effects WHERE (@a IS NULL OR status = @a) AND (@b IS NULL OR task_id = @b) ORDER BY id")
      .all({ a: f.status ?? null, b: f.taskId ?? null }) as PendingEffectRow[];
  }
  /** Persist progress inside a pending row (chosen file date, a blocked-commit outcome) so a re-run reuses it. */
  updateEffectPayload(id: string, payload: unknown): void {
    this.db.prepare("UPDATE pending_effects SET payload_json = ? WHERE id = ?").run(json(payload), id);
  }
  finishEffect(id: string, status: "done" | "failed" | "cancelled", error?: string): void {
    this.db.prepare("UPDATE pending_effects SET status = ?, error = ?, finished_at = ? WHERE id = ?").run(status, error ?? null, now(), id);
  }

  // memory_entries (outbox projected into <data>/projects/<id>/memory.md by MemoryStore)
  newMemoryEntryId(): string { return ulid(); }
  /** Insert a pending entry. A second entry for the same job is ignored (crash replay); returns whether it was inserted. */
  insertMemoryEntry(i: { id: string; projectId: string; taskId: string | null; jobId: string | null; trigger: MemoryTrigger; source: "agent" | "engine"; bodyMd: string; createdAt?: string }): boolean {
    return this.db.prepare(`INSERT INTO memory_entries(id,project_id,task_id,job_id,trigger,source,body_md,created_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT DO NOTHING`).run(i.id, i.projectId, i.taskId, i.jobId, i.trigger, i.source, i.bodyMd, i.createdAt ?? now()).changes > 0;
  }
  getMemoryEntry(id: string): MemoryEntryRow | undefined {
    return this.db.prepare("SELECT * FROM memory_entries WHERE id = ?").get(id) as MemoryEntryRow | undefined;
  }
  listMemoryEntries(projectId: string): MemoryEntryRow[] {
    return this.db.prepare("SELECT * FROM memory_entries WHERE project_id = ? ORDER BY id").all(projectId) as MemoryEntryRow[];
  }
  /** Pending entries (oldest first), of one project or of all. */
  listPendingMemoryEntries(projectId?: string): MemoryEntryRow[] {
    return this.db.prepare("SELECT * FROM memory_entries WHERE status = 'pending' AND (@p IS NULL OR project_id = @p) ORDER BY id")
      .all({ p: projectId ?? null }) as MemoryEntryRow[];
  }
  markMemoryEntryApplied(id: string, at: string = now()): void {
    this.db.prepare("UPDATE memory_entries SET status = 'applied', applied_at = ? WHERE id = ? AND status = 'pending'").run(at, id);
  }

  // github_context (cache of the last fetch per project)
  getGithubContext(projectId: string): GithubContextRow | undefined {
    return this.db.prepare("SELECT * FROM github_context WHERE project_id = ?").get(projectId) as GithubContextRow | undefined;
  }
  /** Record an attempt: on success replace the data; on error keep the last good data. */
  upsertGithubContext(i: { projectId: string; attemptedAt: string } & ({ ok: true; issues: unknown[]; prs: unknown[] } | { ok: false; error: string })): void {
    if (i.ok) {
      this.db.prepare(`INSERT INTO github_context(project_id,status,attempted_at,last_ok_at,error,issues_json,prs_json) VALUES (?,'ok',?,?,NULL,?,?)
        ON CONFLICT(project_id) DO UPDATE SET status='ok', attempted_at=excluded.attempted_at, last_ok_at=excluded.last_ok_at, error=NULL,
          issues_json=excluded.issues_json, prs_json=excluded.prs_json`)
        .run(i.projectId, i.attemptedAt, i.attemptedAt, json(i.issues), json(i.prs));
    } else {
      this.db.prepare(`INSERT INTO github_context(project_id,status,attempted_at,error) VALUES (?,'error',?,?)
        ON CONFLICT(project_id) DO UPDATE SET status='error', attempted_at=excluded.attempted_at, error=excluded.error`)
        .run(i.projectId, i.attemptedAt, i.error);
    }
  }

  // runner_state
  getRunnerState(runner: string): RunnerStateRow | undefined {
    return this.db.prepare("SELECT * FROM runner_state WHERE runner = ?").get(runner) as RunnerStateRow | undefined;
  }
  setRunnerState(runner: string, s: { pausedUntil: string; backoffLevel: number }): string {
    const result = this.db.prepare(`INSERT INTO runner_state(runner, paused_until, backoff_level, pause_generation)
      VALUES (?, ?, ?, 1)
      ON CONFLICT(runner) DO UPDATE SET
        paused_until = MAX(COALESCE(runner_state.paused_until, excluded.paused_until), excluded.paused_until),
        backoff_level = excluded.backoff_level,
        pause_generation = runner_state.pause_generation + 1
      RETURNING paused_until`).get(runner, s.pausedUntil, s.backoffLevel) as { paused_until: string };
    return result.paused_until;
  }
  clearRunnerPause(runner: string, generation: number): void {
    this.db.prepare(`UPDATE runner_state SET paused_until = NULL, backoff_level = 0
      WHERE runner = ? AND pause_generation = ? AND paused_until IS NOT NULL`).run(runner, generation);
  }

  // settings
  getSetting<T = unknown>(key: string): T | undefined {
    const r = this.db.prepare("SELECT value_json FROM settings WHERE key = ?").get(key) as { value_json: string } | undefined;
    return r ? (JSON.parse(r.value_json) as T) : undefined;
  }
  setSetting(key: string, value: unknown): void {
    this.db.prepare("INSERT INTO settings(key,value_json) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json").run(key, json(value));
  }
}
