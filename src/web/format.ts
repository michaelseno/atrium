import type { TaskStage } from "./api";

/** Local HH:MM (24h), e.g. "15:00". */
export function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Full local date + time, for `title` attributes. */
export function formatFull(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/** Compact relative time: "now" (< 60 s, and for future timestamps), "{n}m", "{n}h", "{n}d". */
export function relTime(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const s = Math.floor((now - t) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** "just now" / "4m ago" — for running sentences. */
export function agoText(iso: string, now: number = Date.now()): string {
  const r = relTime(iso, now);
  return r === "now" || r === "" ? "just now" : `${r} ago`;
}

/** Durations: "42s", "3m 10s", "1h 4m". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** The six-step progress model shared by every page (spec §7.2). */
export const STEPS = ["Refine", "Plan", "Build", "Final QA", "Approve", "PR"] as const;

/** 1-based current step for a stage; 7 = all six complete (pr_opened); 0 = cancelled. */
export function stageStep(stage: TaskStage | string): number {
  switch (stage) {
    case "refining": return 1;
    case "planning": return 2;
    case "building": return 3;
    case "final_review": return 4;
    case "awaiting_approval": return 5;
    case "releasing": return 6;
    case "pr_opened": return 7;
    default: return 0;
  }
}

/** Step label for a stage (used by dividers and activity sentences). */
export function stageLabel(stage: string): string {
  if (stage === "pr_opened") return "PR opened";
  if (stage === "cancelled") return "Cancelled";
  if (stage === "releasing") return "Releasing";
  const n = stageStep(stage);
  return n >= 1 && n <= 6 ? STEPS[n - 1]! : stage.replace(/_/g, " ");
}

/** Task groups on the Tasks page, in pipeline order. */
export const STAGE_GROUPS: { stage: TaskStage; label: string }[] = [
  { stage: "refining", label: "Refine" },
  { stage: "planning", label: "Plan" },
  { stage: "building", label: "Build" },
  { stage: "final_review", label: "Final QA" },
  { stage: "awaiting_approval", label: "Approve" },
  { stage: "releasing", label: "Releasing" },
];

export const isTerminal = (stage: string): boolean => stage === "pr_opened" || stage === "cancelled";

/** Plain-language reason a job is waiting for the runner (spec §7.2). */
export function waitReasonText(reason: string | undefined): string {
  switch (reason) {
    case "budget:task": return "this task used its run allowance for the current window";
    case "budget:window": return "the Claude usage window is full";
    case "budget:week": return "the weekly Claude limit is reached";
    case "limit": return "Claude rate limit";
    default: return "waiting for Claude";
  }
}

export const CLI_REGISTER = 'npm run atrium -- project add <path> --test "<cmd>"';

/** Only http(s) URLs are ever linked. */
export const safeUrl = (u: string | null | undefined): string | null => (u && /^https?:\/\//i.test(u) ? u : null);

export const MAX_TEXT = 20_000;

/** Task name derived from an idea: first non-empty line, whitespace collapsed, cut at 80 chars on a word boundary. */
export function deriveTitle(idea: string): string {
  const line = idea.split(/\r?\n/).find((l) => l.trim() !== "")?.replace(/\s+/g, " ").trim() ?? "";
  if (line.length <= 80) return line;
  const cut = line.slice(0, 80);
  const sp = cut.lastIndexOf(" ");
  return `${(sp > 20 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}

/** Plain-text excerpt of agent Markdown: markers `#*\`` stripped, whitespace collapsed, cut at `n` chars. */
export function excerpt(md: string, n: number): string {
  const s = md.replace(/[#*`]/g, "").replace(/\s+/g, " ").trim();
  return s.length <= n ? s : `${s.slice(0, n).trimEnd()}…`;
}

export const sha7 = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : "");

// ---------------------------------------------------------------- token accounting

/** Sum of the four token counters (the display total includes cache tokens). */
export const tokenTotal = (c: { input: number; output: number; cacheRead: number; cacheCreation: number } | undefined): number =>
  c ? c.input + c.output + c.cacheRead + c.cacheCreation : 0;

/** Compact token count: "950", "12.3K", "123K", "1.2M", "4.5B". */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n < 1000) return String(Math.round(n));
  const units = ["K", "M", "B", "T"];
  let v = n;
  for (let i = 0; i < units.length; i++) {
    v /= 1000;
    const r = v < 100 ? Math.round(v * 10) / 10 : Math.round(v);
    if (r < 1000 || i === units.length - 1) return `${r}${units[i]}`;
  }
  return String(n);
}

/** Full count with thousands separators, e.g. "1,234,567". */
export const formatTokensFull = (n: number): string => Math.max(0, Math.round(n)).toLocaleString("en-US");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Local `YYYY-MM-DD` for a Date. */
export function localDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
/** Parse a `YYYY-MM-DD` as a local date (noon, so DST shifts never change the day). */
export function parseDay(day: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12) : null;
}
/** `n` consecutive local days ending at `end` (inclusive), oldest first. */
export function lastDays(n: number, end: Date): string[] {
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) out.push(localDay(new Date(end.getFullYear(), end.getMonth(), end.getDate() - i, 12)));
  return out;
}
/** "Dec 1" for a local `YYYY-MM-DD`. */
export function dayLabel(day: string): string {
  const d = parseDay(day);
  return d ? `${MONTHS[d.getMonth()]} ${d.getDate()}` : day;
}
/** "Tue, Dec 1" for a local `YYYY-MM-DD`. */
export function dayLabelLong(day: string): string {
  const d = parseDay(day);
  return d ? `${WEEKDAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}` : day;
}
