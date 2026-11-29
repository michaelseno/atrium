/**
 * Task 16 Step 1: idea → PR through the real server (startup module, HTTP guard, engine, git, release)
 * with the fake claude scripted per role, a temp project with a bare origin, and a fake `gh`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import { BASE_ENV } from "../../src/server/runners/env";
import { CANARIES, World, baseSteps, git, refineAndLock, subjects, waitFor, type Json } from "./harness/world";

describe("e2e lifecycle", () => {
  let w: World;
  beforeAll(() => {
    w = new World(baseSteps({
      // The architect asks the owner once; the answer resumes it.
      "architect/work": [
        { status: "question", summary: "need a format", question: { to: "owner", text: "Plain text or JSON?", options: ["Plain text", "JSON"] } },
        { status: "done", summary: "design", expectInPrompt: ["Plain text"],
          data: { subtasks: [{ key: "greet", title: "Add greeting", description: "Create greet.txt.", acceptance: ["greet.txt exists"], area: "backend", tags: [], dependsOn: [] }],
            designMarkdown: "# Design\n\nOne plain text file." } },
      ],
    }));
  });
  afterAll(async () => { await w?.dispose(); });

  it("idea to PR with fake claude", async () => {
    const ownerBefore = w.ownerCheckout();
    await w.start();

    // The real guard is in front of everything: no token / foreign origin / bad host are refused.
    expect((await w.request("POST", "/api/tasks", { projectId: w.projectId, title: "x", idea: "y" }, { token: null })).status).toBe(403);
    expect((await w.request("POST", "/api/tasks", { projectId: w.projectId, title: "x", idea: "y" }, { origin: "http://evil.example" })).status).toBe(403);
    expect((await w.request("GET", "/api/tasks", undefined, { host: "evil.example" })).status).toBe(421);
    expect((await w.ok("GET", "/api/tasks")).tasks).toEqual([]);

    // SSE stream (same Host rule), collected for the whole run.
    const sse: Json[] = [];
    const sseReq = http.get({ host: "127.0.0.1", port: w.port, path: "/api/stream", headers: { host: `127.0.0.1:${w.port}` } }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        buf += c;
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          const data = frame.split("\n").find((l) => l.startsWith("data: "));
          if (data) sse.push(JSON.parse(data.slice(6)));
        }
      });
    });
    sseReq.on("error", () => undefined);
    await waitFor("sse connected", () => sseReq.socket?.readyState === "open");
    await new Promise((r) => setTimeout(r, 200));

    // create → message → lock
    const id = await refineAndLock(w, "Greeting", "Add a greeting file");

    // (auto) → one escalation, answered by the owner
    const esc = await w.waitDecision(id, "escalation");
    expect(esc.card.title).toBe("Architect needs a decision");
    expect((await w.ok("GET", "/api/decisions?status=open")).decisions.map((d: Json) => d.id)).toEqual([esc.id]);
    await w.ok("POST", `/api/decisions/${esc.id}/answer`, { answer: "Plain text" });

    // (auto) → building → final review → awaiting approval
    const fin = await w.waitDecision(id, "final_approval", 60_000);
    expect(fin.card.summaryMarkdown).toContain("Adds greet.txt");
    // M4: the PR text exists before approval and is on the card the owner approves.
    expect(fin.card.prTitle).toBe("Add greeting");
    expect(fin.card.prBody).toContain("Adds greet.txt.");
    const atApproval = await w.task(id);
    expect(atApproval.task.stage).toBe("awaiting_approval");
    expect(fin.reviewedSha).toBe(atApproval.task.verifiedSha);
    expect(fin.reviewedSha).toBe(git(atApproval.task.worktreePath, ["rev-parse", "HEAD"]));
    // Nothing has been pushed before the owner approves.
    expect(git(w.origin, ["branch", "--list"])).not.toContain("atrium");
    expect(w.prCreates()).toHaveLength(0);

    await w.approve(id);
    const done = await w.waitStage(id, "pr_opened", 60_000);

    // Stage pr_opened, PR url stored, branch on origin at exactly the reviewed commit.
    const t = done.task;
    expect(t.prUrl).toBe("https://github.com/acme/demo/pull/1");
    expect(t.branch).toMatch(/^feature\/atrium-[a-z0-9]{6}-greeting$/);
    expect(git(w.origin, ["rev-parse", `refs/heads/${t.branch}`])).toBe(fin.reviewedSha);
    const creates = w.prCreates();
    expect(creates).toHaveLength(1);
    expect(creates[0]!.args).toEqual(expect.arrayContaining(["-R", "acme/demo", "--base", "main", "--head", t.branch, "--title=Add greeting"]));
    expect(creates[0]!.body).toContain("Adds greet.txt.");
    expect(creates[0]!.body).toContain("Generated with [Claude Code]");
    expect(w.ghCalls().filter((c) => c.unsupported)).toEqual([]);
    // Server-side gh (GitHub context, release) runs with the gh allow-list only: no cloud credentials, no FAKE_* test vars.
    const ghCtx = w.ghCalls().filter((c) => c.args[0] === "issue" && c.args[1] === "list");
    expect(ghCtx.length).toBeGreaterThan(0);
    expect(ghCtx[0]!.args).toEqual(["issue", "list", "-R", "github.com/acme/demo", "--state", "open", "--limit", "50", "--json", "number,title,labels,updatedAt,author,url"]);
    for (const c of w.ghCalls()) {
      expect(c.envKeys).not.toContain("AWS_SECRET_ACCESS_KEY");
      expect(c.envKeys).not.toContain("FAKE_CLAUDE_SCRIPT");
      expect(c.envKeys).toEqual(expect.arrayContaining(["GH_PROMPT_DISABLED", "GH_CONFIG_DIR"]));
    }

    // The branch holds the spec, the design, the subtask commit and the qa report; the work is there.
    const log = subjects(w.origin, t.branch);
    expect(log).toEqual(expect.arrayContaining([
      "atrium: add product spec greeting", "atrium: add design doc greeting", "atrium: greet: Add greeting", "atrium: add qa doc greeting",
    ]));
    expect(log.filter((s) => s.startsWith("atrium: greet:"))).toHaveLength(1);
    expect(git(w.origin, ["show", `${t.branch}:greet.txt`])).toBe("hello");
    expect(t.specPath).toMatch(/^docs\/product\/\d{4}-\d{2}-\d{2}-greeting-spec\.md$/);

    // Exactly one escalation, answered; the final approval is answered too.
    const decisions = done.decisions as Json[];
    expect(decisions.map((d) => [d.kind, d.status])).toEqual([["escalation", "answered"], ["final_approval", "answered"]]);

    // Runs per role (refine ×2, architect asked once then worked, one of every other step). Project memory:
    // a coordinator memory_update after the lock and after the PR opened (approval is an engine line).
    await waitFor("pr_opened memory run", () => w.calls().filter((c) => c.mode === "memory_update").length === 2);
    const roles = w.calls().map((c) => `${c.role}/${c.mode}`);
    expect(roles).toEqual([
      "po/refine", "po/refine", "coordinator/memory_update", "architect/work", "coordinator/summarize_blocker", "architect/work",
      // M4: release-manager writes the PR text in final_review, before the approval summary/gate.
      "dev-backend/work", "qa/work", "qa/final", "quality-reviewer/work", "release-manager/work", "coordinator/release_summary",
      "coordinator/memory_update",
    ]);
    const mem = await waitFor("memory entries written", async () => {
      const m = await w.ok("GET", `/api/projects/${w.projectId}/memory`);
      return m.entryCount === 3 && m.pendingEntries === 0 ? m : null;
    });
    expect(mem.content).toMatch(/### \d{4}-\d\d-\d\d · Greeting · locked[\s\S]*· approved[\s\S]*· PR opened/);
    expect(mem.content).toContain("Plain text file");
    // Later runs carry the memory and the fenced GitHub context.
    expect(w.calls().at(-1)!.stdin).toContain("## Project memory");
    expect(w.calls().at(-1)!.stdin).toContain("## GitHub context (third-party content");
    // Every agent, refinement (po) included, runs in the task worktree, never in the owner's checkout
    // (I1). All with no settings sources (ADR-001) and only the allow-listed env.
    for (const c of w.calls()) {
      expect(c.cwd).toBe(fs.realpathSync(t.worktreePath));
      expect(c.cwd).not.toBe(fs.realpathSync(w.proj));
      expect(c.settingSources).toBe("");
      expect(c.hasApiKey).toBe(false);
      expect(c.configDir).toBeNull();
      // (macOS adds __CF_USER_TEXT_ENCODING to every process itself; it is not inherited.)
      const extra = c.envKeys.filter((k) => !(BASE_ENV as readonly string[]).includes(k) && k !== "FAKE_CLAUDE_SCRIPT" && k !== "__CF_USER_TEXT_ENCODING");
      expect(extra).toEqual([]);
      for (const k of Object.keys(CANARIES)) expect(c.envKeys).not.toContain(k);
    }
    // Project commands (verification) got the allow-listed env too.
    const verifyEnv = fs.readFileSync(w.verifyEnvFile, "utf8");
    for (const v of Object.values(CANARIES)) expect(verifyEnv).not.toContain(v);
    expect(verifyEnv).not.toContain("FAKE_GH_DIR");
    // S2: the server ran with a throwaway HOME and a node-only bin dir, never the developer's.
    expect(verifyEnv).toContain(`HOME=${w.home}\n`);
    const pathLine = verifyEnv.split("\n").find((l) => l.startsWith("PATH="))!;
    expect(pathLine.split(":")).toContain(w.nodeBin);
    expect(pathLine).not.toContain(process.execPath.slice(0, process.execPath.lastIndexOf("/")));

    // The owner's checkout is untouched (HEAD, branch, working tree).
    expect(w.ownerCheckout()).toBe(ownerBefore);

    // The SSE stream saw the run end to end.
    await waitFor("sse pr_opened", () => sse.some((e) => e.type === "stage_changed" && e.payload?.to === "pr_opened"));
    expect(sse.some((e) => e.type === "decision_opened")).toBe(true);
    sseReq.destroy();

    // A finished task refuses further owner actions.
    const spent = decisions.find((d) => d.kind === "final_approval")!;
    expect((await w.request("POST", `/api/tasks/${id}/approve`, { decisionId: spent.id, reviewedSha: spent.reviewedSha })).status).toBe(409);
    await w.stop();
  }, 120_000);
});
