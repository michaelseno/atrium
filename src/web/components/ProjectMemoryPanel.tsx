import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, MAX_MEMORY_BYTES, acknowledgeProjectMemory, getProjectMemory, initProjectMemory, memoryConflictOf, saveProjectMemory } from "../api";
import type { ProjectMemory } from "../api";
import { agoText, formatFull } from "../format";
import { Markdown } from "./Markdown";

type Mode = "view" | "edit" | "conflict";
const bytes = (s: string) => new TextEncoder().encode(s).length;
const kib = (n: number) => `${Math.round(n / 1024)} KiB`;
/** Engine-written lines escape a leading "#" as "\#"; show it plainly. */
const display = (md: string) => md.replace(/\\#/g, "#");

export function ProjectMemoryPanel({ projectId, projectName }: { projectId: string; projectName: string }) {
  const [mem, setMem] = useState<ProjectMemory | null>(null);
  const [loadErr, setLoadErr] = useState(false);
  const [mode, setMode] = useState<Mode>("view");
  const [draft, setDraft] = useState("");
  const [baseEtag, setBaseEtag] = useState("");
  const [theirs, setTheirs] = useState<{ content: string; etag: string } | null>(null);
  const [reviewed, setReviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const editRef = useRef<HTMLTextAreaElement>(null);
  const headRef = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    setLoadErr(false);
    try {
      const m = await getProjectMemory(projectId);
      if (!m) throw new Error("empty");
      setMem(m);
      return m;
    } catch { setLoadErr(true); return null; }
  }, [projectId]);

  useEffect(() => { setMem(null); setMode("view"); void load(); }, [load]);
  useEffect(() => { if (mode === "edit") editRef.current?.focus(); }, [mode]);

  const startEdit = () => { if (!mem) return; setDraft(mem.content); setBaseEtag(mem.etag); setError(""); setStatus(""); setMode("edit"); };
  const cancel = () => { setMode("view"); setTheirs(null); setError(""); setReviewed(false); };

  const save = async (etag: string) => {
    if (bytes(draft) > MAX_MEMORY_BYTES) { setError(`This is ${kib(bytes(draft))}, over the ${kib(MAX_MEMORY_BYTES)} limit. Remove some text, then save again.`); return; }
    setBusy(true); setError("");
    try {
      await saveProjectMemory(projectId, draft, etag);
      await load();
      setMode("view"); setTheirs(null); setReviewed(false);
      setStatus("Memory saved.");
      headRef.current?.focus();
    } catch (e) {
      const c = memoryConflictOf(e);
      if (c) { setTheirs(c); setReviewed(false); setMode("conflict"); }
      else if (e instanceof ApiError && e.status === 413) setError(`Too large: memory is limited to ${kib(MAX_MEMORY_BYTES)}. Remove some text, then save again.`);
      else setError("Couldn't save memory. Your edits are still here. Try again.");
    } finally { setBusy(false); }
  };

  const reloadTheirs = () => {
    if (!theirs) return;
    setMem((m) => (m ? { ...m, content: theirs.content, etag: theirs.etag } : m));
    void load();
    setMode("view"); setTheirs(null); setReviewed(false); setError("");
    setStatus("Reloaded the latest memory. Your unsaved edits were discarded.");
  };

  const init = async () => {
    setBusy(true); setError(""); setStatus("");
    try { await initProjectMemory(projectId); await load(); setStatus("Memory initialised."); }
    catch (e) {
      if (e instanceof ApiError && e.status === 409) { await load(); setStatus("Memory already exists. Showing it."); }
      else setError("Couldn't initialise memory. Try again.");
    } finally { setBusy(false); }
  };

  const acknowledge = async () => {
    if (!mem) return;
    setBusy(true); setError(""); setStatus("");
    try {
      await acknowledgeProjectMemory(projectId, mem.etag);
      await load();
      setStatus("Memory reviewed. Agents now use this version.");
    } catch (e) {
      const c = memoryConflictOf(e);
      if (c) {
        setMem((m) => (m ? { ...m, content: c.content, etag: c.etag, externallyModified: true } : m));
        setError("memory.md changed again while you were reviewing. The newer version is shown below. Review it, then confirm again.");
      } else setError("Couldn't confirm the review. Try again.");
    } finally { setBusy(false); }
  };

  const hid = `mem-h-${projectId}`;
  const empty = !!mem && (!mem.exists || !mem.content.trim());
  const tooBig = !!mem && mem.sizeBytes > MAX_MEMORY_BYTES;

  return (
    <section className="mem" aria-labelledby={hid}>
      <h3 id={hid} className="mem-h" tabIndex={-1} ref={headRef}>Project memory</h3>
      {!mem && !loadErr && <p className="small muted" aria-busy="true">Loading memory…</p>}
      {loadErr && !mem && (
        <div className="notice notice-error" role="alert">
          <span className="notice-text">Couldn't load project memory.</span>
          <button type="button" className="btn btn-small gh-touch" onClick={() => void load()}>Try again</button>
        </div>
      )}
      {mem && (
        <>
          {!empty && (
            <p className="small muted">
              {mem.updatedAt ? <span title={formatFull(mem.updatedAt)}>Last updated {agoText(mem.updatedAt)}</span> : "Not updated yet"}
              {" · "}{mem.entryCount} {mem.entryCount === 1 ? "entry" : "entries"} · {kib(mem.sizeBytes)}
              {mem.pendingEntries > 0 && ` · ${mem.pendingEntries} waiting to be written`}
            </p>
          )}
          {mem.externallyModified && mode === "view" && (
            <div className="notice notice-waiting mem-external" role="alert">
              <p className="notice-text" style={{ margin: 0 }}>
                <strong>memory.md was changed outside Atrium.</strong> Agents keep using the last version you approved until you review it. The current content is shown below.
              </p>
              <button type="button" className="btn btn-primary gh-touch" onClick={() => void acknowledge()} disabled={busy} aria-busy={busy}>
                {busy ? "Confirming…" : "I've reviewed it — use this version"}
              </button>
            </div>
          )}
          {tooBig && mode === "view" && <p className="notice notice-waiting small">This memory is over the {kib(MAX_MEMORY_BYTES)} save limit. Edit it to remove older entries before saving.</p>}

          {empty && mode === "view" && (
            <div className="stack">
              <p className="small">No memory yet for {projectName}. Initialising builds a starting summary from past tasks, commits and GitHub. It doesn't run Claude.</p>
              <div><button type="button" className="btn btn-primary gh-touch" onClick={() => void init()} disabled={busy} aria-busy={busy}>{busy ? "Initialising…" : "Initialize memory"}</button></div>
            </div>
          )}

          {!empty && mode === "view" && (
            <div className="stack">
              <div className="mem-view"><Markdown source={display(mem.content)} baseLevel={4} /></div>
              <div><button type="button" className="btn gh-touch" onClick={startEdit}>Edit memory</button></div>
            </div>
          )}

          {mode === "edit" && (
            <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(baseEtag); }}>
              <label className="field-label" htmlFor={`mem-ta-${projectId}`}>Edit memory for {projectName} (Markdown)</label>
              <textarea id={`mem-ta-${projectId}`} ref={editRef} rows={14} value={draft} onChange={(e) => setDraft(e.target.value)} disabled={busy}
                aria-describedby={`mem-size-${projectId}`} aria-invalid={bytes(draft) > MAX_MEMORY_BYTES} spellCheck={false} className="mem-ta" />
              <p id={`mem-size-${projectId}`} className="small muted">{kib(bytes(draft))} of {kib(MAX_MEMORY_BYTES)}</p>
              <div className="row">
                <button type="submit" className="btn btn-primary gh-touch" disabled={busy} aria-busy={busy}>{busy ? "Saving…" : "Save"}</button>
                <button type="button" className="btn gh-touch" onClick={cancel} disabled={busy}>Cancel</button>
              </div>
            </form>
          )}

          {mode === "conflict" && theirs && (
            <div className="notice notice-waiting mem-conflict" role="alert">
              <div className="stack" style={{ flex: "1 1 100%" }}>
                <strong>Changed elsewhere</strong>
                <p className="small">Memory was updated after you started editing, so your save was not applied. Reload to take the latest version (your edits are discarded), or review the latest version and then overwrite it with yours.</p>
                <div className="row">
                  <button type="button" className="btn gh-touch" onClick={reloadTheirs} disabled={busy}>Reload latest</button>
                  <button type="button" className="btn gh-touch" aria-expanded={reviewed} aria-controls={`mem-theirs-${projectId}`} onClick={() => setReviewed((r) => !r)}>
                    {reviewed ? "Hide latest version" : "Review latest version"}
                  </button>
                  <button type="button" className="btn btn-danger gh-touch" disabled={busy || !reviewed} aria-describedby={`mem-ow-${projectId}`} onClick={() => void save(theirs.etag)}>
                    {busy ? "Saving…" : "Overwrite with my version"}
                  </button>
                </div>
                <p id={`mem-ow-${projectId}`} className="small">{reviewed ? "Overwriting replaces the latest version with your edits." : "Review the latest version to enable overwrite."}</p>
                {reviewed && <pre id={`mem-theirs-${projectId}`} className="mem-theirs" tabIndex={0} aria-label="Latest version on disk">{theirs.content}</pre>}
              </div>
            </div>
          )}
        </>
      )}
      {error && <p className="field-error" role="alert">{error}</p>}
      <p className="small muted" role="status">{status}</p>
    </section>
  );
}
