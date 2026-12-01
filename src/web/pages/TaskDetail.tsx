import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import * as api from "../api";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Icon } from "../components/icons";
import { NeedsYouCard } from "../components/needs/NeedsYouCard";
import { NowLine } from "../components/NowLine";
import { PageState, Skeleton } from "../components/PageState";
import { PageTitle } from "../components/PageTitle";
import { StepProgress } from "../components/StepProgress";
import { SubtaskCard } from "../components/SubtaskCard";
import { TimelineList } from "../components/TimelineList";
import { TaskTokensCard } from "../components/TokenUsage";
import { formatFull, isTerminal, safeUrl, stageStep } from "../format";
import { errText, useAction } from "../needs";
import { nowLine } from "../nowline";
import { buildNeedsYou, sortNeeds, useShell } from "../shell/ShellContext";
import { readPref, writePref } from "../storage";
import { useNow } from "../useNow";
import { useLive, type Live } from "../useStream";
import { NotFoundTask } from "./Refinement";

/** Step reached before cancellation: the last `stage_changed.from` into `cancelled`. */
export function reachedStep(items: api.TimelineItem[] | undefined): number | undefined {
  const ev = [...(items ?? [])].reverse().find((i) => i.source === "event" && i.event.type === "stage_changed"
    && (i.event.payload as { to?: unknown } | null)?.to === "cancelled");
  const from = ev?.source === "event" ? (ev.event.payload as { from?: unknown } | null)?.from : undefined;
  const n = typeof from === "string" ? stageStep(from) : 0;
  return n >= 1 && n <= 6 ? n : undefined;
}

export function TaskDetail() {
  const { id = "" } = useParams();
  const detail = useLive(() => api.getTask(id), [id], { taskId: id });
  const timeline = useLive(() => api.getTimeline(id), [id], { taskId: id });
  const usage = useLive(() => api.getTaskUsage(id), [id], { taskId: id, debounceMs: 1000 });
  return (
    <PageState res={detail} thing="this task" skeleton={<Skeleton blocks={3} />} notFound={<NotFoundTask />}>
      {(d) => <DetailView d={d} timeline={timeline} usage={usage} reloadDetail={detail.reload} />}
    </PageState>
  );
}

