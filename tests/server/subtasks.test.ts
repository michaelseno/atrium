import { describe, it, expect } from "vitest";
import { loadPipeline } from "../../src/server/pipelines/schema";
import {
  applicableSteps, newSubtaskRef, newSubtaskKeyOf, nextReadySubtask, validateSubtasks,
} from "../../src/server/engine/subtasks";
import type { SubtaskState } from "../../src/server/engine/machine";
import type { SubtaskSpec } from "../../src/server/domain/types";

const p = loadPipeline("sdlc");

function sp(key: string, over: Partial<SubtaskSpec> = {}): SubtaskSpec {
  return { key, title: key, description: "d", acceptance: ["a"], area: "backend", tags: [], dependsOn: [], ...over };
}
function ss(key: string, stage: SubtaskState["stage"], dependsOn: string[] = []): SubtaskState {
  return { id: `id-${key}`, key, stage, stepIndex: 0, loopCount: 0, spec: sp(key, { dependsOn }) };
}

describe("validateSubtasks", () => {
  it("accepts a valid DAG", () => {
    expect(validateSubtasks([sp("a"), sp("b", { dependsOn: ["a"] }), sp("c", { dependsOn: ["a", "b"] })]))
      .toEqual({ ok: true });
  });
  it("rejects invalid subtask graphs", () => {
    const cycle = validateSubtasks([sp("a", { dependsOn: ["c"] }), sp("b", { dependsOn: ["a"] }), sp("c", { dependsOn: ["b"] })]);
    expect(cycle.ok).toBe(false);
    expect(!cycle.ok && cycle.reason).toContain("cycle");

    const self = validateSubtasks([sp("a", { dependsOn: ["a"] })]);
    expect(!self.ok && self.reason).toContain("cycle");

    const unknown = validateSubtasks([sp("a"), sp("b", { dependsOn: ["X"] })]);
    expect(unknown).toEqual({ ok: false, reason: "unknown dependency X in subtask b" });

    const dup = validateSubtasks([sp("a"), sp("a")]);
    expect(dup).toEqual({ ok: false, reason: "duplicate key a" });

    expect(validateSubtasks([])).toEqual({ ok: false, reason: "no subtasks" });
  });
  it("existing keys: collisions rejected, dependencies on them accepted", () => {
    expect(validateSubtasks([sp("a")], ["a"])).toEqual({ ok: false, reason: "duplicate key a (already exists)" });
    expect(validateSubtasks([sp("b", { dependsOn: ["a"] })], ["a"])).toEqual({ ok: true });
    expect(validateSubtasks([sp("b", { dependsOn: ["z"] })], ["a"]))
      .toEqual({ ok: false, reason: "unknown dependency z in subtask b" });
  });
  it("names the cycle path", () => {
    const r = validateSubtasks([sp("a", { dependsOn: ["b"] }), sp("b", { dependsOn: ["a"] })]);
    expect(r).toEqual({ ok: false, reason: "dependency cycle: a -> b -> a" });
  });
});

describe("nextReadySubtask", () => {
  it("nextReadySubtask waits on unfinished deps", () => {
    expect(nextReadySubtask([ss("a", "in_progress"), ss("b", "pending", ["a"])])).toBeNull();
    expect(nextReadySubtask([ss("a", "escalated"), ss("b", "pending", ["a"])])).toBeNull();
    expect(nextReadySubtask([ss("a", "done"), ss("b", "pending", ["a"])])?.key).toBe("b");
  });
  it("orders by array position", () => {
    expect(nextReadySubtask([ss("b", "pending", ["a"]), ss("a", "pending"), ss("c", "pending")])?.key).toBe("a");
  });
  it("returns null when everything is done", () => {
    expect(nextReadySubtask([ss("a", "done")])).toBeNull();
  });
});

describe("applicableSteps", () => {
  it("backend+security → [dev-backend, security-reviewer, qa]", () => {
    expect(applicableSteps(sp("a", { tags: ["security"] }), p).map((s) => s.role))
      .toEqual(["dev-backend", "security-reviewer", "qa"]);
  });
  it("frontend+ui → [dev-frontend, design-reviewer, qa]", () => {
    expect(applicableSteps(sp("a", { area: "frontend", tags: ["ui"] }), p).map((s) => s.role))
      .toEqual(["dev-frontend", "design-reviewer", "qa"]);
  });
  it("keeps commit/verify flags", () => {
    expect(applicableSteps(sp("a"), p)).toEqual([
      { role: "dev-backend", commit: true },
      { role: "qa", verify: true },
    ]);
  });
});

describe("newSubtaskRef", () => {
  it("round-trips a key", () => {
    expect(newSubtaskKeyOf(newSubtaskRef("api"))).toBe("api");
    expect(newSubtaskKeyOf("01HXYZ")).toBeNull();
  });
});
