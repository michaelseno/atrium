import { STEPS, stageStep } from "../format";

type SegState = "complete" | "current" | "needs" | "upcoming";
const HIDDEN: Record<SegState, string> = { complete: "completed", current: "current", needs: "needs you", upcoming: "not started" };

/**
 * The six-step bar (Refine → Plan → Build → Final QA → Approve → PR). `needsYou` turns the current step amber.
 * Cancelled tasks: `reached` (1–6, from the timeline) keeps earlier steps complete; without it every segment is
 * shown in track colour with the label "Cancelled".
 */
export function StepProgress({ stage, size = "sm", needsYou = false, subLabel, reached }: {
  stage: string; size?: "sm" | "lg"; needsYou?: boolean; subLabel?: string; reached?: number;
}) {
  const cancelled = stage === "cancelled";
  const step = cancelled ? 0 : stageStep(stage);
  const segs: SegState[] = STEPS.map((_, i) => {
    const n = i + 1;
    if (cancelled) return reached && n < reached ? "complete" : "upcoming";
    if (step === 7 || n < step) return "complete";
    if (n === step) return needsYou ? "needs" : "current";
    return "upcoming";
  });
  const current = step >= 1 && step <= 6 ? STEPS[step - 1] : undefined;
  return (
    <div className="steps-wrap" data-stage={stage}>
      <ol aria-label="Progress" className={`steps steps-${size}`}>
        {STEPS.map((label, i) => {
          const s = segs[i]!;
          const isCurrent = s === "current" || s === "needs";
          return (
            <li key={label} className={`step step-${s}`} aria-current={isCurrent ? "step" : undefined}>
              <span className="step-bar" aria-hidden="true" />
              <span className="step-label">
                {label}
                <span className="visually-hidden">, {cancelled && reached === i + 1 ? "cancelled" : HIDDEN[s]}</span>
                {size === "lg" && isCurrent && subLabel ? <><br /><span className="step-sub">{subLabel}</span></> : null}
              </span>
            </li>
          );
        })}
      </ol>
      {cancelled ? (
        <p className="steps-cancelled-label">Cancelled</p>
      ) : current && size === "sm" ? (
        <p className="steps-compact-label" aria-hidden="true">Step {step} of 6 · {current}</p>
      ) : null}
    </div>
  );
}
