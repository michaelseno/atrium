import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../src/web/api", async (orig) => (await import("./apiMock")).apiMock(await orig<object>()));
import * as api from "../../src/web/api";
import { defaults, detail, engineError, escalation, finalApproval, msg, renderApp, SHA, task } from "./helpers";

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  defaults();
  vi.mocked(api.listTasks).mockResolvedValue([task({ stage: "awaiting_approval" })]);
  vi.mocked(api.getTask).mockResolvedValue(detail({ stage: "awaiting_approval" }));
});

const open = (path = "/needs-you") => renderApp(path);

describe("N1 groups and empty state", () => {
  it("renders groups in order with counts", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([engineError(), escalation(), finalApproval()]);
    vi.mocked(api.listTasks).mockResolvedValue([task({ stage: "awaiting_approval" }), task({ id: "t9", title: "Billing", stage: "refining", readyToLock: 1 })]);
    open();
    await screen.findByText("Which storage?");
    const h2s = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    const groups = h2s.filter((t) => /Approve release|Decisions|Problems|Your turn in refinement/.test(t ?? ""));
    expect(groups).toEqual(["Approve release (1)", "Decisions (1)", "Problems (1)", "Your turn in refinement (1)"]);
    expect(screen.getByText(/4 items waiting for you\. Agents keep working on everything else\./)).toBeTruthy();
  });

  it("shows the empty state copy with a link to running tasks", async () => {
    open();
    expect(await screen.findByText(/Nothing needs you right now\. When agents finish a task or get stuck, it shows up here\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: /see what's running/i }).getAttribute("href")).toBe("/tasks");
  });

  it("shows an error card with Retry when decisions cannot be loaded", async () => {
    vi.mocked(api.listOpenDecisions).mockRejectedValue(new api.ApiError(500, "boom"));
    open();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Couldn't load what needs you\. boom/);
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});

describe("decision (escalation) cards", () => {
  it("show context, options with tradeoffs, the Recommended chip; choosing posts the label", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([escalation()]);
    vi.mocked(api.answerDecision).mockResolvedValue({ ok: true });
    open();
    const card = (await screen.findByText("Which storage?")).closest("article")!;
    expect(within(card).getByText("Need to persist the theme.")).toBeTruthy();
    expect(within(card).getByText("Simple but per-browser")).toBeTruthy();
    const rec = within(card).getByText("Recommended").closest("li")!;
    expect(within(rec).getByText("localStorage")).toBeTruthy();
    await userEvent.click(within(card).getByRole("button", { name: /choose server setting/i }));
    expect(api.answerDecision).toHaveBeenCalledWith("d1", "Server setting");
    expect(await screen.findByText(/Answer sent\. The agents continue from here/)).toBeTruthy();
  });

  it("falls back to a recommendation sentence when it matches no option label", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([escalation({ card: { ...(escalation().card as object), recommendation: "Ask the team" } })]);
    open();
    expect(await screen.findByText(/Ask the team/)).toBeTruthy();
    expect(screen.queryByText("Recommended")).toBeNull();
  });

  it("N4: free-text answer allowed; empty text is blocked", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([escalation()]);
    vi.mocked(api.answerDecision).mockResolvedValue({ ok: true });
    open();
    const send = (await screen.findByRole("button", { name: /send answer/i })) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await userEvent.type(screen.getByLabelText(/your own answer/i), "   ");
    expect(send.disabled).toBe(true);
    await userEvent.type(screen.getByLabelText(/your own answer/i), "Use a cookie");
    await userEvent.click(send);
    expect(api.answerDecision).toHaveBeenCalledWith("d1", "Use a cookie");
  });

  it("shows an error and re-enables the buttons when the answer fails", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([escalation()]);
    vi.mocked(api.answerDecision).mockRejectedValue(new api.ApiError(409, "decision d1 is answered"));
    open();
    await userEvent.click(await screen.findByRole("button", { name: /choose localstorage/i }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/is answered/);
    expect((screen.getByRole("button", { name: /choose localstorage/i }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("N4 engine-error (problem) cards", () => {
  it("show Retry and Cancel task and no free-text field; Retry sends the action id", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([engineError()]);
    vi.mocked(api.answerDecision).mockResolvedValue({ ok: true });
    open();
    const card = (await screen.findByText("Release step failed")).closest("article")!;
    expect(within(card).queryByRole("textbox")).toBeNull();
    await userEvent.click(within(card).getByRole("button", { name: /^retry/i }));
    expect(api.answerDecision).toHaveBeenCalledWith("d2", "retry");
    expect(await screen.findByText(/Retrying\. The agent will run again\./)).toBeTruthy();
  });

  it("Cancel task asks for confirmation first, then sends the cancel action", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([engineError()]);
    vi.mocked(api.answerDecision).mockResolvedValue({ ok: true });
    open();
    await userEvent.click(await screen.findByRole("button", { name: /^cancel task/i }));
    expect(api.answerDecision).not.toHaveBeenCalled();
    const dlg = screen.getByRole("dialog");
    expect(within(dlg).getByText(/stops the running agent/i)).toBeTruthy();
    expect(document.activeElement).toBe(within(dlg).getByRole("button", { name: "Keep task" }));
    await userEvent.click(within(dlg).getByRole("button", { name: /^cancel task/i }));
    expect(api.answerDecision).toHaveBeenCalledWith("d2", "cancel");
  });

  it("dialog: Esc closes and returns focus; Tab stays inside", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([engineError()]);
    open();
    const opener = await screen.findByRole("button", { name: /^cancel task/i });
    await userEvent.click(opener);
    const dlg = screen.getByRole("dialog");
    for (let i = 0; i < 4; i++) await userEvent.tab();
    expect(dlg.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(api.answerDecision).not.toHaveBeenCalled();
  });
});

describe("approve (full) card", () => {
  it("shows the release summary as inert Markdown, the PR preview and the reviewed commit", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval({
      card: { summaryMarkdown: "## Release\n\n- added toggle\n\n<img src=x onerror=alert(1)>", prTitle: "feat: dark mode toggle", prBody: "Adds a toggle.\n\n<img src=x>" },
    })]);
    const { container } = open();
    expect(await screen.findByRole("heading", { name: "Release" })).toBeTruthy();
    expect(screen.getByText("added toggle")).toBeTruthy();
    const pr = screen.getByRole("region", { name: "Pull request text" });
    expect(within(pr).getByRole("heading", { name: "Pull request: feat: dark mode toggle" })).toBeTruthy();
    expect(within(pr).getByText("Adds a toggle.")).toBeTruthy();
    expect(screen.getByText("0123456")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  });

  it("says the task title is used when no PR text was provided", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval()]);
    open();
    expect(await screen.findByText(/no pull request text was provided; the task title will be used/i)).toBeTruthy();
  });

  it("collapses a long summary after 12 lines with Show all", async () => {
    const long = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n\n");
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval({ card: { summaryMarkdown: long } })]);
    open();
    await screen.findByText(/line 1/);
    expect(screen.queryByText("line 20")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(screen.getByText("line 20")).toBeTruthy();
  });
});

