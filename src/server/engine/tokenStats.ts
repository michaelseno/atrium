/**
 * Token accounting read model (design 2026-12-01 §8 + review addendum 6/7). Shapes run_usage rows into the
 * `/api/usage/*` and `/api/tasks/:id/usage` responses. Read-only; usage.ts guardrails are untouched.
 *
 * Time: windows are local calendar days (server local time). Boundaries are local midnights converted to
 * UTC ISO for the indexed `occurred_at` range filter; rows are then bucketed with `localDay()`, the same
 * function used to label zero-filled days, so DST days (23/25 h) are handled by the Date arithmetic.
 * Weeks start Monday 00:00 local time.
 */
import type { Repo, UsageRow, UsageSums } from "../db/repo";

export interface TokenCounts { input: number; output: number; cacheRead: number; cacheCreation: number }
export type TokenCountsWithRuns = TokenCounts & { runs: number };
export type UsageGroupBy = "model" | "role";
export const USAGE_WINDOWS = [7, 30] as const;
export type UsageDays = (typeof USAGE_WINDOWS)[number];
/** Weeks in the summary's `byWeek` (current week included). */
export const SUMMARY_WEEKS = 8;
/** Max trend keys; beyond it the smallest are merged into `OTHER_KEY`. */
export const MAX_TREND_KEYS = 8;
export const OTHER_KEY = "other";

const zero = (): TokenCounts => ({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0 });
const add = (a: TokenCounts, b: TokenCounts): TokenCounts =>
  ({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheCreation: a.cacheCreation + b.cacheCreation });
export const totalOf = (c: TokenCounts) => c.input + c.output + c.cacheRead + c.cacheCreation;
const counts = (r: TokenCounts): TokenCounts => ({ input: r.input, output: r.output, cacheRead: r.cacheRead, cacheCreation: r.cacheCreation });
const withRuns = (s: UsageSums): TokenCountsWithRuns => ({ ...counts(s), runs: s.runs });

const pad = (n: number) => String(n).padStart(2, "0");
/** Local calendar date `YYYY-MM-DD` of an instant. */
export function localDay(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
/** Local midnight `offset` calendar days after `d`'s local date (DST-safe: built from y/m/d, not ms). */
export function localMidnight(d: Date, offset = 0): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset);
}
/** Local midnight of the Monday that starts `d`'s week. */
export function weekStart(d: Date): Date {
  return localMidnight(d, -((d.getDay() + 6) % 7));
}

/** The last `days` local days ending today: `[from, to)` as UTC ISO plus the day labels, oldest first. */
export function dayWindow(now: Date, days: number): { from: string; to: string; labels: string[] } {
  const labels = Array.from({ length: days }, (_, i) => localDay(localMidnight(now, i - (days - 1))));
  return { from: localMidnight(now, -(days - 1)).toISOString(), to: localMidnight(now, 1).toISOString(), labels };
}

export interface UsageSummary {
  days: UsageDays;
  window: TokenCountsWithRuns;
  allTime: TokenCountsWithRuns;
  byRole: (TokenCountsWithRuns & { role: string })[];
  byWeek: (TokenCountsWithRuns & { weekStart: string })[];
}

export function usageSummary(repo: Repo, days: UsageDays, now: Date): UsageSummary {
  const w = dayWindow(now, days);
  const byRole = repo.usageByRole({ from: w.from, to: w.to })
    .map((r) => ({ role: r.role, ...withRuns(r) }))
    .sort((a, b) => totalOf(b) - totalOf(a) || (a.role < b.role ? -1 : a.role > b.role ? 1 : 0));

  const thisWeek = weekStart(now);
  const starts = Array.from({ length: SUMMARY_WEEKS }, (_, i) => localMidnight(thisWeek, -7 * (SUMMARY_WEEKS - 1 - i)));
  const labels = starts.map(localDay);
  const buckets = new Map(labels.map((l) => [l, { c: zero(), runs: new Set<string>() }]));
  for (const r of repo.usageRows({ from: starts[0]!.toISOString(), to: localMidnight(thisWeek, 7).toISOString() })) {
    const b = buckets.get(localDay(weekStart(new Date(r.occurredAt))));
    if (!b) continue; // unparseable timestamp; cannot happen for rows the range filter returned
    b.c = add(b.c, r);
    b.runs.add(r.runId);
  }
  return {
    days,
    window: withRuns(repo.usageTotals({ from: w.from, to: w.to })),
    allTime: withRuns(repo.usageTotals()),
    byRole,
    byWeek: labels.map((l) => ({ weekStart: l, ...buckets.get(l)!.c, runs: buckets.get(l)!.runs.size })),
  };
}

export interface UsageTrend {
  days: UsageDays;
  groupBy: UsageGroupBy;
  keys: string[];
  series: { day: string; values: Record<string, TokenCounts> }[];
}

export function usageTrend(repo: Repo, days: UsageDays, groupBy: UsageGroupBy, now: Date): UsageTrend {
  const w = dayWindow(now, days);
  const rows = repo.usageRows({ from: w.from, to: w.to });
  // Closed mapping from the validated enum to a row field (never derived from raw input).
  const keyOf = groupBy === "model" ? (r: UsageRow) => r.model : (r: UsageRow) => r.role;

  const totals = new Map<string, number>();
  for (const r of rows) totals.set(keyOf(r), (totals.get(keyOf(r)) ?? 0) + totalOf(r));
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([k]) => k);
  const keep = ranked.length > MAX_TREND_KEYS ? ranked.slice(0, MAX_TREND_KEYS - 1) : ranked;
  const kept = new Set(keep);
  const keys = ranked.length > MAX_TREND_KEYS ? [...keep, OTHER_KEY] : keep;
  const bucketKey = (r: UsageRow) => (kept.has(keyOf(r)) ? keyOf(r) : OTHER_KEY);

  const byDay = new Map(w.labels.map((d) => [d, Object.fromEntries(keys.map((k) => [k, zero()])) as Record<string, TokenCounts>]));
  for (const r of rows) {
    const values = byDay.get(localDay(new Date(r.occurredAt)));
    if (!values) continue;
    const k = bucketKey(r);
    values[k] = add(values[k] ?? zero(), r);
  }
  return { days, groupBy, keys, series: w.labels.map((day) => ({ day, values: byDay.get(day)! })) };
}

export interface TaskUsage {
  taskId: string;
  total: TokenCounts;
  runs: { runId: string; role: string; mode: string; startedAt: string; status: string;
    models: (TokenCounts & { model: string })[]; total: TokenCounts }[];
}

/** Per-run token figures of a task (runs without rows appear with `models: []` and a zero total). */
export function taskUsage(repo: Repo, taskId: string): TaskUsage {
  const byRun = new Map<string, UsageRow[]>();
  for (const r of repo.usageRowsForTaskRuns(taskId)) byRun.set(r.runId, [...(byRun.get(r.runId) ?? []), r]);
  let total = zero();
  const runs = repo.listTaskRuns(taskId).map((run) => {
    const models = (byRun.get(run.runId) ?? []).map((r) => ({ model: r.model, ...counts(r) }));
    const t = models.reduce<TokenCounts>((acc, m) => add(acc, m), zero());
    total = add(total, t);
    return { runId: run.runId, role: run.role, mode: run.mode, startedAt: run.startedAt, status: run.status, models, total: t };
  });
  return { taskId, total, runs };
}
