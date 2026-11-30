import { useState } from "react";
import type { AgentActivity, Subtask } from "../api";
import { AREA_LABEL, roleName, subtaskSteps } from "../roles";
import { Icon } from "./icons";
import { RoleAvatar } from "./RoleAvatar";
import { StatusPill } from "./StatusPill";

/** Defensive read of the parsed subtask spec (`{description, acceptance[]}`). */
export function specOf(spec: unknown): { description: string; acceptance: string[] } {
  if (typeof spec === "string") return { description: spec, acceptance: [] };
  const s = (spec ?? {}) as { description?: unknown; acceptance?: unknown };
  return {
    description: typeof s.description === "string" ? s.description : "",
    acceptance: Array.isArray(s.acceptance) ? s.acceptance.filter((a): a is string => typeof a === "string") : [],
  };
}

/** The role holding an in-progress subtask (client mirror of the pipeline; see `subtaskSteps`). */
export function subtaskHolder(s: Subtask): string | null {
  if (s.stage !== "in_progress") return null;
  const steps = subtaskSteps(s.area, s.tags);
  const i = s.stepIndex ?? 0;
  return i >= 0 && i < steps.length ? steps[i]! : null;
}

export function SubtaskCard({ subtask: s, taskId, activity, decisionAnchor }: {
  subtask: Subtask; taskId: string; activity: AgentActivity | undefined; decisionAnchor?: string;
}) {
  const [open, setOpen] = useState(false);
  const steps = subtaskSteps(s.area, s.tags);
  const idx = s.stepIndex ?? 0;
  const inRange = idx >= 0 && idx < steps.length;
  const holder = subtaskHolder(s);
  const escalated = s.stage === "escalated";
  const holderWorking = !!holder && activity?.roles.some((r) => r.role === holder && r.taskId === taskId && r.state === "working");
  const pill =
    s.stage === "done" ? <StatusPill status="done" />
      : escalated ? <StatusPill status="escalated" label="Escalated — needs your decision" />
        : s.stage === "in_progress" ? (holderWorking ? <StatusPill status="working" /> : <StatusPill status="queued" label="In progress" />)
          : s.stage === "pending" ? <StatusPill status="idle" label="Not started" />
            : <StatusPill status="idle" label={s.stage.replace(/_/g, " ")} />;
  const spec = specOf(s.spec);
  const tags = (s.tags ?? []).filter((t) => t === "ui" || t === "security");
  return (
    <article className="card subtask-card" data-escalated={escalated ? "true" : undefined} aria-labelledby={`sub-${s.id}`}>
      <div className="spread" style={{ alignItems: "flex-start" }}>
        <h3 id={`sub-${s.id}`} className="wrap-any"><span className="mono muted">{s.key}</span> {s.title}</h3>
        {pill}
      </div>
      <div className="row">
        <span className="chip">{AREA_LABEL[s.area] ?? s.area}</span>
        {tags.map((t) => <span key={t} className="chip">{t === "ui" ? "UI" : "Security"}</span>)}
      </div>
      {(inRange || s.stage === "done") && (
        <ol className="row" aria-label="Steps" style={{ listStyle: "none", margin: 0, padding: 0, gap: 6 }}>
          {steps.map((r, i) => {
            const done = s.stage === "done" || i < idx;
            const current = s.stage === "in_progress" && i === idx;
            return (
              <li key={r} className={`chip${current ? " chip-current" : done ? " chip-done" : ""}`} aria-current={current ? "step" : undefined}>
                {done && <Icon name="check" size={12} />}
                {roleName(r)}
                <span className="visually-hidden">{done ? ", completed" : current ? ", current" : ""}</span>
              </li>
            );
          })}
        </ol>
      )}
      {holder && (
        <p className="row small"><RoleAvatar role={holder} size="sm" /> {roleName(holder)} has it</p>
      )}
      <p className="small muted">Rework loops: {s.loopCount ?? 0} <span>(times reviewers sent it back)</span></p>
      {escalated && decisionAnchor && <p className="small"><a href={`#${decisionAnchor}`}>Go to decision</a></p>}
      {(spec.description || spec.acceptance.length > 0) && (
        <div>
          <button type="button" className="btn btn-small" aria-expanded={open} aria-controls={`subd-${s.id}`} onClick={() => setOpen((v) => !v)}>
            Details
          </button>
          <div id={`subd-${s.id}`} hidden={!open} className="stack small" style={{ marginTop: 8, gap: 6 }}>
            {spec.description && <p style={{ whiteSpace: "pre-wrap" }}>{spec.description}</p>}
            {spec.acceptance.length > 0 && (
              <ul style={{ margin: 0, paddingLeft: 18 }}>{spec.acceptance.map((a, i) => <li key={i}>{a}</li>)}</ul>
            )}
          </div>
        </div>
      )}
    </article>
  );
}
