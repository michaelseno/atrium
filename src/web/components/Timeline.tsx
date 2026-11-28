import type { ReactNode } from "react";
import type { TaskEvent, TimelineItem } from "../api";
import { Markdown } from "./Markdown";
import { RunViewer } from "./RunViewer";

const str = (v: unknown): string => (typeof v === "string" ? v : "");

function describe(e: TaskEvent): { text: string; tag?: string } {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  const role = str(p.role);
  switch (e.type) {
    case "task_created": return { text: "Task created" };
    case "stage_changed": return { text: `Stage: ${str(p.from)} → ${str(p.to)}` };
    case "job_started": return { text: `${role || "agent"} started` };
    case "job_finished": return { text: `${role || "agent"} finished (${str(p.status)}): ${str(p.summary)}` };
    case "job_failed": return { text: `${role || "agent"} job failed: ${str(p.error)}`, tag: "Failed" };
    case "job_waiting": return { text: `${role || "agent"} waiting (${str(p.reason)})`, tag: "Waiting" };
    case "job_superseded": return { text: "A job was replaced by a newer one", tag: "Superseded" };
    case "stale_result_dropped": return { text: "A stale result was dropped", tag: "Superseded" };
    case "job_cancelled": return { text: `${role || "agent"} job cancelled${p.wasRunning ? " while running" : ""}`, tag: "Cancelled" };
    case "decision_opened": return { text: "Decision opened" };
    case "decision_answered": return { text: "Decision answered" };
    case "subtask_created": return { text: `Subtask created: ${str(p.title)}` };
    case "commit": return { text: `Commit ${str(p.sha).slice(0, 7)}: ${str(p.message)}` };
    case "warning": return { text: `Warning: ${str(p.message)}`, tag: "Warning" };
    default: return { text: e.type.replace(/_/g, " ") };
  }
}

export function Timeline({ items }: { items: TimelineItem[] }) {
  if (items.length === 0) return <p className="muted">Nothing has happened yet.</p>;
  return (
    <ol className="timeline" aria-label="Timeline">
      {items.map((it) => {
        const key = it.source === "event" ? `e${it.event.id}` : `m${it.message.id}`;
        let body: ReactNode;
        if (it.source === "message") {
          body = (
            <>
              <strong>{it.message.fromRole || "unknown"}</strong>
              <Markdown source={it.message.body} />
            </>
          );
        } else {
          const d = describe(it.event);
          const runId = it.event.type === "job_started" ? str((it.event.payload as Record<string, unknown> | null)?.runId) : "";
          body = (
            <>
              {d.tag && <span className={`tag tag-${d.tag.toLowerCase()}`}>{d.tag}</span>} <span>{d.text}</span>
              {runId && <RunViewer runId={runId} />}
            </>
          );
        }
        return (
          <li key={key} className="timeline-item">
            <time className="small muted" dateTime={it.at}>{new Date(it.at).toLocaleString()}</time>
            <div>{body}</div>
          </li>
        );
      })}
    </ol>
  );
}
