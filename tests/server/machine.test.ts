import { describe, it, expect } from "vitest";
import { loadPipeline, parsePipeline } from "../../src/server/pipelines/schema";
import { transition, type TaskState, type EngineEvent } from "../../src/server/engine/machine";
import type { AgentResult, JobSpec, SubtaskSpec } from "../../src/server/domain/types";

const p = loadPipeline("sdlc");

function st(over: Partial<TaskState> = {}): TaskState {
  return { stage: "refining", subtasks: [], openDecision: false, agentQuestionsThisStep: 0, ...over };
}
function res(over: Partial<AgentResult> = {}): AgentResult {
  return { status: "done", summary: "ok", artifacts: [], findings: [], confidence: "high", ...over };
}
function finished(job: JobSpec, result: AgentResult): EngineEvent {
  return { type: "job_finished", job: { ...job, id: "job-1" }, result };
}
const empty = { subtaskPatches: [], jobs: [], messages: [] };

const backend: SubtaskSpec = { key: "api", title: "API", description: "d", acceptance: ["a"],
  area: "backend", tags: [], dependsOn: [] };
const ui: SubtaskSpec = { key: "screen", title: "Screen", description: "d", acceptance: ["a"],
  area: "frontend", tags: ["ui"], dependsOn: ["api"] };

describe("pipeline", () => {
  it("loads sdlc.json", () => {
    expect(p.id).toBe("sdlc");
    expect(p.task.map((s) => s.stage)).toEqual(
      ["refining", "planning", "building", "final_review", "awaiting_approval", "releasing"]);
    expect(p.subtask.maxLoops).toBe(3);
    expect(p.escalation).toEqual({ role: "coordinator", maxAgentQuestionsPerStep: 1 });
  });
  it("pipeline schema rejects unknown role", () => {
    const raw = structuredClone(p) as any;
    raw.task[1].steps[0].role = "wizard";
    expect(() => parsePipeline(raw)).toThrow(/role/i);
    const raw2 = structuredClone(p) as any;
    raw2.subtask.steps[0].role = "dev-{zone}";
    expect(() => parsePipeline(raw2)).toThrow(/role/i);
  });
  it("rejects path-like pipeline ids", () => {
    expect(() => loadPipeline("../package")).toThrow(/invalid pipeline id/);
  });
});

describe("refining", () => {
  it("owner_message in refining → job po/refine", () => {
    expect(transition(st(), { type: "owner_message", text: "make it blue" }, p)).toEqual({
      ...empty, jobs: [{ role: "po", mode: "refine", input: { ownerMessage: "make it blue" } }],
    });
  });
  it("po done → waits on owner lock gate", () => {
    expect(transition(st(), finished({ role: "po", mode: "refine", input: {} }, res()), p)).toEqual(empty);
  });
  it("owner_locked → stage planning, writeSpec, ensureWorktree, job architect/work", () => {
    expect(transition(st(), { type: "owner_locked" }, p)).toEqual({
      ...empty, stage: "planning", writeSpec: true, ensureWorktree: true,
      jobs: [{ role: "architect", mode: "work", input: {} }],
    });
  });
  it("owner_locked outside refining → error", () => {
    const t = transition(st({ stage: "planning" }), { type: "owner_locked" }, p);
    expect(t.jobs).toEqual([]);
    expect(t.error).toMatch(/owner_locked/);
  });
});