function DetailView({ d, timeline, usage, reloadDetail }: {
  d: api.TaskDetail; timeline: Live<api.TimelineItem[]>; usage: Live<api.TaskUsage>; reloadDetail: () => void;
}) {
  const { task, subtasks, decisions, warnings } = d;
  const shell = useShell();
  const now = useNow();
  const [confirm, setConfirm] = useState(false);
  const cancel = useAction();
  const [showSystem, setShowSystem] = useState(() => readPref("atrium.timeline.system") === "1");

  const pr = safeUrl(task.prUrl);
  const terminal = isTerminal(task.stage);
  const project = shell.projects.data?.find((p) => p.id === task.projectId);
  const open = decisions.filter((x) => x.status === "open").map((x) => ({ ...x, taskTitle: task.title }));
  const timelines: Record<string, api.TimelineItem[]> = timeline.data ? { [task.id]: timeline.data } : {};
  const items = sortNeeds(buildNeedsYou(open, [task], timelines));
  const item = items[0];
  const runTokens = new Map((usage.data?.runs ?? []).map((r) => [r.runId, r.total]));
  const doneCount = subtasks.filter((s) => s.stage === "done").length;
  const subLabel =
    task.stage === "building" && subtasks.length > 0 ? `subtask ${Math.min(doneCount + 1, subtasks.length)} of ${subtasks.length}`
      : task.stage === "awaiting_approval" ? "your turn"
        : task.stage === "refining" ? (task.readyToLock ? "ready to lock" : item?.kind === "reply" ? "your turn" : "")
          : "";

  const doCancel = async () => {
    if (await cancel.run(() => api.cancelTask(task.id))) {
      setConfirm(false);
      shell.notify("Task cancelled. The branch and worktree were kept.");
      reloadDetail();
      shell.needsYou.reload();
    }
  };

  return (
    <>
      <header className="page-head">
        <div className="spread">
          <nav aria-label="Breadcrumb" className="crumbs"><Link to="/tasks">Tasks</Link><span aria-hidden="true">/</span><span className="wrap-any">{task.title}</span></nav>
          <div className="row">
            {pr && (
              <a className="btn" href={pr} target="_blank" rel="noopener noreferrer">
                View pull request <Icon name="external" /><span className="visually-hidden"> (opens in new tab)</span>
              </a>
            )}
            {task.stage === "refining" && <Link className="btn btn-primary" to={`/tasks/${task.id}/refine`}>Continue refining →</Link>}
            {!terminal && (
              <button type="button" className="btn btn-danger-text" onClick={() => setConfirm(true)}>Cancel task</button>
            )}
          </div>
        </div>
        <PageTitle doc={task.title} id="task-h1" className="wrap-any">{task.title}</PageTitle>
        <p className="detail-meta">
          <span>{project?.name ?? "Unknown project"}</span>
          {task.branch && <><span aria-hidden="true">·</span><code className="wrap-any">{task.branch}</code></>}
          {task.createdAt && <><span aria-hidden="true">·</span><span>created <time dateTime={task.createdAt}>{formatFull(task.createdAt)}</time></span></>}
        </p>
      </header>
      <StepProgress stage={task.stage} size="lg" needsYou={!!item} subLabel={subLabel} reached={reachedStep(timeline.data)} />
      <NowLine now={nowLine({ task, item, activity: shell.activity.data, activityFailed: !!shell.activity.error && !shell.activity.data, subtasks, now })} />
      {task.warning && <p role="status" className="notice notice-waiting">{task.warning}</p>}
      {warnings.length > 0 && (
        <ul aria-label="Warnings" className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 8 }}>
          {warnings.map((w, i) => <li key={i} role="status" className="notice notice-waiting">{w}</li>)}
        </ul>
      )}
      {items.length > 0 && (
        <section className="needs-panel" aria-labelledby="td-needs-h">
          <h2 id="td-needs-h" tabIndex={-1}>Needs you · {items.length}</h2>
          <ul className="ny-list">
            {items.map((it) => (
              <li key={it.key}><NeedsYouCard item={it} density="full" sectionHeadingId="task-h1" onResolved={reloadDetail} /></li>
            ))}
          </ul>
        </section>
      )}
      <div className="detail-grid">
        <section className="stack" aria-labelledby="tl-h">
          <div className="spread">
            <h2 id="tl-h">Timeline</h2>
            <div className="row">
              <a href="#timeline-end" className="small">Jump to latest ↓</a>
              <button
                type="button" role="switch" aria-checked={showSystem} className="switch"
                onClick={() => { const v = !showSystem; setShowSystem(v); writePref("atrium.timeline.system", v ? "1" : "0"); }}
              >
                <span className="switch-track" aria-hidden="true" />Show system details
              </button>
            </div>
          </div>
          <div className="card">
            <PageState res={timeline} thing="the timeline" skeleton={<Skeleton lines={4} blocks={0} />}>
              {(list) => <TimelineList items={list} showSystem={showSystem} now={now} runTokens={runTokens} />}
            </PageState>
          </div>
        </section>
        <div className="stack subtasks-col" style={{ gap: 24 }}>
          <section className="stack" aria-labelledby="subs-h">
            <h2 id="subs-h">Subtasks</h2>
            {subtasks.length === 0 ? (
              <p className="muted">{task.stage === "planning" ? "The architect is splitting the work into subtasks." : "No subtasks."}</p>
            ) : (
              <ul aria-label="Subtasks" className="stack" style={{ listStyle: "none", margin: 0, padding: 0 }}>
                {subtasks.map((s) => {
                  const dec = open.find((x) => x.subtaskId === s.id);
                  return (
                    <li key={s.id}>
                      <SubtaskCard subtask={s} taskId={task.id} activity={shell.activity.data} decisionAnchor={dec ? `d-${dec.id}` : undefined} />
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
          <TaskTokensCard res={usage} />
        </div>
      </div>
      {confirm && (
        <ConfirmDialog
          title="Cancel this task?" keepLabel="Keep task" confirmLabel="Cancel task" busyLabel="Cancelling…" danger
          busy={cancel.busy} error={cancel.error !== undefined ? `Couldn't cancel: ${errText(cancel.error)}` : undefined}
          onKeep={() => { setConfirm(false); cancel.clearError(); }} onConfirm={() => void doCancel()}
          fallbackFocus={() => document.getElementById("task-h1")}
        >
          <p>This stops the running agent and cancels the task. The branch and worktree are kept.</p>
        </ConfirmDialog>
      )}
    </>
  );
}
