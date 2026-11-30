import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, within, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../src/web/api", async (orig) => (await import("./apiMock")).apiMock(await orig<object>()));
import * as api from "../../src/web/api";
import { activityWith, defaults, engineError, escalation, ev, finalApproval, location, project, renderApp, task } from "./helpers";
import { CLI_REGISTER } from "../../src/web/format";

beforeEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  defaults();
});

const ideaBox = () => screen.getByRole("textbox", { name: /what should your agents work on/i }) as HTMLTextAreaElement;

describe("H1 guided layout", () => {
  it("renders the purpose h1, idea box, 4-step How it works with 'You' at steps 1 and 4, and two empty cards", async () => {
    renderApp("/");
    await screen.findByText(/Describe what to build/);
    const h1 = screen.getByRole("heading", { level: 1 });
    expect(h1.textContent).toMatch(/Describe what to build/);
    expect(screen.getByText("Your AI software team · 11 agents ready")).toBeTruthy();
    expect(ideaBox()).toBeTruthy();
    const how = screen.getByRole("heading", { name: "How it works" }).closest("section")!;
    const steps = within(how).getAllByRole("listitem").map((li) => li.textContent ?? "");
    expect(steps).toHaveLength(4);
    expect(steps[0]).toMatch(/^1 · You/);
    expect(steps[3]).toMatch(/^4 · You/);
    expect(screen.getByText("Nothing yet. Approvals and questions from your agents will appear here.")).toBeTruthy();
    expect(screen.getByText(/No tasks running\. Start an idea above/)).toBeTruthy();
  });

  it("links the last finished task when only finished tasks exist", async () => {
    vi.mocked(api.listTasks).mockResolvedValue([task({ id: "f", title: "Old work", stage: "pr_opened" })]);
    renderApp("/");
    expect(await screen.findByRole("link", { name: "Old work" })).toBeTruthy();
    expect(screen.getByText(/PR opened/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "All tasks (1) →" })).toBeTruthy();
  });
});

describe("H2 dashboard layout", () => {
  it("renders with ≥1 non-terminal task: compact idea bar, Needs you strip, Active tasks, Live activity, collapsed How Atrium works", async () => {
    vi.mocked(api.listTasks).mockResolvedValue([task()]);
    renderApp("/");
    expect(await screen.findByRole("heading", { name: "Active tasks" })).toBeTruthy();
    expect(screen.getByLabelText("What should your agents work on next?")).toBeTruthy();
    expect(screen.getByText("Nothing needs you right now. You'll see approvals and questions here.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Live activity" })).toBeTruthy();
    const details = screen.getByText("How Atrium works").closest("details")!;
    expect(details.open).toBe(false);
    expect(screen.getByRole("heading", { level: 1, name: "Home" })).toBeTruthy();
  });

  it("renders with only a needs-you item; panel shows up to 4 cards and a See all link", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue(
      Array.from({ length: 5 }, (_, i) => escalation({ id: `d${i}`, card: { title: `Question ${i}`, context: "", recommendation: "", options: [] } })),
    );
    renderApp("/");
    expect(await screen.findByRole("heading", { name: "Needs you · 5" })).toBeTruthy();
    const panel = screen.getByRole("heading", { name: "Needs you · 5" }).closest("section")!;
    expect(within(panel).getAllByRole("article")).toHaveLength(4);
    expect(within(panel).getByRole("link", { name: "See all 5 →" }).getAttribute("href")).toBe("/needs-you");
    expect(within(panel).getAllByRole("link", { name: "Answer" })[0]!.getAttribute("href")).toBe("/needs-you#d-d0");
  });

  it("shows a neutral skeleton (no layout) until tasks, decisions and projects have all arrived", async () => {
    let release!: (v: api.Task[]) => void;
    vi.mocked(api.listTasks).mockReturnValue(new Promise((r) => (release = r)));
    renderApp("/");
    expect(screen.getByText("Loading Home…")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    await act(async () => release([task()]));
    expect(await screen.findByLabelText("What should your agents work on next?")).toBeTruthy();
  });
});

