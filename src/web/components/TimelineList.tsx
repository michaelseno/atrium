import type { ReactNode } from "react";
import type { TaskEvent, TimelineItem, TokenCounts } from "../api";
import { formatClock, formatDuration, formatFull, formatTokens, formatTokensFull, sha7, stageLabel, tokenTotal, waitReasonText } from "../format";
import { modeLabel, roleName } from "../roles";
import { Icon, type IconName } from "./icons";
import { Markdown } from "./Markdown";
import { RoleAvatar } from "./RoleAvatar";
import { RunViewer } from "./RunViewer";
import { StatusPill, type Status } from "./StatusPill";

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const pay = (e: TaskEvent): Record<string, unknown> => (e.payload ?? {}) as Record<string, unknown>;

const END_TYPES = new Set(["job_finished", "job_failed", "job_cancelled", "job_superseded"]);
// Compact system rows shown by default: decision_opened/answered, commit, warning, verification, pr_opened, pr_failed,
// engine_error, job_waiting — and any unknown type (rendered generically).
/** Hidden unless "Show system details" is on. */
const HIDDEN_SYSTEM = new Set([
  "job_enqueued", "snapshot", "worktree_ready", "doc_written", "spec_written", "effect_failed", "job_recovered",
  "stale_result_dropped", "transition_error", "commit_empty", "commit_blocked", "commit_failed", "job_unparseable",
  "subtask_created", "task_created",
]);

type Row =
  | { kind: "job"; key: string; jobId: string; start?: TaskEvent; end?: TaskEvent }
  | { kind: "message"; key: string; item: Extract<TimelineItem, { source: "message" }> }
  | { kind: "divider"; key: string; event: TaskEvent }
  | { kind: "system"; key: string; event: TaskEvent; hidden: boolean };

/** Group job start/end events by `payload.jobId`; keep chronological order (oldest first). */
export function buildRows(items: TimelineItem[]): Row[] {
  const rows: Row[] = [];
  const jobs = new Map<string, Extract<Row, { kind: "job" }>>();
  for (const it of items) {
    if (it.source === "message") { rows.push({ kind: "message", key: `m${it.message.id}`, item: it }); continue; }
    const e = it.event;
    const jobId = str(pay(e).jobId);
    if (e.type === "job_started" && jobId) {
      const row = { kind: "job" as const, key: `j${jobId}`, jobId, start: e };
      jobs.set(jobId, row);
      rows.push(row);
    } else if (END_TYPES.has(e.type) && jobId) {
      const row = jobs.get(jobId);
      if (row && !row.end) row.end = e;
      else {
        const r = { kind: "job" as const, key: `j${jobId}-${e.id}`, jobId, end: e };
        if (!row) jobs.set(jobId, r);
        rows.push(r);
      }
    } else if (e.type === "stage_changed") {
      rows.push({ kind: "divider", key: `e${e.id}`, event: e });
    } else {
      rows.push({ kind: "system", key: `e${e.id}`, event: e, hidden: HIDDEN_SYSTEM.has(e.type) });
    }
  }
  return rows;
}

function jobStatus(end: TaskEvent | undefined): { status: Status; label: string } {
  if (!end) return { status: "working", label: "Running" };
  if (end.type === "job_failed") return { status: "failed", label: "Failed" };
  if (end.type === "job_cancelled") return { status: "idle", label: "Cancelled" };
  if (end.type === "job_superseded") return { status: "idle", label: "Superseded" };
  switch (str(pay(end).status)) {
    case "done": return { status: "done", label: "Done" };
    case "changes_requested": return { status: "waiting", label: "Changes requested" };
    case "question": return { status: "queued", label: "Question" };
    case "blocked": return { status: "failed", label: "Blocked" };
    default: return { status: "idle", label: str(pay(end).status) || "Finished" };
  }
}

function systemText(e: TaskEvent): { icon: IconName; text: string } {
  const p = pay(e);
  switch (e.type) {
    case "decision_opened": return { icon: "inbox", text: "A decision was opened — it needs you" };
    case "decision_answered": return { icon: "check", text: "You answered a decision" };
    case "commit": return { icon: "check", text: `Commit ${sha7(str(p.sha))}${str(p.message) ? `: ${str(p.message)}` : ""}` };
    case "warning": return { icon: "alert", text: `Warning: ${str(p.message)}` };
    case "verification": return { icon: p.passed ? "check" : "x", text: p.passed ? "Tests passed" : "Tests failed" };
    case "pr_opened": return { icon: "external", text: "Pull request opened" };
    case "pr_failed": return { icon: "x", text: `Opening the pull request failed${str(p.error) ? `: ${str(p.error)}` : ""}` };
    case "engine_error": return { icon: "alert", text: `Engine error${str(p.error) ? `: ${str(p.error)}` : ""}` };
    case "job_waiting": {
      const until = str(p.notBefore);
      return { icon: "pause", text: `${roleName(str(p.role) || null)} is waiting (${waitReasonText(str(p.reason) || undefined)})${until ? ` until ${formatClock(until)}` : ""}` };
    }
    case "task_created": return { icon: "gear", text: "Task created" };
    case "subtask_created": return { icon: "gear", text: `Subtask created: ${str(p.title)}` };
    case "stale_result_dropped": return { icon: "gear", text: "A stale result was superseded and dropped" };
    case "job_cancelled": return { icon: "gear", text: `${roleName(str(p.role) || null)} job cancelled` };
    default: return { icon: "gear", text: e.type.replace(/_/g, " ") };
  }
}

