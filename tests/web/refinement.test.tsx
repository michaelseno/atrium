import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { Message, TaskDetail, TimelineItem } from "../../src/web/api";

vi.mock("../../src/web/api", async (orig) => ({
  ...(await orig<typeof import("../../src/web/api")>()),
  getTask: vi.fn(),
  getTimeline: vi.fn(),
  sendMessage: vi.fn(),
  lockTask: vi.fn(),
  listProjects: vi.fn(),
  createTask: vi.fn(),
}));
import * as api from "../../src/web/api";
import { Refinement } from "../../src/web/pages/Refinement";
import { NewIdea } from "../../src/web/pages/NewIdea";

const detail = (ready: boolean, stage: "refining" | "planning" = "refining"): TaskDetail => ({
  task: {
    id: "t1", projectId: "p1", title: "Dark mode", idea: "add dark mode", stage, branch: null, worktreePath: null,
    specMd: null, createdAt: "", updatedAt: "", readyToLock: ready ? 1 : 0, warning: null, prUrl: null,
  },
  subtasks: [], decisions: [], warnings: [],
  refinement: { specMarkdown: "# Goals\n\n- item one", readyToLock: ready },
});
const msg = (id: string, from: string, body: string, at: string): TimelineItem => ({
  source: "message", at,
  message: { id, taskId: "t1", subtaskId: null, kind: "chat", fromRole: from, toRole: null, body, createdAt: at } as Message,
});

const renderRefine = () =>
  render(
    <MemoryRouter initialEntries={["/tasks/t1/refine"]}>
      <Routes>
        <Route path="/tasks/:id/refine" element={<Refinement />} />
        <Route path="/tasks/:id" element={<p>task detail stub</p>} />
        <Route path="/" element={<p>board stub</p>} />
      </Routes>
    </MemoryRouter>,
  );

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.getTimeline).mockResolvedValue([
    msg("m1", "owner", "add dark mode", "2026-11-28T10:00:00Z"),
    msg("m2", "po", "Which pages?", "2026-11-28T10:01:00Z"),
  ]);
});

describe("Refinement", () => {
  it("refinement shows transcript and spec draft; Lock enabled only when po readyToLock", async () => {
    vi.mocked(api.getTask).mockResolvedValue(detail(false));
    const view = renderRefine();
    expect(await screen.findByText("Which pages?")).toBeTruthy();
    expect(screen.getByText("add dark mode")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Goals" })).toBeTruthy();
    const lock = screen.getByRole("button", { name: /lock/i }) as HTMLButtonElement;
    expect(lock.disabled).toBe(true);
    view.unmount();

    vi.mocked(api.getTask).mockResolvedValue(detail(true));
    renderRefine();
    await waitFor(() => expect((screen.getByRole("button", { name: /lock/i }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("sending message calls POST messages and appends optimistic bubble", async () => {
    vi.mocked(api.getTask).mockResolvedValue(detail(false));
    let release!: () => void;
    vi.mocked(api.sendMessage).mockReturnValue(new Promise((r) => (release = () => r({ ok: true }))));
    renderRefine();
    await screen.findByText("Which pages?");
    await userEvent.type(screen.getByLabelText(/message/i), "All of them");
    await userEvent.click(screen.getByRole("button", { name: /send/i }));
    expect(api.sendMessage).toHaveBeenCalledWith("t1", "All of them");
    const bubble = screen.getByText("All of them");
    expect(bubble.closest("li")!.getAttribute("data-pending")).toBe("true");
    expect((screen.getByLabelText(/message/i) as HTMLTextAreaElement).value).toBe("");
    release();
    await waitFor(() => expect(bubble.closest("li")!.getAttribute("data-pending")).toBeNull());
  });

  it("removes the optimistic bubble and shows an error when sending fails", async () => {
    vi.mocked(api.getTask).mockResolvedValue(detail(false));
    vi.mocked(api.sendMessage).mockRejectedValue(new api.ApiError(409, "decision open"));
    renderRefine();
    await screen.findByText("Which pages?");
    await userEvent.type(screen.getByLabelText(/message/i), "hello");
    await userEvent.click(screen.getByRole("button", { name: /send/i }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/decision open/);
    expect(screen.queryByText("hello", { selector: "li *" })).toBeNull();
  });

  it("Lock calls POST lock and moves on to the task", async () => {
    vi.mocked(api.getTask).mockResolvedValue(detail(true));
    vi.mocked(api.lockTask).mockResolvedValue({ ok: true });
    renderRefine();
    const lock = await screen.findByRole("button", { name: /lock/i });
    await waitFor(() => expect((lock as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(lock);
    expect(api.lockTask).toHaveBeenCalledWith("t1");
    expect(await screen.findByText("task detail stub")).toBeTruthy();
  });

  it("is read-only once the task has left refining", async () => {
    vi.mocked(api.getTask).mockResolvedValue(detail(true, "planning"));
    renderRefine();
    await screen.findByText("Which pages?");
    expect((screen.getByLabelText(/message/i) as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /lock/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows an error state when the task cannot be loaded", async () => {
    vi.mocked(api.getTask).mockRejectedValue(new api.ApiError(404, "task not found"));
    renderRefine();
    expect((await screen.findByRole("alert")).textContent).toMatch(/task not found/);
  });
});

describe("NewIdea", () => {
  it("creates a task and navigates to refinement", async () => {
    vi.mocked(api.listProjects).mockResolvedValue([
      { id: "p1", name: "Alpha", path: "/a", githubRepo: null, settings: {}, createdAt: "" },
    ]);
    vi.mocked(api.createTask).mockResolvedValue(detail(false).task);
    render(
      <MemoryRouter initialEntries={["/new"]}>
        <Routes>
          <Route path="/new" element={<NewIdea />} />
          <Route path="/tasks/:id/refine" element={<p>refine stub</p>} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByRole("option", { name: "Alpha" });
    const submit = screen.getByRole("button", { name: /start refining/i }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await userEvent.type(screen.getByLabelText(/^title$/i), "Dark mode");
    await userEvent.type(screen.getByLabelText(/^idea$/i), "add dark mode");
    await userEvent.click(submit);
    expect(api.createTask).toHaveBeenCalledWith({ projectId: "p1", title: "Dark mode", idea: "add dark mode" });
    expect(await screen.findByText("refine stub")).toBeTruthy();
  });

  it("explains how to register a project when none exist", async () => {
    vi.mocked(api.listProjects).mockResolvedValue([]);
    render(<MemoryRouter><NewIdea /></MemoryRouter>);
    const note = await screen.findByText(/no projects registered/i);
    expect(within(note.closest(".empty") as HTMLElement).getByText(/project add/i)).toBeTruthy();
  });
});
