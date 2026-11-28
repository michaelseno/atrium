import { execFile } from "node:child_process";
import { buildChildEnv } from "../runners/env";

export interface GitResult { stdout: string; stderr: string; code: number }

export interface GitOptions {
  /**
   * "confined" (default): the env allow-list only (runners/env.ts) — local operations never see
   * tokens or cloud credentials. "inherit": the full parent env, for network operations (fetch,
   * push) that need the owner's credential helpers / ssh agent.
   */
  env?: "confined" | "inherit";
}

/**
 * Hooks are always disabled (ruling R10): task worktrees hold agent-written files, and a repo hook
 * or a tracked core.hooksPath (e.g. `.husky/`) would otherwise run agent-controlled code with the
 * engine's environment. The project's own checks run through the verification commands instead.
 */
export const NO_HOOKS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"] as const; // S9: fsmonitor runs a configured command too

/** Run git with an args array (never a shell). Resolves with the exit code; rejects only if git cannot be spawned. */
export function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  const env = opts.env === "inherit" ? { ...process.env } : buildChildEnv([]);
  env.GIT_TERMINAL_PROMPT = "0";
  return new Promise((resolve, reject) => {
    execFile("git", [...NO_HOOKS, ...args], { cwd, maxBuffer: 64 * 1024 * 1024, env },
      (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, stderr, code: 0 });
        const e = err as NodeJS.ErrnoException & { code?: number | string };
        if (typeof e.code === "number") return resolve({ stdout, stderr, code: e.code });
        reject(err);
      });
  });
}
