import { Link } from "react-router-dom";
import * as api from "../api";
import { Async } from "../components/Async";
import { STAGES } from "../format";
import { useLive } from "../useStream";

export function Board() {
  const tasks = useLive(api.listTasks, []);
  const projects = useLive(api.listProjects, []);
  const names = new Map((projects.data ?? []).map((p) => [p.id, p.name]));

  return (
    <section aria-labelledby="board-title">
      <h1 id="board-title">Board</h1>
      <Async res={tasks}>
        {(list) =>
          list.length === 0 ? (
            <div className="empty">
              <p>No tasks yet.</p>
              <Link to="/new" className="btn btn-primary">Start an idea</Link>
            </div>
          ) : (
            <div className="board">
              {STAGES.map(({ stage, label }) => {
                const items = list.filter((t) => t.stage === stage);
                return (
                  <section key={stage} className="column" aria-label={label}>
                    <h2>{label} <span className="count">{items.length}</span></h2>
                    {items.length === 0 ? (
                      <p className="muted small">None</p>
                    ) : (
                      <ul>
                        {items.map((t) => (
                          <li key={t.id}>
                            <article className="card">
                              <h3>
                                <Link to={t.stage === "refining" ? `/tasks/${t.id}/refine` : `/tasks/${t.id}`}>{t.title}</Link>
                              </h3>
                              <p className="small muted">{names.get(t.projectId) ?? "Unknown project"}</p>
                              {t.warning && (
                                <p className="warn small" title={t.warning}>
                                  <span role="img" aria-label={`Warning: ${t.warning}`}>⚠</span> Needs attention
                                </p>
                              )}
                            </article>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                );
              })}
            </div>
          )
        }
      </Async>
    </section>
  );
}
