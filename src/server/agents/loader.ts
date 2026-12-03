import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ROLES, type Role, type ProjectSettings } from '../domain/types.js';
import { deniedGlobs } from '../projects/registry.js';

export interface AgentDef {
  role: Role;
  access: 'read_only' | 'write';
  tools: string[];
  body: string;
  /** sha256 of the whole file, first 12 hex chars */
  version: string;
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export function parseAgentFile(raw: string, label = 'agent file'): AgentDef {
  const m = FRONTMATTER.exec(raw);
  if (!m) throw new Error(`${label}: missing frontmatter`);
  const fm = parseYaml(m[1]!) as Record<string, unknown> | null;
  if (!fm || typeof fm !== 'object') throw new Error(`${label}: invalid frontmatter`);
  const role = fm.role;
  if (typeof role !== 'string' || !(ROLES as readonly string[]).includes(role)) {
    throw new Error(`${label}: unknown role ${String(role)}`);
  }
  const access = fm.access;
  if (access !== 'read_only' && access !== 'write') throw new Error(`${label}: access must be read_only or write`);
  const tools = fm.tools ?? [];
  if (!Array.isArray(tools) || tools.some((t) => typeof t !== 'string')) {
    throw new Error(`${label}: tools must be a list of strings`);
  }
  return {
    role: role as Role,
    access,
    tools: tools as string[],
    body: m[2]!.trim(),
    version: createHash('sha256').update(raw).digest('hex').slice(0, 12),
  };
}

export function loadAgents(dir = 'agents'): Map<Role, AgentDef> {
  const out = new Map<Role, AgentDef>();
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.md')).sort()) {
    const raw = readFileSync(join(dir, f), 'utf8');
    if (!FRONTMATTER.test(raw)) continue; // non-agent docs (e.g. README.md, CREDITS.md)
    const def = parseAgentFile(raw, f);
    if (out.has(def.role)) throw new Error(`duplicate agent role ${def.role} in ${f}`);
    out.set(def.role, def);
  }
  return out;
}

const PLACEHOLDERS: Record<string, keyof ProjectSettings['commands']> = {
  'Bash(project:test)': 'test',
  'Bash(project:lint)': 'lint',
  'Bash(project:setup)': 'setup',
};

const ALWAYS_DISALLOWED = [
  'Bash(git push:*)', 'Bash(git commit:*)', 'Bash(git reset:*)', 'Bash(git checkout:*)', 'Bash(gh:*)', 'WebFetch',
];

/**
 * Credential and agent-config files under HOME (I3), denied for Read/Edit/Write (Read rules also
 * cover Grep and Glob). `~/` rule syntax verified in ADR-001 spike 2 (`home` / `home-control` modes).
 */
export const HOME_DENIED = [
  '~/.ssh/**', '~/.aws/**', '~/.config/gh/**', '~/.gnupg/**', '~/.netrc', '~/.docker/config.json', '~/.kube/**',
  '~/.claude/**', '~/.codex/**', '~/.npmrc', '~/.git-credentials', '~/.config/git/credentials',
];

const WRITE_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit']);
const baseName = (t: string) => t.split('(')[0]!.trim().toLowerCase();

/** Atrium data-dir entries agents must never write (their own task worktree, also under the data dir, stays writable). */
export const DATA_DIR_PROTECTED = ['projects/**', 'attachments/**', 'prompts/**', 'claude-config/**', 'atrium.db*', 'atrium.lock*'];
/**
 * Data-dir entries agents must not even read (R6): the DB (every project, task and decision), the isolated
 * CLI config (OAuth credentials in config-dir mode) and project memory of EVERY project (the current
 * project's memory already reaches the agent through its prompt). Attachments stay readable by path.
 */
export const DATA_DIR_READ_DENIED = ['projects/**', 'claude-config/**', 'atrium.db*'];
/** Names Atrium gives worktree dirs (SAFE_ID, plus `.broken-<ms>` set-asides); others cannot be expressed safely as a rule. */
const RULE_SAFE_NAME = /^[A-Za-z0-9._-]+$/;

export interface ConfinementCtx {
  /** The run's own task worktree (writable). Absent: every worktree under the data dir is denied. */
  worktree?: string | null;
}

/**
 * Sibling worktrees, as data-dir-relative globs (`worktrees/<p>/<t>/**`, `worktrees/<other p>/**`).
 * Spike 2026-11-30 (ADR-002): Write/Edit outside the cwd are NOT blocked by the CLI on their own, so a dev
 * agent could write into another task's worktree. They are enumerated when the run starts; a worktree
 * created during the run is not covered (documented residual).
 */
