import { Link } from "react-router-dom";
import type { AgentActivity } from "../api";
import { isStarting, Skeleton, StartingNote } from "../components/PageState";
import { PageTitle } from "../components/PageTitle";
import { RoleAvatar } from "../components/RoleAvatar";
import { StatusPill } from "../components/StatusPill";
import { TokenUsageSection } from "../components/TokenUsage";
import { agoText, formatClock, waitReasonText } from "../format";
import { ROLES } from "../roles";
import { useShell } from "../shell/ShellContext";
import { UsageMeters } from "../shell/UsageMeters";
import { useNow } from "../useNow";

type Row = AgentActivity["roles"][number];

export function Agents() {
  const { activity, tasks } = useShell();
  const now = useNow();
  const a = activity.data;
  const titles = new Map((tasks.data ?? []).map((t) => [t.id, t.title]));
  const byRole = new Map((a?.roles ?? []).map((r) => [r.role, r]));
  const failed = !a && !!activity.error && !isStarting(activity.error);

  return (
    <>
      <header className="page-head">
        <PageTitle doc="Agents">Agents</PageTitle>
        {a && (
          <p className="lede">
            {a.counts.working} working · {a.counts.queued} queued · {a.counts.waiting} waiting · {a.counts.idle} idle.
            Agents pick up work automatically — you never assign them.
          </p>
        )}
      </header>
      {!a && isStarting(activity.error) && <StartingNote />}
      {failed && (
        <div role="alert" className="notice notice-error">
          <p className="notice-text">Couldn't load agent activity. {activity.error!.message}</p>
          <button type="button" className="btn" onClick={activity.reload}>Retry</button>
        </div>
      )}
      <UsageMeters heading="Claude usage" headingLevel="h2" />
      <TokenUsageSection />
      {!a && !activity.error ? (
        <div aria-busy="true"><p role="status" className="visually-hidden">Loading Agents…</p><Skeleton blocks={2} /></div>
      ) : (
        <ul className="grid-agents" aria-label="Agents">
          {ROLES.map((info) => {
            const r: Row | undefined = byRole.get(info.role);
            const state = r?.state;
            return (
              <li key={info.role} className="card agent-card" data-role={info.role}>
                <div className="row" style={{ gap: 10 }}>
                  <RoleAvatar role={info.role} ring={state && state !== "idle" ? state : undefined} />
                  <h2 style={{ fontSize: 15 }}>{info.name}</h2>
                  <span className="mono muted">{info.initials}</span>
                </div>
                <p className="small muted">{info.description}</p>
                {state ? <StatusPill status={state} /> : <StatusPill status="idle" label="Unknown" />}
                {r && state !== "idle" && r.taskId && (
                  <p className="small">
                    <Link to={`/tasks/${r.taskId}`}>{titles.get(r.taskId) ?? r.taskId.slice(-6)}</Link>
                    {state === "working" && r.since && <> · for {agoText(r.since, now).replace(" ago", "")}</>}
                  </p>
                )}
                {state === "waiting" && (
                  <p className="small">{waitReasonText(r?.reason)}{r?.notBefore ? <> · until {formatClock(r.notBefore)}</> : null}</p>
                )}
                {state === "idle" && <p className="small muted">Idle — waiting for work.</p>}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
