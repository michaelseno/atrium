import { describe, it, expect } from "vitest";
import { loadPipeline, parsePipeline } from "../../src/server/pipelines/schema";
import { transition, type TaskState, type EngineEvent, type SubtaskState } from "../../src/server/engine/machine";
import { newSubtaskRef } from "../../src/server/engine/subtasks";
import type { AgentResult, JobSpec, SubtaskSpec } from "../../src/server/domain/types";
import { COMMAND_DENIAL_NOTE } from "../../src/server/agents/prompt";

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
  it("owner_message in refining → job po/refine, worktree ensured first (I1: never the owner checkout)", () => {
    expect(transition(st(), { type: "owner_message", text: "make it blue" }, p)).toEqual({
      ...empty, jobs: [{ role: "po", mode: "refine", input: { ownerMessage: "make it blue" } }], ensureWorktree: true,
    });
  });
  it("po done → posts its summary as a po→owner reply and waits on the owner lock gate", () => {
    const t = transition(st(), finished({ role: "po", mode: "refine", input: {} }, res({ summary: "Got it. 1. Which users?" })), p);
    expect(t).toEqual({ ...empty, messages: [{ kind: "reply", from: "po", to: "owner", body: "Got it. 1. Which users?" }] });
    expect(t.stage).toBeUndefined();
    expect(t.jobs).toEqual([]);
  });
  it("po done with an empty/whitespace summary → no message", () => {
    for (const summary of ["", "  \n "]) {
      expect(transition(st(), finished({ role: "po", mode: "refine", input: {} }, res({ summary })), p)).toEqual(empty);
    }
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
    expect(t).toEqual({ ...empty, stage: "building", newSubtasks: [backend],
      subtaskPatches: [{ id: newSubtaskRef("api"), patch: { stage: "in_progress", stepIndex: 0 } }],
      jobs: [{ role: "dev-backend", mode: "work", subtaskId: newSubtaskRef("api"), input: {} }] });
  });
  it("uiux done → stage building, first ready subtask (from state.subtasks) starts", () => {
    const subtasks: SubtaskState[] = [
      { id: "s2", key: "screen", stage: "pending", stepIndex: 0, loopCount: 0, spec: ui },
      { id: "s1", key: "api", stage: "pending", stepIndex: 0, loopCount: 0, spec: backend },
    ];
    const t = transition(st({ stage: "planning", subtasks }), finished({ role: "uiux", mode: "work", input: {} }, res()), p);
    expect(t).toEqual({ ...empty, stage: "building",
      subtaskPatches: [{ id: "s1", patch: { stage: "in_progress", stepIndex: 0 } }],
      jobs: [{ role: "dev-backend", mode: "work", subtaskId: "s1", input: {} }] });
  });
  it("uiux done with no known subtasks → error", () => {
    const t = transition(st({ stage: "planning" }), finished({ role: "uiux", mode: "work", input: {} }, res()), p);
    expect(t.jobs).toEqual([]);
    expect(t.error).toMatch(/no subtasks/);
  });
  it("step completion resets agentQuestionsThisStep", () => {
    const t = transition(st({ stage: "planning", agentQuestionsThisStep: 1 }),
      finished(arch, res({ data: { subtasks: [backend] } })), p);
    expect(t).toEqual({ ...empty, stage: "building", newSubtasks: [backend], agentQuestionsThisStep: 0,
      subtaskPatches: [{ id: newSubtaskRef("api"), patch: { stage: "in_progress", stepIndex: 0 } }],
      jobs: [{ role: "dev-backend", mode: "work", subtaskId: newSubtaskRef("api"), input: {} }] });
  });
});