class FakeES {
  static last: FakeES | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor() { FakeES.last = this; }
  close() {}
}
const emit = (e: object) => act(() => FakeES.last!.onmessage?.({ data: JSON.stringify(e) }));

describe("H3 layout switch keeps the draft", () => {
  it("preserves typed idea text and focus when the layout switches", async () => {
    vi.stubGlobal("EventSource", FakeES);
    vi.mocked(api.listTasks).mockResolvedValueOnce([]).mockResolvedValue([task()]);
    renderApp("/");
    await screen.findByText(/Describe what to build/);
    await userEvent.type(ideaBox(), "Add a dark mode");
    emit({ id: 1, taskId: "t1", type: "task_created", payload: {} });
    const box = (await screen.findByLabelText("What should your agents work on next?", {}, { timeout: 3000 })) as HTMLTextAreaElement;
    expect(box.value).toBe("Add a dark mode");
    expect(document.activeElement).toBe(box);
  });
});

describe("H4 no projects", () => {
  it("shows ConnectProjectCard with the exact CLI command and Copy, and no idea form", async () => {
    vi.mocked(api.listProjects).mockResolvedValue([]);
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText: write }, configurable: true });
    renderApp("/");
    expect(await screen.findByRole("heading", { name: "Connect a project first" })).toBeTruthy();
    expect(screen.getByText(CLI_REGISTER)).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(write).toHaveBeenCalledWith(CLI_REGISTER);
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
  });

  it("Check again reloads projects and says when there are still none", async () => {
    vi.mocked(api.listProjects).mockResolvedValue([]);
    renderApp("/");
    await userEvent.click(await screen.findByRole("button", { name: "Check again" }));
    expect(await screen.findByText("Still no projects found.")).toBeTruthy();
  });

  it("copy failure selects the command and asks for Ctrl/Cmd+C", async () => {
    vi.mocked(api.listProjects).mockResolvedValue([]);
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn().mockRejectedValue(new Error("no")) }, configurable: true });
    renderApp("/");
    await userEvent.click(await screen.findByRole("button", { name: "Copy" }));
    expect(await screen.findByText("Press Ctrl/Cmd+C to copy.")).toBeTruthy();
  });
});