describe("planning", () => {
  const arch: JobSpec = { role: "architect", mode: "work", input: {} };
  it("architect done with uiTag → newSubtasks + job uiux", () => {
    const t = transition(st({ stage: "planning" }), finished(arch, res({ data: { subtasks: [backend, ui] } })), p);
    expect(t).toEqual({ ...empty, newSubtasks: [backend, ui], jobs: [{ role: "uiux", mode: "work", input: {} }] });
  });
  it("architect done without ui → stage building", () => {
    const t = transition(st({ stage: "planning" }), finished(arch, res({ data: { subtasks: [backend] } })), p);
    expect(t).toEqual({ ...empty, stage: "building", newSubtasks: [backend] });
  });
  it("uiux done → stage building", () => {
    const t = transition(st({ stage: "planning" }), finished({ role: "uiux", mode: "work", input: {} }, res()), p);
    expect(t).toEqual({ ...empty, stage: "building" });
  });
  it("step completion resets agentQuestionsThisStep", () => {
    const t = transition(st({ stage: "planning", agentQuestionsThisStep: 1 }),
      finished(arch, res({ data: { subtasks: [backend] } })), p);
    expect(t).toEqual({ ...empty, stage: "building", newSubtasks: [backend], agentQuestionsThisStep: 0 });
  });
});

describe("building seam", () => {
  it("building-stage job events are delegated to the (Task 6) seam: no-op for now", () => {
    const t = transition(st({ stage: "building" }),
      finished({ role: "dev-backend", mode: "work", subtaskId: "s1", input: {} }, res()), p);
    expect(t).toEqual(empty);
  });
});

describe("final_review", () => {
  const fr = st({ stage: "final_review" });
  it("qa done → job quality-reviewer", () => {
    expect(transition(fr, finished({ role: "qa", mode: "final", input: {} }, res()), p)).toEqual({
      ...empty, jobs: [{ role: "quality-reviewer", mode: "work", input: {} }],
    });
  });
  it("quality-reviewer done → verify", () => {
    expect(transition(fr, finished({ role: "quality-reviewer", mode: "work", input: {} }, res()), p)).toEqual({
      ...empty, verify: {},
    });
  });
  it("verification passed → stage awaiting_approval + job coordinator/release_summary", () => {
    expect(transition(fr, { type: "verification", passed: true, output: "all green" }, p)).toEqual({
      ...empty, stage: "awaiting_approval", jobs: [{ role: "coordinator", mode: "release_summary", input: {} }],
    });
  });
  it("verification failed in final_review → job architect/replan with output as input", () => {
    expect(transition(fr, { type: "verification", passed: false, output: "2 failed" }, p)).toEqual({
      ...empty, stage: "planning",
      jobs: [{ role: "architect", mode: "replan", input: { verificationOutput: "2 failed" } }],
    });
  });
  it("reviewer changes_requested in final_review → architect/replan with findings", () => {
    const findings = [{ severity: "major" as const, message: "missing AC 3" }];
    const t = transition(fr, finished({ role: "quality-reviewer", mode: "work", input: {} },
      res({ status: "changes_requested", findings })), p);
    expect(t).toEqual({ ...empty, stage: "planning",
      jobs: [{ role: "architect", mode: "replan", input: { findings } }] });
  });
});

describe("approval and release", () => {
  it("coordinator release_summary done → decision final_approval", () => {
    const t = transition(st({ stage: "awaiting_approval" }),
      finished({ role: "coordinator", mode: "release_summary", input: {} },
        res({ data: { summaryMarkdown: "# Ready" } })), p);
    expect(t).toEqual({ ...empty, decision: { kind: "final_approval", card: { summaryMarkdown: "# Ready" } } });
  });
  it("owner_approved → stage releasing + job release-manager", () => {
    expect(transition(st({ stage: "awaiting_approval", openDecision: true, openDecisionKind: "final_approval" }), { type: "owner_approved" }, p)).toEqual({
      ...empty, stage: "releasing", jobs: [{ role: "release-manager", mode: "work", input: {} }],
    });
  });
  it("release-manager done → openPr", () => {
    expect(transition(st({ stage: "releasing" }),
      finished({ role: "release-manager", mode: "work", input: {} }, res({ data: { prTitle: "t", prBody: "b" } })), p))
      .toEqual({ ...empty, openPr: true });
  });
  it("pr_opened → stage pr_opened", () => {
    expect(transition(st({ stage: "releasing" }), { type: "pr_opened", url: "https://x/pr/1" }, p)).toEqual({
      ...empty, stage: "pr_opened",
    });
  });
  it("owner_sent_back → stage planning + job architect/replan {notes}", () => {
    expect(transition(st({ stage: "awaiting_approval", openDecision: true, openDecisionKind: "final_approval" }),
      { type: "owner_sent_back", notes: "rename the button" }, p)).toEqual({
      ...empty, stage: "planning", jobs: [{ role: "architect", mode: "replan", input: { notes: "rename the button" } }],
    });
  });
  it("owner_approved outside awaiting_approval → error", () => {
    const t = transition(st({ stage: "planning" }), { type: "owner_approved" }, p);
    expect(t.jobs).toEqual([]);
    expect(t.error).toBeTruthy();
  });
});

