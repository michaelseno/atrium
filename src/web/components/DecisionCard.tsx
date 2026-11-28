import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import * as api from "../api";
import { Dialog } from "./Dialog";
import { Markdown } from "./Markdown";

type Open = api.Decision & { taskTitle?: string };

/** Run an owner action; exposes busy + error and refuses double submits. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (fn: () => Promise<unknown>): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError(undefined);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function asEscalation(card: unknown): api.EscalationCard {
  const c = (card ?? {}) as Partial<api.EscalationCard>;
  return {
    title: String(c.title ?? "Decision needed"), context: String(c.context ?? ""), recommendation: String(c.recommendation ?? ""),
    options: Array.isArray(c.options) ? c.options : [],
  };
}

export function DecisionCard({ decision, onDone }: { decision: Open; onDone?: () => void }) {
  return decision.kind === "final_approval"
    ? <FinalApproval decision={decision} onDone={onDone} />
    : <Escalation decision={decision} onDone={onDone} />;
}

function Header({ decision, kindLabel }: { decision: Open; kindLabel: string }) {
  return (
    <p className="small muted">
      <span className="pill">{kindLabel}</span>{" "}
      <Link to={`/tasks/${decision.taskId}`}>{decision.taskTitle || decision.taskId}</Link>
    </p>
  );
}

function Escalation({ decision, onDone }: { decision: Open; onDone?: () => void }) {
  const card = asEscalation(decision.card);
  // Engine-error cards are recognised by `action` on their options: the decisions API has no explicit marker, and
  // agent-authored cards cannot carry `action` (the server's coordinator card schema strips unknown keys).
  const isEngineError = card.options.some((o) => o.action);
  const { busy, error, run } = useAction();
  const [text, setText] = useState("");
  const [confirmCancel, setConfirmCancel] = useState(false);
  const answer = async (a: string) => { if (await run(() => api.answerDecision(decision.id, a))) onDone?.(); };

  return (
    <article className="card decision" aria-labelledby={`dc-${decision.id}`}>
      <Header decision={decision} kindLabel={isEngineError ? "Engine error" : "Decision needed"} />
      <h2 id={`dc-${decision.id}`}>{card.title}</h2>
      {card.context && <Markdown source={card.context} />}
      <ul className="options" aria-label="Options">
        {card.options.map((o, i) => (
          <li key={i} className="option">
            <h3>{o.label}</h3>
            <p className="muted">{o.tradeoffs}</p>
            {o.action === "cancel" ? (
              <button type="button" className="btn" disabled={busy} onClick={() => setConfirmCancel(true)}>Cancel task</button>
            ) : (
              <button
                type="button" className={o.action === "retry" ? "btn btn-primary" : "btn"} disabled={busy}
                aria-label={o.action ? o.label : `Choose ${o.label}`}
                onClick={() => answer(o.action ?? o.label)}
              >
                {o.action ? o.label : "Choose"}
              </button>
            )}
          </li>
        ))}
      </ul>
      {card.recommendation && <p><strong>Recommendation:</strong> {card.recommendation}</p>}
      {!isEngineError && (
        <form
          className="form"
          onSubmit={(e) => { e.preventDefault(); if (text.trim()) void answer(text.trim()); }}
        >
          <label htmlFor={`free-${decision.id}`}>Or write your own answer</label>
          <textarea id={`free-${decision.id}`} rows={3} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} />
          <button type="submit" className="btn" disabled={busy || !text.trim()}>
            {busy ? "Sending…" : "Send answer"}
          </button>
        </form>
      )}
      {busy && <p role="status" className="muted">Sending…</p>}
      {error && <div role="alert" className="notice notice-error"><p>Could not send: {error}</p></div>}
      {confirmCancel && (
        <Dialog title="Cancel this task?" onClose={() => setConfirmCancel(false)}>
          <p>
            This stops the running agent and cancels <strong>{decision.taskTitle || decision.taskId}</strong>.
            The branch and worktree are kept.
          </p>
          <div className="dialog-actions">
            <button type="button" className="btn" data-autofocus onClick={() => setConfirmCancel(false)}>Keep task</button>
            <button
              type="button" className="btn btn-danger" disabled={busy}
              onClick={async () => { setConfirmCancel(false); await answer("cancel"); }}
            >
              Cancel task
            </button>
          </div>
        </Dialog>
      )}
    </article>
  );
}

/** M4: the PR text written before approval; approving publishes exactly this. */
function prText(decision: Open): { title: string; body: string } | null {
  const c = (decision.card ?? {}) as { prTitle?: unknown; prBody?: unknown };
  return typeof c.prTitle === "string" && c.prTitle ? { title: c.prTitle, body: typeof c.prBody === "string" ? c.prBody : "" } : null;
}

