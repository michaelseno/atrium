import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { screen, within, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../src/web/api", async (orig) => (await import("./apiMock")).apiMock(await orig<object>()));
import * as api from "../../src/web/api";
import { activityWith, defaults, detail, location, msg, narrowViewport, renderApp, task } from "./helpers";

const refining = (ready: boolean, stage: api.TaskStage = "refining") =>
  detail({ stage, readyToLock: ready ? 1 : 0, branch: null }, { refinement: { specMarkdown: "# Goals\n\n- item one", readyToLock: ready } });

beforeEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  defaults();
  vi.mocked(api.listTasks).mockResolvedValue([task({ stage: "refining" })]);
  vi.mocked(api.getTimeline).mockResolvedValue([
    msg("m1", "owner", "add dark mode", "2026-11-28T10:00:00Z"),
    msg("m2", "po", "Which **pages**?", "2026-11-28T10:01:00Z"),
  ]);
  vi.mocked(api.getTask).mockResolvedValue(refining(false));
});
afterEach(() => vi.unstubAllGlobals());

const open = () => renderApp("/tasks/t1/refine");
const transcript = () => screen.getByRole("list", { name: "Conversation" });
const composer = () => screen.getByLabelText("Reply to the product owner") as HTMLTextAreaElement;

describe("R1 transcript", () => {
  it("renders PO messages via Markdown on the left and owner messages as plain text on the right, with names", async () => {
    vi.mocked(api.getTimeline).mockResolvedValue([
      msg("m1", "owner", "add **dark** mode <b>now</b>", "2026-11-28T10:00:00Z"),
      msg("m2", "po", "Which **pages**?", "2026-11-28T10:01:00Z"),
    ]);
    open();
    await screen.findByRole("list", { name: "Conversation" });
    const rows = within(transcript()).getAllByRole("listitem");
    expect(rows[0]!.className).toMatch(/from-owner/);
    expect(rows[0]!.querySelector(".who")!.textContent).toBe("You");
    expect(within(rows[0]!).getByText("add **dark** mode <b>now</b>")).toBeTruthy();
    expect(rows[0]!.querySelector("b, strong")).toBeNull();
    expect(rows[1]!.className).toMatch(/from-agent/);
    expect(within(rows[1]!).getByText("Product owner")).toBeTruthy();
    expect(within(rows[1]!).getByText("pages").tagName).toBe("STRONG");
    expect(screen.getByRole("heading", { level: 1, name: "Dark mode" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "← Home" })).toBeTruthy();
  });

  it("shows the empty-transcript copy", async () => {
    vi.mocked(api.getTimeline).mockResolvedValue([]);
    open();
    expect(await screen.findByText(/The product owner is reading your idea and will reply here shortly\./)).toBeTruthy();
  });

  it("sending posts the message and shows an optimistic bubble", async () => {
    let release!: () => void;
    vi.mocked(api.sendMessage).mockReturnValue(new Promise((r) => (release = () => r({ ok: true }))));
    open();
    await screen.findByRole("list", { name: "Conversation" });
    await userEvent.type(composer(), "All of them");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(api.sendMessage).toHaveBeenCalledWith("t1", "All of them");
    const bubble = screen.getByText("All of them").closest("li")!;
    expect(bubble.getAttribute("data-pending")).toBe("true");
    expect(composer().value).toBe("");
    release();
    await waitFor(() => expect(bubble.getAttribute("data-pending")).toBeNull());
  });

  it("Ctrl/Cmd+Enter sends", async () => {
    vi.mocked(api.sendMessage).mockResolvedValue({ ok: true });
    open();
    await screen.findByRole("list", { name: "Conversation" });
    await userEvent.type(composer(), "Hello{Control>}{Enter}{/Control}");
    expect(api.sendMessage).toHaveBeenCalledWith("t1", "Hello");
  });

  it("a fast double Ctrl/Cmd+Enter posts once", async () => {
    vi.mocked(api.sendMessage).mockReturnValue(new Promise(() => {}));
    open();
    await screen.findByRole("list", { name: "Conversation" });
    await userEvent.type(composer(), "Once");
    const box = composer();
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(within(transcript()).getAllByText("Once")).toHaveLength(1);
  });

  it("removes the bubble, restores the text and shows an alert when sending fails; 503 has its own copy", async () => {
    vi.mocked(api.sendMessage)
      .mockRejectedValueOnce(new api.ApiError(409, "decision open"))
      .mockRejectedValueOnce(new api.ApiError(503, "starting"));
    open();
    await screen.findByRole("list", { name: "Conversation" });
    await userEvent.type(composer(), "hello");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/decision open/);
    expect(composer().value).toBe("hello");
    expect(within(transcript()).queryByText("hello")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Atrium is still starting — your message is kept.");
  });
});

describe("R2 typing indicator", () => {
  const status = () => document.querySelector(".typing")!;
  it("reflects PO working / queued / waiting for this task", async () => {
    vi.mocked(api.getActivity).mockResolvedValue(activityWith([{ role: "po", state: "working", taskId: "t1", since: new Date().toISOString() }]));
    const v = open();
    await waitFor(() => expect(status().textContent).toBe("Product owner is writing…"));
    expect(status().getAttribute("role")).toBe("status");
    v.unmount();
    vi.mocked(api.getActivity).mockResolvedValue(activityWith([{ role: "po", state: "queued", taskId: "t1" }]));
    const v2 = open();
    await waitFor(() => expect(status().textContent).toBe("Product owner is up next…"));
    v2.unmount();
    vi.mocked(api.getActivity).mockResolvedValue(activityWith([{ role: "po", state: "waiting", taskId: "t1", reason: "budget:window", notBefore: "2026-11-28T16:30:00" }]));
    open();
    await waitFor(() => expect(status().textContent).toBe("Product owner is paused: the Claude usage window is full until 16:30."));
  });

  it("says the message was sent when the owner spoke last", async () => {
    vi.mocked(api.getTimeline).mockResolvedValue([msg("m1", "owner", "hi", "2026-11-28T10:00:00Z")]);
    open();
    await waitFor(() => expect(document.querySelector(".typing")!.textContent).toBe("Message sent. The product owner will reply shortly."));
  });
});

