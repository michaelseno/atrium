/**
 * Environment allow-list for every child process that runs agent or project code (owner amendment,
 * 2026-11-28): ClaudeCliRunner and the project commands in git/worktree.ts. Anything not listed —
 * cloud credentials, GH_TOKEN, ANTHROPIC_API_KEY, … — never reaches the child.
 */
export const BASE_ENV = ["PATH", "HOME", "LANG", "TMPDIR", "USER", "SHELL"] as const;

/** Never passed, even when declared: they would bypass the subscription login or the run isolation. */
const NEVER = new Set(["ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR"]);
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function buildChildEnv(projectEnv: string[] = [], parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [...BASE_ENV, ...projectEnv]) {
    if (!NAME_RE.test(name) || NEVER.has(name)) continue;
    const v = parent[name];
    if (v !== undefined) env[name] = v;
  }
  return env;
}
