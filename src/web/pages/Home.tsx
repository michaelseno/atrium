import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ActivityFeed } from "../components/ActivityFeed";
import { ConnectProjectCard } from "../components/ConnectProjectCard";
import { EMPTY_DRAFT, IdeaComposer, type IdeaDraft } from "../components/IdeaComposer";
import { NeedsYouCard } from "../components/needs/NeedsYouCard";
import { ErrorCard, isStarting, Skeleton, StartingNote } from "../components/PageState";
import { PageTitle } from "../components/PageTitle";
import { TaskCard } from "../components/TaskCard";
import { isTerminal } from "../format";
import { useGuidedMain } from "../shell/Layout";
import { sortNeeds, useShell } from "../shell/ShellContext";
import { readPref } from "../storage";

const HOW_STEPS = [
  { who: "1 · You", title: "Describe & refine", text: "Chat with the product owner until the requirements are clear, then lock them." },
  { who: "2 · Agents", title: "Plan", text: "The architect designs it and splits it into small subtasks." },
  { who: "3 · Agents", title: "Build, review, test", text: "Developers code, reviewers check, QA runs your tests. They only ask you if stuck." },
  { who: "4 · You", title: "Approve the PR", text: "Read the summary and changes. Approve, and the PR opens on GitHub." },
];

