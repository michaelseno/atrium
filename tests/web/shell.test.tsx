import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { screen, within, waitFor, act, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../src/web/api", async (orig) => (await import("./apiMock")).apiMock(await orig<object>()));
import * as api from "../../src/web/api";
import { inDocumentOrder } from "../../src/web/components/Dialog";
import { activity, defaults, escalation, finalApproval, location, narrowViewport, renderApp, task } from "./helpers";

beforeEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.documentElement.setAttribute("data-theme", "light");
  defaults();
});
afterEach(() => vi.unstubAllGlobals());

describe("S1 sidebar", () => {
  it("shows brand, New idea, nav links, usage and theme toggle in order; active route has aria-current", async () => {
    renderApp("/tasks");
    const nav = screen.getByRole("navigation", { name: "Main" });
    const text = nav.textContent ?? "";
    const order = ["Atrium", "New idea", "Home", "Needs you", "Tasks", "Agents", "Projects", "Claude usage", "Dark theme"];
    let at = -1;
    for (const label of order) {
      const i = text.indexOf(label, at + 1);
      expect(i, label).toBeGreaterThan(at);
      at = i;
    }
    expect(within(nav).getByRole("link", { name: /^tasks$/i }).getAttribute("aria-current")).toBe("page");
    expect(within(nav).getByRole("link", { name: /^home$/i }).getAttribute("aria-current")).toBeNull();
  });

  it("marks Tasks active on a task page", async () => {
    vi.mocked(api.getTask).mockResolvedValue({ task: task(), subtasks: [], decisions: [], warnings: [], refinement: { specMarkdown: null, readyToLock: false } });
    renderApp("/tasks/t1");
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(within(nav).getByRole("link", { name: /^tasks$/i }).getAttribute("aria-current")).toBe("page");
  });
});

describe("S2 needs-you badge", () => {
  it("counts decisions + lock + reply items and is hidden at 0", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([escalation(), finalApproval()]);
    vi.mocked(api.listTasks).mockResolvedValue([
      task({ id: "a", stage: "refining", readyToLock: 1 }),
      task({ id: "b", stage: "refining" }),
      task({ id: "c", stage: "refining" }),
    ]);
    vi.mocked(api.getTimeline).mockImplementation(async (id: string) =>
      id === "b" ? [{ source: "message", at: "2026-11-28T10:00:00Z", message: { id: "m", taskId: "b", subtaskId: null, kind: "chat", fromRole: "po", toRole: null, body: "Q?", createdAt: "2026-11-28T10:00:00Z" } }]
        : id === "c" ? [{ source: "message", at: "2026-11-28T10:00:00Z", message: { id: "m2", taskId: "c", subtaskId: null, kind: "chat", fromRole: "owner", toRole: null, body: "A", createdAt: "2026-11-28T10:00:00Z" } }]
          : []);
    renderApp("/projects");
    const link = await screen.findByRole("link", { name: "Needs you, 4 items" });
    expect(link.textContent).toContain("4");
  });

  it("is hidden when nothing needs the owner", async () => {
    renderApp("/projects");
    await screen.findByText("Alpha");
    const link = screen.getByRole("link", { name: "Needs you" });
    expect(link.querySelector(".count-badge")).toBeNull();
  });

  it("caps the displayed count at 9+", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue(Array.from({ length: 12 }, (_, i) => escalation({ id: `d${i}` })));
    renderApp("/projects");
    const link = await screen.findByRole("link", { name: "Needs you, 12 items" });
    expect(link.textContent).toContain("9+");
  });
});

describe("S3 theme", () => {
  it("defaults to light even when the OS prefers dark; toggle switches data-theme and persists", async () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("dark"), media: q, addEventListener() {}, removeEventListener() {} }));
    renderApp("/projects");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    const toggle = screen.getByRole("button", { name: "Dark theme" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await userEvent.click(toggle);
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(localStorage.getItem("atrium.theme")).toBe("dark");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(toggle);
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(localStorage.getItem("atrium.theme")).toBe("light");
  });

  it("the pre-paint script in index.html applies a saved theme and survives broken storage", async () => {
    const fs = await import("node:fs");
    const html = fs.readFileSync("src/web/index.html", "utf8");
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
    expect(script.split("\n").filter((l) => l.trim()).length).toBeLessThanOrEqual(6);
    expect(script).not.toMatch(/atrium-token/);
    localStorage.setItem("atrium.theme", "dark");
    document.documentElement.setAttribute("data-theme", "light");
    new Function(script)();
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    expect(() => new Function(script)()).not.toThrow();
    vi.restoreAllMocks();
  });
});