describe("N2 ApproveDialog", () => {
  const openDialog = async () => {
    open();
    await userEvent.click(await screen.findByRole("button", { name: /review & approve/i }));
    return screen.getByRole("dialog", { name: "Approve and open the pull request?" });
  };
  const approveBtn = (dlg: HTMLElement) => within(dlg).getByRole("button", { name: /approve and open pr/i }) as HTMLButtonElement;

  it("loads the task and shows title, branch, 7-char SHA, PR title and body; approves with {decisionId, reviewedSha}", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval({ card: { summaryMarkdown: "x", prTitle: "feat: toggle", prBody: "Body **text**" } })]);
    vi.mocked(api.approve).mockResolvedValue({ ok: true });
    const dlg = await openDialog();
    expect(api.getTask).toHaveBeenCalledWith("t1");
    expect(document.activeElement).toBe(within(dlg).getByRole("button", { name: "Not yet" }));
    expect(await within(dlg).findByText("Dark mode")).toBeTruthy();
    expect(within(dlg).getByText("atrium/dark-mode")).toBeTruthy();
    const sha = within(dlg).getByText("0123456");
    expect(sha.getAttribute("title")).toBe(SHA);
    expect(within(dlg).getByText("feat: toggle")).toBeTruthy();
    expect(within(dlg).getByRole("region", { name: "Pull request description" }).textContent).toContain("Body text");
    await userEvent.click(approveBtn(dlg));
    expect(api.approve).toHaveBeenCalledWith("t1", { decisionId: "d3", reviewedSha: SHA });
    expect(SHA).toMatch(/^[0-9a-f]{40}$/);
    expect(await screen.findByText(/Approved\. Atrium is pushing the branch and opening the PR/)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("stays open and busy while approving (Esc ignored)", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval()]);
    vi.mocked(api.approve).mockReturnValue(new Promise(() => {}));
    const dlg = await openDialog();
    await within(dlg).findByText("atrium/dark-mode");
    await userEvent.click(approveBtn(dlg));
    expect(within(dlg).getByRole("button", { name: "Approving…" })).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("keeps Approve disabled until the task has loaded", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval()]);
    vi.mocked(api.getTask).mockReturnValue(new Promise(() => {}));
    const dlg = await openDialog();
    expect(within(dlg).getByText("Checking what will be pushed…")).toBeTruthy();
    expect(approveBtn(dlg).disabled).toBe(true);
  });

  it("keeps Approve disabled when getTask fails", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval()]);
    vi.mocked(api.getTask).mockRejectedValue(new api.ApiError(500, "boom"));
    const dlg = await openDialog();
    expect(await within(dlg).findByText(/can't confirm what will be pushed/i)).toBeTruthy();
    expect(approveBtn(dlg).disabled).toBe(true);
  });

  it("keeps Approve disabled when the branch is missing", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval()]);
    vi.mocked(api.getTask).mockResolvedValue(detail({ stage: "awaiting_approval", branch: null }));
    const dlg = await openDialog();
    expect(await within(dlg).findByText(/can't confirm what will be pushed/i)).toBeTruthy();
    expect(approveBtn(dlg).disabled).toBe(true);
  });

  it("keeps Approve disabled when the reviewed SHA is missing", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval({ reviewedSha: null })]);
    const dlg = await openDialog();
    expect(await within(dlg).findByText(/can't confirm what will be pushed/i)).toBeTruthy();
    expect(approveBtn(dlg).disabled).toBe(true);
  });

  it("shows the out-of-date message in the dialog on 409", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval()]);
    vi.mocked(api.approve).mockRejectedValue(new api.ApiError(409, "reviewed commit changed"));
    const dlg = await openDialog();
    await within(dlg).findByText("atrium/dark-mode");
    await userEvent.click(approveBtn(dlg));
    expect((await within(dlg).findByRole("alert")).textContent).toMatch(/This approval is out of date: reviewed commit changed\. Close and reload/);
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});

