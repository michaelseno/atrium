import { useId, useState, type FormEvent, type KeyboardEvent, type RefObject } from "react";
import { useNavigate } from "react-router-dom";
import * as api from "../api";
import { deriveTitle, MAX_TEXT } from "../format";
import { errText } from "../needs";
import { writePref } from "../storage";

export interface IdeaDraft { idea: string; projectId: string; title: string | null }
export const EMPTY_DRAFT: IdeaDraft = { idea: "", projectId: "", title: null };

/** New-idea form (spec §8.4). The draft lives in Home so a layout switch never loses typing. */
export function IdeaComposer({ variant, draft, setDraft, projects, onProjectsStale, textareaRef, onFocusChange }: {
  variant: "hero" | "compact"; draft: IdeaDraft; setDraft: (d: IdeaDraft) => void; projects: api.Project[];
  onProjectsStale: () => void; textareaRef: RefObject<HTMLTextAreaElement>; onFocusChange: (focused: boolean) => void;
}) {
  const nav = useNavigate();
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const trimmed = draft.idea.trim();
  const derived = deriveTitle(draft.idea);
  const title = (draft.title ?? derived).trim();
  const tooLong = trimmed.length > MAX_TEXT;
  const valid = trimmed.length >= 1 && !tooLong && draft.projectId !== "" && title !== "";

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      const task = await api.createTask({ projectId: draft.projectId, title: title.slice(0, 200), idea: trimmed });
      writePref("atrium.lastProject", draft.projectId);
      setDraft({ ...EMPTY_DRAFT, projectId: draft.projectId });
      nav(`/tasks/${task.id}/refine`);
    } catch (err) {
      if (err instanceof api.ApiError && err.status === 404) {
        setError("That project is no longer registered. Pick another project.");
        onProjectsStale();
      } else if (err instanceof api.ApiError && err.status === 503) {
        setError("Atrium is still starting. Your idea is kept — try again in a few seconds.");
      } else {
        setError(`Couldn't start the task: ${errText(err)}`);
      }
      setBusy(false);
      setTimeout(() => document.getElementById(`${id}-error`)?.focus(), 0);
    }
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void submit();
    }
  };
  const lines = draft.idea.split("\n").length;
  const describedBy = [tooLong ? `${id}-len` : "", error ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined;

  const textarea = (
    <textarea
      ref={textareaRef} id="idea-text" value={draft.idea} disabled={busy}
      rows={variant === "hero" ? 3 : Math.min(6, Math.max(1, lines))}
      placeholder={variant === "hero"
        ? "e.g. Add a check that blocks a release when a required evidence file is missing, with tests."
        : "Describe a change in plain words. The product owner will help you refine it."}
      aria-invalid={tooLong || undefined} aria-describedby={describedBy}
      onChange={(e) => {
        const idea = e.target.value;
        // An emptied idea drops the task-name override, so the next idea derives its own name.
        if (idea.trim() === "") { setDraft({ ...draft, idea, title: null }); setEditing(false); }
        else setDraft({ ...draft, idea });
      }} onKeyDown={onKey}
      onFocus={() => onFocusChange(true)} onBlur={() => onFocusChange(false)}
    />
  );
  const select = (
    <select
      id={`${id}-project`} value={draft.projectId} disabled={busy} aria-label={variant === "compact" ? "Project" : undefined}
      onChange={(e) => setDraft({ ...draft, projectId: e.target.value })}
    >
      {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select>
  );
  const button = (
    <button type="submit" className="btn btn-ink btn-lg" disabled={!valid || busy} aria-busy={busy || undefined}>
      {busy ? "Starting…" : "Start refining →"}
    </button>
  );

  return (
    <form className={`idea idea-${variant}`} onSubmit={submit} aria-busy={busy || undefined}>
      <label id={`${id}-label`} htmlFor="idea-text" className="field-label">
        {variant === "hero" ? "What should your agents work on?" : "What should your agents work on next?"}
      </label>
      {variant === "hero" ? (
        <>
          {textarea}
          <div className="idea-foot">
            <label className="idea-project" htmlFor={`${id}-project`}>Project {select}</label>
            {button}
          </div>
        </>
      ) : (
        <div className="idea-row">{textarea}{select}{button}</div>
      )}
      {tooLong && (
        <p id={`${id}-len`} className="field-error">Ideas can be up to 20,000 characters ({trimmed.length.toLocaleString()} now).</p>
      )}
      {trimmed !== "" && (
        <div className="idea-name">
          {editing ? (
            <>
              <label htmlFor={`${id}-title`}>Task name</label>
              <input
                id={`${id}-title`} maxLength={200} value={draft.title ?? derived} disabled={busy} autoFocus
                onChange={(e) => setDraft({ ...draft, title: e.target.value })}
              />
            </>
          ) : (
            <>
              <span>Task name: <strong>{title}</strong></span>
              <span aria-hidden="true">·</span>
              <button type="button" className="btn-link" disabled={busy} onClick={() => setEditing(true)} aria-label="Edit task name">Edit</button>
            </>
          )}
        </div>
      )}
      {error && <p id={`${id}-error`} role="alert" tabIndex={-1} className="notice notice-error">{error}</p>}
    </form>
  );
}
