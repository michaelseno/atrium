import { Link } from "react-router-dom";
import type { Project } from "../api";
import { GitHubStatusLine } from "../components/GitHubStatusLine";
import { ProjectMemoryPanel } from "../components/ProjectMemoryPanel";
import { ConnectProjectCard, RegisterHelp } from "../components/ConnectProjectCard";
import { PageState, Skeleton } from "../components/PageState";
import { PageTitle } from "../components/PageTitle";
import { isTerminal } from "../format";
import { useShell } from "../shell/ShellContext";

function settingsOf(p: Project): { test?: string; branch?: string } {
  const s = (p.settings ?? {}) as { commands?: { test?: unknown }; defaultBranch?: unknown };
  return {
    ...(typeof s.commands?.test === "string" ? { test: s.commands.test } : {}),
    ...(typeof s.defaultBranch === "string" ? { branch: s.defaultBranch } : {}),
  };
}

export function Projects() {
  const { projects, tasks } = useShell();
  return (
    <>
      <header className="page-head">
        <PageTitle doc="Projects">Projects</PageTitle>
        <p className="lede">Git repositories your agents can work on.</p>
      </header>
      <PageState res={projects} thing="projects" skeleton={<Skeleton blocks={2} />}>
        {(list) =>
          list.length === 0 ? (
            <ConnectProjectCard />
          ) : (
            <>
              <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, maxWidth: 860 }}>
                {list.map((p) => {
                  const s = settingsOf(p);
                  const activeCount = (tasks.data ?? []).filter((t) => t.projectId === p.id && !isTerminal(t.stage)).length;
                  return (
                    <li key={p.id} className="card" aria-labelledby={`proj-${p.id}`}>
                      <h2 id={`proj-${p.id}`}>{p.name}</h2>
                      <dl className="facts">
                        <dt>Path</dt><dd><code>{p.path}</code></dd>
                        {p.githubRepo && <><dt>GitHub</dt><dd>{p.githubRepo}</dd></>}
                        {s.test && <><dt>Test command</dt><dd><code>{s.test}</code></dd></>}
                        {s.branch && <><dt>Default branch</dt><dd><code>{s.branch}</code></dd></>}
                      </dl>
                      <GitHubStatusLine projectId={p.id} />
                      <ProjectMemoryPanel projectId={p.id} projectName={p.name} />
                      <div className="spread">
                        <span className="small muted">{activeCount} active {activeCount === 1 ? "task" : "tasks"}</span>
                        <Link className="btn btn-primary" to={`/?project=${encodeURIComponent(p.id)}&focus=idea`}>Start an idea here →</Link>
                      </div>
                    </li>
                  );
                })}
              </ul>
              <section className="card" aria-labelledby="register-h" style={{ maxWidth: 860 }}>
                <h2 id="register-h">Register another project</h2>
                <RegisterHelp />
                <p className="small">
                  New projects appear here automatically after you run the command — or{" "}
                  <button type="button" className="btn-link" onClick={projects.reload}>Check again</button>.
                </p>
              </section>
            </>
          )
        }
      </PageState>
    </>
  );
}