describe("R3 lock availability", () => {
  it("Lock is disabled with a hint until readyToLock", async () => {
    open();
    const lock = (await screen.findByRole("button", { name: "Lock spec…" })) as HTMLButtonElement;
    expect(lock.disabled).toBe(true);
    expect(document.getElementById(lock.getAttribute("aria-describedby")!)!.textContent).toBe("Available once the product owner marks the spec ready.");
    expect(screen.getByText("Draft — still refining")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Goals" })).toBeTruthy();
  });

  it("when ready, shows the ready banner and an enabled Lock spec…", async () => {
    vi.mocked(api.getTask).mockResolvedValue(refining(true));
    open();
    expect(await screen.findByText(/The product owner thinks the spec is complete\./)).toBeTruthy();
    expect(screen.getByText("Ready to lock")).toBeTruthy();
    const locks = screen.getAllByRole("button", { name: "Lock spec…" }) as HTMLButtonElement[];
    expect(locks).toHaveLength(1);
    expect(locks[0]!.disabled).toBe(false);
  });
});

describe("R4 lock flow", () => {
  it("confirm dialog autofocuses Keep refining; confirming locks, navigates to the task and shows the banner", async () => {
    vi.mocked(api.getTask).mockResolvedValue(refining(true));
    vi.mocked(api.lockTask).mockResolvedValue({ ok: true });
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Lock spec…" }));
    const dlg = screen.getByRole("dialog", { name: "Lock the spec and start the build?" });
    expect(document.activeElement).toBe(within(dlg).getByRole("button", { name: "Keep refining" }));
    vi.mocked(api.getTask).mockResolvedValue(refining(false, "planning"));
    await userEvent.click(within(dlg).getByRole("button", { name: "Lock and start" }));
    expect(api.lockTask).toHaveBeenCalledWith("t1");
    await waitFor(() => expect(location()).toBe("/tasks/t1"));
    expect(await screen.findByText("Spec locked. The architect is planning subtasks — nothing needed from you.")).toBeTruthy();
  });

  it("409 shows the error inside the dialog and keeps it open", async () => {
    vi.mocked(api.getTask).mockResolvedValue(refining(true));
    vi.mocked(api.lockTask).mockRejectedValue(new api.ApiError(409, "not ready"));
    open();
    await userEvent.click(await screen.findByRole("button", { name: "Lock spec…" }));
    const dlg = screen.getByRole("dialog");
    await userEvent.click(within(dlg).getByRole("button", { name: "Lock and start" }));
    expect((await within(dlg).findByRole("alert")).textContent).toBe("Couldn't lock: not ready");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});

describe("R5 read-only", () => {
  it("replaces the composer with the locked note and hides Lock once the task left refining", async () => {
    vi.mocked(api.getTask).mockResolvedValue(refining(true, "planning"));
    open();
    expect(await screen.findByText(/This spec was locked\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Follow progress →" }).getAttribute("href")).toBe("/tasks/t1");
    expect(screen.queryByLabelText("Reply to the product owner")).toBeNull();
    expect(screen.queryByRole("button", { name: /lock spec/i })).toBeNull();
  });
});

describe("R6 narrow screens", () => {
  it("shows Chat / Spec draft tabs; the spec tab indicates Ready", async () => {
    narrowViewport(true);
    vi.mocked(api.getTask).mockResolvedValue(refining(true));
    open();
    const tabs = await screen.findByRole("tablist");
    const chat = within(tabs).getByRole("tab", { name: "Chat" });
    const spec = within(tabs).getByRole("tab", { name: /Spec draft/ });
    expect(chat.getAttribute("aria-selected")).toBe("true");
    expect(spec.textContent).toMatch(/Ready/);
    expect(screen.getByText("The spec is ready to lock.")).toBeTruthy();
    await userEvent.click(spec);
    expect(spec.getAttribute("aria-selected")).toBe("true");
    expect((screen.getByRole("tabpanel", { name: /Spec draft/ }) as HTMLElement).hidden).toBe(false);
  });
});

describe("R6 tab keyboard", () => {
  it("Arrow keys, Home and End move between Chat and Spec draft", async () => {
    narrowViewport(true);
    open();
    const tabs = await screen.findByRole("tablist");
    const chat = within(tabs).getByRole("tab", { name: "Chat" });
    const spec = within(tabs).getByRole("tab", { name: /Spec draft/ });
    chat.focus();
    await userEvent.keyboard("{End}");
    expect(document.activeElement).toBe(spec);
    expect(spec.getAttribute("aria-selected")).toBe("true");
    await userEvent.keyboard("{Home}");
    expect(document.activeElement).toBe(chat);
    expect(chat.getAttribute("aria-selected")).toBe("true");
    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(spec);
    await userEvent.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(chat);
  });
});

describe("page states", () => {
  it("404 shows the task-not-found state", async () => {
    vi.mocked(api.getTask).mockRejectedValue(new api.ApiError(404, "task not found"));
    open();
    expect(await screen.findByText("This task doesn't exist or was removed.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "All tasks" })).toBeTruthy();
  });

  it("other errors show an error card with Retry", async () => {
    vi.mocked(api.getTask).mockRejectedValue(new api.ApiError(500, "boom"));
    open();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Couldn't load this task\. boom/);
  });
});
