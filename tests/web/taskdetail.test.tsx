import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { Run, TaskDetail as TD, TimelineItem } from "../../src/web/api";

vi.mock("../../src/web/api", async (orig) => ({
  ...(await orig<typeof import("../../src/web/api")>()),
  getTask: vi.fn(),
  getTimeline: vi.fn(),
  getRun: vi.fn(),
  cancelTask: vi.fn(),
  answerDecision: vi.fn(),
  approve: vi.fn(),
  sendBack: vi.fn(),
}));
import * as api from "../../src/web/api";
import { TaskDetail } from "../../src/web/pages/TaskDetail";

const detail: TD = {
  task: {
    id: "t1", projectId: "p1", title: "Dark mode", idea: "x", stage: "building", branch: "atrium/dark-mode", worktreePath: null,
    specMd: null, createdAt: "", updatedAt: "", readyToLock: 0, warning: null, prUrl: null,
  },
  subtasks: [
    { id: "s1", taskId: "t1", key: "api", title: "Settings API", spec: "", area: "backend", stage: "done", loopCount: 0 },
    { id: "s2", taskId: "t1", key: "ui", title: "Toggle UI", spec: "", area: "frontend", stage: "escalated", loopCount: 2 },
  ],
  decisions: [], warnings: ["snapshot was partial"],
  refinement: { specMarkdown: null, readyToLock: false },
};
const ev = (id: number, type: string, payload: unknown, at: string): TimelineItem => ({
  source: "event", at, event: { id, taskId: "t1", type, payload, createdAt: at },
});
const timeline: TimelineItem[] = [
  ev(1, "task_created", { title: "Dark mode" }, "2026-11-28T10:00:00Z"),
  ev(2, "job_started", { jobId: "j1", role: "dev-backend", runId: "r1" }, "2026-11-28T10:01:00Z"),
  {
    source: "message", at: "2026-11-28T10:02:00Z",
    message: { id: "m1", taskId: "t1", subtaskId: null, kind: "chat", fromRole: "po", toRole: null, body: "Spec **locked**", createdAt: "2026-11-28T10:02:00Z" },
  },
  ev(4, "job_superseded", { jobId: "j2" }, "2026-11-28T10:03:00Z"),
  ev(5, "job_cancelled", { jobId: "j3", role: "qa", wasRunning: true }, "2026-11-28T10:04:00Z"),
];
const run = (raw: string): Run => ({
  id: "r1", jobId: "j1", runner: "claude-cli", startedAt: "", endedAt: null, exitCode: 0, rawOutput: raw, status: "succeeded",
});

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={["/tasks/t1"]}>
      <Routes><Route path="/tasks/:id" element={<TaskDetail />} /></Routes>
    </MemoryRouter>,
  );

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.getTask).mockResolvedValue(detail);
  vi.mocked(api.getTimeline).mockResolvedValue(timeline);
});

describe("TaskDetail", () => {
  it("task detail lists subtasks with stage and loop count, timeline in order, run viewer shows raw output", async () => {
    vi.mocked(api.getRun).mockResolvedValue(run("raw agent <b>output</b>"));
    const { container } = renderPage();
    const subs = within(await screen.findByRole("list", { name: /subtasks/i }));
    const first = subs.getByText("Settings API").closest("li")!;
    expect(first.textContent).toMatch(/done/);
    expect(first.textContent).toMatch(/loop 0/i);
    const second = subs.getByText("Toggle UI").closest("li")!;
    expect(second.textContent).toMatch(/loop 2/i);

    const items = within(screen.getByRole("list", { name: /timeline/i })).getAllByRole("listitem");
    const text = items.map((i) => i.textContent ?? "");
    expect(text[0]).toMatch(/created/i);
    expect(text[1]).toMatch(/dev-backend/);
    expect(text[2]).toMatch(/po/);
    expect(text[2]).toMatch(/locked/);

    await userEvent.click(screen.getByRole("button", { name: /show run output/i }));
    expect(api.getRun).toHaveBeenCalledWith("r1");
    const pre = await screen.findByText("raw agent <b>output</b>");
    expect(pre.tagName).toBe("PRE");
    expect(container.querySelector("b")).toBeNull();
    expect(screen.getByText("snapshot was partial")).toBeTruthy();
  });

  it("escalated subtask highlighted with icon and text, not only color", async () => {
    renderPage();
    const li = (await screen.findByText("Toggle UI")).closest("li")!;
    expect(li.getAttribute("data-escalated")).toBe("true");
    expect(within(li).getByText(/escalated/i)).toBeTruthy();
    expect(li.querySelector('[aria-hidden="true"]')?.textContent).toMatch(/\S/);
    const other = screen.getByText("Settings API").closest("li")!;
    expect(other.getAttribute("data-escalated")).toBeNull();
  });

  it("labels superseded and cancelled jobs in the timeline", async () => {
    renderPage();
    const tl = within(await screen.findByRole("list", { name: /timeline/i }));
    expect(tl.getAllByText(/superseded/i).length).toBeGreaterThan(0)();
    expect(tl.getAllByText(/cancelled/i).length).toBeGreaterThan(0)();
  });

  it("caps long run output with a show-all control", async () => {
    vi.mocked(api.getRun).mockResolvedValue(run("x".repeat(30000)));
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: /show run output/i }));
    const all = await screen.findByRole("button", { name: /show all/i });
    expect(document.querySelector("pre")!.textContent!.length).toBeLessThan(30000);
    await userEvent.click(all);
    expect(document.querySelector("pre")!.textContent!.length).toBe(30000);
  });

  it("shows run load errors", async () => {
    vi.mocked(api.getRun).mockRejectedValueOnce(new api.ApiError(404, "run not found: r1"));
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: /show run output/i }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/run not found/);
  });

  it("Cancel task confirms first, then calls cancel", async () => {
    vi.mocked(api.cancelTask).mockResolvedValue({ ok: true });
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: /^cancel task/i }));
    expect(api.cancelTask).not.toHaveBeenCalled();
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /^cancel task/i }));
    expect(api.cancelTask).toHaveBeenCalledWith("t1");
  });

  it("shows error state and 503 starting state", async () => {
    vi.mocked(api.getTask).mockRejectedValueOnce(new api.ApiError(404, "task not found: t1"));
    const v = renderPage();
    expect((await screen.findByRole("alert")).textContent).toMatch(/task not found/);
    v.unmount();
    vi.mocked(api.getTask).mockRejectedValue(new api.ApiError(503, "engine is starting"));
    renderPage();
    expect((await screen.findByRole("status")).textContent).toMatch(/starting/i);
  });
});