describe("escalation", () => {
  const job: JobSpec = { role: "architect", mode: "work", input: { x: 1 } };
  it("blocked result → job coordinator/summarize_blocker", () => {
    const t = transition(st({ stage: "planning" }), finished(job, res({ status: "blocked", summary: "no db access" })), p);
    expect(t).toEqual({ ...empty, jobs: [{ role: "coordinator", mode: "summarize_blocker",
      input: { blockedJob: job, reason: "no db access", fromRole: "architect" } }] });
  });
  it("blocked subtask job keeps its subtaskId on the coordinator job", () => {
    const sj: JobSpec = { role: "dev-backend", mode: "work", subtaskId: "s1", input: {} };
    const t = transition(st({ stage: "building" }), finished(sj, res({ status: "blocked", summary: "stuck" })), p);
    expect(t.jobs).toEqual([{ role: "coordinator", mode: "summarize_blocker", subtaskId: "s1",
      input: { blockedJob: sj, reason: "stuck", fromRole: "dev-backend" } }]);
  });
  it("coordinator done → decision escalation", () => {
    const card = { title: "DB", context: "c", options: [{ label: "A", tradeoffs: "t" }], recommendation: "A" };
    const t = transition(st({ stage: "planning" }),
      finished({ role: "coordinator", mode: "summarize_blocker", input: { blockedJob: job, reason: "r", fromRole: "architect" } },
        res({ data: { card } })), p);
    expect(t).toEqual({ ...empty, decision: { kind: "escalation", card, resumeJob: job } });
  });
  it("owner_answered → re-issues the blocked job with input.ownerAnswer", () => {
    const t = transition(st({ stage: "planning", openDecision: true, openDecisionKind: "escalation" }),
      { type: "owner_answered", decisionId: "d1", answer: "use sqlite", resumeJob: job }, p);
    expect(t).toEqual({ ...empty, jobs: [{ role: "architect", mode: "work", input: { x: 1, ownerAnswer: "use sqlite" } }] });
  });
  it("owner_answered without a resumable job → error", () => {
    const t = transition(st({ stage: "planning", openDecision: true, openDecisionKind: "escalation" }),
      { type: "owner_answered", decisionId: "d1", answer: "x" }, p);
    expect(t.jobs).toEqual([]);
    expect(t.error).toMatch(/resume/);
  });
});

describe("agent questions", () => {
  const job: JobSpec = { role: "architect", mode: "work", input: {} };
  const q = (to: any) => res({ status: "question", question: { to, text: "Which auth?" } });
  it("question to role → job <role>/answer, agentQuestionsThisStep+1", () => {
    const t = transition(st({ stage: "planning" }), finished(job, q("po")), p);
    expect(t).toEqual({
      ...empty, agentQuestionsThisStep: 1,
      jobs: [{ role: "po", mode: "answer", input: { question: "Which auth?", fromRole: "architect", askingJob: job } }],
      messages: [{ kind: "question", from: "architect", to: "po", body: "Which auth?" }],
    });
  });
  it("answer done → re-issues the asking job with input.answer", () => {
    const t = transition(st({ stage: "planning", agentQuestionsThisStep: 1 }),
      finished({ role: "po", mode: "answer", input: { question: "Which auth?", fromRole: "architect", askingJob: job } },
        res({ summary: "OAuth" })), p);
    expect(t).toEqual({
      ...empty, jobs: [{ role: "architect", mode: "work", input: { answer: "OAuth" } }],
      messages: [{ kind: "answer", from: "po", to: "architect", body: "OAuth" }],
    });
  });
  it("second question in same step → escalation path", () => {
    const t = transition(st({ stage: "planning", agentQuestionsThisStep: 1 }), finished(job, q("po")), p);
    expect(t).toEqual({ ...empty, jobs: [{ role: "coordinator", mode: "summarize_blocker",
      input: { blockedJob: job, reason: "Which auth?", fromRole: "architect", question: { to: "po", text: "Which auth?" } } }] });
  });
  it("question to owner → escalation path", () => {
    const t = transition(st({ stage: "planning" }), finished(job, q("owner")), p);
    expect(t).toEqual({ ...empty, jobs: [{ role: "coordinator", mode: "summarize_blocker",
      input: { blockedJob: job, reason: "Which auth?", fromRole: "architect", question: { to: "owner", text: "Which auth?" } } }] });
  });
});