function Time({ at }: { at: string }) {
  return <time className="tl-time" dateTime={at} title={formatFull(at)}>{formatClock(at)}</time>;
}

function JobRow({ row, now, tokens }: { row: Extract<Row, { kind: "job" }>; now: number; tokens?: TokenCounts }) {
  const sp = row.start ? pay(row.start) : {};
  const ep = row.end ? pay(row.end) : {};
  const role = str(sp.role) || str(ep.role);
  const mode = modeLabel(str(sp.mode) || str(ep.mode) || undefined);
  const { status, label } = jobStatus(row.end);
  const runId = str(sp.runId);
  const startAt = row.start?.createdAt;
  const endAt = row.end?.createdAt;
  const duration = startAt && endAt ? formatDuration(Date.parse(endAt) - Date.parse(startAt))
    : startAt && !row.end ? `running · ${formatDuration(now - Date.parse(startAt)).replace(/ \d+s$/, "")}` : "";
  const summary = row.end?.type === "job_failed" ? str(ep.error) : str(ep.summary);
  return (
    <li className="tl-item" data-kind="job" data-job={row.jobId}>
      <RoleAvatar role={role || "agent"} ring={!row.end ? "working" : undefined} />
      <div className="tl-body">
        <div className="tl-head">
          <strong>{roleName(role || null)}</strong>
          {mode && <span className="muted small">{mode}</span>}
          <StatusPill status={status} label={label} />
          {duration && <span className="mono small muted">{duration}</span>}
          {tokens && tokenTotal(tokens) > 0 && (
            <span
              className="mono small muted tk-run"
              title={`Input ${formatTokensFull(tokens.input)} · Output ${formatTokensFull(tokens.output)} · Cache read ${formatTokensFull(tokens.cacheRead)} · Cache creation ${formatTokensFull(tokens.cacheCreation)}`}
            >
              {formatTokens(tokenTotal(tokens))} tokens
            </span>
          )}
          <Time at={(row.start ?? row.end)!.createdAt} />
        </div>
        {summary && <p className="small">{summary}</p>}
        {runId && <RunViewer runId={runId} />}
      </div>
    </li>
  );
}

/** Task detail timeline (spec §7.2): job rows, chat-like messages, stage dividers and system rows. */
export function TimelineList({ items, showSystem, now, runTokens }: {
  items: TimelineItem[]; showSystem: boolean; now: number;
  /** Token totals by run id (from the task usage endpoint); shown on job rows whose `runId` matches. */
  runTokens?: ReadonlyMap<string, TokenCounts>;
}) {
  const rows = buildRows(items).filter((r) => r.kind !== "system" || !r.hidden || showSystem);
  if (rows.length === 0) return <p className="muted">Nothing has happened yet.</p>;
  return (
    <ol className="timeline" aria-label="Timeline">
      {rows.map((r): ReactNode => {
        if (r.kind === "job") {
          const runId = r.start ? str(pay(r.start).runId) : "";
          return <JobRow key={r.key} row={r} now={now} tokens={runId ? runTokens?.get(runId) : undefined} />;
        }
        if (r.kind === "divider") {
          return (
            <li key={r.key} className="tl-divider" data-kind="stage">
              Stage: {stageLabel(str(pay(r.event).to))}
            </li>
          );
        }
        if (r.kind === "message") {
          const m = r.item.message;
          const mine = m.fromRole === "owner";
          return (
            <li key={r.key} className="tl-item" data-kind="message">
              <RoleAvatar role={m.fromRole || "agent"} />
              <div className="tl-body">
                <div className="tl-head">
                  <strong>{mine ? "You" : roleName(m.fromRole)}</strong>
                  {m.toRole && <span className="muted small">→ {m.toRole === "owner" ? "You" : roleName(m.toRole)}</span>}
                  <Time at={m.createdAt} />
                </div>
                {mine ? <p style={{ whiteSpace: "pre-wrap" }}>{m.body}</p> : <Markdown source={m.body} baseLevel={4} />}
              </div>
            </li>
          );
        }
        const s = systemText(r.event);
        return (
          <li key={r.key} className="tl-item tl-system" data-kind="system" data-type={r.event.type}>
            <Icon name={s.icon} />
            <div className="tl-body"><p>{s.text}</p></div>
            <Time at={r.event.createdAt} />
          </li>
        );
      })}
      <li id="timeline-end" className="visually-hidden" tabIndex={-1}>End of timeline</li>
    </ol>
  );
}
