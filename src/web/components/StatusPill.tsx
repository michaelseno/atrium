// Status is never colour-only: every pill has a glyph (aria-hidden), a text label and a distinct lightness (spec §11.2).

export type Status = "working" | "queued" | "waiting" | "idle" | "needs" | "done" | "failed" | "escalated";

export const STATUS_LABEL: Record<Status, string> = {
  working: "Working", queued: "Queued", waiting: "Waiting", idle: "Idle", needs: "Needs you", done: "Done",
  failed: "Failed", escalated: "Escalated",
};

/** The status glyph alone (inline SVG, aria-hidden). Only `working` animates (and not under reduced motion). */
export function StatusGlyph({ status, size = 12 }: { status: Status; size?: number }) {
  const common = { width: size, height: size, viewBox: "0 0 12 12", "aria-hidden": true as const, focusable: "false" as const };
  const solid = "var(--solid, currentColor)";
  switch (status) {
    case "working":
      return <svg {...common} className="glyph glyph-working"><circle cx="6" cy="6" r="4.5" fill={solid} /></svg>;
    case "queued":
      return (
        <svg {...common} className="glyph">
          <circle cx="6" cy="6" r="4.25" fill="none" stroke={solid} strokeWidth="1.5" />
          <path d="M6 1.75a4.25 4.25 0 0 1 0 8.5z" fill={solid} />
        </svg>
      );
    case "waiting":
      return <svg {...common} className="glyph"><rect x="2.5" y="2" width="2.4" height="8" rx="0.8" fill={solid} /><rect x="7.1" y="2" width="2.4" height="8" rx="0.8" fill={solid} /></svg>;
    case "idle":
      return <svg {...common} className="glyph"><circle cx="6" cy="6" r="4.25" fill="none" stroke={solid} strokeWidth="1.5" /></svg>;
    case "needs":
      return (
        <svg {...common} className="glyph">
          <circle cx="6" cy="6" r="5.5" fill={solid} />
          <path d="M6 3v3.6M6 8.4v.2" stroke="var(--surface)" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
    case "done":
      return <svg {...common} className="glyph"><path d="M2 6.3l2.6 2.6L10 3.4" fill="none" stroke={solid} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>;
    case "failed":
      return <svg {...common} className="glyph"><path d="M3 3l6 6M9 3l-6 6" stroke={solid} strokeWidth="1.8" strokeLinecap="round" /></svg>;
    case "escalated":
      return (
        <svg {...common} className="glyph">
          <path d="M6 1l5.2 9.5H.8z" fill={solid} />
          <path d="M6 4.5v2.6M6 8.7v.1" stroke="var(--surface)" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      );
  }
}

export function StatusPill({ status, label }: { status: Status; label?: string }) {
  return (
    <span className={`pill st-${status}`} data-status={status}>
      <StatusGlyph status={status} />
      <span>{label ?? STATUS_LABEL[status]}</span>
    </span>
  );
}
