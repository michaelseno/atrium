import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import type { Decision, Task } from "../../src/web/api";

vi.mock("../../src/web/api", async (orig) => ({
  ...(await orig<typeof import("../../src/web/api")>()),
  listOpenDecisions: vi.fn(),
  getTask: vi.fn(),
  listTasks: vi.fn(),
  answerDecision: vi.fn(),
  approve: vi.fn(),
  sendBack: vi.fn(),
  cancelTask: vi.fn(),
  listRunners: vi.fn(),
  getActivity: vi.fn(),
  listProjects: vi.fn(),
}));
import * as api from "../../src/web/api";
import { Inbox } from "../../src/web/pages/Inbox";
import { App } from "../../src/web/App";

type D = Decision & { taskTitle: string };
const base = { taskId: "t1", subtaskId: null, status: "open" as const, answer: null, createdAt: "2026-11-28T10:00:00Z", answeredAt: null, taskTitle: "Dark mode" };
const escalation: D = {
  ...base, id: "d1", kind: "escalation",
  card: {
    title: "Which storage?", context: "Need to persist the theme.", recommendation: "Use localStorage",
    options: [
      { label: "localStorage", tradeoffs: "Simple but per-browser" },
      { label: "Server setting", tradeoffs: "Synced but needs an API" },
    ],
  },
};
const engineError: D = {
  ...base, id: "d2", kind: "escalation",
  card: {
    title: "Release step failed", context: "git push was rejected", recommendation: "Retry",
    options: [
      { label: "Retry", tradeoffs: "Runs the failed step again", action: "retry" },
      { label: "Cancel task", tradeoffs: "Stops the task", action: "cancel" },
    ],
  },
};
const finalApproval: D = {
  ...base, id: "d3", kind: "final_approval", card: { summaryMarkdown: "## Release\n\n- added toggle\n\n<img src=x onerror=alert(1)>" },
  reviewedSha: "abc1234def",
};
const task = { id: "t1", title: "Dark mode", branch: "atrium/dark-mode", stage: "awaiting_approval" } as Task;
const taskDetail = (branch: string | null) => ({ task: { ...task, branch }, subtasks: [], decisions: [], warnings: [], refinement: { specMarkdown: null, readyToLock: false } }) as unknown as import("../../src/web/api").TaskDetail;

const renderInbox = () => render(<MemoryRouter><Inbox /></MemoryRouter>);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.getTask).mockResolvedValue(taskDetail("atrium/dark-mode"));
});

