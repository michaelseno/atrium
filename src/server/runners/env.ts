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

/** Owner gh auth / config, passed only to the engine's own `gh` calls (never to agents or project commands). */
export const GH_AUTH_ENV = ["GH_TOKEN", "GITHUB_TOKEN", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"] as const;
/** Fixed for every engine `gh` call: never prompt, no update check, no colour, no pager. */
export const GH_FIXED_ENV = { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", GH_PAGER: "cat" } as const;

/**
 * Environment for the server-side `gh` calls (GitHub context, snapshot, release): BASE_ENV plus the
 * owner's gh auth/config variables when set, plus GH_FIXED_ENV. `GH_HOST`, `GH_REPO`, `GH_ENTERPRISE_TOKEN`
 * and everything else are left out (the target host is pinned in the argv).
 */
export function buildGhEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [...BASE_ENV, ...GH_AUTH_ENV]) {
    const v = parent[name];
    if (v !== undefined) env[name] = v;
  }
  return { ...env, ...GH_FIXED_ENV };
}
