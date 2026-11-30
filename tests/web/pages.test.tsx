import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../src/web/api", async (orig) => (await import("./apiMock")).apiMock(await orig<object>()));
import * as api from "../../src/web/api";
import { activityWith, defaults, location, project, renderApp, task } from "./helpers";
import { CLI_REGISTER } from "../../src/web/format";
import { ROLES } from "../../src/web/roles";

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  defaults();
});

describe("Tasks", () => {
  it("K1 groups by stage in pipeline order, hides empty groups, collapses Finished and Cancelled", async () => {
    vi.mocked(api.listTasks).mockResolvedValue([
      task({ id: "a", title: "Login page", stage: "building" }),
      task({ id: "b", title: "Billing", stage: "refining" }),
      task({ id: "c", title: "Docs", stage: "pr_opened" }),
      task({ id: "d", title: "Old", stage: "cancelled" }),
    ]);
    renderApp("/tasks");
    await screen.findByText("Login page");
    const h2 = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(h2).toEqual(["Refine (1)", "Build (1)", "Finished (1)", "Cancelled (1)"]);
    expect(screen.getByText("2 in progress · 1 finished.")).toBeTruthy();
    for (const name of ["Finished (1)", "Cancelled (1)"]) {
      expect((screen.getByRole("heading", { name }).closest("details") as HTMLDetailsElement).open).toBe(false);
    }
  });

  it("K2 cards show progress, current agent and NowLine; refining cards link to the refine page; warnings are labelled", async () => {
    vi.mocked(api.listTasks).mockResolvedValue([
      task({ id: "a", title: "Login page", stage: "refining" }),
      task({ id: "b", title: "Billing", stage: "building", warning: "snapshot stale" }),
    ]);
    vi.mocked(api.getActivity).mockResolvedValue(activityWith([{ role: "qa", state: "queued", taskId: "b" }]));
    renderApp("/tasks");
    expect((await screen.findByRole("link", { name: "Login page" })).getAttribute("href")).toBe("/tasks/a/refine");
    const card = screen.getByRole("link", { name: "Billing" }).closest("article")!;
    expect(within(card).getByRole("link", { name: "Billing" }).getAttribute("href")).toBe("/tasks/b");
    expect(within(card).getByRole("list", { name: "Progress" })).toBeTruthy();
    expect(within(card).getByRole("img", { name: "QA" })).toBeTruthy();
    await waitFor(() => expect(card.textContent).toMatch(/QA is up next · nothing needed from you\./));
    expect(card.textContent).toMatch(/Needs attention: snapshot stale/);
  });

  it("K3 project filter appears only with more than one project and persists", async () => {
    vi.mocked(api.listTasks).mockResolvedValue([task({ id: "a", title: "A1" }), task({ id: "b", title: "B1", projectId: "p2" })]);
    const v = renderApp("/tasks");
    await screen.findByText("A1");
    expect(screen.queryByRole("combobox", { name: "Project" })).toBeNull();
    v.unmount();
    vi.mocked(api.listProjects).mockResolvedValue([project(), project({ id: "p2", name: "Beta" })]);
    renderApp("/tasks");
    const sel = await screen.findByRole("combobox", { name: "Project" });
    await userEvent.selectOptions(sel, "p2");
    expect(screen.queryByText("A1")).toBeNull();
    expect(screen.getByText("B1")).toBeTruthy();
    expect(localStorage.getItem("atrium.tasks.project")).toBe("p2");
  });

  it("shows the empty state with New idea, and an error with Retry", async () => {
    const v = renderApp("/tasks");
    expect(await screen.findByText("No tasks yet. Describe an idea on Home to start one.")).toBeTruthy();
    const empty = screen.getByText("No tasks yet. Describe an idea on Home to start one.").closest(".card")!;
    expect(within(empty as HTMLElement).getByRole("link", { name: "New idea" }).getAttribute("href")).toBe("/?focus=idea");
    v.unmount();
    vi.mocked(api.listTasks).mockRejectedValue(new Error("boom"));
    renderApp("/tasks");
    expect((await screen.findByRole("alert")).textContent).toMatch(/Couldn't load tasks\. boom/);
  });
});

describe("Agents", () => {
  it("A1 shows exactly 11 role cards in ROLES order with name, initials, description and state", async () => {
    renderApp("/agents");
    const list = await screen.findByRole("list", { name: "Agents" });
    const cards = within(list).getAllByRole("listitem");
    expect(cards).toHaveLength(11);
    cards.forEach((c, i) => {
      const r = ROLES[i]!;
      expect(c.textContent).toContain(r.name);
      expect(c.textContent).toContain(r.initials);
      expect(c.textContent).toContain(r.description);
      expect(within(c).getByText("Idle")).toBeTruthy();
    });
  });

  it("A2 working cards link the task with 'for {time}'; waiting cards show reason and until HH:MM", async () => {
    vi.mocked(api.listTasks).mockResolvedValue([task({ id: "t1", title: "Dark mode" })]);
    vi.mocked(api.getActivity).mockResolvedValue(activityWith([
      { role: "qa", state: "working", taskId: "t1", since: new Date(Date.now() - 300_000).toISOString() },
      { role: "dev-backend", state: "waiting", taskId: "t1", reason: "budget:week", notBefore: "2026-11-28T16:30:00" },
    ]));
    renderApp("/agents");
    const qa = (await screen.findByRole("heading", { name: "QA" })).closest("li")!;
    expect(within(qa).getByRole("link", { name: "Dark mode" }).getAttribute("href")).toBe("/tasks/t1");
    expect(qa.textContent).toMatch(/for 5m/);
    const be = screen.getByRole("heading", { name: "Backend dev" }).closest("li")!;
    expect(be.textContent).toMatch(/the weekly Claude limit is reached · until 16:30/);
  });

  it("A3 summary sentence matches counts", async () => {
    vi.mocked(api.getActivity).mockResolvedValue(activityWith([
      { role: "qa", state: "working", taskId: "t1" }, { role: "po", state: "queued", taskId: "t1" },
    ]));
    renderApp("/agents");
    expect(await screen.findByText(/1 working · 1 queued · 0 waiting · 9 idle\./)).toBeTruthy();
  });

  it("activity error still shows the role descriptions with state Unknown", async () => {
    vi.mocked(api.getActivity).mockRejectedValue(new Error("down"));
    renderApp("/agents");
    expect(await screen.findByText(/Couldn't load agent activity/)).toBeTruthy();
    expect(screen.getAllByText("Unknown")).toHaveLength(11);
  });
});

describe("Projects", () => {
  it("P1 shows name, path, GitHub repo and settings; Start an idea opens Home preselected and focused", async () => {
    vi.mocked(api.listProjects).mockResolvedValue([
      project({ settings: { commands: { test: "npm test" }, defaultBranch: "main" } }),
      project({ id: "p2", name: "Beta", path: "/b", githubRepo: "o/b" }),
    ]);
    vi.mocked(api.listTasks).mockResolvedValue([task({ projectId: "p2" })]);
    renderApp("/projects");
    const beta = (await screen.findByRole("heading", { name: "Beta" })).closest("li")!;
    expect(within(beta).getByText("/b")).toBeTruthy();
    expect(within(beta).getByText("o/b")).toBeTruthy();
    expect(within(beta).getByText("1 active task")).toBeTruthy();
    const alpha = screen.getByRole("heading", { name: "Alpha" }).closest("li")!;
    expect(within(alpha).getByText("npm test")).toBeTruthy();
    expect(within(alpha).getByText("main")).toBeTruthy();
    await userEvent.click(within(beta).getByRole("link", { name: "Start an idea here →" }));
    const box = await screen.findByLabelText(/what should your agents work on/i);
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect((screen.getByRole("combobox", { name: /project/i }) as HTMLSelectElement).value).toBe("p2");
    await waitFor(() => expect(location()).toBe("/?project=p2"));
  });

  it("P2 registration help with Copy is always visible; empty state shows only ConnectProjectCard", async () => {
    const v = renderApp("/projects");
    expect(await screen.findByRole("heading", { name: "Register another project" })).toBeTruthy();
    expect(screen.getByText(CLI_REGISTER)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
    v.unmount();
    vi.mocked(api.listProjects).mockResolvedValue([]);
    renderApp("/projects");
    expect(await screen.findByRole("heading", { name: "Connect a project first" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Register another project" })).toBeNull();
  });
});
