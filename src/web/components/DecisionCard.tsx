import { useState } from "react";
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

export function DecisionCard({ decision, branch, onDone }: { decision: Open; branch?: string | null; onDone?: () => void }) {
  return decision.kind === "final_approval"
    ? <FinalApproval decision={decision} branch={branch} onDone={onDone} />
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

function FinalApproval({ decision, branch, onDone }: { decision: Open; branch?: string | null; onDone?: () => void }) {
  const summary = String((decision.card as { summaryMarkdown?: unknown } | null)?.summaryMarkdown ?? "");
  const { busy, error, run } = useAction();
  const [confirm, setConfirm] = useState(false);
  const [notes, setNotes] = useState("");
  const name = decision.taskTitle || decision.taskId;

  return (
    <article className="card decision" aria-labelledby={`dc-${decision.id}`}>
      <Header decision={decision} kindLabel="Final approval" />
      <h2 id={`dc-${decision.id}`}>Release summary</h2>
      {summary ? <Markdown source={summary} /> : <p className="muted">No summary was provided.</p>}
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
        <Dialog title="Approve and open PR?" onClose={() => setConfirm(false)}>
          <p>
            Approving <strong>{name}</strong>{branch ? <> on branch <code>{branch}</code></> : null} is your validation
            for this change. Atrium will push the branch and open a pull request.
          </p>
          <div className="dialog-actions">
            <button type="button" className="btn" data-autofocus onClick={() => setConfirm(false)}>Not yet</button>
            <button
              type="button" className="btn btn-primary" disabled={busy}
              onClick={async () => { setConfirm(false); if (await run(() => api.approve(decision.taskId))) onDone?.(); }}
            >
              Approve and open PR
            </button>
          </div>
        </Dialog>
      )}
    </article>
  );
}
