/**
 * Engine settings (read from the `settings` table on every use, so an owner change takes
 * effect on the next tick) and data-directory paths.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Repo } from "./db/repo";
import type { Role } from "./domain/types";

export interface Guardrails {
  windowHours: number;
  maxRunsPerWindow: number;
  maxRunsPerTaskPerWindow: number;
  maxRunsPerWeek: number;
  runTimeoutMin: number;
}

/** Plan Global Constraints (owner, 2026-11-28; per-task cap raised to 20 by amendment). Used for any key missing from the settings row. */
export const DEFAULT_GUARDRAILS: Guardrails = {
  windowHours: 5, maxRunsPerWindow: 25, maxRunsPerTaskPerWindow: 20, maxRunsPerWeek: 150, runTimeoutMin: 30,
};

export interface EngineSettings {
  concurrency: number;
  guardrails: Guardrails;
  modelFor(role: Role): string;
  runnerFor(role: Role): string;
}

export function loadSettings(repo: Repo): EngineSettings {
  const c = Number(repo.getSetting<number>("concurrency") ?? 1);
  const concurrency = Number.isInteger(c) && c >= 1 ? c : 1;
  const g = { ...DEFAULT_GUARDRAILS, ...(repo.getSetting<Partial<Guardrails>>("guardrails") ?? {}) };
  const models = repo.getSetting<Partial<Record<Role, string>>>("modelForRole") ?? {};
  const runners = repo.getSetting<Partial<Record<Role, string>>>("runnerForRole") ?? {};
  return {
    concurrency,
    guardrails: g,
    modelFor: (role) => models[role] ?? (role === "architect" ? "opus" : "sonnet"),
    runnerFor: (role) => runners[role] ?? "claude-cli",
  };
}

/** sha256 (12 hex) of the role -> runner / model policy, recorded on every run. */
export function policyVersion(repo: Repo): string {
  const policy = { runnerForRole: repo.getSetting("runnerForRole") ?? null, modelForRole: repo.getSetting("modelForRole") ?? null };
  return createHash("sha256").update(JSON.stringify(policy)).digest("hex").slice(0, 12);
}

/** Repo root (holds `agents/` and `pipelines/`). */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export interface Paths {
  dataDir: string;
  dbFile: string;
  worktrees: string;
  attachments: string;
  /** Per-project state outside every repo: `<projects>/<projectId>/memory.md` (+ history/). */
  projects: string;
  promptDir: string;
  claudeConfigDir: string;
  agentsDir: string;
}

export function resolvePaths(dataDir: string = process.env.ATRIUM_DATA_DIR ?? "./data"): Paths {
  const d = path.resolve(dataDir);
  return {
    dataDir: d,
    dbFile: path.join(d, "atrium.db"),
    worktrees: path.join(d, "worktrees"),
    attachments: path.join(d, "attachments"),
    projects: path.join(d, "projects"),
    promptDir: path.join(d, "prompts"),
    claudeConfigDir: path.join(d, "claude-config"),
    agentsDir: path.join(REPO_ROOT, "agents"),
  };
}
