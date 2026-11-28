/**
 * Subtask graph helpers (pure): DAG validation, next-ready selection, and the
 * per-subtask step list resolved from the pipeline.
 */
import type { SubtaskSpec } from "../domain/types";
import type { PipelineDef, Step } from "../pipelines/schema";
import type { SubtaskState } from "./machine";

export type SubtaskValidation = { ok: true } | { ok: false; reason: string };

/**
 * Reject empty lists, duplicate keys, unknown dependencies and dependency cycles.
 * `existingKeys` are subtasks already persisted on the task (a replan appends): new keys
 * must not collide with them, and new subtasks may depend on them.
 */
export function validateSubtasks(specs: SubtaskSpec[], existingKeys: string[] = []): SubtaskValidation {
  if (specs.length === 0) return { ok: false, reason: "no subtasks" };
  const existing = new Set(existingKeys);
  const byKey = new Map<string, SubtaskSpec>();
  for (const s of specs) {
    if (existing.has(s.key)) return { ok: false, reason: `duplicate key ${s.key} (already exists)` };
    if (byKey.has(s.key)) return { ok: false, reason: `duplicate key ${s.key}` };
    byKey.set(s.key, s);
  }
  for (const s of specs) {
    for (const d of s.dependsOn) {
      if (!byKey.has(d) && !existing.has(d)) return { ok: false, reason: `unknown dependency ${d} in subtask ${s.key}` };
    }
  }
  // DFS with an explicit path so the reason names the cycle.
  const state = new Map<string, "visiting" | "done">();
  const path: string[] = [];
  const visit = (key: string): string[] | null => {
    const st = state.get(key);
    if (st === "done") return null;
    if (st === "visiting") return [...path.slice(path.indexOf(key)), key];
    state.set(key, "visiting");
    path.push(key);
    for (const d of byKey.get(key)!.dependsOn) {
      if (!byKey.has(d)) continue; // an existing subtask: cannot be part of a new cycle
      const c = visit(d);
      if (c) return c;
    }
    path.pop();
    state.set(key, "done");
    return null;
  };
  for (const s of specs) {
    const c = visit(s.key);
    if (c) return { ok: false, reason: `dependency cycle: ${c.join(" -> ")}` };
  }
  return { ok: true };
}

/** First `pending` subtask (by array position) whose dependencies are all `done`. */
export function nextReadySubtask(subtasks: SubtaskState[]): SubtaskState | null {
  const done = new Set(subtasks.filter((s) => s.stage === "done").map((s) => s.key));
  return subtasks.find((s) => s.stage === "pending" && s.spec.dependsOn.every((d) => done.has(d))) ?? null;
}

/**
 * The pipeline's subtask steps that apply to `spec`, with `dev-{area}` resolved.
 * `SubtaskState.stepIndex` indexes into this list.
 */
export function applicableSteps(spec: SubtaskSpec, p: PipelineDef): Step[] {
  return p.subtask.steps
    .filter((s) => {
      if (!s.when) return true;
      const tag = s.when.split(":")[1] as "ui" | "security";
      return spec.tags.includes(tag);
    })
    .map((s) => (s.role === "dev-{area}" ? { ...s, role: `dev-${spec.area}` as const } : s));
}

/**
 * Placeholder id for a subtask that exists only in `Transition.newSubtasks` (not yet
 * persisted). The engine (Task 11) replaces it with the real id in `subtaskPatches[].id`
 * and `jobs[].subtaskId` after inserting the new subtasks.
 */
const NEW_REF_PREFIX = "new:";
export function newSubtaskRef(key: string): string {
  return NEW_REF_PREFIX + key;
}
/** The subtask key of a `newSubtaskRef`, or null when `id` is a real id. */
export function newSubtaskKeyOf(id: string): string | null {
  return id.startsWith(NEW_REF_PREFIX) ? id.slice(NEW_REF_PREFIX.length) : null;
}
