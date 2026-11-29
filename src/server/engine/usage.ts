/**
 * Usage guardrails and agent activity (owner requirement, 2026-11-28). Pure reads over `runs`
 * and `jobs`; the clock is passed in so tests are deterministic.
 */
import type { Repo } from "../db/repo";
import { ROLES, type JobRow, type Role } from "../domain/types";
import { loadSettings } from "../config";

export type GuardrailResult =
  | { ok: true }
  | { ok: false; reason: "budget:task" | "budget:window" | "budget:week"; until: Date };

const HOUR = 3600_000;
const WEEK = 7 * 24 * HOUR;

/**
 * Checked before every job starts. Rolling windows counted from `runs.started_at`. When a cap is
 * reached, `until` is when enough of the counted runs have left the window for one more to fit.
 * Owner decision (2026-11-29, memory design §16 Q1): `memory_update` runs are exempt from the per-task
 * cap (neither checked against it nor counted in it) but count toward the window and week caps.
 */
export function checkGuardrails(repo: Repo, job: JobRow, now: Date): GuardrailResult {
  const g = loadSettings(repo).guardrails;
  const windowMs = g.windowHours * HOUR;
  const week = repo.listRunStartsSince(new Date(now.getTime() - WEEK).toISOString());
  const windowStart = new Date(now.getTime() - windowMs).toISOString();
  const inWindow = week.filter((r) => r.started_at >= windowStart);
  const inTask = inWindow.filter((r) => r.task_id !== null && r.task_id === job.task_id && r.mode !== "memory_update");

  const capped = (runs: { started_at: string }[], max: number, spanMs: number) => {
    if (runs.length < max) return null;
    // runs are oldest first; the (count - max + 1)-th oldest must leave before one more fits.
    const k = runs[runs.length - max]!;
    return new Date(new Date(k.started_at).getTime() + spanMs);
  };
  let until = capped(week, g.maxRunsPerWeek, WEEK);
  if (until) return { ok: false, reason: "budget:week", until };
  until = capped(inWindow, g.maxRunsPerWindow, windowMs);
  if (until) return { ok: false, reason: "budget:window", until };
  until = job.mode === "memory_update" ? null : capped(inTask, g.maxRunsPerTaskPerWindow, windowMs);
  if (until) return { ok: false, reason: "budget:task", until };
  return { ok: true };
}

export type ActivityState = "working" | "queued" | "waiting" | "idle";
/** Why a job is in `waiting_runner`: a usage guardrail or a runner rate limit. */
export type WaitReason = "budget:task" | "budget:window" | "budget:week" | "limit";
const WAIT_REASONS: readonly string[] = ["budget:task", "budget:window", "budget:week", "limit"];
export interface AgentActivity {
  /** `reason` / `notBefore` (ISO) only on `waiting` entries: why and until when the work waits. */
  roles: { role: Role; state: ActivityState; taskId?: string; since?: string; reason?: WaitReason; notBefore?: string }[];
  counts: { working: number; queued: number; waiting: number; idle: number };
  guardrails: { runsThisWindow: number; maxRunsPerWindow: number; runsThisWeek: number; maxRunsPerWeek: number };
}

/** One entry per role. A role with several jobs reports the most active one (working > queued > waiting). */
export function agentActivity(repo: Repo, now: Date = new Date()): AgentActivity {
  const g = loadSettings(repo).guardrails;
  const jobs = [
    ...repo.listJobs({ status: "running" }), ...repo.listJobs({ status: "queued" }), ...repo.listJobs({ status: "waiting_runner" }),
  ];
  const rank: Record<string, number> = { running: 0, queued: 1, waiting_runner: 2 };
  const stateOf: Record<string, ActivityState> = { running: "working", queued: "queued", waiting_runner: "waiting" };
  const roles = ROLES.map((role) => {
    const mine = jobs.filter((j) => j.role === role)
      .sort((a, b) => rank[a.status]! - rank[b.status]! || a.id.localeCompare(b.id));
    const j = mine[0];
    if (!j) return { role, state: "idle" as const };
    const since = j.status === "running" ? (repo.listRuns(j.id).at(-1)?.started_at ?? j.created_at) : j.created_at;
    const e: AgentActivity["roles"][number] = { role, state: stateOf[j.status]!, since };
    if (j.task_id) e.taskId = j.task_id;
    if (j.status === "waiting_runner") {
      if (j.wait_reason && WAIT_REASONS.includes(j.wait_reason)) e.reason = j.wait_reason as WaitReason;
      if (j.not_before) e.notBefore = j.not_before;
    }
    return e;
  });
  const counts = { working: 0, queued: 0, waiting: 0, idle: 0 };
  for (const r of roles) counts[r.state]++;
  const week = repo.listRunStartsSince(new Date(now.getTime() - WEEK).toISOString());
  const windowStart = new Date(now.getTime() - g.windowHours * HOUR).toISOString();
  return {
    roles, counts,
    guardrails: {
      runsThisWindow: week.filter((r) => r.started_at >= windowStart).length, maxRunsPerWindow: g.maxRunsPerWindow,
      runsThisWeek: week.length, maxRunsPerWeek: g.maxRunsPerWeek,
    },
  };
}
