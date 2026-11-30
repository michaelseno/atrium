import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../src/web/api", async (orig) => (await import("./apiMock")).apiMock(await orig<object>()));
import * as api from "../../src/web/api";
import type { Run, Subtask, TimelineItem } from "../../src/web/api";
import { activityWith, defaults, detail, escalation, ev, renderApp, task } from "./helpers";

const subtasks: Subtask[] = [
  { id: "s1", taskId: "t1", key: "api", title: "Settings API", spec: { description: "Store the theme", acceptance: ["GET returns it"] }, area: "backend", stage: "done", loopCount: 0, stepIndex: 2, tags: [] },
  { id: "s2", taskId: "t1", key: "ui", title: "Toggle UI", spec: {}, area: "frontend", stage: "in_progress", loopCount: 2, stepIndex: 1, tags: ["ui"] },
  { id: "s3", taskId: "t1", key: "sec", title: "Audit", spec: {}, area: "backend", stage: "escalated", loopCount: 1, stepIndex: 1, tags: ["security"] },
];
const at = (m: number) => `2026-11-28T10:${String(m).padStart(2, "0")}:00Z`;
const timeline: TimelineItem[] = [
  ev(1, "task_created", { title: "Dark mode" }, at(0)),
  ev(2, "stage_changed", { from: "planning", to: "building" }, at(1)),
  ev(3, "job_started", { jobId: "j1", role: "dev-backend", mode: "work", runId: "r1" }, at(2)),
  {
    source: "message", at: at(3),
    message: { id: "m1", taskId: "t1", subtaskId: null, kind: "chat", fromRole: "po", toRole: "owner", body: "Spec **locked**", createdAt: at(3) },
  },
  ev(5, "job_finished", { jobId: "j1", role: "dev-backend", mode: "work", status: "done", summary: "Implemented the API" }, "2026-11-28T10:05:10Z"),
  ev(6, "job_superseded", { jobId: "j2" }, at(6)),
  ev(7, "job_cancelled", { jobId: "j3", role: "qa", wasRunning: true }, at(7)),
  ev(8, "job_started", { jobId: "j4", role: "design-reviewer", mode: "work" }, new Date(Date.now() - 240_000).toISOString()),
  ev(9, "commit", { sha: "abcdef1234567", message: "add api" }, at(9)),
  ev(10, "snapshot", {}, at(10)),
];
const run = (raw: string): Run => ({
  id: "r1", jobId: "j1", runner: "claude-cli", startedAt: "", endedAt: null, exitCode: 0, rawOutput: raw, status: "succeeded",
});

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  defaults();
  vi.mocked(api.listTasks).mockResolvedValue([task()]);
  vi.mocked(api.getTask).mockResolvedValue(detail({}, { subtasks, warnings: ["snapshot was partial"] }));
  vi.mocked(api.getTimeline).mockResolvedValue(timeline);
});

const open = () => renderApp("/tasks/t1");
const tl = async () => within(await screen.findByRole("list", { name: "Timeline" }));

describe("T1 header", () => {
  it("shows title, project, branch, 6-step progress with sub-label and the NowLine; Cancel visible; no PR link", async () => {
    vi.mocked(api.getActivity).mockResolvedValue(activityWith([{ role: "dev-frontend", state: "working", taskId: "t1", since: new Date().toISOString() }]));
    open();
    expect(await screen.findByRole("heading", { level: 1, name: "Dark mode" })).toBeTruthy();
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByText("atrium/dark-mode")).toBeTruthy();
    const current = screen.getByRole("list", { name: "Progress" }).querySelector('[aria-current="step"]')!;
    expect(current.textContent).toMatch(/Build, current.*subtask 2 of 3/);
    await waitFor(() => expect(document.querySelector(".nowline")!.textContent).toMatch(/Frontend dev is writing code for “Toggle UI” · started just now · nothing needed from you\./));
    expect(screen.getByRole("button", { name: "Cancel task" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /view pull request/i })).toBeNull();
    expect(screen.getByText("snapshot was partial").getAttribute("role")).toBe("status");
  });

  it("links an http(s) PR and hides Cancel once the PR is open", async () => {
    vi.mocked(api.getTask).mockResolvedValue(detail({ stage: "pr_opened", prUrl: "https://github.com/o/r/pull/1" }));
    open();
    const link = await screen.findByRole("link", { name: "View pull request (opens in new tab)" });
    expect(link.getAttribute("href")).toBe("https://github.com/o/r/pull/1");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(screen.queryByRole("button", { name: "Cancel task" })).toBeNull();
    expect(screen.getByRole("list", { name: "Progress" }).querySelectorAll(".step-complete")).toHaveLength(6);
  });

  it("never links a non-http PR URL", async () => {
    vi.mocked(api.getTask).mockResolvedValue(detail({ stage: "pr_opened", prUrl: "javascript:alert(1)" }));
    open();
    await screen.findByRole("heading", { level: 1, name: "Dark mode" });
    expect(screen.queryByRole("link", { name: /view pull request/i })).toBeNull();
    expect(screen.queryByRole("link", { name: /view on github/i })).toBeNull();
  });

  it("cancelled tasks show the reached step and the cancelled note; no Cancel button", async () => {
    vi.mocked(api.getTask).mockResolvedValue(detail({ stage: "cancelled" }));
    vi.mocked(api.getTimeline).mockResolvedValue([ev(1, "stage_changed", { from: "building", to: "cancelled" }, at(1))]);
    open();
    await screen.findByRole("heading", { level: 1, name: "Dark mode" });
    await waitFor(() => expect(screen.getByRole("list", { name: "Progress" }).querySelectorAll(".step-complete")).toHaveLength(2));
    const items = Array.from(screen.getByRole("list", { name: "Progress" }).querySelectorAll("li")).map((li) => li.textContent);
    expect(items[2]).toBe("Build, cancelled");
    expect(screen.getByText("Cancelled")).toBeTruthy();
    expect(screen.getByText("Cancelled. The branch and worktree were kept.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel task" })).toBeNull();
  });

  it("refining tasks offer Continue refining", async () => {
    vi.mocked(api.getTask).mockResolvedValue(detail({ stage: "refining" }));
    open();
    expect((await screen.findByRole("link", { name: "Continue refining →" })).getAttribute("href")).toBe("/tasks/t1/refine");
  });
});

