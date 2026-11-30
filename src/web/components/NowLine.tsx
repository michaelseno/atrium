import { Link } from "react-router-dom";
import type { Now } from "../nowline";
import type { NeedsYouItem } from "../shell/ShellContext";
import { Icon } from "./icons";
import { StatusGlyph, type Status } from "./StatusPill";

const ACTION: Record<NeedsYouItem["kind"], string> = {
  approve: "Review & approve", decision: "Answer", problem: "Details", lock: "Review & lock", reply: "Open chat",
};

export function needsHref(item: NeedsYouItem): string {
  return item.kind === "lock" || item.kind === "reply" ? `/tasks/${item.taskId}/refine` : `/needs-you#${item.key}`;
}

/** One-sentence status of a task; always ends with whether the owner is needed. */
export function NowLine({ now, compact = false }: { now: Now | undefined; compact?: boolean }) {
  if (!now) return <div className="skeleton skeleton-line" aria-hidden="true" style={{ height: 40 }} />;
  const glyph: Status | null = now.tone === "unknown" ? null : now.tone;
  return (
    <div className={`nowline${now.tone === "needs" ? " nowline-needs" : ""}${compact ? " nowline-clamp" : ""}`} data-tone={now.tone}>
      {glyph && <span className={`st-${glyph}`} style={{ background: "none", display: "inline-flex" }}><StatusGlyph status={glyph} size={10} /></span>}
      <span className="nowline-text">
        {now.lead && <strong>{now.lead} </strong>}
        {now.text}
        {now.prUrl && (
          <>
            {" "}
            <a href={now.prUrl} target="_blank" rel="noopener noreferrer">
              View on GitHub <Icon name="external" size={12} /><span className="visually-hidden"> (opens in new tab)</span>
            </a>
          </>
        )}
      </span>
      {now.item && <Link className="btn btn-small btn-ink" to={needsHref(now.item)}>{ACTION[now.item.kind]}</Link>}
    </div>
  );
}
