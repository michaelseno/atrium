import { useEffect, useState } from "react";
import * as api from "../../api";
import { sha7 } from "../../format";
import { errText, prText, useAction } from "../../needs";
import type { OpenDecision } from "../../shell/ShellContext";
import { Dialog } from "../Dialog";
import { Markdown } from "../Markdown";

type Load = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; title: string; branch: string | null };

/**
 * HITL sign-off (push + PR). The task is re-read from the server when the dialog opens; Approve stays disabled until
 * the branch and reviewed commit are known, and the request names both the decision and the reviewed commit (M2).
 * The dialog stays open (and ignores Esc) while the approval is in flight.
 */
export function ApproveDialog({ decision, onClose, onApproved, fallbackFocus }: {
  decision: OpenDecision; onClose: () => void; onApproved: () => void; fallbackFocus?: () => HTMLElement | null;
}) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const { busy, error, run } = useAction();
  useEffect(() => {
    let live = true;
    setLoad({ status: "loading" });
    api.getTask(decision.taskId).then(
      (d) => { if (live) setLoad({ status: "ready", title: d.task.title, branch: d.task.branch }); },
      (e: unknown) => { if (live) setLoad({ status: "error", message: errText(e) }); },
    );
    return () => { live = false; };
  }, [decision.taskId]);

  const sha = decision.reviewedSha ?? null;
  const pr = prText(decision.card);
  const ready = load.status === "ready" && !!load.branch && !!sha;

  const approve = async () => {
    if (!ready || !sha) return;
    if (await run(() => api.approve(decision.taskId, { decisionId: decision.id, reviewedSha: sha }))) onApproved();
  };
  const errorText = error === undefined ? null
    : error instanceof api.ApiError && error.status === 409
      ? `This approval is out of date: ${error.message}. Close and reload to review the latest version.`
      : `Couldn't approve: ${errText(error)}`;

  return (
    <Dialog title="Approve and open the pull request?" onClose={onClose} busy={busy} fallbackFocus={fallbackFocus}>
      {load.status === "loading" && <p role="status" className="muted">Checking what will be pushed…</p>}
      {load.status === "error" && <p role="alert" className="notice notice-error">Couldn't load the task: {load.message}</p>}
      {load.status === "ready" && (
        <dl className="facts">
          <dt>Task</dt><dd>{load.title}</dd>
          <dt>Branch</dt><dd>{load.branch ? <code>{load.branch}</code> : <span className="muted">unknown</span>}</dd>
          <dt>Reviewed commit</dt><dd>{sha ? <code title={sha}>{sha7(sha)}</code> : <span className="muted">unknown</span>}</dd>
          <dt>PR title</dt><dd>{pr ? pr.title : <span className="muted">Task title will be used</span>}</dd>
        </dl>
      )}
      {load.status === "ready" && pr && pr.body && (
        <div className="scroll-box" tabIndex={0} role="region" aria-label="Pull request description">
          <Markdown source={pr.body} />
        </div>
      )}
      {load.status !== "loading" && !ready && (
        <p role="alert" className="notice notice-error">Can't confirm what will be pushed. Close and reload before approving.</p>
      )}
      <p>Approving is your sign-off. Atrium will push this branch at this commit and open the pull request on GitHub.</p>
      {errorText && <p role="alert" className="notice notice-error">{errorText}</p>}
      <div className="dialog-actions">
        <button type="button" className="btn" data-autofocus disabled={busy} onClick={onClose}>Not yet</button>
        <button type="button" className="btn btn-primary" disabled={busy || !ready} aria-busy={busy || undefined} onClick={() => void approve()}>
          {busy ? "Approving…" : "Approve and open PR"}
        </button>
      </div>
    </Dialog>
  );
}