describe("final_review", () => {
  const fr = st({ stage: "final_review" });
  it("qa done → job quality-reviewer", () => {
    expect(transition(fr, finished({ role: "qa", mode: "final", input: {} }, res()), p)).toEqual({
      ...empty, jobs: [{ role: "quality-reviewer", mode: "work", input: {} }],
    });
  });
  it("quality-reviewer done → job release-manager (M4: PR text is written before the approval gate)", () => {
    expect(transition(fr, finished({ role: "quality-reviewer", mode: "work", input: {} }, res()), p)).toEqual({
      ...empty, jobs: [{ role: "release-manager", mode: "work", input: {} }],
    });
  });
  it("release-manager done in final_review → verify", () => {
    expect(transition(fr, finished({ role: "release-manager", mode: "work", input: {} }, res({ data: { prTitle: "t", prBody: "b" } })), p))
      .toEqual({ ...empty, verify: {} });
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
  it("owner_approved → stage releasing + openPr directly, no agent job (M4)", () => {
    expect(transition(st({ stage: "awaiting_approval", openDecision: true, openDecisionKind: "final_approval" }), { type: "owner_approved" }, p)).toEqual({
      ...empty, stage: "releasing", openPr: true,
    });
  });
  it("a release-manager result in releasing is not a step there (stale) → error", () => {
    const t = transition(st({ stage: "releasing" }),
      finished({ role: "release-manager", mode: "work", input: {} }, res({ data: { prTitle: "t", prBody: "b" } })), p);
    expect(t.error).toMatch(/not a step of stage releasing/);
    expect(t.openPr).toBeUndefined();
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
    const s1: SubtaskState = { id: "s1", key: "api", stage: "in_progress", stepIndex: 0, loopCount: 0, spec: backend };
    const t = transition(st({ stage: "building", subtasks: [s1] }), finished(sj, res({ status: "blocked", summary: "stuck" })), p);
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

describe("architect subtask graph validation", () => {
  const arch: JobSpec = { role: "architect", mode: "work", input: { a: 1 } };
  const cyc = [{ ...backend, dependsOn: ["screen"] }, ui];
  it("invalid architect output → architect/work with input.rejection naming the problem", () => {
    const t = transition(st({ stage: "planning" }), finished(arch, res({ data: { subtasks: cyc } })), p);
    expect(t).toEqual({ ...empty, jobs: [{ role: "architect", mode: "work",
      input: { a: 1, rejection: "dependency cycle: api -> screen -> api" } }] });
  });
  it("unknown dependency → rejection reason", () => {
    const t = transition(st({ stage: "planning" }),
      finished(arch, res({ data: { subtasks: [{ ...backend, dependsOn: ["X"] }] } })), p);
    expect(t.jobs[0]?.input.rejection).toBe("unknown dependency X in subtask api");
  });
  it("second invalid output → escalation (coordinator/summarize_blocker)", () => {
    const again: JobSpec = { role: "architect", mode: "work", input: { a: 1, rejection: "duplicate key api" } };
    const t = transition(st({ stage: "planning" }), finished(again, res({ data: { subtasks: cyc } })), p);
    const blockedJob = { role: "architect", mode: "work", input: { a: 1, rejection: "dependency cycle: api -> screen -> api" } };
    expect(t).toEqual({ ...empty, jobs: [{ role: "coordinator", mode: "summarize_blocker",
      input: { blockedJob, reason: "architect output rejected twice: dependency cycle: api -> screen -> api", fromRole: "architect" } }] });
  });
  it("second invalid output with a bad shape also escalates", () => {
    const again: JobSpec = { role: "architect", mode: "replan", input: { rejection: "no subtasks" } };
    const t = transition(st({ stage: "planning" }), finished(again, res()), p);
    expect(t.jobs).toHaveLength(1);
    expect(t.jobs[0]).toMatchObject({ role: "coordinator", mode: "summarize_blocker" });
  });
});

describe("building: per-subtask review loop", () => {
  const sec: SubtaskSpec = { key: "auth", title: "Auth", description: "d", acceptance: ["a"],
    area: "backend", tags: ["security"], dependsOn: [] };
  const sub = (over: Partial<SubtaskState> & { spec: SubtaskSpec }): SubtaskState =>
    ({ id: "s1", key: over.spec.key, stage: "in_progress", stepIndex: 0, loopCount: 0, ...over });
  const bs = (subtasks: SubtaskState[], over: Partial<TaskState> = {}) => st({ stage: "building", subtasks, ...over });
  const dev = (id = "s1", input: Record<string, unknown> = {}): JobSpec =>
    ({ role: "dev-backend", mode: "work", subtaskId: id, input });
  const findings = [{ severity: "major" as const, message: "token not checked" }];
  const pending2: SubtaskState = { id: "s2", key: "screen", stage: "pending", stepIndex: 0, loopCount: 0, spec: ui };

  it("dev done → commit + next step job", () => {
    const t = transition(bs([sub({ spec: sec })]), finished(dev(), res()), p);
    expect(t).toEqual({ ...empty, commit: { subtaskId: "s1", message: "auth: Auth" },
      subtaskPatches: [{ id: "s1", patch: { stepIndex: 1 } }],
      jobs: [{ role: "security-reviewer", mode: "work", subtaskId: "s1", input: {} }] });
  });
  it("dev done on a rework loop → commit message notes the loop", () => {
    const t = transition(bs([sub({ spec: backend, loopCount: 2 })]), finished(dev(), res()), p);
    expect(t).toEqual({ ...empty, commit: { subtaskId: "s1", message: "api: API (rework 2)" },
      subtaskPatches: [{ id: "s1", patch: { stepIndex: 1 } }],
      jobs: [{ role: "qa", mode: "work", subtaskId: "s1", input: {} }] });
  });
  it("step completion resets agentQuestionsThisStep", () => {
    const t = transition(bs([sub({ spec: sec })], { agentQuestionsThisStep: 1 }), finished(dev(), res()), p);
    expect(t.agentQuestionsThisStep).toBe(0);
  });
  it("frontend+ui subtask: dev-frontend done → design-reviewer", () => {
    const t = transition(bs([sub({ spec: { ...ui, dependsOn: [] } })]),
      finished({ role: "dev-frontend", mode: "work", subtaskId: "s1", input: {} }, res()), p);
    expect(t.jobs).toEqual([{ role: "design-reviewer", mode: "work", subtaskId: "s1", input: {} }]);
  });
  it("reviewer done → next step (qa)", () => {
    const t = transition(bs([sub({ spec: sec, stepIndex: 1 })]),
      finished({ role: "security-reviewer", mode: "work", subtaskId: "s1", input: {} }, res()), p);
    expect(t).toEqual({ ...empty, subtaskPatches: [{ id: "s1", patch: { stepIndex: 2 } }],
      jobs: [{ role: "qa", mode: "work", subtaskId: "s1", input: {} }] });
  });
  it("reviewer changes_requested → job dev with findings, loopCount+1", () => {
    const t = transition(bs([sub({ spec: sec, stepIndex: 1 })], { agentQuestionsThisStep: 1 }),
      finished({ role: "security-reviewer", mode: "work", subtaskId: "s1", input: {} },
        res({ status: "changes_requested", findings })), p);
    expect(t).toEqual({ ...empty, agentQuestionsThisStep: 0,
      subtaskPatches: [{ id: "s1", patch: { stepIndex: 0, loopCount: 1 } }],
      jobs: [dev("s1", { findings, from: "security-reviewer" })] });
  });
  it("S1: after rework the raising reviewer gets previousFindings", () => {
    const t = transition(bs([sub({ spec: sec, loopCount: 1 })]),
      finished(dev("s1", { findings, from: "security-reviewer" }), res()), p);
    expect(t.jobs).toEqual([{ role: "security-reviewer", mode: "work", subtaskId: "s1", input: { previousFindings: findings } }]);
  });
  it("S1: steps between dev and the raising reviewer carry the findings along (recheck)", () => {
    const both: SubtaskSpec = { ...sec, key: "both", area: "frontend", tags: ["ui", "security"] };
    const devF = (input: Record<string, unknown>): JobSpec => ({ role: "dev-frontend", mode: "work", subtaskId: "s1", input });
    const t1 = transition(bs([sub({ spec: both, loopCount: 1 })]), finished(devF({ findings, from: "security-reviewer" }), res()), p);
    const recheck = { from: "security-reviewer", findings };
    expect(t1.jobs).toEqual([{ role: "design-reviewer", mode: "work", subtaskId: "s1", input: { recheck } }]);
    const t2 = transition(bs([sub({ spec: both, stepIndex: 1, loopCount: 1 })]),
      finished({ role: "design-reviewer", mode: "work", subtaskId: "s1", input: { recheck } }, res()), p);
    expect(t2.jobs).toEqual([{ role: "security-reviewer", mode: "work", subtaskId: "s1", input: { previousFindings: findings } }]);
  });
  it("S1: a verification-failure rework carries no findings to the next step", () => {
    const t = transition(bs([sub({ spec: backend, loopCount: 1 })]),
      finished(dev("s1", { verificationOutput: "2 failed", from: "qa" }), res()), p);
    expect(t.jobs).toEqual([{ role: "qa", mode: "work", subtaskId: "s1", input: {} }]);
  });
  it("loopCount reaches 3 → subtask escalated + coordinator/summarize_blocker", () => {
    const t = transition(bs([sub({ spec: sec, stepIndex: 1, loopCount: 2 })]),
      finished({ role: "security-reviewer", mode: "work", subtaskId: "s1", input: {} },
        res({ status: "changes_requested", summary: "still broken", findings })), p);
    expect(t).toEqual({ ...empty,
      subtaskPatches: [{ id: "s1", patch: { stage: "escalated", loopCount: 3 } }],
      jobs: [{ role: "coordinator", mode: "summarize_blocker", subtaskId: "s1", input: {
        blockedJob: dev("s1", { findings, from: "security-reviewer" }),
        reason: "review loop cap (3) reached for subtask auth: still broken",
        fromRole: "security-reviewer", loopCount: 3,
      } }] });
  });
  it("changes_requested from the dev step itself → escalation", () => {
    const t = transition(bs([sub({ spec: backend })]), finished(dev(), res({ status: "changes_requested", summary: "?" })), p);
    expect(t.jobs[0]).toMatchObject({ role: "coordinator", mode: "summarize_blocker", subtaskId: "s1" });
    expect(t.subtaskPatches).toEqual([]);
  });
  it("qa done → verify", () => {
    const t = transition(bs([sub({ spec: backend, stepIndex: 1 })]),
      finished({ role: "qa", mode: "work", subtaskId: "s1", input: {} }, res()), p);
    expect(t).toEqual({ ...empty, verify: { subtaskId: "s1" } });
  });
  it("verification failed → dev job with output, loopCount+1", () => {
    const t = transition(bs([sub({ spec: backend, stepIndex: 1 })]),
      { type: "verification", subtaskId: "s1", passed: false, output: "2 failed" }, p);
    expect(t).toEqual({ ...empty, subtaskPatches: [{ id: "s1", patch: { stepIndex: 0, loopCount: 1 } }],
      jobs: [dev("s1", { verificationOutput: "2 failed", from: "qa" })] });
  });
  it("verification failed at the loop cap → escalated", () => {
    const t = transition(bs([sub({ spec: backend, stepIndex: 1, loopCount: 2 })]),
      { type: "verification", subtaskId: "s1", passed: false, output: "2 failed" }, p);
    expect(t).toEqual({ ...empty,
      subtaskPatches: [{ id: "s1", patch: { stage: "escalated", loopCount: 3 } }],
      jobs: [{ role: "coordinator", mode: "summarize_blocker", subtaskId: "s1", input: {
        blockedJob: dev("s1", { verificationOutput: "2 failed", from: "qa" }),
        reason: "review loop cap (3) reached for subtask api: verification failed",
        fromRole: "qa", loopCount: 3,
      } }] });
  });
  it("verification passed → subtask done, next ready subtask's first job", () => {
    const t = transition(bs([sub({ spec: backend, stepIndex: 1 }), pending2]),
      { type: "verification", subtaskId: "s1", passed: true, output: "ok" }, p);
    expect(t).toEqual({ ...empty,
      subtaskPatches: [{ id: "s1", patch: { stage: "done" } }, { id: "s2", patch: { stage: "in_progress", stepIndex: 0 } }],
      jobs: [{ role: "dev-frontend", mode: "work", subtaskId: "s2", input: {} }] });
  });
  it("all done → stage final_review + job qa/final", () => {
    const done0: SubtaskState = { id: "s0", key: "zero", stage: "done", stepIndex: 1, loopCount: 0, spec: { ...backend, key: "zero" } };
    const t = transition(bs([done0, sub({ spec: backend, stepIndex: 1 })]),
      { type: "verification", subtaskId: "s1", passed: true, output: "ok" }, p);
    expect(t).toEqual({ ...empty, stage: "final_review",
      subtaskPatches: [{ id: "s1", patch: { stage: "done" } }],
      jobs: [{ role: "qa", mode: "final", input: {} }] });
  });
  it("passed but the remaining subtask depends on an escalated one → waits", () => {
    const esc: SubtaskState = { id: "s0", key: "api", stage: "escalated", stepIndex: 0, loopCount: 3, spec: backend };
    const other = sub({ id: "s3", spec: { ...backend, key: "other" }, stepIndex: 1 });
    const t = transition(bs([esc, other, pending2]), { type: "verification", subtaskId: "s3", passed: true, output: "ok" }, p);
    expect(t).toEqual({ ...empty, subtaskPatches: [{ id: "s3", patch: { stage: "done" } }] });
  });

  describe("stale events → error", () => {
    const cases: [string, TaskState, EngineEvent][] = [
      ["no subtaskId", bs([sub({ spec: backend })]), finished({ role: "dev-backend", mode: "work", input: {} }, res())],
      ["unknown subtask", bs([sub({ spec: backend })]), finished(dev("nope"), res())],
      ["subtask done", bs([sub({ spec: backend, stage: "done" })]), finished(dev(), res())],
      ["subtask pending", bs([sub({ spec: backend, stage: "pending" })]), finished(dev(), res())],
      ["wrong step", bs([sub({ spec: backend, stepIndex: 1 })]), finished(dev(), res())],
      ["wrong mode", bs([sub({ spec: backend })]), finished({ ...dev(), mode: "final" }, res())],
      ["stale question", bs([sub({ spec: backend, stepIndex: 1 })]),
        finished(dev(), res({ status: "question", question: { to: "architect", text: "?" } }))],
      ["stale blocked", bs([sub({ spec: backend, stage: "done" })]), finished(dev(), res({ status: "blocked" }))],
      ["stale unparseable", bs([sub({ spec: backend, stage: "done" })]),
        { type: "job_unparseable", job: { ...dev(), id: "j" }, attempt: 1 }],
      ["verification no subtaskId", bs([sub({ spec: backend, stepIndex: 1 })]), { type: "verification", passed: true, output: "" }],
      ["verification at non-verify step", bs([sub({ spec: backend })]),
        { type: "verification", subtaskId: "s1", passed: true, output: "" }],
      ["verification for done subtask", bs([sub({ spec: backend, stepIndex: 1, stage: "done" })]),
        { type: "verification", subtaskId: "s1", passed: true, output: "" }],
    ];
    it.each(cases)("%s", (_name, s, e) => {
      const t = transition(s, e, p);
      expect(t.jobs).toEqual([]);
      expect(t.subtaskPatches).toEqual([]);
      expect(t.stage).toBeUndefined();
      expect(t.error).toBeTruthy();
    });
  });

  it("agent question inside building → answer job; askingJob keeps subtaskId", () => {
    const t = transition(bs([sub({ spec: backend })]),
      finished(dev(), res({ status: "question", question: { to: "architect", text: "Which table?" } })), p);
    expect(t).toEqual({ ...empty, agentQuestionsThisStep: 1,
      jobs: [{ role: "architect", mode: "answer", subtaskId: "s1",
        input: { question: "Which table?", fromRole: "dev-backend", askingJob: dev() } }],
      messages: [{ kind: "question", from: "dev-backend", to: "architect", body: "Which table?" }] });
  });
  it("answer done → re-issues the subtask job", () => {
    const t = transition(bs([sub({ spec: backend })], { agentQuestionsThisStep: 1 }),
      finished({ role: "architect", mode: "answer", subtaskId: "s1",
        input: { question: "q", fromRole: "dev-backend", askingJob: dev() } }, res({ summary: "users" })), p);
    expect(t.jobs).toEqual([dev("s1", { answer: "users" })]);
  });
  it("owner_answered on a loop-capped subtask → back in_progress, loop count reset, dev resumes", () => {
    const resumeJob = dev("s1", { findings });
    const t = transition(bs([sub({ spec: sec, stage: "escalated", stepIndex: 1, loopCount: 3 })],
      { openDecision: true, openDecisionKind: "escalation" }),
      { type: "owner_answered", decisionId: "d", answer: "skip the token check", resumeJob }, p);
    expect(t).toEqual({ ...empty,
      subtaskPatches: [{ id: "s1", patch: { stage: "in_progress", stepIndex: 0, loopCount: 0 } }],
      jobs: [dev("s1", { findings, ownerAnswer: "skip the token check" })] });
  });
  it("owner_answered for an in-progress subtask → plain resume", () => {
    const t = transition(bs([sub({ spec: backend })], { openDecision: true, openDecisionKind: "escalation" }),
      { type: "owner_answered", decisionId: "d", answer: "a", resumeJob: dev() }, p);
    expect(t).toEqual({ ...empty, jobs: [dev("s1", { ownerAnswer: "a" })] });
  });
});

describe("R9: replan appends subtasks", () => {
  const replanJob: JobSpec = { role: "architect", mode: "replan", input: { notes: "n" } };
  const doneApi: SubtaskState = { id: "s1", key: "api", stage: "done", stepIndex: 1, loopCount: 0, spec: backend };
  const extra: SubtaskSpec = { key: "extra", title: "Extra", description: "d", acceptance: ["a"],
    area: "backend", tags: [], dependsOn: ["api"] };

  it("replan with a colliding key → rejected", () => {
    const t = transition(st({ stage: "planning", subtasks: [doneApi] }),
      finished(replanJob, res({ data: { subtasks: [backend] } })), p);
    expect(t).toEqual({ ...empty, jobs: [{ role: "architect", mode: "replan",
      input: { notes: "n", rejection: "duplicate key api (already exists)" } }] });
  });
  it("second colliding replan → escalation", () => {
    const again: JobSpec = { ...replanJob, input: { notes: "n", rejection: "x" } };
    const t = transition(st({ stage: "planning", subtasks: [doneApi] }),
      finished(again, res({ data: { subtasks: [backend] } })), p);
    expect(t.jobs).toEqual([{ role: "coordinator", mode: "summarize_blocker", input: {
      blockedJob: { role: "architect", mode: "replan", input: { notes: "n", rejection: "duplicate key api (already exists)" } },
      reason: "architect output rejected twice: duplicate key api (already exists)", fromRole: "architect" } }]);
  });
  it("replan whose new subtask depends on an existing done subtask starts it immediately", () => {
    const t = transition(st({ stage: "planning", subtasks: [doneApi] }),
      finished(replanJob, res({ data: { subtasks: [extra] } })), p);
    expect(t).toEqual({ ...empty, stage: "building", newSubtasks: [extra],
      subtaskPatches: [{ id: newSubtaskRef("extra"), patch: { stage: "in_progress", stepIndex: 0 } }],
      jobs: [{ role: "dev-backend", mode: "work", subtaskId: newSubtaskRef("extra"), input: {} }] });
  });
  it("replan with an existing not-done subtask runs it in order (existing first)", () => {
    const pendingOld: SubtaskState = { id: "s2", key: "old", stage: "pending", stepIndex: 0, loopCount: 0,
      spec: { ...backend, key: "old", title: "Old" } };
    const t = transition(st({ stage: "planning", subtasks: [doneApi, pendingOld] }),
      finished(replanJob, res({ data: { subtasks: [extra] } })), p);
    expect(t).toEqual({ ...empty, stage: "building", newSubtasks: [extra],
      subtaskPatches: [{ id: "s2", patch: { stage: "in_progress", stepIndex: 0 } }],
      jobs: [{ role: "dev-backend", mode: "work", subtaskId: "s2", input: {} }] });
    // After the old one passes verification, the new one starts; final_review only after both.
    const building = st({ stage: "building", subtasks: [doneApi,
      { ...pendingOld, stage: "in_progress", stepIndex: 1 },
      { id: "s3", key: "extra", stage: "pending", stepIndex: 0, loopCount: 0, spec: extra }] });
    expect(transition(building, { type: "verification", subtaskId: "s2", passed: true, output: "ok" }, p)).toEqual({
      ...empty,
      subtaskPatches: [{ id: "s2", patch: { stage: "done" } }, { id: "s3", patch: { stage: "in_progress", stepIndex: 0 } }],
      jobs: [{ role: "dev-backend", mode: "work", subtaskId: "s3", input: {} }] });
  });
  it("uiux → building re-validates the persisted graph and escalates if invalid", () => {
    const a: SubtaskState = { id: "s1", key: "api", stage: "pending", stepIndex: 0, loopCount: 0,
      spec: { ...backend, dependsOn: ["screen"] } };
    const b: SubtaskState = { id: "s2", key: "screen", stage: "pending", stepIndex: 0, loopCount: 0, spec: ui };
    const t = transition(st({ stage: "planning", subtasks: [a, b] }),
      finished({ role: "uiux", mode: "work", input: {} }, res()), p);
    expect(t).toEqual({ ...empty, jobs: [{ role: "coordinator", mode: "summarize_blocker", input: {
      blockedJob: { role: "architect", mode: "replan", input: { rejection: "dependency cycle: api -> screen -> api" } },
      reason: "persisted subtask graph is invalid: dependency cycle: api -> screen -> api", fromRole: "architect" } }] });
  });
});

describe("command denials (blocked by the allowlist → auto-retry, never a fake permission card)", () => {
  const sub = (over: Partial<SubtaskState> = {}): SubtaskState =>
    ({ id: "s1", key: "api", stage: "in_progress", stepIndex: 0, loopCount: 0, spec: backend, ...over });
  const bs = (s: SubtaskState) => st({ stage: "building", subtasks: [s] });
  const findings = [{ severity: "major" as const, message: "fix x" }];
  const dev = (input: Record<string, unknown> = {}): JobSpec => ({ role: "dev-backend", mode: "work", subtaskId: "s1", input });
  const denials = { denied: ["python -m pytest tests/unit -q", "pytest tests/unit -q"], allowed: ["uv run --frozen pytest -q", "uv run --frozen ruff check ."] };
  const blocked = (job: JobSpec, d = denials): EngineEvent =>
    ({ type: "job_finished", job: { ...job, id: "j" }, result: res({ status: "blocked", summary: "pytest not permitted" }), commandDenials: d });
  const remediation = { commandDenials: { ...denials, note: COMMAND_DENIAL_NOTE } };

  it("replay of the real loop: retry, retry, then exactly one configuration-problem decision", () => {
    // 1st denial: same step re-queued with remediation input, counts toward the loop budget, no coordinator job.
    const t1 = transition(bs(sub()), blocked(dev({ findings, from: "qa" })), p);
    expect(t1.decision).toBeUndefined();
    expect(t1.jobs).toEqual([dev({ findings, from: "qa", ...remediation })]);
    expect(t1.subtaskPatches).toEqual([{ id: "s1", patch: { loopCount: 1 } }]);
    expect(t1.commandDenied).toMatchObject({ escalated: false, loopCount: 1, maxLoops: 3, subtaskId: "s1", role: "dev-backend", ...denials });

    // 2nd denial (the retry job carries the remediation input): retried again, remediation replaced, not nested.
    const t2 = transition(bs(sub({ loopCount: 1 })), blocked(t1.jobs[0]!), p);
    expect(t2.decision).toBeUndefined();
    expect(t2.jobs).toEqual([dev({ findings, from: "qa", ...remediation })]);
    expect(t2.subtaskPatches).toEqual([{ id: "s1", patch: { loopCount: 2 } }]);

    // 3rd denial: budget exhausted → one engine decision, no coordinator job, subtask escalated.
    const t3 = transition(bs(sub({ loopCount: 2 })), blocked(t2.jobs[0]!), p);
    expect(t3.jobs).toEqual([]);
    expect(t3.subtaskPatches).toEqual([{ id: "s1", patch: { stage: "escalated", loopCount: 3 } }]);
    expect(t3.commandDenied).toMatchObject({ escalated: true, loopCount: 3 });
    const d = t3.decision!;
    expect(d.kind).toBe("escalation");
    expect(d.subtaskId).toBe("s1");
    expect(d.resumeJob).toEqual(dev({ findings, from: "qa" })); // stale remediation dropped
    const card = d.card as { title: string; context: string; options: { label: string; tradeoffs: string }[] };
    expect(card.context).toMatch(/configuration problem/);
    for (const c of [...denials.denied, ...denials.allowed]) expect(card.context).toContain(c);
    expect(JSON.stringify(card)).toContain("npm run atrium -- project");
    for (const o of card.options) expect(o.label).not.toMatch(/\b(allow|grant|permit)\b/i);

    // The owner's answer is handled the normal way: resume the step with a fresh budget.
    const t4 = transition(st({ stage: "building", subtasks: [sub({ stage: "escalated", loopCount: 3 })], openDecision: true, openDecisionKind: "escalation" }),
      { type: "owner_answered", decisionId: "d1", answer: "fixed the commands", resumeJob: d.resumeJob }, p);
    expect(t4.jobs).toEqual([dev({ findings, from: "qa", ownerAnswer: "fixed the commands" })]);
    expect(t4.subtaskPatches).toEqual([{ id: "s1", patch: { stage: "in_progress", stepIndex: 0, loopCount: 0 } }]);
  });

  it("denial retries share the budget with review rework", () => {
    const t = transition(bs(sub({ loopCount: 2 })), blocked(dev()), p);
    expect(t.decision).toBeDefined();
    expect(t.jobs).toEqual([]);
  });

  it("qa (verify step) blocked by denials is retried at its own step", () => {
    const qa: JobSpec = { role: "qa", mode: "work", subtaskId: "s1", input: {} };
    const t = transition(bs(sub({ stepIndex: 1 })), blocked(qa), p);
    expect(t.jobs).toEqual([{ ...qa, input: remediation }]);
    expect(t.subtaskPatches).toEqual([{ id: "s1", patch: { loopCount: 1 } }]);
  });

  it("unparseable output with denials → denial retry instead of the plain reissue", () => {
    const t = transition(bs(sub()), { type: "job_unparseable", job: { ...dev(), id: "j" }, attempt: 2, commandDenials: denials }, p);
    expect(t.jobs).toEqual([dev(remediation)]);
    expect(t.commandDenied?.escalated).toBe(false);
  });

  it("blocked WITHOUT denials → coordinator/summarize_blocker as before", () => {
    for (const d of [undefined, { denied: [], allowed: ["x"] }]) {
      const ev: EngineEvent = { type: "job_finished", job: { ...dev(), id: "j" }, result: res({ status: "blocked", summary: "stuck" }),
        ...(d ? { commandDenials: d } : {}) };
      const t = transition(bs(sub()), ev, p);
      expect(t).toEqual({ ...empty, jobs: [{ role: "coordinator", mode: "summarize_blocker", subtaskId: "s1",
        input: { blockedJob: dev(), reason: "stuck", fromRole: "dev-backend" } }] });
    }
  });

  it("task-level step (final_review qa): retry ×3 counted in the job input, then one config decision, answer resumes fresh", () => {
    const qa: JobSpec = { role: "qa", mode: "final", input: { findings } };
    const fr = st({ stage: "final_review" });
    let job = qa;
    for (const n of [1, 2, 3]) {
      const t = transition(fr, blocked(job), p);
      expect(t.decision).toBeUndefined();
      expect(t.jobs).toEqual([{ ...qa, input: { findings, commandDenials: { ...denials, note: COMMAND_DENIAL_NOTE, retries: n } } }]);
      expect(t.commandDenied).toMatchObject({ escalated: false, loopCount: n, maxLoops: 3, role: "qa" });
      expect(t.commandDenied?.subtaskId).toBeUndefined();
      job = t.jobs[0]!;
    }
    const t4 = transition(fr, blocked(job), p);
    expect(t4.jobs).toEqual([]);
    expect(t4.commandDenied).toMatchObject({ escalated: true, loopCount: 4 });
    expect(t4.decision?.kind).toBe("escalation");
    expect(t4.decision?.resumeJob).toEqual(qa);
    expect((t4.decision?.card as { context: string }).context).toMatch(/configuration problem.*final_review/);
    const t5 = transition({ ...fr, openDecision: true, openDecisionKind: "escalation" },
      { type: "owner_answered", decisionId: "d", answer: "fixed", resumeJob: t4.decision!.resumeJob }, p);
    expect(t5.jobs).toEqual([{ ...qa, input: { findings, ownerAnswer: "fixed" } }]);
    // Fresh budget: the resumed job's next denial is retry 1 again.
    expect(transition(fr, blocked(t5.jobs[0]!), p).commandDenied?.loopCount).toBe(1);
  });

  it("a malformed persisted retry counter restarts at 1", () => {
    const qa: JobSpec = { role: "qa", mode: "final", input: { commandDenials: { retries: "9" } } };
    expect(transition(st({ stage: "final_review" }), blocked(qa), p).commandDenied?.loopCount).toBe(1);
  });

  it("an unparseable denial re-run (no new denials) stays on the denial path and budget", () => {
    const qa: JobSpec = { role: "qa", mode: "final", input: { commandDenials: { ...denials, note: COMMAND_DENIAL_NOTE, retries: 1 } } };
    const t = transition(st({ stage: "final_review" }), { type: "job_unparseable", job: { ...qa, id: "j" }, attempt: 2 }, p);
    expect(t.jobs).toEqual([{ ...qa, input: { commandDenials: { ...denials, note: COMMAND_DENIAL_NOTE, retries: 2 } } }]);
    const ts = transition(bs(sub({ loopCount: 1 })), { type: "job_unparseable", job: { ...dev(remediation), id: "j" }, attempt: 2 }, p);
    expect(ts.jobs).toEqual([dev(remediation)]);
    expect(ts.subtaskPatches).toEqual([{ id: "s1", patch: { loopCount: 2 } }]);
  });

  it("coordinator / answer jobs with denials keep their normal handling", () => {
    const ans: JobSpec = { role: "architect", mode: "answer", input: { askingJob: dev() } };
    const t = transition(st({ stage: "planning" }), blocked(ans), p);
    expect(t.commandDenied).toBeUndefined();
    expect(t.jobs[0]).toMatchObject({ role: "coordinator", mode: "summarize_blocker" });
  });

  it("a stale blocked-with-denials event is still rejected", () => {
    const t = transition(bs(sub({ stage: "done" })), blocked(dev()), p);
    expect(t.error).toMatch(/stale/);
    expect(t.jobs).toEqual([]);
  });
});
