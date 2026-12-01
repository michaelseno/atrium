import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../src/web/api", async (orig) => (await import("./apiMock")).apiMock(await orig<object>()));
import * as api from "../../src/web/api";
import type { TimelineItem } from "../../src/web/api";
import { dayLabel, formatTokens, lastDays, tokenTotal } from "../../src/web/format";
import { zeroFill } from "../../src/web/shell/TokenTrend";
import { defaults, detail, ev, renderApp, task, taskUsage, tokens, usageSummary, usageTrend } from "./helpers";

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  defaults();
});

describe("formatting", () => {
  it("formatTokens is compact: K / M / B with one decimal under 100, rounding up a unit when needed", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(-5)).toBe("0");
    expect(formatTokens(NaN)).toBe("0");
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(1000)).toBe("1K");
    expect(formatTokens(12_345)).toBe("12.3K");
    expect(formatTokens(123_456)).toBe("123K");
    expect(formatTokens(999_950)).toBe("1M");
    expect(formatTokens(1_234_567)).toBe("1.2M");
    expect(formatTokens(4_500_000_000)).toBe("4.5B");
    expect(tokenTotal(tokens({ input: 1, output: 2, cacheRead: 3, cacheCreation: 4 }))).toBe(10);
  });

  it("zeroFill returns exactly `days` local days ending today, missing days and keys as 0", () => {
    const today = new Date(2026, 11, 1, 15);
    const out = zeroFill({
      days: 7, keys: ["a", "b"],
      series: [
        { day: "2026-11-27", values: { a: tokens({ input: 5, output: 5 }) } },
        { day: "2026-12-01", values: { b: tokens({ cacheRead: 7 }), c: tokens({ output: 1 }) } },
      ],
    }, today);
    expect(out.rows.map((r) => r.day)).toEqual(["2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01"]);
    expect(out.keys).toEqual(["a", "b", "c"]);
    expect(out.rows[2]!.values).toEqual({ a: 10, b: 0, c: 0 });
    expect(out.rows[0]!.total).toBe(0);
    expect(out.rows[6]!).toMatchObject({ total: 8, values: { a: 0, b: 7, c: 1 } });
  });
});

// ---------------------------------------------------------------- TaskDetail
const at = (m: number) => `2026-11-28T10:${String(m).padStart(2, "0")}:00Z`;
const timeline: TimelineItem[] = [
  ev(1, "job_started", { jobId: "j1", role: "dev-backend", mode: "work", runId: "r1" }, at(1)),
  ev(2, "job_finished", { jobId: "j1", role: "dev-backend", mode: "work", status: "done", summary: "Built it" }, at(4)),
  ev(3, "job_started", { jobId: "j2", role: "qa", mode: "work", runId: "r2" }, at(5)),
  ev(4, "job_finished", { jobId: "j2", role: "qa", mode: "work", status: "done", summary: "Tests pass" }, at(6)),
];
const usage = taskUsage({
  total: tokens({ input: 2_000, output: 10_300, cacheRead: 1_200_000, cacheCreation: 40_000 }),
  runs: [
    {
      runId: "r1", role: "dev-backend", mode: "work", startedAt: at(1), status: "succeeded",
      models: [{ model: "claude-sonnet-x", input: 2_000, output: 10_300, cacheRead: 1_200_000, cacheCreation: 40_000 }],
      total: tokens({ input: 2_000, output: 10_300, cacheRead: 1_200_000, cacheCreation: 40_000 }),
    },
    { runId: "r2", role: "qa", mode: "work", startedAt: at(5), status: "succeeded", models: [], total: tokens() },
  ],
});

