import * as api from "../api";
import { Async } from "../components/Async";
import { CLI_REGISTER } from "../format";
import { useLive } from "../useStream";

export function Projects() {
  const projects = useLive(api.listProjects, []);
  return (
    <section aria-labelledby="projects-title">
      <h1 id="projects-title">Projects</h1>
      <Async res={projects}>
        {(list) =>
          list.length === 0 ? (
            <div className="empty">
              <p><strong>No projects registered.</strong> Register one from the command line:</p>
              <pre><code>{CLI_REGISTER}</code></pre>
            </div>
          ) : (
            <>
              <ul className="project-list">
                {list.map((p) => (
                  <li key={p.id} className="card">
                    <h2>{p.name}</h2>
                    <p className="small muted"><code>{p.path}</code></p>
                    {p.githubRepo && <p className="small">GitHub: {p.githubRepo}</p>}
                  </li>
                ))}
              </ul>
              <p className="small muted">Projects are registered from the command line:</p>
              <pre><code>{CLI_REGISTER}</code></pre>
            </>
          )
        }
      </Async>
    </section>
  );
}