describe("T2 subtask cards", () => {
  it("show key, title, area/tags, status, derived holder, step chips and rework loops; escalated cards are marked", async () => {
    vi.mocked(api.getTask).mockResolvedValue(detail({}, { subtasks, decisions: [escalation({ id: "dx", subtaskId: "s3" })] }));
    open();
    const list = within(await screen.findByRole("list", { name: "Subtasks" }));
    const done = list.getByText("Settings API").closest("article")!;
    expect(done.textContent).toMatch(/api/);
    expect(within(done).getByText("Backend")).toBeTruthy();
    expect(within(done).getByText("Done")).toBeTruthy();
    expect(done.textContent).toMatch(/Rework loops: 0/);
    const ui = list.getByText("Toggle UI").closest("article")!;
    expect(within(ui).getByText("Frontend")).toBeTruthy();
    expect(within(ui).getByText("UI")).toBeTruthy();
    expect(ui.textContent).toMatch(/Design reviewer has it/);
    expect(within(ui).getByText("In progress")).toBeTruthy();
    const chips = within(within(ui).getByRole("list", { name: "Steps" })).getAllByRole("listitem");
    expect(chips.map((c) => c.textContent)).toEqual(["Frontend dev, completed", "Design reviewer, current", "QA"]);
    expect(ui.textContent).toMatch(/Rework loops: 2/);
    const esc = list.getByText("Audit").closest("article")!;
    expect(esc.getAttribute("data-escalated")).toBe("true");
    expect(within(esc).getByText("Escalated — needs your decision")).toBeTruthy();
    expect(within(esc).getByRole("link", { name: "Go to decision" }).getAttribute("href")).toBe("#d-dx");
    expect(done.getAttribute("data-escalated")).toBeNull();
    await userEvent.click(within(done).getByRole("button", { name: "Details" }));
    expect(within(done).getByText("Store the theme")).toBeTruthy();
    expect(within(done).getByText("GET returns it")).toBeTruthy();
  });

  it("shows the planning empty state", async () => {
    vi.mocked(api.getTask).mockResolvedValue(detail({ stage: "planning" }));
    open();
    expect(await screen.findByText("The architect is splitting the work into subtasks.")).toBeTruthy();
  });
});

describe("T3 timeline", () => {
  it("groups start/finish of one job into a single row with avatar initials and duration; running rows show elapsed", async () => {
    open();
    const list = await tl();
    const jobs = list.getAllByRole("listitem").filter((li) => li.getAttribute("data-kind") === "job");
    const j1 = jobs.find((j) => j.getAttribute("data-job") === "j1")!;
    expect(j1.textContent).toMatch(/BE.*Backend dev.*Work.*Done.*3m 10s/);
    expect(j1.textContent).toMatch(/Implemented the API/);
    const j4 = jobs.find((j) => j.getAttribute("data-job") === "j4")!;
    expect(j4.textContent).toMatch(/Running/);
    expect(j4.textContent).toMatch(/running · 4m/);
    expect(list.getAllByRole("listitem").filter((li) => li.textContent?.includes("Backend dev"))).toHaveLength(1);
    expect(list.getByText("Stage: Build")).toBeTruthy();
    expect(list.getByText("locked").tagName).toBe("STRONG");
    expect(list.getByText(/Commit abcdef1: add api/)).toBeTruthy();
    expect(list.getAllByText(/superseded/i).length).toBeGreaterThan(0);
    expect(list.getAllByText(/cancelled/i).length).toBeGreaterThan(0);
  });
});