describe("TaskDetail tokens", () => {
  beforeEach(() => {
    vi.mocked(api.listTasks).mockResolvedValue([task()]);
    vi.mocked(api.getTask).mockResolvedValue(detail());
    vi.mocked(api.getTimeline).mockResolvedValue(timeline);
  });

  it("shows the task total with the 4-way breakdown, per-run totals, and the figure on the matching timeline row", async () => {
    vi.mocked(api.getTaskUsage).mockResolvedValue(usage);
    renderApp("/tasks/t1");
    const sec = (await screen.findByRole("heading", { name: "Tokens" })).closest("section")!;
    await waitFor(() => expect(sec.textContent).toMatch(/1\.3M tokens · 2 runs/));
    expect(api.getTaskUsage).toHaveBeenCalledWith("t1");
    const terms = within(sec).getAllByRole("term").map((t) => t.textContent);
    expect(terms).toEqual(["Input", "Output", "Cache read", "Cache creation"]);
    expect(within(sec).getAllByRole("definition").map((d) => d.textContent)).toEqual(["2K", "10.3K", "1.2M", "40K"]);
    const perRun = within(sec).getByRole("list", { name: "Tokens per run" });
    const [r1, r2] = within(perRun).getAllByRole("listitem");
    expect(r1!.textContent).toMatch(/Backend dev.*1\.3M/);
    expect(r2!.textContent).toMatch(/QA.*no data/);

    const tl = within(await screen.findByRole("list", { name: "Timeline" }));
    const be = tl.getByText("Built it").closest("li")!;
    expect(be.textContent).toContain("1.3M tokens");
    expect(be.querySelector(".tk-run")!.getAttribute("title")).toBe("Input 2,000 · Output 10,300 · Cache read 1,200,000 · Cache creation 40,000");
    const qa = tl.getByText("Tests pass").closest("li")!;
    expect(qa.textContent).not.toMatch(/tokens/);
    expect(document.body.textContent).not.toMatch(/\$|cost|% of/i);
  });

  it("empty: no token data recorded for this task", async () => {
    renderApp("/tasks/t1");
    expect(await screen.findByText("No token data recorded for this task.")).toBeTruthy();
  });

  it("error shows Retry, which refetches", async () => {
    vi.mocked(api.getTaskUsage).mockRejectedValueOnce(new Error("boom")).mockResolvedValue(usage);
    renderApp("/tasks/t1");
    const alert = await screen.findByText(/Couldn't load token usage\. boom/);
    await userEvent.click(within(alert.closest('[role="alert"]') as HTMLElement).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/1\.3M/, { selector: ".tk-big" })).toBeTruthy();
    expect(api.getTaskUsage).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------- Agents
const w = (o: Partial<api.TokenCountsWithRuns>): api.TokenCountsWithRuns => ({ ...tokens(o), runs: o.runs ?? 0 });

function trendFor(days: 7 | 30, groupBy: api.UsageGroupBy, sparse = false): api.UsageTrend {
  const all = lastDays(days, new Date());
  const keys = groupBy === "model" ? ["claude-sonnet-x", "claude-haiku-y"] : ["dev-backend", "qa"];
  const picked = sparse ? [all[all.length - 3]!, all[all.length - 1]!] : all;
  return usageTrend({
    days, groupBy, keys,
    series: picked.map((day, i) => ({
      day, values: { [keys[0]!]: tokens({ input: 1000 * (i + 1), cacheRead: 10_000 }), [keys[1]!]: tokens({ output: 500 }) },
    })),
  });
}

describe("Agents token usage", () => {
  beforeEach(() => {
    vi.mocked(api.getUsageSummary).mockImplementation(async (days = 7) => usageSummary({
      days,
      window: w({ input: 12_000, output: 3_400, cacheRead: days === 7 ? 1_500_000 : 9_000_000, cacheCreation: 25_000, runs: 14 }),
      allTime: w({ input: 50_000, output: 20_000, cacheRead: 20_000_000, cacheCreation: 100_000, runs: 90 }),
      byRole: [
        { role: "dev-backend", ...w({ input: 10_000, output: 3_000, cacheRead: 1_400_000, cacheCreation: 20_000, runs: 10 }) },
        { role: "qa", ...w({ input: 2_000, output: 400, cacheRead: 100_000, cacheCreation: 5_000, runs: 4 }) },
      ],
    }));
    vi.mocked(api.getUsageTrend).mockImplementation(async (days = 7, groupBy = "model") => trendFor(days, groupBy));
  });

  const section = async () => (await screen.findByRole("heading", { level: 2, name: "Token usage" })).closest("section")!;
  const chart = () => screen.findByRole("img", { name: /Stacked bar chart of daily tokens/ });

  it("summary: window total, breakdown, runs, all-time, by role and by week (compact numbers)", async () => {
    renderApp("/agents");
    const sec = await section();
    await waitFor(() => expect(sec.querySelector(".tk-big")?.textContent).toBe("1.5M"));
    expect(sec.textContent).toMatch(/Last 7 days/);
    expect(sec.textContent).toMatch(/tokens · 14 runs · all time 20.2M/);
    const dl = sec.querySelector(".tk-summary dl")!;
    expect(within(dl as HTMLElement).getAllByRole("definition").map((d) => d.textContent)).toEqual(["12K", "3.4K", "1.5M", "25K"]);
    const byRole = within(sec).getByRole("table", { name: "Tokens by role, last 7 days" });
    const rows = within(byRole).getAllByRole("row");
    expect(rows[1]!.textContent).toMatch(/^Backend dev1\.4M10K3K1\.4M20K10$/);
    expect(rows[2]!.textContent).toMatch(/^QA107K/);
    const byWeek = within(sec).getByRole("table", { name: "Tokens by week" });
    expect(within(byWeek).getAllByRole("row")).toHaveLength(9);
    expect(byWeek.textContent).toContain(dayLabel("2026-11-30"));
    expect(sec.textContent).not.toMatch(/\$|cost|% of/i);
  });

  it("chart: accessible name summarises the data, one bar group per day, legend and a data table", async () => {
    renderApp("/agents");
    const svg = await chart();
    expect(svg.tagName.toLowerCase()).toBe("svg");
    expect(svg.getAttribute("aria-label")).toMatch(/by model, last 7 days\. Total \d+(\.\d)?K tokens\. Highest day .+ with .+ tokens\./);
    expect(svg.querySelectorAll("g.tk-day")).toHaveLength(7);
    const legend = screen.getByRole("list", { name: "Legend" });
    expect(within(legend).getAllByRole("listitem").map((l) => l.textContent)).toEqual(["claude-sonnet-x", "claude-haiku-y"]);
    // table is available to assistive tech, and can be shown visually
    const toggle = screen.getByRole("button", { name: "Show data table" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const wrap = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(wrap.className).toBe("visually-hidden");
    expect(within(wrap).getAllByRole("row")).toHaveLength(8);
    await userEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Hide data table" }).getAttribute("aria-expanded")).toBe("true");
    expect(wrap.className).toBe("tk-table-wrap");
  });

  it("range toggle refetches summary and trend for 30 days and draws 30 groups", async () => {
    renderApp("/agents");
    await chart();
    const range = screen.getByRole("group", { name: "Range" });
    expect(within(range).getByRole("button", { name: "7 days" }).getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(within(range).getByRole("button", { name: "30 days" }));
    await waitFor(() => expect(api.getUsageSummary).toHaveBeenLastCalledWith(30));
    expect(api.getUsageTrend).toHaveBeenLastCalledWith(30, "model");
    expect(within(range).getByRole("button", { name: "30 days" }).getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(document.querySelectorAll("g.tk-day")).toHaveLength(30));
    expect((await chart()).getAttribute("aria-label")).toMatch(/last 30 days/);
    expect((await section()).textContent).toMatch(/Last 30 days/);
  });

  it("group-by toggle refetches the trend by role and labels series with role names", async () => {
    renderApp("/agents");
    await chart();
    await userEvent.click(within(screen.getByRole("group", { name: "Group by" })).getByRole("button", { name: "Role" }));
    await waitFor(() => expect(api.getUsageTrend).toHaveBeenLastCalledWith(7, "role"));
    await waitFor(() => expect(within(screen.getByRole("list", { name: "Legend" })).getAllByRole("listitem").map((l) => l.textContent)).toEqual(["Backend dev", "QA"]));
    expect((await chart()).getAttribute("aria-label")).toMatch(/by role/);
    expect(api.getUsageSummary).toHaveBeenCalledTimes(1);
  });

  it("zero-fills days the server omitted: still one group per day, empty days have no bars and 0 in the table", async () => {
    vi.mocked(api.getUsageTrend).mockImplementation(async (days = 7, groupBy = "model") => trendFor(days, groupBy, true));
    renderApp("/agents");
    const svg = await chart();
    const groups = svg.querySelectorAll("g.tk-day");
    expect(groups).toHaveLength(7);
    const withBars = [...groups].map((g) => g.querySelectorAll("rect").length);
    expect(withBars).toEqual([0, 0, 0, 0, 2, 0, 2]);
    const table = screen.getByRole("button", { name: "Show data table" });
    const rows = within(document.getElementById(table.getAttribute("aria-controls")!)!).getAllByRole("row");
    expect(rows[1]!.textContent).toMatch(/000$/);
  });

  it("empty state: no token usage recorded yet (no chart)", async () => {
    vi.mocked(api.getUsageSummary).mockImplementation(async (days = 7) => usageSummary({ days }));
    vi.mocked(api.getUsageTrend).mockImplementation(async (days = 7, groupBy = "model") => usageTrend({ days, groupBy }));
    renderApp("/agents");
    expect(await screen.findByText("No token usage recorded yet.")).toBeTruthy();
    expect(screen.queryByRole("img", { name: /Stacked bar chart/ })).toBeNull();
    expect(screen.getByRole("group", { name: "Range" })).toBeTruthy();
  });

  it("a range with no usage shows a chart-level empty message", async () => {
    vi.mocked(api.getUsageTrend).mockImplementation(async (days = 7, groupBy = "model") => usageTrend({ days, groupBy }));
    renderApp("/agents");
    expect(await screen.findByText("No token usage in the last 7 days.")).toBeTruthy();
  });

  it("errors show Retry and the agent cards still render", async () => {
    vi.mocked(api.getUsageSummary).mockRejectedValueOnce(new Error("db down"));
    renderApp("/agents");
    const alert = (await screen.findByText(/Couldn't load token usage\. db down/)).closest('[role="alert"]') as HTMLElement;
    expect(await screen.findByRole("list", { name: "Agents" })).toBeTruthy();
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await chart()).toBeTruthy();
  });
});
