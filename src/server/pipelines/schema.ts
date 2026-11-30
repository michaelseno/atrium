import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ROLES, type Role } from "../domain/types";

/** Directory holding the bundled pipeline definitions (`<repo>/pipelines`). */
export const PIPELINES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../pipelines");

const TASK_STAGES = ["refining", "planning", "building", "final_review", "awaiting_approval", "releasing", "pr_opened"] as const;
const JOB_MODES = ["refine", "work", "answer", "final", "replan", "summarize_blocker", "release_summary", "memory_update"] as const;
/** Task milestones that append a project memory entry (design 2026-11-29 §10.1). */
export const MEMORY_TRIGGERS = ["locked", "approved", "pr_opened", "cancelled"] as const;

/** A concrete role. */
const roleSchema = z.string().refine((r) => (ROLES as readonly string[]).includes(r), {
  message: "unknown role",
}) as unknown as z.ZodType<Role>;
/** A concrete role, or the per-subtask placeholder `dev-{area}` (resolved from SubtaskSpec.area). */
const stepRoleSchema = z.string().refine((r) => r === "dev-{area}" || (ROLES as readonly string[]).includes(r), {
  message: "unknown role (expected a known role or dev-{area})",
}) as unknown as z.ZodType<Role | "dev-{area}">;

const whenSchema = z.string().regex(/^(anySubtaskTag|tag):(ui|security)$/, "invalid when condition");

const stepSchema = z.object({
  role: stepRoleSchema,
  mode: z.enum(JOB_MODES).optional(),
  when: whenSchema.optional(),
  commit: z.boolean().optional(),
  verify: z.boolean().optional(),
}).strict();

const taskStageSchema = z.object({
  stage: z.enum(TASK_STAGES),
  role: roleSchema.optional(),
  mode: z.enum(JOB_MODES).optional(),
  steps: z.array(stepSchema).min(1).optional(),
  gate: z.enum(["owner_lock", "owner_approval"]).optional(),
  produces: z.literal("subtasks").optional(),
  subtasks: z.literal(true).optional(),
  verify: z.boolean().optional(),
  summaryRole: roleSchema.optional(),
  sendBackTo: z.enum(TASK_STAGES).optional(),
  openPr: z.boolean().optional(),
  next: z.enum(TASK_STAGES).optional(),
}).strict();

export const pipelineSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().positive(),
  task: z.array(taskStageSchema).min(1),
  subtask: z.object({
    steps: z.array(stepSchema).min(1),
    maxLoops: z.number().int().positive(),
  }).strict(),
  escalation: z.object({
    role: roleSchema,
    maxAgentQuestionsPerStep: z.number().int().nonnegative(),
  }).strict(),
  /** Optional: which role writes project memory entries, and at which milestones. */
  memory: z.object({
    role: roleSchema,
    on: z.array(z.enum(MEMORY_TRIGGERS)).refine((a) => new Set(a).size === a.length, { message: "duplicate trigger" }),
  }).strict().optional(),
}).strict().superRefine((p, ctx) => {
  const seen = new Set<string>();
  p.task.forEach((s, i) => {
    if (seen.has(s.stage)) ctx.addIssue({ code: "custom", path: ["task", i, "stage"], message: `duplicate stage ${s.stage}` });
    seen.add(s.stage);
    if (s.steps && s.role) ctx.addIssue({ code: "custom", path: ["task", i], message: "stage has both role and steps" });
  });
  p.task.forEach((s, i) => {
    for (const k of ["next", "sendBackTo"] as const) {
      const target = s[k];
      if (target && target !== "pr_opened" && !seen.has(target)) {
        ctx.addIssue({ code: "custom", path: ["task", i, k], message: `${k} references undefined stage ${target}` });
      }
    }
    s.steps?.forEach((st, j) => {
      if (st.role === "dev-{area}") {
        ctx.addIssue({ code: "custom", path: ["task", i, "steps", j, "role"], message: "role dev-{area} is only valid in subtask steps" });
      }
    });
  });
});

export type PipelineDef = z.infer<typeof pipelineSchema>;
export type TaskStageDef = PipelineDef["task"][number];
export type Step = z.infer<typeof stepSchema>;

/** Validate an already-parsed pipeline object. Throws a ZodError on invalid input. */
export function parsePipeline(raw: unknown): PipelineDef {
  return pipelineSchema.parse(raw);
}

/** Load and validate `<dir>/<id>.json`. */
export function loadPipeline(id: string, dir: string = PIPELINES_DIR): PipelineDef {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error(`invalid pipeline id: ${id}`);
  const raw: unknown = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), "utf8"));
  const def = parsePipeline(raw);
  if (def.id !== id) throw new Error(`pipeline file ${id}.json declares id ${def.id}`);
  return def;
}
