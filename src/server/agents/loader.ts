import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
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

/** Atrium data-dir entries agents must never write (task worktrees, also under the data dir, stay writable). */
export const DATA_DIR_PROTECTED = ['projects/**', 'attachments/**', 'prompts/**', 'claude-config/**', 'atrium.db*', 'atrium.lock*'];

/**
 * Write/Edit deny rules for the Atrium data dir (memory, attachments, prompts, DB, lock). Absolute paths
 * use the `//` rule prefix; both the resolved and the real path are listed (macOS /tmp vs /private/tmp).
 */
export function dataDirDenies(dataDir: string): string[] {
  const roots = new Set<string>([dataDir]);
  try { roots.add(realpathSync(dataDir)); } catch { /* not created yet */ }
  const out: string[] = [];
  for (const r of roots) {
    const base = `/${r.replace(/\\/g, '/').replace(/\/+$/, '')}`;
    for (const p of DATA_DIR_PROTECTED) out.push(`Edit(${base}/${p})`, `Write(${base}/${p})`);
  }
  return out;
}

export function resolveTools(def: AgentDef, s: ProjectSettings, o: { dataDir?: string } = {}): { allowed: string[]; disallowed: string[] } {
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
  if (o.dataDir) disallowed.push(...dataDirDenies(o.dataDir));
  if (def.access === 'read_only') disallowed.push('Edit', 'Write', 'MultiEdit', 'NotebookEdit');
  disallowed.push(...ALWAYS_DISALLOWED);
  return { allowed: [...new Set(allowed)], disallowed };
}