describe("Inbox escalation card", () => {
  it("escalation card shows options, tradeoffs, recommendation; choosing option posts answer", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([escalation]);
    vi.mocked(api.answerDecision).mockResolvedValue({ ok: true });
    renderInbox();
    expect(await screen.findByText("Which storage?")).toBeTruthy();
    expect(screen.getByText("Need to persist the theme.")).toBeTruthy();
    expect(screen.getByText("Simple but per-browser")).toBeTruthy();
    expect(screen.getByText("Synced but needs an API")).toBeTruthy();
    expect(screen.getByText(/Use localStorage/)).toBeTruthy();
    expect(screen.getByText("Dark mode")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /choose server setting/i }));
    expect(api.answerDecision).toHaveBeenCalledWith("d1", "Server setting");
  });

  it("free-text answer allowed; empty text is blocked", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([escalation]);
    vi.mocked(api.answerDecision).mockResolvedValue({ ok: true });
    renderInbox();
    const send = (await screen.findByRole("button", { name: /send answer/i })) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await userEvent.type(screen.getByLabelText(/your own answer/i), "Use a cookie");
    expect(send.disabled).toBe(false);
    await userEvent.click(send);
    expect(api.answerDecision).toHaveBeenCalledWith("d1", "Use a cookie");
  });

  it("shows an error and re-enables the buttons when the answer fails", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([escalation]);
    vi.mocked(api.answerDecision).mockRejectedValue(new api.ApiError(409, "decision d1 is answered"));
    renderInbox();
    await userEvent.click(await screen.findByRole("button", { name: /choose localstorage/i }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/is answered/);
    expect((screen.getByRole("button", { name: /choose localstorage/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows an empty state, and an error state", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValueOnce([]);
    const v = renderInbox();
    expect(await screen.findByText(/nothing needs you/i)).toBeTruthy();
    v.unmount();
    vi.mocked(api.listOpenDecisions).mockRejectedValue(new api.ApiError(500, "boom"));
    renderInbox();
    expect((await screen.findByRole("alert")).textContent).toMatch(/boom/);
  });
});

describe("Inbox engine-error card", () => {
  it("Retry sends the action id as the answer", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([engineError]);
    vi.mocked(api.answerDecision).mockResolvedValue({ ok: true });
    renderInbox();
    await userEvent.click(await screen.findByRole("button", { name: /^retry/i }));
    expect(api.answerDecision).toHaveBeenCalledWith("d2", "retry");
  });

  it("Cancel task asks for confirmation first, then sends the cancel action", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([engineError]);
    vi.mocked(api.answerDecision).mockResolvedValue({ ok: true });
    renderInbox();
    await userEvent.click(await screen.findByRole("button", { name: /^cancel task/i }));
    expect(api.answerDecision).not.toHaveBeenCalled();
    const dlg = screen.getByRole("dialog");
    expect(within(dlg).getByText(/stops the running agent/i)).toBeTruthy();
    await userEvent.click(within(dlg).getByRole("button", { name: /^cancel task/i }));
    expect(api.answerDecision).toHaveBeenCalledWith("d2", "cancel");
  });

  it("dialog: Esc closes and returns focus; Tab stays inside", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([engineError]);
    renderInbox();
    const open = await screen.findByRole("button", { name: /^cancel task/i });
    await userEvent.click(open);
    const dlg = screen.getByRole("dialog");
    expect(dlg.contains(document.activeElement)).toBe(true);
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    expect(dlg.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(open);
    expect(api.answerDecision).not.toHaveBeenCalled();
  });
});

describe("Inbox final approval card", () => {
  it("final approval card shows summary; Approve posts approve after confirmation; Send back requires notes", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval]);
    vi.mocked(api.approve).mockResolvedValue({ ok: true });
    vi.mocked(api.sendBack).mockResolvedValue({ ok: true });
    const { container } = renderInbox();
    expect(await screen.findByRole("heading", { name: "Release" })).toBeTruthy();
    expect(screen.getByText("added toggle")).toBeTruthy();
    expect(screen.getByText(/abc1234/)).toBeTruthy();
    // untrusted markup is inert text, never an element
    expect(container.querySelector("img")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /^approve/i }));
    expect(api.approve).not.toHaveBeenCalled();
    const dlg = screen.getByRole("dialog");
    expect(await within(dlg).findByText(/Dark mode/)).toBeTruthy();
    expect(within(dlg).getByText(/atrium\/dark-mode/)).toBeTruthy();
    expect(within(dlg).getByText("abc1234")).toBeTruthy();
    await userEvent.click(within(dlg).getByRole("button", { name: /approve and open pr/i }));
    // M2: the approval names the decision and the reviewed commit.
    expect(api.approve).toHaveBeenCalledWith("t1", { decisionId: "d3", reviewedSha: "abc1234def" });

    const back = screen.getByRole("button", { name: /^send back/i }) as HTMLButtonElement;
    expect(back.disabled).toBe(true);
    await userEvent.type(screen.getByLabelText(/notes for the team/i), "   ");
    expect(back.disabled).toBe(true);
    await userEvent.type(screen.getByLabelText(/notes for the team/i), "fix the contrast");
    await userEvent.click(back);
    expect(api.sendBack).toHaveBeenCalledWith("t1", "fix the contrast");
  });
});

