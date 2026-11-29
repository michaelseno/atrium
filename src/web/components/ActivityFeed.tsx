import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import * as api from "../api";
import { excerpt, formatFull, isTerminal, relTime, stageLabel, waitReasonText } from "../format";
import { roleName } from "../roles";
import { useShell } from "../shell/ShellContext";
import { useNow } from "../useNow";
import { useStream, type StreamEvent } from "../useStream";

export interface FeedEvent { id: number; taskId: string | null; type: string; payload?: unknown; createdAt?: string }
export interface FeedLine { text: string; tone?: "failed" | "needs" }

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const SHOWN = new Set([
  "stage_changed", "job_started", "job_finished", "job_failed", "job_waiting", "decision_opened", "decision_answered",
  "commit", "subtask_created", "runner_paused", "warning",
]);
const KEEP = 8;

/** Plain-text sentence for one event (spec §7.2 activity feed), or null when the type is not shown. */
export function feedSentence(e: FeedEvent, taskTitle: string): FeedLine | null {
  if (!SHOWN.has(e.type)) return null;
  const p = (e.payload ?? {}) as Record<string, unknown>;
  const role = roleName(str(p.role) || null);
  switch (e.type) {
    case "stage_changed": return { text: `${taskTitle} moved to ${stageLabel(str(p.to))}` };
    case "job_started": return { text: `${role} started on ${taskTitle}` };
    case "job_finished": {
      const s = str(p.status);
      if (s === "changes_requested") return { text: `${role} asked for changes on ${taskTitle}` };
      if (s === "question") return { text: `${role} asked a question` };
      if (s === "blocked") return { text: `${role} is blocked on ${taskTitle}` };
      const summary = str(p.summary);
      return { text: summary ? `${role} finished: ${excerpt(summary, 90)}` : `${role} finished on ${taskTitle}` };
    }
    case "job_failed": return { text: `${role} failed on ${taskTitle}`, tone: "failed" };
    case "job_waiting": return { text: `${role} is waiting (${waitReasonText(str(p.reason) || undefined)})` };
    case "decision_opened": return { text: `${taskTitle} needs you`, tone: "needs" };
    case "decision_answered": return { text: `You answered on ${taskTitle}` };
    case "commit": return { text: `Commit ${str(p.sha).slice(0, 7)} on ${taskTitle}` };
    case "subtask_created": return { text: `Architect added subtask “${str(p.title)}”` };
    case "runner_paused": return { text: "Claude paused" };
    case "warning": return { text: `Warning on ${taskTitle}: ${excerpt(str(p.message), 90)}` };
    default: return null;
  }
}

/** Recent cross-task events (Home). Bootstrapped from timelines, then live from the stream. Not a live region. */
export function ActivityFeed() {
  const { tasks } = useShell();
  const now = useNow();
  const [events, setEvents] = useState<FeedEvent[] | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const titles = useMemo(() => new Map((tasks.data ?? []).map((t) => [t.id, t.title])), [tasks.data]);
  const loadedTasks = tasks.data !== undefined;

  const bootstrap = useCallback(() => {
    const list = tasks.data ?? [];
    const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
    const ids = [
      ...list.filter((t) => !isTerminal(t.stage)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 5),
      ...list.filter((t) => t.stage === "pr_opened" && t.updatedAt >= dayAgo),
    ].map((t) => t.id);
    const mine = ++seq.current;
    setError(null);
    Promise.all(ids.map((id) => api.getTimeline(id))).then(
      (all) => {
        if (mine !== seq.current) return;
        const evs = all.flatMap((items) => (Array.isArray(items) ? items : []))
          .flatMap((i) => (i.source === "event" ? [i.event] : []));
        setEvents((cur) => merge(cur ?? [], evs));
      },
      (e: unknown) => { if (mine === seq.current) setError(e instanceof Error ? e.message : String(e)); },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tasks.data]);

  // Bootstrap once tasks are known (and again after a stream reconnect).
  const booted = useRef(false);
  useEffect(() => {
    if (!loadedTasks || booted.current) return;
    booted.current = true;
    bootstrap();
  }, [loadedTasks, bootstrap]);
  useStream(
    (e: StreamEvent) => { if (SHOWN.has(e.type)) setEvents((cur) => merge(cur ?? [], [e])); },
    () => bootstrap(),
  );

  const shown = (events ?? [])
    .map((e) => ({ e, line: feedSentence(e, e.taskId ? (titles.get(e.taskId) ?? "a task") : "a task") }))
    .filter((x): x is { e: FeedEvent; line: FeedLine } => x.line !== null)
    .slice(0, KEEP);

  if (error && events === undefined) {
    return (
      <div role="alert" className="notice notice-error">
        <p className="notice-text">Couldn't load activity.</p>
        <button type="button" className="btn" onClick={bootstrap}>Retry</button>
      </div>
    );
  }
  if (events === undefined) {
    return (
      <div aria-busy="true" className="stack" style={{ gap: 8 }}>
        <span className="visually-hidden">Loading activity…</span>
        {[0, 1, 2, 3].map((i) => <div key={i} className="skeleton skeleton-line" aria-hidden="true" style={{ height: 36 }} />)}
      </div>
    );
  }
  if (shown.length === 0) return <p className="needs-strip">No recent activity yet.</p>;
  return (
    <ol className="feed" aria-label="Recent activity">
      {shown.map(({ e, line }) => {
        const at = e.createdAt ?? "";
        const cls = `feed-text${line.tone ? ` feed-${line.tone}` : ""}`;
        return (
          <li key={e.id}>
            <time dateTime={at} title={at ? formatFull(at) : undefined}>{at ? relTime(at, now) : "now"}</time>
            {e.taskId ? <Link className={cls} to={`/tasks/${e.taskId}`}>{line.text}</Link> : <span className={cls}>{line.text}</span>}
          </li>
        );
      })}
    </ol>
  );
}

function merge(cur: FeedEvent[], add: FeedEvent[]): FeedEvent[] {
  const byId = new Map<number, FeedEvent>();
  for (const e of [...cur, ...add]) if (SHOWN.has(e.type)) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => b.id - a.id).slice(0, 50);
}
