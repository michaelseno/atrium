import { useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import * as api from "../api";
import { Async } from "../components/Async";
import { CLI_REGISTER } from "../format";
import { useLive } from "../useStream";

export function NewIdea() {
  const projects = useLive(api.listProjects, []);
  const nav = useNavigate();
  const [projectId, setProjectId] = useState("");
  const [title, setTitle] = useState("");
  const [idea, setIdea] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const first = projects.data?.[0]?.id;
  useEffect(() => {
    if (!projectId && first) setProjectId(first);
  }, [first, projectId]);

  const valid = projectId !== "" && title.trim() !== "" && idea.trim() !== "";

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      const task = await api.createTask({ projectId, title: title.trim(), idea: idea.trim() });
      nav(`/tasks/${task.id}/refine`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="new-title">
      <h1 id="new-title">New idea</h1>
      <Async res={projects}>
        {(list) =>
          list.length === 0 ? (
            <div className="empty">
              <p><strong>No projects registered.</strong> Register one from the command line first:</p>
              <pre><code>{CLI_REGISTER}</code></pre>
            </div>
          ) : (
            <form className="form" onSubmit={submit}>
              <label htmlFor="idea-project">Project</label>
              <select id="idea-project" value={projectId} onChange={(e) => setProjectId(e.target.value)} disabled={busy}>
                {list.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              <label htmlFor="idea-title">Title</label>
              <input id="idea-title" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} disabled={busy} />
              <label htmlFor="idea-text">Idea</label>
              <textarea
                id="idea-text" rows={8} value={idea} onChange={(e) => setIdea(e.target.value)} disabled={busy}
                aria-describedby="idea-hint"
              />
              <p id="idea-hint" className="small muted">Describe the goal in your own words. The PO agent will ask follow-up questions.</p>
              {error && <p role="alert" className="notice notice-error">{error}</p>}
              <button type="submit" className="btn btn-primary" disabled={!valid || busy}>
                {busy ? "Starting…" : "Start refining"}
              </button>
            </form>
          )
        }
      </Async>
    </section>
  );
}