describe("Final approval shows the PR text before approving (M4)", () => {
  it("renders the PR title and body (inert markdown) on the card and names the title in the dialog", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([{
      ...finalApproval,
      card: { summaryMarkdown: "## Release", prTitle: "feat: dark mode toggle", prBody: "Adds a toggle.\n\n<img src=x onerror=alert(1)>" },
    }]);
    const { container } = renderInbox();
    const pr = await screen.findByRole("region", { name: "Pull request text" });
    expect(within(pr).getByRole("heading", { name: "Pull request: feat: dark mode toggle" })).toBeTruthy();
    expect(within(pr).getByText("Adds a toggle.")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /^approve/i }));
    const dlg = screen.getByRole("dialog");
    expect(await within(dlg).findByText("feat: dark mode toggle")).toBeTruthy();
  });
  it("says the task title is used when no PR text was provided", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval]);
    renderInbox();
    expect(await screen.findByText(/no pull request text was provided/i)).toBeTruthy();
  });
});

describe("Approve dialog safety", () => {
  const openDialog = async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval]);
    renderInbox();
    await userEvent.click(await screen.findByRole("button", { name: /^approve/i }));
    return screen.getByRole("dialog");
  };
  const approveBtn = (dlg: HTMLElement) => within(dlg).getByRole("button", { name: /approve and open pr/i }) as HTMLButtonElement;

  it("keeps Approve disabled until the task has loaded", async () => {
    vi.mocked(api.getTask).mockReturnValue(new Promise(() => {}));
    const dlg = await openDialog();
    expect(approveBtn(dlg).disabled).toBe(true);
  });

  it("keeps Approve disabled when getTask fails", async () => {
    vi.mocked(api.getTask).mockRejectedValue(new api.ApiError(500, "boom"));
    const dlg = await openDialog();
    expect(await within(dlg).findByText(/can't confirm what will be pushed/i)).toBeTruthy();
    expect(approveBtn(dlg).disabled).toBe(true);
  });

  it("keeps Approve disabled when the branch is missing", async () => {
    vi.mocked(api.getTask).mockResolvedValue(taskDetail(null));
    const dlg = await openDialog();
    expect(await within(dlg).findByText(/can't confirm what will be pushed/i)).toBeTruthy();
    expect(approveBtn(dlg).disabled).toBe(true);
  });

  it("keeps Approve disabled when the reviewed SHA is missing", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([{ ...finalApproval, reviewedSha: null }]);
    renderInbox();
    await userEvent.click(await screen.findByRole("button", { name: /^approve/i }));
    const dlg = screen.getByRole("dialog");
    expect(await within(dlg).findByText(/can't confirm what will be pushed/i)).toBeTruthy();
    expect(approveBtn(dlg).disabled).toBe(true);
  });
});

describe("landing redirect", () => {
  const renderApp = () =>
    render(
      <MemoryRouter initialEntries={["/"]}>
        <App />
      </MemoryRouter>,
    );
  beforeEach(() => {
    vi.mocked(api.listRunners).mockResolvedValue([]);
    vi.mocked(api.getActivity).mockRejectedValue(new Error("x"));
    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.listTasks).mockResolvedValue([]);
  });

  it("lands on the Inbox when decisions are open", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([escalation]);
    renderApp();
    expect(await screen.findByRole("heading", { name: "Inbox" })).toBeTruthy();
  });

  it("stays on the Board when nothing is open", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([]);
    vi.mocked(api.listTasks).mockResolvedValue([]);
    renderApp();
    expect(await screen.findByRole("heading", { name: "Board" })).toBeTruthy();
    await waitFor(() => expect(api.listOpenDecisions).toHaveBeenCalled());
    expect(screen.queryByRole("heading", { name: "Inbox" })).toBeNull();
  });

  it("does not trap the user: once they navigate away the redirect does not fire again", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([escalation]);
    vi.mocked(api.listTasks).mockResolvedValue([]);
    renderApp();
    await screen.findByRole("heading", { name: "Inbox" });
    await userEvent.click(screen.getByRole("link", { name: "Board" }));
    expect(await screen.findByRole("heading", { name: "Board" })).toBeTruthy();
  });
});