describe("unparseable output", () => {
  const job: JobSpec = { role: "qa", mode: "final", input: {} };
  it("unparseable attempt 1 → same job again", () => {
    expect(transition(st({ stage: "final_review" }), { type: "job_unparseable", job: { ...job, id: "j" }, attempt: 1 }, p))
      .toEqual({ ...empty, jobs: [job] });
  });
  it("attempt 2 → treated as blocked", () => {
    expect(transition(st({ stage: "final_review" }), { type: "job_unparseable", job: { ...job, id: "j" }, attempt: 2 }, p))
      .toEqual({ ...empty, jobs: [{ role: "coordinator", mode: "summarize_blocker",
        input: { blockedJob: job, reason: "agent output could not be parsed after 2 attempts", fromRole: "qa" } }] });
  });
  it("coordinator itself unparseable twice → direct escalation decision (no coordinator loop)", () => {
    const blocked: JobSpec = { role: "architect", mode: "work", input: {} };
    const cj: JobSpec = { role: "coordinator", mode: "summarize_blocker", input: { blockedJob: blocked, reason: "r", fromRole: "architect" } };
    const t = transition(st({ stage: "planning" }), { type: "job_unparseable", job: { ...cj, id: "j" }, attempt: 2 }, p);
    expect(t.jobs).toEqual([]);
    expect(t.decision?.kind).toBe("escalation");
    expect(t.decision?.resumeJob).toEqual(blocked);
  });
});

describe("open decision", () => {
  it("events ignored while openDecision (except owner_answered) → error set, no jobs", () => {
    const s = st({ stage: "planning", openDecision: true, openDecisionKind: "escalation" });
    const events: EngineEvent[] = [
      { type: "owner_message", text: "hi" },
      finished({ role: "architect", mode: "work", input: {} }, res()),
      { type: "verification", passed: true, output: "" },
      { type: "job_unparseable", job: { role: "architect", mode: "work", input: {}, id: "j" }, attempt: 1 },
    ];
    for (const e of events) {
      const t = transition(s, e, p);
      expect(t.jobs).toEqual([]);
      expect(t.error).toMatch(/decision/);
      expect(t.stage).toBeUndefined();
    }
  });
});

