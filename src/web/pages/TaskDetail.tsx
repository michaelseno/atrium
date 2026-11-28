import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import * as api from "../api";
import { Async } from "../components/Async";
import { DecisionCard } from "../components/DecisionCard";
import { Dialog } from "../components/Dialog";
import { Timeline } from "../components/Timeline";
import { STAGES } from "../format";
import { useLive } from "../useStream";

const safeUrl = (u: string | null): string | null => (u && /^https?:\/\//i.test(u) ? u : null);

export function TaskDetail() {
  const { id = "" } = useParams();
  const detail = useLive(() => api.getTask(id), [id], { taskId: id });
  const timeline = useLive(() => api.getTimeline(id), [id], { taskId: id });
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const cancel = async () => {
    setConfirm(false);
    setBusy(true);
    setError(undefined);
    try {
      await api.cancelTask(id);
      detail.reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="task-title">
      <Async res={detail}>
        {({ task, subtasks, decisions, warnings }) => {
          const stage = STAGES.find((s) => s.stage === task.stage)?.label ?? task.stage;
          const terminal = task.stage === "pr_opened" || task.stage === "cancelled";
          const pr = safeUrl(task.prUrl);
          const open = decisions.filter((d) => d.status === "open");
          return (
            <>
              <h1 id="task-title">{task.title}</h1>
              <p>
                <span className="pill">{stage}</span>
                {task.branch && <> <code>{task.branch}</code></>}
                {pr && <> <a href={pr} target="_blank" rel="noopener noreferrer">Pull request</a></>}
                {task.stage === "refining" && <> <Link to={`/tasks/${task.id}/refine`}>Continue refining</Link></>}
              </p>
              {task.warning && <div className="notice notice-warn" role="status"><p>{task.warning}</p></div>}
              {warnings.length > 0 && (
                <ul className="warnings" aria-label="Warnings">{warnings.map((w, i) => <li key={i} className="warn">{w}</li>)}</ul>
              )}
              {!terminal && (
                <p>
                  <button type="button" className="btn" disabled={busy} onClick={() => setConfirm(true)}>Cancel task</button>
                </p>
              )}
              {error && <div role="alert" className="notice notice-error"><p>Could not cancel: {error}</p></div>}

              {open.length > 0 && (
                <section aria-label="Open decisions">
                  {open.map((d) => (
                    <DecisionCard key={d.id} decision={{ ...d, taskTitle: task.title }} branch={task.branch} onDone={detail.reload} />
                  ))}
                </section>
              )}

              <h2>Subtasks</h2>
              {subtasks.length === 0 ? (
                <p className="muted">No subtasks yet.</p>
              ) : (
                <ul className="subtasks" aria-label="Subtasks">
                  {subtasks.map((s) => {
                    const esc = s.stage === "escalated";
                    return (
                      <li key={s.id} className="subtask" data-escalated={esc ? "true" : undefined}>
                        {esc && <span aria-hidden="true">⚠ </span>}
                        <strong>{s.title}</strong>{" "}
                        <span className="muted small">
                          {s.area} · {esc ? "Escalated (needs your decision)" : s.stage} · loop {s.loopCount ?? 0}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          );
        }}
      </Async>

      <h2>Timeline</h2>
      <Async res={timeline}>{(items) => <Timeline items={items} />}</Async>

      {confirm && (
        <Dialog title="Cancel this task?" onClose={() => setConfirm(false)}>
          <p>This stops the running agent and cancels the task. The branch and worktree are kept.</p>
          <div className="dialog-actions">
            <button type="button" className="btn" data-autofocus onClick={() => setConfirm(false)}>Keep task</button>
            <button type="button" className="btn btn-danger" disabled={busy} onClick={cancel}>Cancel task</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