function PrPreview({ pr }: { pr: { title: string; body: string } | null }) {
  if (!pr) return <p className="muted">No pull request text was provided; the task title will be used.</p>;
  return (
    <section aria-label="Pull request text" className="pr-preview">
      <h3>Pull request: {pr.title}</h3>
      {pr.body ? <Markdown source={pr.body} /> : <p className="muted">(empty body)</p>}
    </section>
  );
}

function FinalApproval({ decision, onDone }: { decision: Open; onDone?: () => void }) {
  const summary = String((decision.card as { summaryMarkdown?: unknown } | null)?.summaryMarkdown ?? "");
  const pr = prText(decision);
  const { busy, error, run } = useAction();
  const [confirm, setConfirm] = useState(false);
  const [notes, setNotes] = useState("");

  return (
    <article className="card decision" aria-labelledby={`dc-${decision.id}`}>
      <Header decision={decision} kindLabel="Final approval" />
      <h2 id={`dc-${decision.id}`}>Release summary</h2>
      {summary ? <Markdown source={summary} /> : <p className="muted">No summary was provided.</p>}
      <PrPreview pr={pr} />
      {decision.reviewedSha && <p className="small">Reviewed commit: <code>{decision.reviewedSha.slice(0, 7)}</code></p>}
      <div className="dialog-actions">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => setConfirm(true)}>Approve</button>
      </div>
      <form
        className="form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (notes.trim() && (await run(() => api.sendBack(decision.taskId, notes.trim())))) onDone?.();
        }}
      >
        <label htmlFor={`notes-${decision.id}`}>Notes for the team</label>
        <textarea id={`notes-${decision.id}`} rows={3} value={notes} disabled={busy} onChange={(e) => setNotes(e.target.value)} />
        <button type="submit" className="btn" disabled={busy || !notes.trim()}>Send back</button>
      </form>
      {busy && <p role="status" className="muted">Working…</p>}
      {error && <div role="alert" className="notice notice-error"><p>Could not complete: {error}</p></div>}
      {confirm && (
        <ApproveDialog
          decision={decision} busy={busy} onClose={() => setConfirm(false)}
          onApprove={async () => {
            setConfirm(false);
            const reviewedSha = decision.reviewedSha;
            if (!reviewedSha) return; // the dialog keeps Approve disabled without one
            if (await run(() => api.approve(decision.taskId, { decisionId: decision.id, reviewedSha }))) onDone?.();
          }}
        />
      )}
    </article>
  );
}

/** Approval is the owner's HITL sign-off (push + PR): the facts are re-read from the server when the dialog opens. */
function ApproveDialog({ decision, busy, onClose, onApprove }: { decision: Open; busy: boolean; onClose: () => void; onApprove: () => void }) {
  const [state, setState] = useState<{ status: "loading" } | { status: "error"; message: string } | { status: "ready"; title: string; branch: string | null }>({ status: "loading" });
  useEffect(() => {
    let live = true;
    setState({ status: "loading" });
    api.getTask(decision.taskId).then(
      (d) => { if (live) setState({ status: "ready", title: d.task.title, branch: d.task.branch }); },
      (e: unknown) => { if (live) setState({ status: "error", message: e instanceof Error ? e.message : String(e) }); },
    );
    return () => { live = false; };
  }, [decision.taskId]);
  const sha = decision.reviewedSha ? decision.reviewedSha.slice(0, 7) : null;
  const pr = prText(decision);
  const ready = state.status === "ready" && !!state.branch && !!sha;
  return (
    <Dialog title="Approve and open PR?" onClose={onClose}>
      {state.status === "loading" && <p role="status" className="muted">Checking what will be pushed…</p>}
      {state.status === "error" && <div role="alert" className="notice notice-error"><p>Could not load the task: {state.message}</p></div>}
      {state.status === "ready" && (
        <p>
          Approving <strong>{state.title}</strong>{state.branch && <> on branch <code>{state.branch}</code></>}
          {sha && <> at commit <code>{sha}</code></>} is your validation for this change. Atrium will push the branch and open a pull request
          {pr ? <> titled <strong>{pr.title}</strong> with the body shown on the card.</> : <> titled with the task title.</>}
        </p>
      )}
      {state.status !== "loading" && !ready && (
        <p role="alert" className="warn">Can't confirm what will be pushed — reload.</p>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn" data-autofocus onClick={onClose}>Not yet</button>
        <button type="button" className="btn btn-primary" disabled={busy || !ready} onClick={onApprove}>Approve and open PR</button>
      </div>
    </Dialog>
  );
}
