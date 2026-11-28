import { useState } from "react";
import { Link, NavLink } from "react-router-dom";
import * as api from "../api";
import { formatClock } from "../format";
import { useLive } from "../useStream";

const ICON: Record<api.ActivityState, string> = { working: "●", queued: "◔", waiting: "⏸", idle: "○" };

export function Header() {
  const runners = useLive(api.listRunners, []);
  const inbox = useLive(api.listOpenDecisions, []);
  const activity = useLive(api.getActivity, []);
  const [open, setOpen] = useState(false);

  const paused = runners.data?.find((r) => r.pausedUntil);
  const openCount = inbox.data?.length ?? 0;
  const a = activity.data;

  return (
    <header className="app-header">
      <div className="app-header-row">
        <Link to="/" className="brand">Atrium</Link>
        <nav aria-label="Main" className="nav">
          <NavLink to="/" end>Board</NavLink>
          <NavLink to="/new">New idea</NavLink>
          <NavLink to="/projects">Projects</NavLink>
          <NavLink to="/inbox">
            Inbox
            {openCount > 0 && <span className="badge" aria-label={`${openCount} open`}>{openCount}</span>}
          </NavLink>
        </nav>
        <div className="header-status">
          {paused?.pausedUntil && (
            <span className="pill pill-warn" role="status">⏸ Claude paused until {formatClock(paused.pausedUntil)}</span>
          )}
          {a ? (
            <button
              type="button"
              className="activity-strip"
              aria-expanded={open}
              aria-controls="activity-panel"
              onClick={() => setOpen((o) => !o)}
            >
              <span>
                {a.counts.working} working · {a.counts.queued} queued
                {a.counts.waiting > 0 ? ` · ${a.counts.waiting} waiting` : ""} · {a.counts.idle} idle
              </span>
              <span className="sep" aria-hidden="true">|</span>
              <span>{a.guardrails.runsThisWindow}/{a.guardrails.maxRunsPerWindow} runs this window</span>
              <span className="sep" aria-hidden="true">|</span>
              <span>{a.guardrails.runsThisWeek}/{a.guardrails.maxRunsPerWeek} this week</span>
            </button>
          ) : activity.error instanceof api.ApiError && activity.error.status === 503 ? (
            <span className="muted" role="status">Starting…</span>
          ) : activity.error ? (
            <span className="pill pill-error">Activity unavailable</span>
          ) : (
            <span className="muted" role="status">Loading activity…</span>
          )}
        </div>
      </div>
      {open && a && (
        <section id="activity-panel" className="activity-panel" aria-label="Agent activity">
          <ul>
            {a.roles.map((r) => (
              <li key={r.role} className={`role role-${r.state}`}>
                <span className="role-name">{r.role}</span>
                <span className="state"><span aria-hidden="true">{ICON[r.state]} </span>{r.state}</span>
                {r.taskId && <Link to={`/tasks/${r.taskId}`} className="role-task">{r.taskId.slice(-6)}</Link>}
                {r.reason && <span className="role-reason">{r.reason}</span>}
                {r.notBefore && <span className="role-until">until {formatClock(r.notBefore)}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </header>
  );
}
