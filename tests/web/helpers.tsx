import { vi } from "vitest";
import { render } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import * as api from "../../src/web/api";
import type { AgentActivity, Decision, Message, Project, Task, TaskDetail, TaskEvent, TimelineItem } from "../../src/web/api";
import { App } from "../../src/web/App";
import { lastDays } from "../../src/web/format";

export const SHA = "0123456789abcdef0123456789abcdef01234567";

export const project = (o: Partial<Project> = {}): Project => ({
  id: "p1", name: "Alpha", path: "/repos/alpha", githubRepo: null, settings: {}, createdAt: "2026-01-01T00:00:00Z", ...o,
});
export const task = (o: Partial<Task> = {}): Task => ({
  id: "t1", projectId: "p1", title: "Dark mode", idea: "add dark mode", stage: "building", branch: "atrium/dark-mode",
  worktreePath: null, specMd: null, createdAt: "2026-11-28T09:00:00Z", updatedAt: "2026-11-28T10:00:00Z",
  readyToLock: 0, warning: null, prUrl: null, ...o,
});
export type OpenD = Decision & { taskTitle: string };
const dBase = { taskId: "t1", subtaskId: null, status: "open" as const, answer: null, createdAt: "2026-11-28T10:00:00Z", answeredAt: null, taskTitle: "Dark mode" };
export const escalation = (o: Partial<OpenD> = {}): OpenD => ({
  ...dBase, id: "d1", kind: "escalation",
  card: {
    title: "Which storage?", context: "Need to persist the theme.", recommendation: "localStorage",
    options: [
      { label: "localStorage", tradeoffs: "Simple but per-browser" },
      { label: "Server setting", tradeoffs: "Synced but needs an API" },
    ],
  },
  ...o,
});
export const engineError = (o: Partial<OpenD> = {}): OpenD => ({
  ...dBase, id: "d2", kind: "escalation",
  card: {
    title: "Release step failed", context: "git push was rejected", recommendation: "Retry",
    options: [
      { label: "Retry", tradeoffs: "Runs the failed step again", action: "retry" },
      { label: "Cancel task", tradeoffs: "Stops the task", action: "cancel" },
    ],
  },
  ...o,
});
export const finalApproval = (o: Partial<OpenD> = {}): OpenD => ({
  ...dBase, id: "d3", kind: "final_approval",
  card: { summaryMarkdown: "## Release\n\n- added toggle\n\n<img src=x onerror=alert(1)>" },
  reviewedSha: SHA, ...o,
});
export const activity = (o: Partial<AgentActivity> = {}): AgentActivity => ({
  roles: [
    { role: "coordinator", state: "idle" }, { role: "po", state: "idle" }, { role: "architect", state: "idle" },
    { role: "uiux", state: "idle" }, { role: "dev-backend", state: "idle" }, { role: "dev-frontend", state: "idle" },
    { role: "design-reviewer", state: "idle" }, { role: "security-reviewer", state: "idle" }, { role: "qa", state: "idle" },
    { role: "quality-reviewer", state: "idle" }, { role: "release-manager", state: "idle" },
  ],
  counts: { working: 0, queued: 0, waiting: 0, idle: 11 },
  guardrails: { runsThisWindow: 9, maxRunsPerWindow: 25, runsThisWeek: 27, maxRunsPerWeek: 150 },
  ...o,
});
/** Activity with some roles replaced. */
export const activityWith = (rows: AgentActivity["roles"]): AgentActivity => {
  const a = activity();
  const roles = a.roles.map((r) => rows.find((x) => x.role === r.role) ?? r);
  const counts = { working: 0, queued: 0, waiting: 0, idle: 0 };
  for (const r of roles) counts[r.state]++;
  return { ...a, roles, counts };
};
export const msg = (id: string, from: string, body: string, at: string, taskId = "t1"): TimelineItem => ({
  source: "message", at,
  message: { id, taskId, subtaskId: null, kind: "chat", fromRole: from, toRole: null, body, createdAt: at } as Message,
});
export const ev = (id: number, type: string, payload: unknown, at: string, taskId = "t1"): TimelineItem => ({
  source: "event", at, event: { id, taskId, type, payload, createdAt: at } as TaskEvent,
});
export const detail = (t: Partial<Task> = {}, o: Partial<TaskDetail> = {}): TaskDetail => ({
  task: task(t), subtasks: [], decisions: [], warnings: [],
  refinement: { specMarkdown: null, readyToLock: !!t.readyToLock }, ...o,
});