describe("T4 run output", () => {
  it("Show run output loads the run via getRun and renders plain text", async () => {
    vi.mocked(api.getRun).mockResolvedValue(run("raw agent <b>output</b>"));
    const { container } = open();
    await userEvent.click(await screen.findByRole("button", { name: /show run output/i }));
    expect(api.getRun).toHaveBeenCalledWith("r1");
    const pre = await screen.findByText("raw agent <b>output</b>");
    expect(pre.tagName).toBe("PRE");
    expect(container.querySelector("b")).toBeNull();
  });

  it("caps long output with Show all and shows load errors", async () => {
    vi.mocked(api.getRun).mockResolvedValueOnce(run("x".repeat(30000)));
    const v = open();
    await userEvent.click(await screen.findByRole("button", { name: /show run output/i }));
    const all = await screen.findByRole("button", { name: /show all/i });
    expect(document.querySelector(".run-viewer pre")!.textContent!.length).toBeLessThan(30000);
    await userEvent.click(all);
    expect(document.querySelector(".run-viewer pre")!.textContent!.length).toBe(30000);
    v.unmount();
    vi.mocked(api.getRun).mockRejectedValueOnce(new api.ApiError(404, "run not found: r1"));
    open();
    await userEvent.click(await screen.findByRole("button", { name: /show run output/i }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/run not found/);
  });
});

describe("T5 system details", () => {
  it("are hidden by default and appear when the switch is on (persisted)", async () => {
    const v = open();
    const list = await tl();
    expect(list.queryByText("Task created")).toBeNull();
    expect(list.queryByText("snapshot")).toBeNull();
    const sw = screen.getByRole("switch", { name: "Show system details" });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    await userEvent.click(sw);
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(list.getByText("Task created")).toBeTruthy();
    expect(list.getByText("snapshot")).toBeTruthy();
    expect(localStorage.getItem("atrium.timeline.system")).toBe("1");
    v.unmount();
    open();
    expect((await tl()).getByText("Task created")).toBeTruthy();
  });
});

describe("T6 cancel", () => {
  it("requires confirmation and shows the success banner", async () => {
    vi.mocked(api.cancelTask).mockResolvedValue({ ok: true });
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Cancel task" }));
    expect(api.cancelTask).not.toHaveBeenCalled();
    const dlg = screen.getByRole("dialog", { name: "Cancel this task?" });
    expect(document.activeElement).toBe(within(dlg).getByRole("button", { name: "Keep task" }));
    await userEvent.click(within(dlg).getByRole("button", { name: "Cancel task" }));
    expect(api.cancelTask).toHaveBeenCalledWith("t1");
    expect(await screen.findByText("Task cancelled. The branch and worktree were kept.")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows a failure inside the dialog", async () => {
    vi.mocked(api.cancelTask).mockRejectedValue(new api.ApiError(409, "already cancelled"));
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Cancel task" }));
    const dlg = screen.getByRole("dialog");
    await userEvent.click(within(dlg).getByRole("button", { name: "Cancel task" }));
    expect((await within(dlg).findByRole("alert")).textContent).toBe("Couldn't cancel: already cancelled");
  });
});

describe("decisions on the task", () => {
  it("open decisions render as full Needs you cards", async () => {
    vi.mocked(api.getTask).mockResolvedValue(detail({}, { decisions: [escalation()] }));
    open();
    const section = (await screen.findByRole("heading", { name: "Needs you · 1" })).closest("section")!;
    expect(within(section).getByText("Which storage?")).toBeTruthy();
    expect(within(section).getByLabelText(/your own answer/i)).toBeTruthy();
  });
});

describe("page states", () => {
  it("404 → not-found copy; 503 → starting note", async () => {
    vi.mocked(api.getTask).mockRejectedValueOnce(new api.ApiError(404, "task not found: t1"));
    const v = open();
    expect(await screen.findByText("This task doesn't exist or was removed.")).toBeTruthy();
    v.unmount();
    vi.mocked(api.getTask).mockRejectedValue(new api.ApiError(503, "engine is starting"));
    open();
    expect(await screen.findByText("Atrium is starting up — this page refreshes by itself.")).toBeTruthy();
  });

  it("shows a loading state with aria-busy", async () => {
    vi.mocked(api.getTask).mockReturnValue(new Promise(() => {}));
    open();
    const busy = screen.getByText("Loading this task…").closest("[aria-busy]")!;
    expect(busy.getAttribute("aria-busy")).toBe("true");
  });
});