export function siblingWorktreeGlobs(dataDir: string, worktree?: string | null): string[] {
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const root = real(join(dataDir, 'worktrees'));
  if (!worktree) return ['worktrees/**'];
  const rel = relative(root, real(worktree)).split(sep);
  if (rel.length !== 2 || rel[0] === '..' || isAbsolute(rel.join(sep))) return ['worktrees/**']; // own worktree lives elsewhere
  const [proj, task] = rel as [string, string];
  const out: string[] = [];
  const list = (d: string) => { try { return readdirSync(d); } catch { return []; } };
  for (const p of list(root)) if (p !== proj && RULE_SAFE_NAME.test(p)) out.push(`worktrees/${p}/**`);
  for (const t of list(join(root, proj))) if (t !== task && RULE_SAFE_NAME.test(t)) out.push(`worktrees/${proj}/${t}/**`);
  return out;
}

/**
 * Deny rules for the Atrium data dir: Write/Edit on its own state and on sibling worktrees, Read on the
 * DB, CLI config and project memory. Absolute paths use the `//` rule prefix (spike-verified 2026-11-30);
 * both the resolved and the real path are listed (macOS /tmp vs /private/tmp).
 */
export function dataDirDenies(dataDir: string, o: ConfinementCtx = {}): string[] {
  const roots = new Set<string>([dataDir]);
  try { roots.add(realpathSync(dataDir)); } catch { /* not created yet */ }
  const siblings = 'worktree' in o ? siblingWorktreeGlobs(dataDir, o.worktree) : [];
  const out: string[] = [];
  for (const r of roots) {
    const base = `/${r.replace(/\\/g, '/').replace(/\/+$/, '')}`;
    for (const p of [...DATA_DIR_PROTECTED, ...siblings]) out.push(`Edit(${base}/${p})`, `Write(${base}/${p})`);
    for (const p of DATA_DIR_READ_DENIED) out.push(`Read(${base}/${p})`);
  }
  return out;
}

/** Rules are passed comma-joined to the CLI (claudeCli.ts): a data dir path with a comma or whitespace would split them. */
export function assertRuleSafeDataDir(dataDir: string): void {
  if (/[\s,]/.test(dataDir)) {
    throw new Error(`ATRIUM_DATA_DIR must not contain spaces or commas (agent permission rules embed it): ${JSON.stringify(dataDir)}`);
  }
}

/**
 * The exact project command strings a role is allowed to run: its `Bash(project:test|lint|setup)`
 * placeholders resolved against the project's registered commands, in tool order, deduplicated.
 * Single source of truth for both the allowlist (resolveTools) and the prompt's command section.
 */
export function projectCommands(def: AgentDef, s: ProjectSettings): string[] {
  const out: string[] = [];
  for (const t of def.tools) {
    const key = PLACEHOLDERS[t];
    const cmd = key ? s.commands[key] : undefined;
    if (cmd && !out.includes(cmd)) out.push(cmd);
  }
  return out;
}

export function resolveTools(def: AgentDef, s: ProjectSettings, o: { dataDir?: string } & ConfinementCtx = {}): { allowed: string[]; disallowed: string[] } {
  const allowed: string[] = [];
  for (const t of def.tools) {
    if (def.access === 'read_only' && WRITE_TOOLS.has(baseName(t))) continue;
    const key = PLACEHOLDERS[t];
    if (key) {
      const cmd = s.commands[key];
      if (cmd) allowed.push(`Bash(${cmd}:*)`);
      continue;
    }
    if (t.startsWith('Bash(project:')) continue; // unknown placeholder: never pass through verbatim
    allowed.push(t);
  }
  const disallowed: string[] = [];
  for (const g of [...deniedGlobs(s), ...HOME_DENIED]) disallowed.push(`Read(${g})`, `Edit(${g})`, `Write(${g})`);
  if (o.dataDir) disallowed.push(...dataDirDenies(o.dataDir, 'worktree' in o ? { worktree: o.worktree ?? null } : {}));
  if (def.access === 'read_only') disallowed.push('Edit', 'Write', 'MultiEdit', 'NotebookEdit');
  disallowed.push(...ALWAYS_DISALLOWED);
  return { allowed: [...new Set(allowed)], disallowed };
}
