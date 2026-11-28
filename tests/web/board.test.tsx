import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import type { AgentActivity, Project, Task } from "../../src/web/api";

vi.mock("../../src/web/api", async (orig) => ({
  ...(await orig<typeof import("../../src/web/api")>()),
  listTasks: vi.fn(),
  listProjects: vi.fn(),
  listRunners: vi.fn(),
  getActivity: vi.fn(),
  listOpenDecisions: vi.fn(),
}));
import * as api from "../../src/web/api";
import { Board } from "../../src/web/pages/Board";
import { Projects } from "../../src/web/pages/Projects";
import { Header } from "../../src/web/components/Header";

const projects: Project[] = [
  { id: "p1", name: "Alpha", path: "/a", githubRepo: null, settings: {}, createdAt: "2026-01-01" },
  { id: "p2", name: "Beta", path: "/b", githubRepo: "o/b", settings: {}, createdAt: "2026-01-02" },
];
const task = (o: Partial<Task>): Task => ({
  id: "t", projectId: "p1", title: "T", idea: "i", stage: "refining", branch: null, worktreePath: null, specMd: null,
  createdAt: "", updatedAt: "", readyToLock: 0, warning: null, prUrl: null, ...o,
});
const activity = (o: Partial<AgentActivity> = {}): AgentActivity => ({
  roles: [
    { role: "po", state: "working", taskId: "t1", since: "2026-11-28T10:00:00Z" },
    { role: "architect", state: "queued", taskId: "t2" },
    { role: "qa", state: "queued", taskId: "t3" },
    { role: "uiux", state: "idle" },
  ],
  counts: { working: 1, queued: 2, waiting: 0, idle: 8 },
  guardrails: { runsThisWindow: 12, maxRunsPerWindow: 25, runsThisWeek: 40, maxRunsPerWeek: 150 },
  ...o,
});
const wrap = (ui: React.ReactElement) => render(<MemoryRouter>{ui}</MemoryRouter>);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.listProjects).mockResolvedValue(projects);
  vi.mocked(api.listRunners).mockResolvedValue([{ runner: "claude-cli", pausedUntil: null, backoffLevel: 0 }]);
  vi.mocked(api.getActivity).mockResolvedValue(activity());
  vi.mocked(api.listOpenDecisions).mockResolvedValue([]);
});

describe("Board", () => {
  it("board groups tasks by stage across projects", async () => {
    vi.mocked(api.listTasks).mockResolvedValue([
      task({ id: "a", title: "Login page", projectId: "p1", stage: "refining" }),
      task({ id: "b", title: "Billing", projectId: "p2", stage: "building", warning: "snapshot stale" }),
      task({ id: "c", title: "Docs", projectId: "p2", stage: "refining" }),
    ]);
    wrap(<Board />);
    const refining = await screen.findByRole("region", { name: /refining/i });
    expect(within(refining).getByText("Login page")).toBeTruthy();
    expect(within(refining).getByText("Docs")).toBeTruthy();
    expect(within(refining).queryByText("Billing")).toBeNull();
    const building = screen.getByRole("region", { name: /building/i });
    const card = within(building).getByText("Billing").closest("article")!;
    expect(within(card).getByText("Beta")).toBeTruthy(); // project name on the card
    expect(within(card).getByLabelText(/warning/i)).toBeTruthy(); // warning icon with a text label
    const plain = within(refining).getByText("Login page").closest("article")!;
    expect(within(plain).getByText("Alpha")).toBeTruthy();
    expect(within(plain).queryByLabelText(/warning/i)).toBeNull();
  });

  it("shows empty, loading and error states", async () => {
    vi.mocked(api.listTasks).mockResolvedValueOnce([]);
    const { unmount } = wrap(<Board />);
    expect(screen.getByRole("status").textContent).toMatch(/loading/i);
    expect(await screen.findByText(/no tasks yet/i)).toBeTruthy();
    unmount();
    vi.mocked(api.listTasks).mockRejectedValueOnce(new Error("boom"));
    wrap(<Board />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/boom/);
  });
});

describe("Projects", () => {
  it("lists projects read-only with the CLI registration hint", async () => {
    wrap(<Projects />);
    expect(await screen.findByText("Alpha")).toBeTruthy();
    expect(screen.getByText("/b")).toBeTruthy();
    expect(screen.getByText(/project add/i)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows the empty state with the CLI command", async () => {
    vi.mocked(api.listProjects).mockResolvedValue([]);
    wrap(<Projects />);
    expect(await screen.findByText(/no projects registered/i)).toBeTruthy();
    expect(screen.getByText(/project add/i)).toBeTruthy();
  });
});

describe("Header", () => {
  it("header shows paused runner", async () => {
    const until = new Date();
    until.setHours(15, 0, 0, 0);
    vi.mocked(api.listRunners).mockResolvedValue([{ runner: "claude-cli", pausedUntil: until.toISOString(), backoffLevel: 1 }]);
    wrap(<Header />);
    expect(await screen.findByText(/Claude paused until 15:00/)).toBeTruthy();
  });

  it("shows the inbox count badge", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([{ id: "d" } as never, { id: "e" } as never]);
    wrap(<Header />);
    expect((await screen.findByRole("link", { name: /inbox/i })).textContent).toMatch(/2/);
  });

  it("activity strip shows counts and budget; panel lists roles and states", async () => {
    wrap(<Header />);
    const btn = await screen.findByRole("button", { name: /1 working/i });
    expect(btn.textContent).toContain("1 working · 2 queued · 8 idle");
    expect(btn.textContent).toContain("12/25 runs this window");
    expect(btn.textContent).toContain("40/150 this week");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    const panel = screen.getByRole("region", { name: /agent activity/i });
    const rows = within(panel).getAllByRole("listitem");
    expect(rows).toHaveLength(4);
    expect(within(rows[0]!).getByText("po")).toBeTruthy();
    expect(within(rows[0]!).getByText(/working/i)).toBeTruthy();
    expect(within(rows[0]!).getByText(/t1/)).toBeTruthy();
    expect(within(rows[3]!).getByText(/idle/i)).toBeTruthy();
  });

  it("shows a waiting job's reason and not_before in the panel when supplied", async () => {
    vi.mocked(api.getActivity).mockResolvedValue(
      activity({
        roles: [{ role: "dev-backend", state: "waiting", taskId: "t9", reason: "budget:window", notBefore: "2026-11-28T16:30:00" }],
        counts: { working: 0, queued: 0, waiting: 1, idle: 0 },
      }),
    );
    wrap(<Header />);
    await userEvent.click(await screen.findByRole("button", { name: /waiting/i }));
    const panel = screen.getByRole("region", { name: /agent activity/i });
    expect(within(panel).getByText(/budget:window/)).toBeTruthy();
    expect(within(panel).getByText(/16:30/)).toBeTruthy();
  });

  it("shows a transient starting state on 503 from the activity call", async () => {
    vi.mocked(api.getActivity).mockRejectedValue(new api.ApiError(503, "starting"));
    wrap(<Header />);
    expect(await screen.findByText("Starting…")).toBeTruthy();
  });

  it("surfaces an error instead of crashing when the activity call fails", async () => {
    vi.mocked(api.getActivity).mockRejectedValue(new Error("down"));
    wrap(<Header />);
    await waitFor(() => expect(screen.getByText(/activity unavailable/i)).toBeTruthy());
  });
});
