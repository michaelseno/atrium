import { useEffect, useId, useRef, useState, type RefObject } from "react";
import type { TokenCounts, UsageGroupBy, UsageTrend } from "../api";
import { dayLabel, dayLabelLong, formatTokens, formatTokensFull, lastDays, parseDay, tokenTotal } from "../format";
import { roleName } from "../roles";

export interface TrendRow { day: string; values: Record<string, number>; total: number }

/**
 * Normalise a trend response: exactly `days` consecutive local days ending at the later of today and the last
 * server day, every key present on every day (missing days/keys count as 0). Keys keep the server order;
 * keys seen only in values are appended.
 */
export function zeroFill(trend: Pick<UsageTrend, "days" | "keys" | "series">, today: Date = new Date()): { keys: string[]; rows: TrendRow[] } {
  const keys = [...trend.keys];
  const byDay = new Map<string, Record<string, TokenCounts>>();
  let lastServerDay = "";
  for (const s of trend.series ?? []) {
    byDay.set(s.day, s.values ?? {});
    if (s.day > lastServerDay) lastServerDay = s.day;
    for (const k of Object.keys(s.values ?? {})) if (!keys.includes(k)) keys.push(k);
  }
  const todayDays = lastDays(1, today)[0]!;
  const end = lastServerDay > todayDays ? (parseDay(lastServerDay) ?? today) : today;
  const rows = lastDays(trend.days, end).map((day) => {
    const v = byDay.get(day) ?? {};
    const values: Record<string, number> = {};
    let total = 0;
    for (const k of keys) {
      const n = tokenTotal(v[k]);
      values[k] = n;
      total += n;
    }
    return { day, values, total };
  });
  return { keys, rows };
}

/** Display label for a series key. */
export function keyLabel(key: string, groupBy: UsageGroupBy): string {
  if (key === "other") return "Other";
  return groupBy === "role" ? roleName(key) : key;
}

/** Palette class for the i-th key ("other" always neutral). Colours come from existing theme tokens (styles.css). */
export const seriesClass = (key: string, i: number): string => (key === "other" ? "tk-other" : `tk-s${i % 8}`);

/** Smallest "nice" step (1, 2, 2.5, 5 × 10^n, at least 1) giving about `ticks` intervals up to `max`. */
function niceScale(max: number, ticks = 4): { top: number; step: number } {
  if (max <= 0) return { top: 1, step: 1 };
  const raw = max / ticks;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const f = raw / pow;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  const step = Math.max(1, nice * pow);
  return { top: step * Math.ceil(max / step), step };
}

/** Width of an element, tracked with ResizeObserver; `fallback` when unmeasurable (tests, first paint). */
function useWidth(fallback: number): [RefObject<HTMLDivElement>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => { const cw = el.clientWidth; if (cw > 0) setW(cw); };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

const H = 200;
const M = { top: 10, right: 8, bottom: 26, left: 48 };

/**
 * Daily token trend: one stacked bar per day (stack = model or role), inline SVG, no dependencies.
 * Accessible as `role="img"` with a summary label plus a data table (visually hidden unless shown).
 */
export function TokenTrend({ trend, today }: { trend: UsageTrend; today?: Date }) {
  const { keys, rows } = zeroFill(trend, today);
  const [ref, width] = useWidth(640);
  const [showTable, setShowTable] = useState(false);
  const tableId = useId();
  const grand = rows.reduce((a, r) => a + r.total, 0);
  const groupWord = trend.groupBy === "role" ? "role" : "model";

  if (grand === 0) {
    return <p className="muted tk-empty">No token usage in the last {trend.days} days.</p>;
  }

  const peak = rows.reduce((a, r) => (r.total > a.total ? r : a), rows[0]!);
  const { top, step } = niceScale(peak.total);
  const plotW = Math.max(60, width - M.left - M.right);
  const plotH = H - M.top - M.bottom;
  const band = plotW / rows.length;
  const barW = Math.min(40, Math.max(2, band * 0.68));
  const y = (v: number) => M.top + plotH - (v / top) * plotH;
  const ticks: number[] = [];
  for (let t = 0; t <= top + step / 2; t += step) ticks.push(t);
  const maxLabels = Math.max(1, Math.floor(plotW / 46));
  const labelEvery = Math.ceil(rows.length / maxLabels);
  const summary = `Stacked bar chart of daily tokens by ${groupWord}, last ${trend.days} days. `
    + `Total ${formatTokens(grand)} tokens. Highest day ${dayLabel(peak.day)} with ${formatTokens(peak.total)} tokens.`;

  return (
    <div className="tk-trend">
      <ul className="tk-legend" aria-label="Legend">
        {keys.map((k, i) => (
          <li key={k}><span className={`tk-swatch ${seriesClass(k, i)}`} aria-hidden="true" />{keyLabel(k, trend.groupBy)}</li>
        ))}
      </ul>
      <div ref={ref} className="tk-chart">
        <svg role="img" aria-label={summary} width={width} height={H} viewBox={`0 0 ${width} ${H}`} data-testid="token-trend-svg">
          <g aria-hidden="true">
            {ticks.map((t) => (
              <g key={t} className="tk-tick">
                <line x1={M.left} x2={M.left + plotW} y1={y(t)} y2={y(t)} className={t === 0 ? "tk-axis" : "tk-grid"} />
                <text x={M.left - 6} y={y(t)} dy="0.32em" textAnchor="end">{formatTokens(t)}</text>
              </g>
            ))}
            {rows.map((r, di) => {
              const x = M.left + di * band + (band - barW) / 2;
              let acc = 0;
              const showLabel = (rows.length - 1 - di) % labelEvery === 0;
              return (
                <g key={r.day} className="tk-day" data-day={r.day}>
                  <title>{`${dayLabelLong(r.day)}: ${formatTokens(r.total)} tokens`}</title>
                  {keys.map((k, ki) => {
                    const v = r.values[k] ?? 0;
                    if (v <= 0) return null;
                    const y0 = y(acc);
                    acc += v;
                    const y1 = y(acc);
                    return (
                      <rect key={k} className={`tk-bar ${seriesClass(k, ki)}`} x={x} width={barW} y={y1} height={Math.max(0.5, y0 - y1)}>
                        <title>{`${dayLabelLong(r.day)} · ${keyLabel(k, trend.groupBy)}: ${formatTokens(v)} tokens`}</title>
                      </rect>
                    );
                  })}
                  {showLabel && (
                    <text className="tk-xlabel" x={M.left + di * band + band / 2} y={H - 8} textAnchor="middle">{dayLabel(r.day)}</text>
                  )}
                </g>
              );
            })}
          </g>
        </svg>
      </div>
      <div className="row">
        <button type="button" className="btn-link small" aria-expanded={showTable} aria-controls={tableId} onClick={() => setShowTable((v) => !v)}>
          {showTable ? "Hide data table" : "Show data table"}
        </button>
        <span className="small muted">Totals include cache read and cache creation tokens.</span>
      </div>
      <div id={tableId} className={showTable ? "tk-table-wrap" : "visually-hidden"}>
        <table className="tk-table">
          <caption className="visually-hidden">Daily tokens by {groupWord}, last {trend.days} days</caption>
          <thead>
            <tr>
              <th scope="col">Day</th>
              {keys.map((k) => <th key={k} scope="col">{keyLabel(k, trend.groupBy)}</th>)}
              <th scope="col">Total</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.day}>
                <th scope="row">{dayLabelLong(r.day)}</th>
                {keys.map((k) => <td key={k} className="mono">{formatTokensFull(r.values[k] ?? 0)}</td>)}
                <td className="mono">{formatTokensFull(r.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
