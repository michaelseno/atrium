import { useId, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import * as api from "../../api";
import { excerpt, MAX_TEXT, sha7 } from "../../format";
import { asEscalation, errText, prText, summaryOf, useAction } from "../../needs";
import { useShell, type NeedsYouItem } from "../../shell/ShellContext";
import { ConfirmDialog } from "../ConfirmDialog";
import { Markdown } from "../Markdown";
import { ApproveDialog } from "./ApproveDialog";
import { SendBackDialog } from "./SendBackDialog";

const TAG: Record<NeedsYouItem["kind"], string> = {
  approve: "APPROVE RELEASE", decision: "DECISION", problem: "PROBLEM", reply: "REPLY", lock: "READY TO LOCK",
};

/** Focus a section heading by id once the current render has settled (used when the card itself goes away). */
export function focusLater(id: string | undefined): void {
  if (!id) return;
  setTimeout(() => document.getElementById(id)?.focus(), 0);
}

/**
 * One owner action (spec §8.5, §8.8). `compact` = Home panel; `full` = Needs you page and Task detail.
 * `sectionHeadingId` receives focus when the card is resolved (its own buttons disappear with it).
 */
export function NeedsYouCard({ item, density, sectionHeadingId, onResolved }: {
  item: NeedsYouItem; density: "compact" | "full"; sectionHeadingId?: string; onResolved?: () => void;
}) {
  const shell = useShell();
  const project = shell.projects.data?.find((p) => p.id === (item.task?.projectId ?? shell.tasks.data?.find((t) => t.id === item.taskId)?.projectId));
  const headingId = `${item.key}-h`;
  const resolved = (banner: string) => {
    shell.notify(banner);
    shell.needsYou.reload();
    onResolved?.();
    focusLater(sectionHeadingId);
  };

  let body: ReactNode;
  switch (item.kind) {
    case "approve": body = <ApproveBody item={item} density={density} onResolved={resolved} fallbackId={sectionHeadingId} />; break;
    case "decision": body = <DecisionBody item={item} density={density} onResolved={resolved} />; break;
    case "problem": body = <ProblemBody item={item} density={density} onResolved={resolved} fallbackId={sectionHeadingId} />; break;
    default: body = <RefineBody item={item} density={density} />;
  }

  const title =
    item.kind === "approve" ? `${item.taskTitle} is ready to open a PR`
      : item.kind === "reply" ? (density === "compact" ? "Product owner replied" : `The product owner replied on ${item.taskTitle}`)
        : item.kind === "lock" ? (density === "compact" ? item.taskTitle : `The spec for ${item.taskTitle} is ready to lock`)
          : item.title;

  return (
    <article id={item.key} className={`ny-card ny-${item.kind}${density === "full" ? " ny-full" : ""}`} aria-labelledby={headingId} data-kind={item.kind}>
      <div className="ny-meta">
        <span className={`tag tag-${item.kind}`}>{TAG[item.kind]}</span>
        {project && <span>{project.name}</span>}
        {density === "full" && (
          <Link to={`/tasks/${item.taskId}`}>{item.kind === "decision" || item.kind === "problem" ? item.taskTitle : "Open task"}</Link>
        )}
      </div>
      <h3 id={headingId} tabIndex={-1}>{title}</h3>
      {density === "compact" && (item.kind === "decision" || item.kind === "problem" || item.kind === "reply") && (
        <p className="ny-sub">{item.taskTitle}</p>
      )}
      {body}
    </article>
  );
}

type BodyProps = { item: NeedsYouItem; density: "compact" | "full"; onResolved: (banner: string) => void; fallbackId?: string };

function ApproveBody({ item, density, onResolved, fallbackId }: BodyProps) {
  const d = item.decision!;
  const [dialog, setDialog] = useState<"approve" | "send" | null>(null);
  const [showAll, setShowAll] = useState(false);
  const summary = summaryOf(d.card);
  const pr = prText(d.card);
  const lines = summary.split("\n");
  const long = lines.length > 12;
  const fallback = () => (fallbackId ? document.getElementById(fallbackId) : null);
  return (
    <>
      {density === "compact" ? (
        <p className="ny-sub">QA passed{d.reviewedSha ? <> · reviewed commit <code title={d.reviewedSha}>{sha7(d.reviewedSha)}</code></> : null}</p>
      ) : (
        <>
          <section className="stack" aria-label="Release summary">
            <h4 className="eyebrow">Release summary</h4>
            {summary ? <Markdown source={long && !showAll ? lines.slice(0, 12).join("\n") : summary} baseLevel={4} /> : <p className="muted">No summary was provided.</p>}
            {long && (
              <button type="button" className="btn-link" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>
                {showAll ? "Show less" : "Show all"}
              </button>
            )}
          </section>
          {pr ? (
            <section aria-label="Pull request text" className="pr-preview">
              <h4>Pull request: {pr.title}</h4>
              {pr.body ? <Markdown source={pr.body} baseLevel={5} /> : <p className="muted">(empty body)</p>}
            </section>
          ) : (
            <p className="muted">No pull request text was provided; the task title will be used.</p>
          )}
          {d.reviewedSha && <p className="small">Reviewed commit <code title={d.reviewedSha}>{sha7(d.reviewedSha)}</code></p>}
        </>
      )}
      <div className="ny-actions">
        <button type="button" className="btn btn-ink" onClick={() => setDialog("approve")}>
          {density === "compact" ? "Review & approve" : "Review & approve…"}
        </button>
        <button type="button" className="btn" onClick={() => setDialog("send")}>
          {density === "compact" ? "Send back" : "Send back…"}
        </button>
      </div>
      {dialog === "approve" && (
        <ApproveDialog
          decision={d} onClose={() => setDialog(null)} fallbackFocus={fallback}
          onApproved={() => {
            setDialog(null);
            onResolved("Approved. Atrium is pushing the branch and opening the PR — the link appears on the task when it's ready.");
          }}
        />
      )}
      {dialog === "send" && (
        <SendBackDialog
          decision={d} onClose={() => setDialog(null)} fallbackFocus={fallback}
          onSent={() => { setDialog(null); onResolved("Sent back. The architect will re-plan with your notes."); }}
        />
      )}
    </>
  );
}

function DecisionBody({ item, density, onResolved }: BodyProps) {
  const d = item.decision!;
  const card = asEscalation(d.card);
  const { busy, error, run } = useAction();
  const [text, setText] = useState("");
  const id = useId();
  if (density === "compact") {
    return (
      <div className="ny-actions">
        <Link className="btn btn-primary" to={`/needs-you#${item.key}`}>Answer</Link>
      </div>
    );
  }
  const answer = async (a: string) => {
    if (await run(() => api.answerDecision(d.id, a))) onResolved("Answer sent. The agents continue from here — nothing else needed.");
  };
  const rec = card.recommendation.trim().toLowerCase();
  const recIdx = rec ? card.options.findIndex((o) => o.label.trim().toLowerCase() === rec) : -1;
  const trimmed = text.trim();
  return (
    <>
      {card.context && <Markdown source={card.context} baseLevel={4} />}
      <ul className="options" aria-label="Options">
        {card.options.map((o, i) => (
          <li key={i} className={i === recIdx ? "option option-recommended" : "option"}>
            <div className="row">
              <h4>{o.label}</h4>
              {i === recIdx && <span className="chip chip-current">Recommended</span>}
            </div>
            {o.tradeoffs && <p className="small muted">{o.tradeoffs}</p>}
            <div>
              <button type="button" className="btn btn-small" disabled={busy} aria-label={`Choose ${o.label}`} onClick={() => void answer(o.label)}>
                Choose this
              </button>
            </div>
          </li>
        ))}
      </ul>
      {card.recommendation && recIdx < 0 && <p><strong>Recommendation:</strong> {card.recommendation}</p>}
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (trimmed && trimmed.length <= MAX_TEXT) void answer(trimmed); }}>
        <label className="field-label" htmlFor={`${id}-free`}>Or write your own answer</label>
        <textarea id={`${id}-free`} rows={3} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} />
        <div>
          <button type="submit" className="btn" disabled={busy || !trimmed || trimmed.length > MAX_TEXT} aria-busy={busy || undefined}>
            {busy ? "Sending…" : "Send answer"}
          </button>
        </div>
      </form>
      {busy && <p role="status" className="small muted">Sending…</p>}
      {error !== undefined && <p role="alert" className="notice notice-error">Couldn't send: {errText(error)}</p>}
    </>
  );
}

