import { useState } from "react";
import * as api from "../api";
import type { TokenCounts, UsageDays, UsageGroupBy } from "../api";
import { dayLabel, formatClock, formatFull, formatTokens, formatTokensFull, localDay, tokenTotal } from "../format";
import { modeLabel, roleName } from "../roles";
import { TokenTrend } from "../shell/TokenTrend";
import { useLive, type Live } from "../useStream";
import { PageState, Skeleton } from "./PageState";

/** Tooltip-style breakdown: "Input 1,200 · Output 340 · Cache read 9,000 · Cache creation 0". */
export const breakdownText = (c: TokenCounts): string =>
  `Input ${formatTokensFull(c.input)} · Output ${formatTokensFull(c.output)} · Cache read ${formatTokensFull(c.cacheRead)} · Cache creation ${formatTokensFull(c.cacheCreation)}`;

/** Four-way breakdown as a description list. */
export function TokenBreakdown({ c }: { c: TokenCounts }) {
  const items: [string, number][] = [["Input", c.input], ["Output", c.output], ["Cache read", c.cacheRead], ["Cache creation", c.cacheCreation]];
  return (
    <dl className="tk-breakdown">
      {items.map(([label, n]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className="mono" title={formatTokensFull(n)}>{formatTokens(n)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Segmented toggle (radio-like buttons with aria-pressed). */
export function Segmented<T extends string | number>({ label, value, options, onChange }: {
  label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="seg">
      {options.map((o) => (
        <button key={String(o.value)} type="button" aria-pressed={o.value === value} onClick={() => { if (o.value !== value) onChange(o.value); }}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

const RANGE: { value: UsageDays; label: string }[] = [{ value: 7, label: "7 days" }, { value: 30, label: "30 days" }];
const GROUP: { value: UsageGroupBy; label: string }[] = [{ value: "model", label: "Model" }, { value: "role", label: "Role" }];

/** Agents page "Token usage" section (design §9): window summary, daily trend, by role, by week. */
export function TokenUsageSection() {
  const [days, setDays] = useState<UsageDays>(7);
  const [groupBy, setGroupBy] = useState<UsageGroupBy>("model");
  const summary = useLive(() => api.getUsageSummary(days), [days], { debounceMs: 5000 });
  const trend = useLive(() => api.getUsageTrend(days, groupBy), [days, groupBy], { debounceMs: 5000 });

  return (
    <section className="stack tk-section" aria-labelledby="tk-h">
      <div className="spread">
        <h2 id="tk-h">Token usage</h2>
        <Segmented label="Range" value={days} options={RANGE} onChange={setDays} />
      </div>
      <PageState res={summary} thing="token usage" skeleton={<Skeleton blocks={2} />}>
        {(s) => tokenTotal(s.allTime) === 0 ? (
          <p className="card muted">No token usage recorded yet.</p>
        ) : (
          <>
            <div className="card tk-summary">
              <div className="tk-total">
                <span className="eyebrow">Last {s.days} days</span>
                <span className="tk-big mono" title={`${formatTokensFull(tokenTotal(s.window))} tokens`}>{formatTokens(tokenTotal(s.window))}</span>
                <span className="small muted">tokens · {s.window.runs} {s.window.runs === 1 ? "run" : "runs"} · all time {formatTokens(tokenTotal(s.allTime))}</span>
              </div>
              <TokenBreakdown c={s.window} />
            </div>
            <div className="card">
              <div className="spread">
                <h3>Daily tokens</h3>
                <Segmented label="Group by" value={groupBy} options={GROUP} onChange={setGroupBy} />
              </div>
              <PageState res={trend} thing="the token trend" skeleton={<div className="skeleton tk-skeleton" aria-hidden="true" />}>
                {(t) => <TokenTrend trend={t} />}
              </PageState>
            </div>
            <div className="two-up">
              <div className="card">
                <h3>By role</h3>
                {s.byRole.length === 0 ? <p className="small muted">No usage in the last {s.days} days.</p> : (
                  <div className="tk-table-wrap">
                    <table className="tk-table" aria-label={`Tokens by role, last ${s.days} days`}>
                      <thead><tr><th scope="col">Role</th><th scope="col">Total</th><th scope="col">Input</th><th scope="col">Output</th><th scope="col">Cache read</th><th scope="col">Cache creation</th><th scope="col">Runs</th></tr></thead>
                      <tbody>
                        {s.byRole.map((r) => (
                          <tr key={r.role}>
                            <th scope="row">{roleName(r.role)}</th>
                            <td className="mono" title={formatTokensFull(tokenTotal(r))}>{formatTokens(tokenTotal(r))}</td>
                            <td className="mono">{formatTokens(r.input)}</td>
                            <td className="mono">{formatTokens(r.output)}</td>
                            <td className="mono">{formatTokens(r.cacheRead)}</td>
                            <td className="mono">{formatTokens(r.cacheCreation)}</td>
                            <td className="mono">{r.runs}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
              <div className="card">
                <h3>By week</h3>
                <div className="tk-table-wrap">
                  <table className="tk-table" aria-label="Tokens by week">
                    <thead><tr><th scope="col">Week of</th><th scope="col">Total</th><th scope="col">Runs</th></tr></thead>
                    <tbody>
                      {s.byWeek.map((w) => (
                        <tr key={w.weekStart}>
                          <th scope="row">{dayLabel(w.weekStart)}</th>
                          <td className="mono" title={breakdownText(w)}>{formatTokens(tokenTotal(w))}</td>
                          <td className="mono">{w.runs}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </>
        )}
      </PageState>
    </section>
  );
}

/** "Dec 1 14:02" (local). */
function runWhen(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : `${dayLabel(localDay(d))} ${formatClock(iso)}`;
}

/** TaskDetail "Tokens" card (design §9): task total + breakdown, per-run totals. */
export function TaskTokensCard({ res }: { res: Live<api.TaskUsage> }) {
  return (
    <section className="stack" aria-labelledby="tk-task-h">
      <h2 id="tk-task-h">Tokens</h2>
      <div className="card tk-task">
        <PageState res={res} thing="token usage" skeleton={<Skeleton lines={2} blocks={0} />}>
          {(u) => tokenTotal(u.total) === 0 ? (
            <p className="small muted">No token data recorded for this task.</p>
          ) : (
            <>
              <p className="tk-total">
                <span className="tk-big mono" title={`${formatTokensFull(tokenTotal(u.total))} tokens`}>{formatTokens(tokenTotal(u.total))}</span>
                <span className="small muted"> tokens · {u.runs.length} {u.runs.length === 1 ? "run" : "runs"}</span>
              </p>
              <TokenBreakdown c={u.total} />
              {u.runs.length > 0 && (
                <details className="tk-runs">
                  <summary className="small">Per run ({u.runs.length})</summary>
                  <ul aria-label="Tokens per run">
                    {u.runs.map((r) => {
                      const t = tokenTotal(r.total);
                      return (
                        <li key={r.runId} data-run={r.runId}>
                          <span className="tk-run-who">
                            {roleName(r.role)}{modeLabel(r.mode) && <span className="muted"> · {modeLabel(r.mode)}</span>}
                            {" "}<time className="tl-time" dateTime={r.startedAt} title={formatFull(r.startedAt)}>{runWhen(r.startedAt)}</time>
                          </span>
                          {r.models.length === 0 || t === 0 ? (
                            <span className="small muted">no data</span>
                          ) : (
                            <span className="mono small" title={`${breakdownText(r.total)}${r.models.length ? ` · ${r.models.map((m) => m.model).join(", ")}` : ""}`}>
                              {formatTokens(t)}
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </details>
              )}
            </>
          )}
        </PageState>
      </div>
    </section>
  );
}
