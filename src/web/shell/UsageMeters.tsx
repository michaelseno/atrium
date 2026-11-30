import { formatClock } from "../format";
import { isStarting } from "../components/PageState";
import { useShell } from "./ShellContext";

function Meter({ label, aria, n, max }: { label: string; aria: string; n: number; max: number }) {
  const pct = max > 0 ? Math.min(100, Math.round((n / max) * 100)) : 0;
  const tone = pct >= 100 ? "full" : pct >= 75 ? "warn" : "";
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="meter-row">
        <span>{label}</span>
        <span className="mono">{n}/{max}{pct >= 100 ? " · Full" : ""}</span>
      </div>
      <div className="meter" role="meter" aria-valuemin={0} aria-valuemax={max} aria-valuenow={Math.min(n, max)} aria-label={aria}>
        <div className={`meter-fill ${tone}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** A runner pause still in the future, if any. */
export function usePausedUntil(): string | null {
  const { runners } = useShell();
  const now = Date.now();
  const r = runners.data?.find((x) => x.pausedUntil && Date.parse(x.pausedUntil) > now);
  return r?.pausedUntil ?? null;
}

export function PausedNote() {
  const until = usePausedUntil();
  if (!until) return null;
  return (
    <p className="usage-note" role="status">
      Claude is paused until {formatClock(until)} (rate limit). Agents resume automatically — nothing needed from you.
    </p>
  );
}

/** Claude usage card: runs this window / this week from activity guardrails (spec §7, §8.10). */
export function UsageMeters({ heading = "Claude usage", headingLevel = "div" }: { heading?: string; headingLevel?: "div" | "h2" }) {
  const { activity } = useShell();
  const g = activity.data?.guardrails;
  const H = headingLevel;
  return (
    <section className="usage" aria-label={headingLevel === "div" ? heading : undefined} aria-labelledby={headingLevel === "h2" ? "usage-h" : undefined}>
      <H className={headingLevel === "div" ? "eyebrow" : undefined} id={headingLevel === "h2" ? "usage-h" : undefined}>{heading}</H>
      {g ? (
        <>
          <Meter label="This window" aria="Claude runs this window" n={g.runsThisWindow} max={g.maxRunsPerWindow} />
          <Meter label="This week" aria="Claude runs this week" n={g.runsThisWeek} max={g.maxRunsPerWeek} />
        </>
      ) : isStarting(activity.error) ? (
        <p className="small muted">Starting…</p>
      ) : activity.error ? (
        <p className="small muted">Usage unavailable</p>
      ) : (
        <div aria-hidden="true" className="stack" style={{ gap: 10 }}>
          <div className="skeleton skeleton-line" /><div className="skeleton skeleton-line" />
        </div>
      )}
      <PausedNote />
    </section>
  );
}
