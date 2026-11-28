import fs from "node:fs";
import path from "node:path";
import type { Repo } from "../db/repo";
import type { ProjectRow, ProjectSettings } from "../domain/types";
import { git } from "../git/git";

export class NotAGitRepoError extends Error {
  constructor(p: string) { super(`not a git repository: ${p}`); this.name = "NotAGitRepoError"; }
}
export class DuplicateProjectError extends Error {
  constructor(p: string) { super(`project already registered: ${p}`); this.name = "DuplicateProjectError"; }
}

export interface Project extends Omit<ProjectRow, "settings_json"> { settings: ProjectSettings }

/**
 * Denied for every project (Read/Edit/Write tool denies and the commit guard), on top of the
 * project's own `deniedPaths`. `.claude/**` and `.mcp.json` (I1): agents must not plant Claude Code
 * settings, hooks or MCP servers in the branch the owner will later open interactively.
 */
export const ALWAYS_DENIED = [
  ".env*", "**/.env*", ".claude/settings.local.json", ".claude/**", "**/.claude/**", ".mcp.json", "**/.mcp.json",
];

/**
 * The globs actually enforced: ALWAYS_DENIED plus the project's list. Applied at use time, so
 * projects registered before an ALWAYS_DENIED entry was added are covered too.
 */
export function deniedGlobs(s: Pick<ProjectSettings, "deniedPaths">): string[] {
  return [...new Set([...ALWAYS_DENIED, ...(s.deniedPaths ?? [])])];
}

/**
 * S4: split a `--deny` list on commas at brace depth 0 only, so `src/{a,b}/**,.secrets/**` is two
 * globs, not three. Entries are trimmed; empty entries dropped.
 */
export function splitDenyList(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "{") depth++;
    else if (ch === "}" && depth > 0) depth--;
    if (ch === "," && depth === 0) { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

export function toProject(row: ProjectRow): Project {
  const { settings_json, ...rest } = row;
  return { ...rest, settings: JSON.parse(settings_json) as ProjectSettings };
}

/** `git@github.com:me/x.git`, `https://github.com/me/x(.git)`, `ssh://git@github.com/me/x` -> `me/x`; otherwise null. */
export function parseGithubRepo(url: string): string | null {
  const m = url.trim().match(/^(?:git@github\.com:|(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/);
  return m?.[1] ?? null;
}

export async function registerProject(
  repo: Repo,
  input: { path: string; name?: string; settings: Partial<ProjectSettings> },
): Promise<Project> {
  if (!input.settings.commands?.test) throw new Error("a test command is required (settings.commands.test)");

  let real: string;
  try { real = fs.realpathSync(path.resolve(input.path)); } catch { throw new NotAGitRepoError(input.path); }
  const top = await git(real, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) throw new NotAGitRepoError(input.path);
  const root = fs.realpathSync(top.stdout.trim());

  if (repo.listProjects().some((p) => p.path === root)) throw new DuplicateProjectError(root);

  const remote = await git(root, ["remote", "get-url", "origin"]);
  const githubRepo = remote.code === 0 ? parseGithubRepo(remote.stdout) : null;

  let defaultBranch = input.settings.defaultBranch ?? "";
  if (!defaultBranch) {
    const head = await git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    defaultBranch = head.code === 0 ? head.stdout.trim().replace(/^origin\//, "") : "";
  }
  if (!defaultBranch) defaultBranch = "main";

  const settings: ProjectSettings = {
    commands: input.settings.commands,
    deniedPaths: [...new Set([...ALWAYS_DENIED, ...(input.settings.deniedPaths ?? [])])],
    defaultBranch,
  };
  const row = repo.insertProject({ name: input.name ?? path.basename(root), path: root, githubRepo, settings });
  return toProject(row);
}

export function listProjects(repo: Repo): Project[] {
  return repo.listProjects().map(toProject);
}