describe("fix round 1", () => {
  const arch: JobSpec = { role: "architect", mode: "work", input: { a: 1 } };
  const q = (to: any) => res({ status: "question", question: { to, text: "Dark mode too?" } });

  it("R6: po question to owner in refining → chat message only", () => {
    const t = transition(st({ stage: "refining" }), finished({ role: "po", mode: "refine", input: {} }, q("owner")), p);
    expect(t).toEqual({ ...empty, messages: [{ kind: "question", from: "po", to: "owner", body: "Dark mode too?" }] });
  });
  it("R6: question to owner outside refining still escalates", () => {
    const t = transition(st({ stage: "planning" }), finished(arch, q("owner")), p);
    expect(t.jobs[0]).toMatchObject({ role: "coordinator", mode: "summarize_blocker" });
    expect(t.messages).toEqual([]);
  });

  it("owner_approved without an open decision → error", () => {
    const t = transition(st({ stage: "awaiting_approval" }), { type: "owner_approved" }, p);
    expect(t.jobs).toEqual([]); expect(t.stage).toBeUndefined(); expect(t.error).toMatch(/final_approval/);
  });
  it("owner_approved while an escalation is open → error", () => {
    const t = transition(st({ stage: "awaiting_approval", openDecision: true, openDecisionKind: "escalation" }),
      { type: "owner_approved" }, p);
    expect(t.jobs).toEqual([]); expect(t.stage).toBeUndefined(); expect(t.error).toMatch(/final_approval/);
  });
  it("owner_sent_back without a final_approval decision → error", () => {
    for (const s of [st({ stage: "awaiting_approval" }),
      st({ stage: "awaiting_approval", openDecision: true, openDecisionKind: "escalation" })]) {
      const t = transition(s, { type: "owner_sent_back", notes: "n" }, p);
      expect(t.jobs).toEqual([]); expect(t.error).toMatch(/final_approval/);
    }
  });
  it("owner_answered while the final_approval decision is open → error", () => {
    const t = transition(st({ stage: "awaiting_approval", openDecision: true, openDecisionKind: "final_approval" }),
      { type: "owner_answered", decisionId: "d", answer: "x", resumeJob: arch }, p);
    expect(t.jobs).toEqual([]); expect(t.error).toMatch(/escalation/);
  });
  it("late release_summary result outside the owner_approval stage → error", () => {
    const t = transition(st({ stage: "releasing" }),
      finished({ role: "coordinator", mode: "release_summary", input: {} }, res({ data: { summaryMarkdown: "x" } })), p);
    expect(t.decision).toBeUndefined(); expect(t.error).toMatch(/release_summary/);
  });

  it.each([
    [undefined, "no data.subtasks"],
    [{ subtasks: "nope" }, "not an array"],
    [{ subtasks: [] }, "no subtasks"],
  ])("architect output %j → re-issued with input.rejection, no advance", (data, reason) => {
    const t = transition(st({ stage: "planning" }), finished(arch, res({ data })), p);
    expect(t).toEqual({ ...empty, jobs: [{ role: "architect", mode: "work",
      input: { a: 1, rejection: expect.stringContaining(reason) } }] });
    expect(t.newSubtasks).toBeUndefined();
  });
  it("architect replan with bad output keeps replan mode", () => {
    const t = transition(st({ stage: "planning" }), finished({ role: "architect", mode: "replan", input: {} }, res()), p);
    expect(t.jobs).toEqual([{ role: "architect", mode: "replan", input: { rejection: expect.any(String) } }]);
  });

  it("qa asks once, then changes_requested → replan carries agentQuestionsThisStep 0", () => {
    const findings = [{ severity: "major" as const, message: "m" }];
    const t = transition(st({ stage: "final_review", agentQuestionsThisStep: 1 }),
      finished({ role: "qa", mode: "final", input: {} }, res({ status: "changes_requested", findings })), p);
    expect(t).toEqual({ ...empty, stage: "planning", agentQuestionsThisStep: 0,
      jobs: [{ role: "architect", mode: "replan", input: { findings } }] });
  });
  it("counter resets on failed verification, owner_sent_back and owner_approved", () => {
    const fa = { openDecision: true, openDecisionKind: "final_approval" as const, agentQuestionsThisStep: 1 };
    expect(transition(st({ stage: "final_review", agentQuestionsThisStep: 1 }),
      { type: "verification", passed: false, output: "x" }, p).agentQuestionsThisStep).toBe(0);
    expect(transition(st({ stage: "awaiting_approval", ...fa }), { type: "owner_sent_back", notes: "n" }, p)
      .agentQuestionsThisStep).toBe(0);
    expect(transition(st({ stage: "awaiting_approval", ...fa }), { type: "owner_approved" }, p)
      .agentQuestionsThisStep).toBe(0);
  });
});
