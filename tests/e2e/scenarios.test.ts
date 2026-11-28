/**
 * Task 16 amendment scenarios (owner-approved 2026-11-28), each through the real server over HTTP:
 * reviewer finding → dev correction; usage-limit pause → resume; restart mid-run → reconciliation;
 * stale approval rejected after HEAD moves.
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { SUBTASK, World, baseSteps, git, refineAndLock, subjects, waitFor, type Json } from "./harness/world";

let w: World | undefined;
afterEach(async () => { await w?.dispose(); w = undefined; });

const FINDING = "greeting must not echo unescaped user input";

describe("e2e scenarios", () => {
  it("reviewer finding leads to a dev correction, then passes", async () => {
    w = new World(baseSteps({
      "dev-backend/work": [
        { status: "done", summary: "v1", files: { "greet.txt": "hello <name>\n" } },
        { status: "done", summary: "v2 escapes input", expectInPrompt: ["## Findings to address (raised by security-reviewer)", FINDING], files: { "greet.txt": "hello &lt;name&gt;\n" } },
      ],
      "security-reviewer/work": [
        { status: "changes_requested", summary: "unsafe", findings: [{ severity: "major", message: FINDING, file: "greet.txt" }] },
        // S1: the reviewer sees its own earlier finding when it re-reviews.
        { status: "done", summary: "fixed", expectInPrompt: ["## Findings you raised in the previous round", FINDING] },
      ],
    }, { ...SUBTASK, tags: ["security"] }), { test: "grep -q '&lt;' greet.txt" });
    await w.start();
    const id = await refineAndLock(w);
    await w.waitDecision(id, "final_approval", 60_000);
    const t = await w.task(id);

    const steps = w.calls().filter((c) => c.subtask === "greet").map((c) => `${c.role}#${c.index}`);
    expect(steps).toEqual(["dev-backend#0", "security-reviewer#0", "dev-backend#1", "security-reviewer#1", "qa#0"]);
    // The second dev run saw the reviewer's finding in its prompt (else the fake would have answered blocked).
    const devRuns = w.calls().filter((c) => c.role === "dev-backend");
    expect(devRuns[1]!.stdin).toContain(FINDING);
    expect(devRuns[0]!.stdin).not.toContain(FINDING);

    expect(t.subtasks).toHaveLength(1);
    expect(t.subtasks[0]).toMatchObject({ key: "greet", stage: "done", loopCount: 1 });
    const wt = t.task.worktreePath;
    const log = subjects(wt, "HEAD");
    expect(log).toEqual(expect.arrayContaining(["atrium: greet: Add greeting", "atrium: greet: Add greeting (rework 1)"]));
    expect(fs.readFileSync(path.join(wt, "greet.txt"), "utf8")).toBe("hello &lt;name&gt;\n");
    // No escalation was needed: one loop is well under the cap.
    expect((t.decisions as Json[]).filter((d) => d.kind === "escalation")).toEqual([]);
    const timeline = (await w.ok("GET", `/api/tasks/${id}/timeline`)).items as Json[];
    expect(timeline.some((i) => i.source === "message" && i.message.body.includes(FINDING))).toBe(false); // findings travel as job input
    expect(timeline.some((i) => i.source === "event" && i.event.type === "job_finished" && i.event.payload.status === "changes_requested")).toBe(true);
  });

  it("usage limit pauses the runner, then the job resumes after the window", async () => {
    // The window is real time, not an injected clock: the fake answers like the CLI with a reset epoch
    // 3 s ahead; the engine's 2 s poll picks the job up again once it has passed.
    w = new World(baseSteps({
      "dev-backend/work": [
        { limitResetInSec: 3 },
        { status: "done", summary: "added greet.txt", files: { "greet.txt": "hello\n" } },
      ],
    }));
    await w.start();
    const id = await refineAndLock(w);

    const paused = await waitFor("runner paused", async () => {
      const r = (await w!.ok("GET", "/api/runners")).runners[0];
      return r.pausedUntil ? r : null;
    });
    expect(paused).toMatchObject({ runner: "claude-cli", backoffLevel: 1 });
    const pausedUntil = Date.parse(paused.pausedUntil);
    expect(pausedUntil).toBeGreaterThan(Date.now() - 1000);
    // S2: poll — the job's waiting state is written in the same transaction as the pause, but the
    // runner endpoint can be observed a tick earlier on a loaded machine.
    const devActivity = await waitFor("dev-backend waiting on the limit", async () => {
      const r = (await w!.ok("GET", "/api/agents/activity")).roles.find((x: Json) => x.role === "dev-backend");
      return r?.state === "waiting" ? r : null;
    }, 10_000);
    expect(devActivity).toMatchObject({ state: "waiting", reason: "limit", taskId: id });
    // A pause, not an escalation.
    expect(((await w.task(id)).decisions as Json[])).toEqual([]);

    await w.waitDecision(id, "final_approval", 60_000);
    const devRuns = w.calls().filter((c) => c.role === "dev-backend");
    expect(devRuns).toHaveLength(2);
    expect(Date.parse((devRuns[1] as Json).at)).toBeGreaterThanOrEqual(pausedUntil);
    expect((await w.ok("GET", "/api/runners")).runners[0]).toMatchObject({ pausedUntil: null, backoffLevel: 0 });

    const events = await w.events(id);
    expect(events.some((e) => e.type === "job_waiting" && e.payload.reason === "limit")).toBe(true);
    const t = await w.task(id);
    expect(subjects(t.task.worktreePath, "HEAD").filter((s) => s.startsWith("atrium: greet:"))).toEqual(["atrium: greet: Add greeting"]);
    expect((t.decisions as Json[]).map((d) => d.kind)).toEqual(["final_approval"]);
  });

  it("restart mid-run reconciles with no duplicate commit or PR", async () => {
    w = new World(baseSteps({
      // First dev run writes its file and then hangs: the server is killed while it is in flight.
      "dev-backend/work": [
        { hang: true, files: { "greet.txt": "hello\n" } },
        { status: "done", summary: "added greet.txt", files: { "greet.txt": "hello\n" } },
      ],
    }));
    const ownerBefore = w.ownerCheckout();
    await w.start();
    const id = await refineAndLock(w);
    await waitFor("dev run in flight", () => fs.existsSync(path.join(path.dirname(w!.scriptFile), "pids", "dev-backend.pid")));

    // Crash 1: SIGKILL while the dev agent runs. The lock file is left behind with a dead pid.
    await w.crash();
    w.killHungAgent("dev-backend");
    expect(fs.existsSync(path.join(w.dataDir, "atrium.lock"))).toBe(true);
    await w.start(); // same data dir: stale lock replaced, recover() re-queues the job
    await w.waitDecision(id, "final_approval", 60_000);

    const ev1 = await w.events(id);
    expect(ev1.filter((e) => e.type === "job_recovered").map((e) => e.payload.role)).toEqual(["dev-backend"]);
    const devJobRuns = w.calls().filter((c) => c.role === "dev-backend");
    expect(devJobRuns).toHaveLength(2);
    const firstRunId = ev1.find((e) => e.type === "job_started" && e.payload.role === "dev-backend").payload.runId;
    expect((await w.ok("GET", `/api/runs/${firstRunId}`)).run.status).toBe("interrupted");
    const wt = (await w.task(id)).task.worktreePath;
    expect(subjects(wt, "HEAD").filter((s) => s.startsWith("atrium: greet:"))).toEqual(["atrium: greet: Add greeting"]);

    // Crash 2: SIGKILL while `gh pr create` runs, after it created the PR but before Atrium recorded it.
    w.hangNextPrCreate();
    await w.approve(id);
    await waitFor("pr create in flight", () => fs.existsSync(path.join(w!.ghDir, "gh-create.pid")));
    await w.crash();
    w.killHungGh();
    expect(w.prCreates()).toHaveLength(1); // the PR exists on "GitHub", but Atrium never recorded it
    await w.start(); // recover() re-runs the pending openPr outbox row

    const done = await w.waitStage(id, "pr_opened", 60_000);
    expect(done.task.prUrl).toBe("https://github.com/acme/demo/pull/1");
    expect(w.prCreates()).toHaveLength(1); // the restart found the existing PR instead of opening another
    const lists = w.ghCalls().filter((c) => c.args[0] === "pr" && c.args[1] === "list" && c.args.includes("--head"));
    expect(lists.length).toBeGreaterThanOrEqual(2);
    expect(w.calls().filter((c) => c.role === "release-manager")).toHaveLength(1); // its result had committed: not re-run
    const branch = done.task.branch;
    expect(subjects(w.origin, branch).filter((s) => s.startsWith("atrium: greet:"))).toEqual(["atrium: greet: Add greeting"]);
    expect(git(w.origin, ["rev-parse", `refs/heads/${branch}`])).toBe((done.decisions as Json[]).find((d) => d.kind === "final_approval").reviewedSha);
    expect(w.ownerCheckout()).toBe(ownerBefore);
    await w.stop();
    expect(fs.existsSync(path.join(w.dataDir, "atrium.lock"))).toBe(false); // graceful stop releases it
  });

  it("stale approval is rejected after the branch HEAD moves", async () => {
    w = new World(baseSteps({}));
    await w.start();
    const id = await refineAndLock(w);
    const fin = await w.waitDecision(id, "final_approval", 60_000);

    // While the approval card is open, someone commits on the task branch: HEAD is no longer the reviewed
    // commit. (M4: no agent runs after approval any more, so the move happens before the owner approves.)
    const wt = (await w.task(id)).task.worktreePath;
    fs.writeFileSync(path.join(wt, "sneaky.txt"), "not reviewed\n");
    git(wt, ["add", "sneaky.txt"]);
    git(wt, ["-c", "user.name=Someone", "-c", "user.email=someone@example.test", "commit", "-q", "-m", "unreviewed change"]);
    const moved = git(wt, ["rev-parse", "HEAD"]);
    expect(moved).not.toBe(fin.reviewedSha);
    // M2: an approval naming another commit is refused outright.
    expect((await w.request("POST", `/api/tasks/${id}/approve`, { decisionId: fin.id, reviewedSha: moved })).status).toBe(409);
    await w.approve(id); // names the reviewed commit: accepted, but release must still refuse the moved HEAD

    const esc = await w.waitDecision(id, "escalation", 30_000);
    expect(esc.card.title).toBe("Engine error: a side effect failed");
    expect(esc.card.context).toContain(`HEAD ${moved} is not the reviewed commit ${fin.reviewedSha}`);
    const t = await w.task(id);
    expect(t.task.stage).toBe("releasing");
    expect(t.task.prUrl).toBeNull();
    expect((await w.events(id)).some((e) => e.type === "pr_failed")).toBe(true);
    // Nothing left the machine: no push, no PR.
    expect(git(w.origin, ["branch", "--list"])).not.toContain("atrium");
    expect(w.prCreates()).toHaveLength(0);
    expect(w.ghCalls().filter((c) => c.args[0] === "pr" && c.args[1] !== "list")).toEqual([]);
    // Approving again is refused: the approval is spent and nothing is awaiting approval.
    expect((await w.request("POST", `/api/tasks/${id}/approve`, { decisionId: fin.id, reviewedSha: fin.reviewedSha })).status).toBe(409);
  });
});
