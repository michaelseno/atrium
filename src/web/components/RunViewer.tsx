import { useState } from "react";
import * as api from "../api";

export const OUTPUT_CAP = 20000;

/** Collapsible raw output of one agent run. Output is untrusted: always plain text in <pre>. */
export function RunViewer({ runId }: { runId: string }) {
  const [open, setOpen] = useState(false);
  const [run, setRun] = useState<api.Run>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [all, setAll] = useState(false);

  const load = () => {
    setLoading(true);
    setError(undefined);
    api.getRun(runId).then(setRun, (e: unknown) => setError(e instanceof Error ? e.message : String(e))).finally(() => setLoading(false));
  };
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !run && !loading) load();
  };
  const raw = run?.rawOutput ?? "";
  const shown = all ? raw : raw.slice(0, OUTPUT_CAP);

  return (
    <div className="run-viewer">
      <button type="button" className="btn btn-small" aria-expanded={open} aria-controls={`run-${runId}`} onClick={toggle}>
        {open ? "Hide run output" : "Show run output"}
      </button>
      {open && (
        <div id={`run-${runId}`}>
          {loading && <p role="status" className="muted">Loading output…</p>}
          {error && (
            <div role="alert" className="notice notice-error">
              <p>Could not load run: {error}</p>
              <button type="button" className="btn" onClick={load}>Retry</button>
            </div>
          )}
          {run && (
            <>
              <p className="small muted">
                Run status: {run.status === "superseded" ? "superseded (result dropped)" : run.status}
                {run.exitCode !== null && ` · exit ${run.exitCode}`}
              </p>
              {raw ? <pre tabIndex={0} aria-label="Raw run output">{shown}</pre> : <p className="muted">No output recorded.</p>}
              {!all && raw.length > OUTPUT_CAP && (
                <button type="button" className="btn btn-small" onClick={() => setAll(true)}>
                  Show all ({raw.length.toLocaleString()} characters)
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
