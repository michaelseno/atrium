import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { screen, within, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../src/web/api", async (orig) => (await import("./apiMock")).apiMock(await orig<object>()));
import * as api from "../../src/web/api";
import { defaults, ghCtx, memory, renderApp } from "./helpers";

beforeEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); defaults(); });
afterEach(() => { vi.useRealTimers(); });

const card = async () => (await screen.findByRole("heading", { name: "Alpha" })).closest("li")!;
const conflict = (content = "# theirs", etag = "e2") => new api.ApiError(409, "conflict", { current: { content, etag } });

describe("Memory panel", () => {
  it("renders memory as Markdown without injecting HTML, with last-updated metadata", async () => {
    vi.mocked(api.getProjectMemory).mockResolvedValue(memory({ content: "- a **bold** line\n<img src=x onerror=alert(1)>\n- \\#7 Title" }));
    renderApp("/projects");
    const c = await card();
    expect(await within(c).findByText("bold")).toBeTruthy();
    expect(c.querySelector("img")).toBeNull();
    expect(within(c).getByText(/#7 Title/)).toBeTruthy();
    expect(within(c).getByText(/Last updated/)).toBeTruthy();
    expect(within(c).getByText(/2 entries/)).toBeTruthy();
  });

  it("shows pending note and over-limit warning", async () => {
    vi.mocked(api.getProjectMemory).mockResolvedValue(memory({ pendingEntries: 2, sizeBytes: api.MAX_MEMORY_BYTES + 1 }));
    renderApp("/projects");
    expect(await screen.findByText(/2 waiting to be written/)).toBeTruthy();
    expect(screen.getByText(/over the 256 KiB save limit/)).toBeTruthy();
  });

  it("shows an error with retry when memory fails to load", async () => {
    vi.mocked(api.getProjectMemory).mockRejectedValueOnce(new Error("x")).mockResolvedValue(memory());
    renderApp("/projects");
    expect(await screen.findByRole("alert")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("fact")).toBeTruthy();
  });

  it("edit then save sends content with the etag, returns to view and announces", async () => {
    vi.mocked(api.saveProjectMemory).mockResolvedValue({ etag: "e9", updatedAt: null });
    renderApp("/projects");
    await userEvent.click(await screen.findByRole("button", { name: "Edit memory" }));
    const ta = screen.getByRole("textbox", { name: /Edit memory for Alpha/ });
    expect(document.activeElement).toBe(ta);
    await userEvent.clear(ta);
    await userEvent.type(ta, "new notes");
    vi.mocked(api.getProjectMemory).mockResolvedValue(memory({ content: "new notes", etag: "e9" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(api.saveProjectMemory).toHaveBeenCalledWith("p1", "new notes", "e1");
    expect(await screen.findByText("Memory saved.")).toBeTruthy();
    expect(screen.getByText("new notes")).toBeTruthy();
  });

  it("Cancel discards the draft", async () => {
    renderApp("/projects");
    await userEvent.click(await screen.findByRole("button", { name: "Edit memory" }));
    await userEvent.type(screen.getByRole("textbox", { name: /Edit memory/ }), "zzz");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(api.saveProjectMemory).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: /Edit memory/ })).toBeNull();
  });

  it("413 shows a size-limit error and keeps the draft; oversize is caught client-side", async () => {
    vi.mocked(api.saveProjectMemory).mockRejectedValue(new api.ApiError(413, "too big", {}));
    renderApp("/projects");
    await userEvent.click(await screen.findByRole("button", { name: "Edit memory" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/limited to 256 KiB/);
    expect(screen.getByRole("textbox", { name: /Edit memory/ })).toBeTruthy();
    vi.mocked(api.saveProjectMemory).mockClear();
    const ta = screen.getByRole("textbox", { name: /Edit memory/ });
    await act(async () => { const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!; set.call(ta, "x".repeat(api.MAX_MEMORY_BYTES + 1)); ta.dispatchEvent(new Event("input", { bubbles: true })); });
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(api.saveProjectMemory).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toMatch(/over the 256 KiB limit/);
  });

  it("409 shows 'Changed elsewhere'; overwrite is disabled until the latest version is reviewed, then uses the new etag", async () => {
    vi.mocked(api.saveProjectMemory).mockRejectedValueOnce(conflict("# theirs", "e2")).mockResolvedValue({ etag: "e3", updatedAt: null });
    renderApp("/projects");
    await userEvent.click(await screen.findByRole("button", { name: "Edit memory" }));
    await userEvent.type(screen.getByRole("textbox", { name: /Edit memory/ }), " mine");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Changed elsewhere/);
    const ow = screen.getByRole("button", { name: "Overwrite with my version" }) as HTMLButtonElement;
    expect(ow.disabled).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Review latest version" }));
    expect(screen.getByLabelText("Latest version on disk").textContent).toBe("# theirs");
    expect(ow.disabled).toBe(false);
    await userEvent.click(ow);
    expect(api.saveProjectMemory).toHaveBeenLastCalledWith("p1", expect.stringContaining("mine"), "e2");
    expect(await screen.findByText("Memory saved.")).toBeTruthy();
  });

  it("409 Reload latest discards the draft and shows the server version without saving", async () => {
    vi.mocked(api.saveProjectMemory).mockRejectedValue(conflict());
    renderApp("/projects");
    await userEvent.click(await screen.findByRole("button", { name: "Edit memory" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    vi.mocked(api.getProjectMemory).mockResolvedValue(memory({ content: "- their fact", etag: "e2" }));
    await userEvent.click(await screen.findByRole("button", { name: "Reload latest" }));
    expect(await screen.findByText("their fact")).toBeTruthy();
    expect(api.saveProjectMemory).toHaveBeenCalledTimes(1);
  });

  it("empty memory offers Initialize (no Claude run) and shows the result", async () => {
    vi.mocked(api.getProjectMemory).mockResolvedValue(memory({ exists: false, content: "", etag: api.EMPTY_MEMORY_ETAG, updatedAt: null, entryCount: 0 }));
    vi.mocked(api.initProjectMemory).mockResolvedValue({ etag: "e1" });
    renderApp("/projects");
    expect(await screen.findByText(/past tasks, commits and GitHub. It doesn't run Claude/)).toBeTruthy();
    vi.mocked(api.getProjectMemory).mockResolvedValue(memory());
    await userEvent.click(screen.getByRole("button", { name: "Initialize memory" }));
    expect(api.initProjectMemory).toHaveBeenCalledWith("p1");
    expect(await screen.findByText("Memory initialised.")).toBeTruthy();
    expect(await screen.findByText("fact")).toBeTruthy();
  });

  it("init 409 (already exists) just reloads", async () => {
    vi.mocked(api.getProjectMemory).mockResolvedValueOnce(memory({ exists: false, content: "" }));
    vi.mocked(api.initProjectMemory).mockRejectedValue(new api.ApiError(409, "exists"));
    renderApp("/projects");
    await userEvent.click(await screen.findByRole("button", { name: "Initialize memory" }));
    expect(await screen.findByText("Memory already exists. Showing it.")).toBeTruthy();
    expect(await screen.findByText("fact")).toBeTruthy();
  });
});

describe("GitHub status line", () => {
  it("ok: counts and updated time", async () => {
    vi.mocked(api.getGitHubContext).mockResolvedValue(ghCtx());
    renderApp("/projects");
    expect(await screen.findByText("GitHub: 3 open issues, 1 open PR · updated just now")).toBeTruthy();
  });
  it("capped counts show a plus", async () => {
    vi.mocked(api.getGitHubContext).mockResolvedValue(ghCtx({ openIssueCount: 50, openPrCount: 50, countsCapped: true }));
    renderApp("/projects");
    expect(await screen.findByText(/50\+ open issues, 50\+ open PRs/)).toBeTruthy();
  });
  it("stale: shows counts plus a Stale badge with reason", async () => {
    vi.mocked(api.getGitHubContext).mockResolvedValue(ghCtx({ status: "stale", reason: "gh timed out", fetchedAt: new Date(Date.now() - 3600_000).toISOString() }));
    renderApp("/projects");
    expect(await screen.findByText(/updated 1h ago/)).toBeTruthy();
    expect(screen.getByText("Stale: gh timed out")).toBeTruthy();
  });
  it("unavailable: shows the reason; never fetched says so; none hides the line", async () => {
    vi.mocked(api.getGitHubContext).mockResolvedValue(ghCtx({ status: "unavailable", reason: "gh not installed", fetchedAt: "2026-11-28T10:00:00Z" }));
    const v = renderApp("/projects");
    expect(await screen.findByText("GitHub: unavailable (gh not installed)")).toBeTruthy();
    v.unmount();
    vi.mocked(api.getGitHubContext).mockResolvedValue(ghCtx({ status: "unavailable", reason: "not fetched yet", fetchedAt: null }));
    const v2 = renderApp("/projects");
    expect(await screen.findByText("GitHub: not fetched yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
    v2.unmount();
    vi.mocked(api.getGitHubContext).mockResolvedValue(ghCtx({ status: "none" }));
    renderApp("/projects");
    await screen.findByRole("heading", { name: "Alpha" });
    await screen.findByText("Project memory", { selector: "h3" });
    expect(screen.queryByText(/^GitHub: /)).toBeNull();
  });
  it("load failure shows unavailable with Refresh", async () => {
    vi.mocked(api.getGitHubContext).mockRejectedValue(new Error("x"));
    renderApp("/projects");
    expect(await screen.findByText("GitHub: status unavailable")).toBeTruthy();
  });

  it("list toggles and links open in a new tab with noopener noreferrer; titles are text", async () => {
    vi.mocked(api.getGitHubContext).mockResolvedValue(ghCtx());
    renderApp("/projects");
    const t = await screen.findByRole("button", { name: "Show issues and PRs" });
    expect(t.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(t);
    expect(t.getAttribute("aria-expanded")).toBe("true");
    const issue = screen.getByRole("link", { name: /#7 Fix <b>bug<\/b>/ });
    expect(issue.getAttribute("href")).toBe("https://github.com/o/a/issues/7");
    expect(issue.getAttribute("target")).toBe("_blank");
    expect(issue.getAttribute("rel")).toBe("noopener noreferrer");
    const pr = screen.getByRole("link", { name: /#9 Add toggle/ });
    expect(pr.getAttribute("rel")).toBe("noopener noreferrer");
    await userEvent.click(t);
    expect(screen.queryByRole("link", { name: /#7/ })).toBeNull();
  });
  it("non-https urls are not rendered as links", async () => {
    vi.mocked(api.getGitHubContext).mockResolvedValue(ghCtx({ issues: [{ number: 1, title: "evil", labels: [], updatedAt: "", author: null, url: "javascript:alert(1)" }], prs: [] }));
    renderApp("/projects");
    await userEvent.click(await screen.findByRole("button", { name: "Show issues and PRs" }));
    expect(screen.queryByRole("link", { name: /evil/ })).toBeNull();
    expect(screen.getByText("#1 evil")).toBeTruthy();
  });

  it("Refresh updates the line and announces", async () => {
    vi.mocked(api.getGitHubContext).mockResolvedValue(ghCtx({ openIssueCount: 3 }));
    vi.mocked(api.refreshGitHubContext).mockResolvedValue(ghCtx({ openIssueCount: 5 }));
    renderApp("/projects");
    await userEvent.click(await screen.findByRole("button", { name: "Refresh" }));
    expect(api.refreshGitHubContext).toHaveBeenCalledWith("p1");
    expect(await screen.findByText(/5 open issues/)).toBeTruthy();
    expect(screen.getByText("GitHub status refreshed.")).toBeTruthy();
  });

  it("429 disables Refresh with a countdown, then re-enables", async () => {
    vi.mocked(api.getGitHubContext).mockResolvedValue(ghCtx());
    vi.mocked(api.refreshGitHubContext).mockRejectedValue(new api.ApiError(429, "slow", { retryAfterSec: 2 }));
    renderApp("/projects");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const u = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await u.click(await screen.findByRole("button", { name: "Refresh" }));
    const b = (await screen.findByRole("button", { name: "Refresh (2s)" })) as HTMLButtonElement;
    expect(b.disabled).toBe(true);
    expect(screen.getByText(/refresh again in 2 seconds/)).toBeTruthy();
    await screen.findByRole("button", { name: "Refresh (1s)" });
    const again = (await screen.findByRole("button", { name: "Refresh" }, { timeout: 3000 })) as HTMLButtonElement;
    expect(again.disabled).toBe(false);
  });

  it("generic refresh failure announces an error and re-enables", async () => {
    vi.mocked(api.getGitHubContext).mockResolvedValue(ghCtx());
    vi.mocked(api.refreshGitHubContext).mockRejectedValue(new Error("x"));
    renderApp("/projects");
    await userEvent.click(await screen.findByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("Couldn't refresh GitHub status. Try again.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
