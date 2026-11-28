import { execFile } from "node:child_process";

export interface GitResult { stdout: string; stderr: string; code: number }

/** Run git with an args array (never a shell). Resolves with the exit code; rejects only if git cannot be spawned. */
export function git(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, stderr, code: 0 });
        const e = err as NodeJS.ErrnoException & { code?: number | string };
        if (typeof e.code === "number") return resolve({ stdout, stderr, code: e.code });
        reject(err);
      });
  });
}