/** Sensible defaults for every endpoint: one project, no tasks, nothing open, idle agents. */
export function defaults(): void {
  vi.mocked(api.listProjects).mockResolvedValue([project()]);
  vi.mocked(api.listTasks).mockResolvedValue([]);
  vi.mocked(api.listOpenDecisions).mockResolvedValue([]);
  vi.mocked(api.listRunners).mockResolvedValue([{ runner: "claude-cli", pausedUntil: null, backoffLevel: 0 }]);
  vi.mocked(api.getActivity).mockResolvedValue(activity());
  vi.mocked(api.getTimeline).mockResolvedValue([]);
  vi.mocked(api.getTask).mockResolvedValue(detail());
  vi.mocked(api.getProjectMemory).mockResolvedValue(memory());
  vi.mocked(api.getGitHubContext).mockResolvedValue(ghCtx({ status: "none" }));
  vi.mocked(api.getUsageSummary).mockImplementation(async (days = 7) => usageSummary({ days }));
  vi.mocked(api.getUsageTrend).mockImplementation(async (days = 7, groupBy = "model") => usageTrend({ days, groupBy }));
  vi.mocked(api.getTaskUsage).mockResolvedValue(taskUsage());
}

export const tokens = (o: Partial<api.TokenCounts> = {}): api.TokenCounts => ({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0, ...o });
const withRuns = (o: Partial<api.TokenCountsWithRuns> = {}): api.TokenCountsWithRuns => ({ ...tokens(o), runs: o.runs ?? 0 });
/** Empty usage (no runs recorded): every week zero-filled. */
export const usageSummary = (o: Partial<api.UsageSummary> = {}): api.UsageSummary => ({
  days: 7, window: withRuns(), allTime: withRuns(), byRole: [],
  byWeek: ["2026-10-12", "2026-10-19", "2026-10-26", "2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30"].map((weekStart) => ({ weekStart, ...withRuns() })),
  ...o,
});
/** Zero-filled trend ending at today's local date. */
export const usageTrend = (o: Partial<api.UsageTrend> = {}): api.UsageTrend => {
  const days = o.days ?? 7;
  return { days, groupBy: "model", keys: [], series: lastDays(days, new Date()).map((day) => ({ day, values: {} })), ...o };
};
export const taskUsage = (o: Partial<api.TaskUsage> = {}): api.TaskUsage => ({ taskId: "t1", total: tokens(), runs: [], ...o });

export const memory = (o: Partial<api.ProjectMemory> = {}): api.ProjectMemory => ({
  exists: true, content: "# Project memory\n\n- first **fact**", etag: "e1", sizeBytes: 40, updatedAt: "2026-11-28T10:00:00Z",
  externallyModified: false, entryCount: 2, pendingEntries: 0, path: "/data/projects/p1/memory.md", ...o,
});
export const ghCtx = (o: Partial<api.GitHubContext> = {}): api.GitHubContext => ({
  status: "ok", fetchedAt: new Date().toISOString(), reason: null, openIssueCount: 3, openPrCount: 1, countsCapped: false,
  issues: [{ number: 7, title: "Fix <b>bug</b>", labels: [], updatedAt: "2026-11-28T10:00:00Z", author: "o", url: "https://github.com/o/a/issues/7" }],
  prs: [{ number: 9, title: "Add toggle", headRefName: "x", isDraft: false, updatedAt: "2026-11-28T10:00:00Z", author: "o", url: "https://github.com/o/a/pull/9" }],
  ...o,
});

let currentPath = "";
function LocationProbe() {
  const loc = useLocation();
  currentPath = `${loc.pathname}${loc.search}${loc.hash}`;
  return null;
}
export const location = (): string => currentPath;

export function renderApp(path = "/") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
      <LocationProbe />
    </MemoryRouter>,
  );
}

/** Stub matchMedia so `(max-width: 1023px)` matches (narrow layout). */
export function narrowViewport(narrow: boolean): void {
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches: narrow && /max-width/.test(q), media: q, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
  }));
}