describe("N3 SendBackDialog", () => {
  it("cannot be submitted with empty notes; sends trimmed notes and shows the banner", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([finalApproval()]);
    vi.mocked(api.sendBack).mockResolvedValue({ ok: true });
    open();
    await userEvent.click(await screen.findByRole("button", { name: /send back/i }));
    const dlg = screen.getByRole("dialog", { name: "Send this back to the team?" });
    expect(document.activeElement).toBe(within(dlg).getByRole("button", { name: "Keep reviewing" }));
    const send = within(dlg).getByRole("button", { name: "Send back" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await userEvent.type(within(dlg).getByLabelText("What should change?"), "   ");
    expect(send.disabled).toBe(true);
    await userEvent.type(within(dlg).getByLabelText("What should change?"), "fix the contrast");
    await userEvent.click(send);
    expect(api.sendBack).toHaveBeenCalledWith("t1", "fix the contrast");
    expect(await screen.findByText(/Sent back\. The architect will re-plan with your notes\./)).toBeTruthy();
  });
});

describe("refinement items", () => {
  it("lists lock and reply items under 'Your turn in refinement' with links to the chat", async () => {
    vi.mocked(api.listTasks).mockResolvedValue([
      task({ id: "a", title: "Login", stage: "refining", readyToLock: 1 }),
      task({ id: "b", title: "Billing", stage: "refining" }),
    ]);
    vi.mocked(api.getTimeline).mockImplementation(async (id: string) => (id === "b" ? [msg("m1", "po", "Which **currency**?", "2026-11-28T10:00:00Z", "b")] : []));
    open();
    const group = (await screen.findByRole("heading", { name: /your turn in refinement/i })).closest("section")!;
    expect(within(group).getByRole("link", { name: "Review & lock" }).getAttribute("href")).toBe("/tasks/a/refine");
    expect(within(group).getByRole("link", { name: "Open chat" }).getAttribute("href")).toBe("/tasks/b/refine");
    expect(within(group).getByText("“Which currency?”")).toBeTruthy();
  });
});

describe("N5 hash navigation", () => {
  it("#d-{id} scrolls to and focuses that card's heading", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    vi.mocked(api.listOpenDecisions).mockResolvedValue([escalation(), engineError()]);
    open("/needs-you#d-d2");
    const heading = await screen.findByRole("heading", { name: "Release step failed" });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(scroll).toHaveBeenCalled();
    expect(heading.closest("article")!.id).toBe("d-d2");
  });
});
