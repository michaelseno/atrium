import { useState } from "react";
import { Link } from "react-router-dom";
import type { Task } from "../api";
import { PageState, Skeleton } from "../components/PageState";
import { PageTitle } from "../components/PageTitle";
import { TaskCard } from "../components/TaskCard";
import { isTerminal, STAGE_GROUPS } from "../format";
import { useShell } from "../shell/ShellContext";
import { readPref, writePref } from "../storage";

function Group({ id, title, list }: { id: string; title: string; list: Task[] }) {
  return (
    <section className="stack" aria-labelledby={`grp-${id}`}>
      <h2 id={`grp-${id}`}>{title} <span className="muted">({list.length})</span></h2>
      <ul className="grid-cards" style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {list.map((t) => <li key={t.id}><TaskCard task={t} /></li>)}
      </ul>
    </section>
  );
}

function Collapsed({ id, title, list }: { id: string; title: string; list: Task[] }) {
  return (
    <details className="group-details" aria-labelledby={`grp-${id}`}>
      <summary><h2 id={`grp-${id}`}>{title} <span className="muted">({list.length})</span></h2></summary>
      <ul className="grid-cards" style={{ listStyle: "none", margin: "12px 0 0", padding: 0 }}>
        {list.map((t) => <li key={t.id}><TaskCard task={t} /></li>)}
      </ul>
    </details>
  );
}

export function Tasks() {
  const { tasks, projects } = useShell();
  const [filter, setFilter] = useState<string>(() => readPref("atrium.tasks.project") ?? "");
  const projectList = projects.data ?? [];
  const showFilter = projectList.length > 1;
  const effective = showFilter && projectList.some((p) => p.id === filter) ? filter : "";

  return (
    <>
      <header className="page-head">
        <PageTitle doc="Tasks">Tasks</PageTitle>
        {tasks.data && (
          <p className="lede">
            {tasks.data.filter((t) => !isTerminal(t.stage)).length} in progress · {tasks.data.filter((t) => t.stage === "pr_opened").length} finished.
          </p>
        )}
        {showFilter && (
          <div className="row">
            <label htmlFor="tasks-project" className="small">Project</label>
            <select
              id="tasks-project" value={effective} style={{ width: "auto" }}
              onChange={(e) => { setFilter(e.target.value); writePref("atrium.tasks.project", e.target.value); }}
            >
              <option value="">All projects</option>
              {projectList.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
        )}
      </header>
      <PageState res={tasks} thing="tasks" skeleton={<Skeleton blocks={2} />}>
        {(all) => {
          const list = effective ? all.filter((t) => t.projectId === effective) : all;
          if (list.length === 0) {
            return (
              <div className="card card-dashed">
                <p>No tasks yet. Describe an idea on Home to start one.</p>
                <p><Link to="/?focus=idea" className="btn btn-primary">New idea</Link></p>
              </div>
            );
          }
          const sorted = [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          const finished = sorted.filter((t) => t.stage === "pr_opened");
          const cancelled = sorted.filter((t) => t.stage === "cancelled");
          return (
            <>
              {STAGE_GROUPS.map(({ stage, label }) => {
                const g = sorted.filter((t) => t.stage === stage);
                return g.length > 0 ? <Group key={stage} id={stage} title={label} list={g} /> : null;
              })}
              {finished.length > 0 && <Collapsed id="finished" title="Finished" list={finished} />}
              {cancelled.length > 0 && <Collapsed id="cancelled" title="Cancelled" list={cancelled} />}
            </>
          );
        }}
      </PageState>
    </>
  );
}