describe("H5 submitting an idea", () => {
  it("derives the title, shows Starting…, disables fields and navigates to refinement", async () => {
    let resolve!: (t: api.Task) => void;
    vi.mocked(api.createTask).mockReturnValue(new Promise((r) => (resolve = r)));
    renderApp("/");
    await screen.findByText(/Describe what to build/);
    const submit = screen.getByRole("button", { name: /start refining/i }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await userEvent.type(ideaBox(), "  Add a   dark mode toggle{enter}It should persist.");
    expect(screen.getByText(/Task name:/).textContent).toContain("Add a dark mode toggle");
    await userEvent.click(submit);
    expect(api.createTask).toHaveBeenCalledWith({ projectId: "p1", title: "Add a dark mode toggle", idea: "Add a   dark mode toggle\nIt should persist." });
    expect(screen.getByRole("button", { name: "Starting…" })).toBeTruthy();
    expect(ideaBox().disabled).toBe(true);
    await act(async () => resolve(task({ id: "new1", stage: "refining" })));
    await waitFor(() => expect(location()).toBe("/tasks/new1/refine"));
    expect(localStorage.getItem("atrium.lastProject")).toBe("p1");
  });

  it("uses an edited task name and submits with Ctrl/Cmd+Enter", async () => {
    vi.mocked(api.createTask).mockResolvedValue(task({ id: "n2", stage: "refining" }));
    renderApp("/");
    await screen.findByText(/Describe what to build/);
    await userEvent.type(ideaBox(), "first line");
    await userEvent.click(screen.getByRole("button", { name: "Edit task name" }));
    const name = screen.getByLabelText("Task name") as HTMLInputElement;
    expect(name.value).toBe("first line");
    await userEvent.clear(name);
    await userEvent.type(name, "Custom name");
    ideaBox().focus();
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    expect(api.createTask).toHaveBeenCalledWith({ projectId: "p1", title: "Custom name", idea: "first line" });
  });

  it("clearing the idea drops an edited task name so the next idea derives its own", async () => {
    vi.mocked(api.createTask).mockResolvedValue(task({ id: "n3", stage: "refining" }));
    renderApp("/");
    await screen.findByText(/Describe what to build/);
    await userEvent.type(ideaBox(), "first idea");
    await userEvent.click(screen.getByRole("button", { name: "Edit task name" }));
    await userEvent.clear(screen.getByLabelText("Task name"));
    await userEvent.type(screen.getByLabelText("Task name"), "Old override");
    await userEvent.clear(ideaBox());
    expect(screen.queryByLabelText("Task name")).toBeNull();
    await userEvent.type(ideaBox(), "second idea");
    expect(screen.getByText(/Task name:/).textContent).toContain("second idea");
    await userEvent.click(screen.getByRole("button", { name: /start refining/i }));
    expect(api.createTask).toHaveBeenCalledWith({ projectId: "p1", title: "second idea", idea: "second idea" });
  });

  it("keeps the draft and shows an alert on error; 404 and 503 have specific copy", async () => {
    vi.mocked(api.createTask)
      .mockRejectedValueOnce(new api.ApiError(400, "title too long"))
      .mockRejectedValueOnce(new api.ApiError(404, "project not found"))
      .mockRejectedValueOnce(new api.ApiError(503, "starting"));
    renderApp("/");
    await screen.findByText(/Describe what to build/);
    await userEvent.type(ideaBox(), "Keep me");
    const submit = screen.getByRole("button", { name: /start refining/i });
    await userEvent.click(submit);
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't start the task: title too long");
    expect(ideaBox().value).toBe("Keep me");
    expect(ideaBox().disabled).toBe(false);
    await userEvent.click(submit);
    expect((await screen.findByRole("alert")).textContent).toBe("That project is no longer registered. Pick another project.");
    await userEvent.click(submit);
    expect((await screen.findByRole("alert")).textContent).toBe("Atrium is still starting. Your idea is kept — try again in a few seconds.");
  });

  it("rejects ideas over 20,000 characters with an inline error", async () => {
    renderApp("/");
    await screen.findByText(/Describe what to build/);
    const box = ideaBox();
    await userEvent.click(box);
    await userEvent.paste("x".repeat(20_001));
    expect(screen.getByText(/Ideas can be up to 20,000 characters \(20,001 now\)\./)).toBeTruthy();
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect((screen.getByRole("button", { name: /start refining/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("preselects ?project=, else the last used project", async () => {
    vi.mocked(api.listProjects).mockResolvedValue([project(), project({ id: "p2", name: "Beta" })]);
    localStorage.setItem("atrium.lastProject", "p2");
    const v = renderApp("/");
    await screen.findByText(/Describe what to build/);
    expect((screen.getByRole("combobox", { name: /project/i }) as HTMLSelectElement).value).toBe("p2");
    v.unmount();
    localStorage.clear();
    renderApp("/?project=p2&focus=idea");
    await screen.findByText(/Describe what to build/);
    expect((screen.getByRole("combobox", { name: /project/i }) as HTMLSelectElement).value).toBe("p2");
    await waitFor(() => expect(document.activeElement).toBe(ideaBox()));
    await waitFor(() => expect(location()).toBe("/?project=p2"));
  });
});

describe("H6 active task cards", () => {
  it("show the 6-step bar at the right step and a NowLine ending with an owner sentence", async () => {
    vi.mocked(api.listTasks).mockResolvedValue([task({ stage: "building" })]);
    vi.mocked(api.getActivity).mockResolvedValue(activityWith([{ role: "dev-backend", state: "working", taskId: "t1", since: new Date(Date.now() - 240_000).toISOString() }]));
    renderApp("/");
    const card = (await screen.findByRole("link", { name: "Dark mode" })).closest("article")!;
    const steps = within(card).getByRole("list", { name: "Progress" });
    const current = steps.querySelector('[aria-current="step"]')!;
    expect(current.textContent).toMatch(/^Build, current/);
    await waitFor(() => expect(card.textContent).toMatch(/Backend dev is writing code · started 4m ago · nothing needed from you\./));
    expect(screen.getByText("1 agent working")).toBeTruthy();
  });

  it("show 'Waiting for you' with the card action when the task needs the owner", async () => {
    vi.mocked(api.listTasks).mockResolvedValue([task({ stage: "awaiting_approval" })]);
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval()]);
    renderApp("/");
    const card = (await screen.findByRole("link", { name: "Dark mode" })).closest("article")!;
    await waitFor(() => expect(card.textContent).toMatch(/Waiting for you: Approve release\./));
    expect(within(card).getByText("Needs you")).toBeTruthy();
    expect(within(card).getByRole("link", { name: "Review & approve" }).getAttribute("href")).toBe("/needs-you#d-d3");
  });
});

describe("H7 inline actions", () => {
  it("approve card opens ApproveDialog without leaving Home", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval()]);
    vi.mocked(api.getTask).mockReturnValue(new Promise(() => {}));
    renderApp("/");
    await userEvent.click(await screen.findByRole("button", { name: "Review & approve" }));
    expect(screen.getByRole("dialog", { name: "Approve and open the pull request?" })).toBeTruthy();
    expect(location()).toBe("/");
  });

  it("problem card Retry answers with the retry option", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([engineError()]);
    vi.mocked(api.answerDecision).mockResolvedValue({ ok: true });
    renderApp("/");
    await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(api.answerDecision).toHaveBeenCalledWith("d2", "retry");
    expect(screen.getByRole("link", { name: "Details" }).getAttribute("href")).toBe("/needs-you#d-d2");
  });
});

describe("H8 live activity feed", () => {
  it("shows ≤ 8 plain-text items newest first and prepends a new item from the stream", async () => {
    vi.stubGlobal("EventSource", FakeES);
    vi.mocked(api.listTasks).mockResolvedValue([task()]);
    const now = Date.now();
    const at = (min: number) => new Date(now - min * 60_000).toISOString();
    vi.mocked(api.getTimeline).mockResolvedValue([
      ...Array.from({ length: 10 }, (_, i) => ev(i + 1, "job_started", { role: "qa", jobId: `j${i}` }, at(30 - i))),
      ev(11, "job_enqueued", {}, at(1)),
      ev(12, "job_finished", { role: "dev-backend", status: "done", summary: "Added **toggle** <b>x</b>" }, at(1)),
    ]);
    renderApp("/");
    const feed = await screen.findByRole("list", { name: "Recent activity" });
    const rows = within(feed).getAllByRole("listitem");
    expect(rows).toHaveLength(8);
    expect(rows[0]!.textContent).toMatch(/Backend dev finished: Added toggle <b>x<\/b>/);
    expect(rows[1]!.textContent).toMatch(/QA started on Dark mode/);
    expect(feed.querySelector("b")).toBeNull();
    emit({ id: 20, taskId: "t1", type: "decision_opened", payload: {}, createdAt: new Date().toISOString() });
    await waitFor(() => expect(within(feed).getAllByRole("listitem")[0]!.textContent).toMatch(/^nowDark mode needs you/));
    expect(within(feed).getAllByRole("listitem")).toHaveLength(8);
  });

  it("shows the empty copy when there is nothing recent", async () => {
    vi.mocked(api.listTasks).mockResolvedValue([task()]);
    renderApp("/");
    expect(await screen.findByText("No recent activity yet.")).toBeTruthy();
  });
});

describe("H9 no landing redirect", () => {
  it("stays on Home with open decisions", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([escalation()]);
    renderApp("/");
    expect(await screen.findByRole("heading", { name: "Needs you · 1" })).toBeTruthy();
    expect(location()).toBe("/");
  });
});
