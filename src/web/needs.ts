import { useRef, useState } from "react";
import type { EscalationCard } from "./api";

/** Defensive read of an escalation card (malformed cards get safe defaults). */
export function asEscalation(card: unknown): EscalationCard {
  const c = (card ?? {}) as Partial<EscalationCard>;
  return {
    title: String(c.title ?? "Decision needed"), context: String(c.context ?? ""), recommendation: String(c.recommendation ?? ""),
    options: Array.isArray(c.options)
      ? c.options.map((o) => ({ label: String(o?.label ?? ""), tradeoffs: String(o?.tradeoffs ?? ""), ...(o?.action ? { action: o.action } : {}) }))
      : [],
  };
}

/** M4: the PR text written before approval; approving publishes exactly this. */
export function prText(card: unknown): { title: string; body: string } | null {
  const c = (card ?? {}) as { prTitle?: unknown; prBody?: unknown };
  return typeof c.prTitle === "string" && c.prTitle ? { title: c.prTitle, body: typeof c.prBody === "string" ? c.prBody : "" } : null;
}

export function summaryOf(card: unknown): string {
  const s = (card as { summaryMarkdown?: unknown } | null)?.summaryMarkdown;
  return typeof s === "string" ? s : "";
}

export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Run an owner action; exposes busy + error and refuses double submits (also within one tick). */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const inFlight = useRef(false);
  const run = async (fn: () => Promise<unknown>): Promise<boolean> => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(e);
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return { busy, error, run, clearError: () => setError(undefined) };
}