export function Home() {
  const shell = useShell();
  const { tasks, decisions, projects, activity, needsYou } = shell;
  const [params, setParams] = useSearchParams();
  const [draft, setDraft] = useState<IdeaDraft>(EMPTY_DRAFT);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const ideaFocused = useRef(false);

  const ready = tasks.data !== undefined && decisions.data !== undefined && projects.data !== undefined;
  const allTasks = tasks.data ?? [];
  const active = allTasks.filter((t) => !isTerminal(t.stage));
  const hasWork = active.length > 0 || needsYou.items.length > 0;
  const layout: "loading" | "guided" | "dashboard" = !ready ? "loading" : hasWork ? "dashboard" : "guided";
  useGuidedMain(layout === "guided");

  // Project preselect: ?project= → last used (if still registered) → first.
  const projectList = projects.data;
  useEffect(() => {
    if (!projectList || projectList.length === 0) return;
    if (draft.projectId && projectList.some((p) => p.id === draft.projectId)) return;
    const want = [params.get("project"), readPref("atrium.lastProject")].find((id) => id && projectList.some((p) => p.id === id));
    setDraft((d) => ({ ...d, projectId: want ?? projectList[0]!.id }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectList]);

  // ?focus=idea → focus the idea box once it exists, then drop the param.
  const wantsFocus = params.get("focus") === "idea";
  useEffect(() => {
    if (!wantsFocus || layout === "loading") return;
    textareaRef.current?.focus();
    const next = new URLSearchParams(params);
    next.delete("focus");
    setParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantsFocus, layout]);

  // A layout switch must not lose the idea box focus.
  useEffect(() => {
    if (ideaFocused.current) textareaRef.current?.focus();
  }, [layout]);

  const composer = (variant: "hero" | "compact") =>
    projectList && projectList.length === 0 ? (
      <ConnectProjectCard />
    ) : (
      <IdeaComposer
        variant={variant} draft={draft} setDraft={setDraft} projects={projectList ?? []} textareaRef={textareaRef}
        onProjectsStale={projects.reload} onFocusChange={(f) => { ideaFocused.current = f; }}
      />
    );

  if (layout === "loading") {
    const failed = [tasks, decisions, projects].find((r) => r.error && r.data === undefined);
    return (
      <>
        <PageTitle doc="Home" visuallyHidden>Home</PageTitle>
        {failed && isStarting(failed.error) ? <StartingNote />
          : failed?.error ? <ErrorCard thing="your work" error={failed.error} onRetry={() => { tasks.reload(); decisions.reload(); projects.reload(); }} />
            : (
              <div aria-busy="true" className="stack" style={{ gap: 24 }}>
                <p role="status" className="visually-hidden">Loading Home…</p>
                <Skeleton blocks={3} />
              </div>
            )}
      </>
    );
  }

  if (layout === "guided") {
    const finished = allTasks.filter((t) => isTerminal(t.stage)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const last = finished[0];
    return (
      <>
        <section className="hero" aria-labelledby="home-h1">
          <span className="hero-badge">
            {activity.data ? `Your AI software team · ${activity.data.roles.length} agents ready` : "Your AI software team"}
          </span>
          <PageTitle doc="Home" id="home-h1">
            Describe what to build. Your agents plan it, code it, test it and bring you a pull request to approve.
          </PageTitle>
          {composer("hero")}
        </section>
        <section className="stack" aria-labelledby="how-h" style={{ gap: 14 }}>
          <h2 id="how-h" className="how-title">How it works</h2>
          <ol className="how">
            {HOW_STEPS.map((s) => (
              <li key={s.who}>
                <span className="how-who">{s.who}</span>
                <span style={{ fontWeight: 600 }}>{s.title}</span>
                <span className="how-text">{s.text}</span>
              </li>
            ))}
          </ol>
        </section>
        <div className="two-up">
          <section className="card card-dashed" aria-labelledby="needs0-h" style={{ gap: 6 }}>
            <h2 id="needs0-h" tabIndex={-1}>Needs you</h2>
            <p className="muted">Nothing yet. Approvals and questions from your agents will appear here.</p>
          </section>
          <section className="card card-dashed" aria-labelledby="active0-h" style={{ gap: 6 }}>
            <h2 id="active0-h">Active tasks</h2>
            <p className="muted">No tasks running. Start an idea above and you'll see its progress here.</p>
            {last && (
              <>
                <p className="small">
                  Last finished: <Link to={`/tasks/${last.id}`}>{last.title}</Link> — {last.stage === "pr_opened" ? "PR opened" : "Cancelled"}
                </p>
                <p className="small"><Link to="/tasks">All tasks ({allTasks.length}) →</Link></p>
              </>
            )}
          </section>
        </div>
      </>
    );
  }

  // Dashboard
  const needs = sortNeeds(needsYou.items);
  const sortedActive = [...active].sort((a, b) =>
    Number(needsYou.byTask.has(b.id)) - Number(needsYou.byTask.has(a.id)) || b.updatedAt.localeCompare(a.updatedAt));
  const working = activity.data?.counts.working ?? 0;
  return (
    <>
      <PageTitle doc="Home" visuallyHidden>Home</PageTitle>
      {composer("compact")}
      {needs.length === 0 ? (
        <section aria-labelledby="ny-panel-h">
          <h2 id="ny-panel-h" className="visually-hidden" tabIndex={-1}>Needs you</h2>
          <p className="needs-strip">Nothing needs you right now. You'll see approvals and questions here.</p>
        </section>
      ) : (
        <section className="needs-panel" aria-labelledby="ny-panel-h">
          <div className="spread">
            <h2 id="ny-panel-h" tabIndex={-1}>Needs you · {needs.length}</h2>
            <span className="needs-sub">Agents keep working on everything else while these wait.</span>
          </div>
          <ul className="needs-grid">
            {needs.slice(0, 4).map((it) => (
              <li key={it.key}><NeedsYouCard item={it} density="compact" sectionHeadingId="ny-panel-h" /></li>
            ))}
          </ul>
          {needs.length > 4 && <p><Link to="/needs-you">See all {needs.length} →</Link></p>}
        </section>
      )}
      <div className="dash-row">
        <section className="dash-main" aria-labelledby="active-h">
          <div className="spread">
            <h2 id="active-h">Active tasks</h2>
            {working > 0 ? (
              <span className="working-count"><span className="dot" aria-hidden="true" />{working} {working === 1 ? "agent" : "agents"} working</span>
            ) : (
              <span className="small muted">No agents working right now</span>
            )}
          </div>
          {sortedActive.length === 0 ? (
            <p className="needs-strip">No tasks running. Start an idea above and you'll see its progress here.</p>
          ) : (
            <ul className="task-list">
              {sortedActive.slice(0, 5).map((t) => <li key={t.id}><TaskCard task={t} /></li>)}
            </ul>
          )}
          {(sortedActive.length > 5 || allTasks.length > sortedActive.length) && (
            <p className="small"><Link to="/tasks">All tasks ({allTasks.length}) →</Link></p>
          )}
        </section>
        <section className="dash-side" aria-labelledby="live-h">
          <h2 id="live-h">Live activity</h2>
          <ActivityFeed />
        </section>
      </div>
      <details className="how-details">
        <summary>How Atrium works</summary>
        <ol>
          <li><b>You</b> describe and refine the idea with the product owner, then lock it.</li>
          <li><b>Agents</b> plan it, build it, review it and run your tests. They only ask you if stuck.</li>
          <li><b>You</b> approve the result, and the pull request opens on GitHub.</li>
        </ol>
      </details>
    </>
  );
}
