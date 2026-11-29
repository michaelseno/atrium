import { useId, useState } from "react";
import * as api from "../../api";
import { MAX_TEXT } from "../../format";
import { errText, useAction } from "../../needs";
import type { OpenDecision } from "../../shell/ShellContext";
import { Dialog } from "../Dialog";

/** Send the result back to planning with the owner's notes (notes are required). */
export function SendBackDialog({ decision, onClose, onSent, fallbackFocus }: {
  decision: OpenDecision; onClose: () => void; onSent: () => void; fallbackFocus?: () => HTMLElement | null;
}) {
  const [notes, setNotes] = useState("");
  const { busy, error, run } = useAction();
  const id = useId();
  const trimmed = notes.trim();
  const tooLong = trimmed.length > MAX_TEXT;
  const send = async () => {
    if (!trimmed || tooLong) return;
    if (await run(() => api.sendBack(decision.taskId, trimmed))) onSent();
  };
  return (
    <Dialog title="Send this back to the team?" onClose={onClose} busy={busy} fallbackFocus={fallbackFocus}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <label className="field-label" htmlFor={`${id}-notes`}>What should change?</label>
        <textarea
          id={`${id}-notes`} rows={5} value={notes} required disabled={busy} aria-describedby={`${id}-hint`}
          aria-invalid={tooLong || undefined} onChange={(e) => setNotes(e.target.value)}
        />
        <p id={`${id}-hint`} className="small muted">The architect re-plans with your notes; the task returns to Plan.</p>
        {tooLong && <p className="field-error">Notes can be up to 20,000 characters ({trimmed.length.toLocaleString()} now).</p>}
        {error !== undefined && <p role="alert" className="notice notice-error">Couldn't send back: {errText(error)}</p>}
        <div className="dialog-actions">
          <button type="button" className="btn" data-autofocus disabled={busy} onClick={onClose}>Keep reviewing</button>
          <button type="submit" className="btn btn-ink" disabled={busy || !trimmed || tooLong} aria-busy={busy || undefined}>
            {busy ? "Sending…" : "Send back"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