function ProblemBody({ item, density, onResolved, fallbackId }: BodyProps) {
  const d = item.decision!;
  const card = asEscalation(d.card);
  const { busy, error, run } = useAction();
  const [confirm, setConfirm] = useState(false);
  const retry = card.options.find((o) => o.action === "retry");
  const cancel = card.options.find((o) => o.action === "cancel");
  // Engine-error cards answer with the action id only, never free text.
  const act = async (action: "retry" | "cancel") => {
    const ok = await run(() => api.answerDecision(d.id, action));
    if (ok) {
      setConfirm(false);
      onResolved(action === "retry" ? "Retrying. The agent will run again." : "Task cancelled. The branch and worktree were kept.");
    }
    return ok;
  };
  return (
    <>
      {density === "full" && card.context && <Markdown source={card.context} baseLevel={4} />}
      {density === "full" && card.options.length > 0 && (
        <ul className="options" aria-label="Options">
          {card.options.filter((o) => o.action).map((o, i) => (
            <li key={i} className="option">
              <h4>{o.label}</h4>
              {o.tradeoffs && <p className="small muted">{o.tradeoffs}</p>}
            </li>
          ))}
        </ul>
      )}
      <div className="ny-actions">
        {retry && (
          <button type="button" className="btn btn-primary" disabled={busy} aria-busy={busy || undefined} onClick={() => void act("retry")}>
            {busy && !confirm ? "Sending…" : retry.label || "Retry"}
          </button>
        )}
        {cancel && (
          <button type="button" className="btn btn-danger-text" disabled={busy} onClick={() => setConfirm(true)}>
            {density === "full" ? "Cancel task…" : "Cancel task"}
          </button>
        )}
        {density === "compact" && <Link to={`/needs-you#${item.key}`}>Details</Link>}
      </div>
      {error !== undefined && !confirm && <p role="alert" className="notice notice-error">Couldn't send: {errText(error)}</p>}
      {confirm && (
        <ConfirmDialog
          title="Cancel this task?" keepLabel="Keep task" confirmLabel="Cancel task" busyLabel="Cancelling…" danger
          busy={busy} error={error !== undefined ? `Couldn't cancel: ${errText(error)}` : undefined}
          onKeep={() => setConfirm(false)} onConfirm={() => void act("cancel")}
          fallbackFocus={() => (fallbackId ? document.getElementById(fallbackId) : null)}
        >
          <p>This stops the running agent and cancels <strong>{item.taskTitle}</strong>. The branch and worktree are kept.</p>
        </ConfirmDialog>
      )}
    </>
  );
}

function RefineBody({ item, density }: { item: NeedsYouItem; density: "compact" | "full" }) {
  const to = `/tasks/${item.taskId}/refine`;
  const n = density === "compact" ? 140 : 400;
  const quote = item.lastMessage ? excerpt(item.lastMessage.body, n) : "";
  return (
    <>
      {item.kind === "lock" && <p className="ny-sub">The spec is ready to lock.</p>}
      {quote && <p className="ny-sub">“{quote}”</p>}
      <div className="ny-actions">
        <Link className="btn btn-primary" to={to}>{item.kind === "lock" ? "Review & lock" : "Open chat"}</Link>
      </div>
    </>
  );
}