describe("S4 narrow layout", () => {
  it("replaces the sidebar with a top bar; Menu opens a focus-trapped drawer; Esc closes and returns focus", async () => {
    narrowViewport(true);
    renderApp("/projects");
    expect(screen.queryByRole("navigation", { name: "Main" })).toBeNull();
    const menu = screen.getByRole("button", { name: /menu/i });
    await userEvent.click(menu);
    const drawer = screen.getByRole("dialog", { name: "Menu" });
    expect(drawer.getAttribute("aria-modal")).toBe("true");
    expect(drawer.contains(document.activeElement)).toBe(true);
    expect(within(drawer).getByRole("navigation", { name: "Main" })).toBeTruthy();
    for (let i = 0; i < 15; i++) await userEvent.tab();
    expect(drawer.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Menu" })).toBeNull();
    expect(document.activeElement).toBe(menu);
  });
});

describe("S4 drawer focus", () => {
  it("Tab from the last focusable wraps to the first; Shift+Tab from the first wraps to the last", async () => {
    narrowViewport(true);
    renderApp("/projects");
    fireEvent.click(screen.getByRole("button", { name: /menu/i }));
    const drawer = screen.getByRole("dialog", { name: "Menu" });
    const focusables = inDocumentOrder(drawer.querySelectorAll<HTMLElement>('button:not(:disabled), [href]'));
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const tab = (shift = false) => fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: shift });
    expect(document.activeElement).toBe(first);
    tab(true);
    expect(document.activeElement).toBe(last);
    tab();
    expect(document.activeElement).toBe(first);
  });

  it("close button returns focus to Menu; closing by navigating lets the new page h1 take focus", async () => {
    narrowViewport(true);
    renderApp("/projects");
    const menu = screen.getByRole("button", { name: /menu/i });
    await userEvent.click(menu);
    await userEvent.click(screen.getByRole("button", { name: "Close menu" }));
    expect(document.activeElement).toBe(menu);
    await userEvent.click(menu);
    const drawer = screen.getByRole("dialog", { name: "Menu" });
    await userEvent.click(within(drawer).getByRole("link", { name: /^agents$/i }));
    const h1 = await screen.findByRole("heading", { level: 1, name: "Agents" });
    await waitFor(() => expect(document.activeElement).toBe(h1));
    expect(screen.queryByRole("dialog", { name: "Menu" })).toBeNull();
  });
});

describe("S5 usage meters", () => {
  it("shows runs as n/max meters and a paused note for a future pausedUntil", async () => {
    const until = new Date(Date.now() + 3_600_000);
    vi.mocked(api.listRunners).mockResolvedValue([{ runner: "claude-cli", pausedUntil: until.toISOString(), backoffLevel: 1 }]);
    renderApp("/projects");
    const win = await screen.findByRole("meter", { name: "Claude runs this window" });
    expect(win.getAttribute("aria-valuenow")).toBe("9");
    expect(win.getAttribute("aria-valuemax")).toBe("25");
    const week = screen.getByRole("meter", { name: "Claude runs this week" });
    expect(week.getAttribute("aria-valuenow")).toBe("27");
    expect(screen.getByText("9/25")).toBeTruthy();
    expect(screen.getByText("27/150")).toBeTruthy();
    const hh = `${String(until.getHours()).padStart(2, "0")}:${String(until.getMinutes()).padStart(2, "0")}`;
    expect(await screen.findByText(new RegExp(`Claude is paused until ${hh}`))).toBeTruthy();
  });

  it("does not show the paused note for a past pausedUntil; shows 'Usage unavailable' on error", async () => {
    vi.mocked(api.listRunners).mockResolvedValue([{ runner: "claude-cli", pausedUntil: "2020-01-01T00:00:00Z", backoffLevel: 0 }]);
    vi.mocked(api.getActivity).mockRejectedValue(new Error("down"));
    renderApp("/projects");
    expect(await screen.findByText("Usage unavailable")).toBeTruthy();
    expect(screen.queryByText(/Claude is paused/)).toBeNull();
  });
});

describe("S6 routes and focus", () => {
  it("redirects /inbox to /needs-you and /new to /?focus=idea (idea box focused, param removed)", async () => {
    renderApp("/inbox");
    expect(await screen.findByRole("heading", { level: 1, name: "Needs you" })).toBeTruthy();
    expect(location()).toBe("/needs-you");
  });

  it("/new focuses the idea box on Home", async () => {
    renderApp("/new");
    const box = await screen.findByLabelText("What should your agents work on?");
    await waitFor(() => expect(document.activeElement).toBe(box));
    await waitFor(() => expect(location()).toBe("/"));
  });

  it("moves focus to the page h1 after navigation and sets the document title", async () => {
    renderApp("/projects");
    await screen.findByText("Alpha");
    await userEvent.click(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: /^agents$/i }));
    const h1 = await screen.findByRole("heading", { level: 1, name: "Agents" });
    await waitFor(() => expect(document.activeElement).toBe(h1));
    expect(document.title).toBe("Agents · Atrium");
  });

  it("titles Needs you with the count", async () => {
    vi.mocked(api.listOpenDecisions).mockResolvedValue([escalation()]);
    renderApp("/needs-you");
    await waitFor(() => expect(document.title).toBe("(1) Needs you · Atrium"));
  });

  it("unknown paths show the not-found page with a link home", async () => {
    renderApp("/nope");
    expect(screen.getByRole("heading", { level: 1, name: "Not found" })).toBeTruthy();
    expect(screen.getByText("This page doesn't exist.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to Home" })).toBeTruthy();
  });

  it("keeps the skip link as the first focusable element", async () => {
    renderApp("/projects");
    await userEvent.tab();
    expect(document.activeElement?.textContent).toBe("Skip to content");
  });
});

describe("S7 starting banner", () => {
  it("shows while activity answers 503 and disappears once it loads", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(api.getActivity).mockRejectedValueOnce(new api.ApiError(503, "starting")).mockResolvedValue(activity());
      renderApp("/projects");
      expect(await screen.findByText(/Atrium is starting up\. You can look around/)).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
      await waitFor(() => expect(screen.queryByText(/Atrium is starting up\. You can look around/)).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("live updates", () => {
  class FakeES {
    static last: FakeES | null = null;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    constructor() { FakeES.last = this; }
    close() {}
  }
  it("shows the reconnecting banner while the stream is down and announces it politely", async () => {
    vi.stubGlobal("EventSource", FakeES);
    renderApp("/projects");
    await screen.findByText("Alpha");
    act(() => FakeES.last!.onerror?.());
    expect(await screen.findByText(/What you see may be out of date/)).toBeTruthy();
    expect(screen.getByTestId("announcer").textContent).toMatch(/reconnecting/);
    act(() => FakeES.last!.onopen?.());
    await waitFor(() => expect(screen.queryByText(/What you see may be out of date/)).toBeNull());
  });
});
