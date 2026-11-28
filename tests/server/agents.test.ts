import { describe, it, expect } from 'vitest';
import { mkdtempSync, cpSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAgents, resolveTools } from '../../src/server/agents/loader.js';
import { buildPrompt } from '../../src/server/agents/prompt.js';
import type { ProjectSettings, MessageRow, TaskRow } from '../../src/server/domain/types.js';

const FIX = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/agents');
const rcp: ProjectSettings = {
  commands: { setup: 'uv sync', test: 'uv run pytest -q', lint: 'uv run ruff check .' },
  deniedPaths: ['.local-configs/**', '.env*'],
  defaultBranch: 'main',
};

describe('loadAgents', () => {
  it('loads defs with 12-char sha version', () => {
    const m = loadAgents(FIX);
    const a = m.get('architect')!;
    expect(a.access).toBe('read_only');
    expect(a.body).toContain('You are the architect');
    expect(a.version).toMatch(/^[0-9a-f]{12}$/);
    expect(m.get('dev-backend')!.tools).toContain('Bash(project:test)');
  });
  it('prompt version changes when file changes', () => {
    const d = mkdtempSync(join(tmpdir(), 'ag-'));
    cpSync(FIX, d, { recursive: true });
    const v1 = loadAgents(d).get('architect')!.version;
    writeFileSync(join(d, 'architect.md'), readFileSync(join(d, 'architect.md'), 'utf8') + '\nExtra.\n');
    expect(loadAgents(d).get('architect')!.version).not.toBe(v1);
  });
});

describe('resolveTools', () => {
  it('expands placeholders and denies paths + git push', () => {
    const def = loadAgents(FIX).get('dev-backend')!;
    const { allowed, disallowed } = resolveTools(def, rcp);
    expect(allowed).toContain('Bash(uv run pytest -q:*)');
    expect(allowed).toContain('Bash(uv run ruff check .:*)');
    expect(allowed).toContain('Bash(uv sync:*)');
    expect(disallowed).toContain('Read(.local-configs/**)');
    expect(disallowed).toContain('Edit(.env*)');
    expect(disallowed).toContain('Write(.env*)');
    expect(disallowed).toContain('Bash(git push:*)');
    expect(disallowed).toContain('WebFetch');
  });
  it('read_only role drops Edit/Write', () => {
    const def = loadAgents(FIX).get('architect')!;
    const { allowed } = resolveTools(def, rcp);
    expect(allowed).not.toContain('Edit');
    expect(allowed).not.toContain('Write');
    expect(allowed).toContain('Read');
  });
  it('read_only drops MultiEdit/NotebookEdit/variants and disallows them', () => {
    const def = loadAgents(FIX).get('architect')!;
    const { allowed, disallowed } = resolveTools(def, rcp);
    expect(allowed).toEqual(['Read', 'Grep', 'Bash(uv run pytest -q:*)']);
    for (const t of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) expect(disallowed).toContain(t);
  });
  it('always denies Claude Code config paths even when the project list predates them (I1)', () => {
    const def = loadAgents(FIX).get('dev-backend')!;
    const { disallowed } = resolveTools(def, { ...rcp, deniedPaths: [] });
    for (const g of ['.claude/**', '**/.claude/**', '.mcp.json', '**/.mcp.json', '.env*']) {
      expect(disallowed).toContain(`Edit(${g})`);
      expect(disallowed).toContain(`Write(${g})`);
    }
  });
  it('denies credential and agent-config files under HOME for every role (I3)', () => {
    const home = ['~/.ssh/**', '~/.aws/**', '~/.config/gh/**', '~/.gnupg/**', '~/.netrc', '~/.docker/config.json',
      '~/.kube/**', '~/.claude/**', '~/.codex/**', '~/.npmrc', '~/.git-credentials', '~/.config/git/credentials'];
    for (const role of ['architect', 'dev-backend'] as const) {
      const { disallowed } = resolveTools(loadAgents(FIX).get(role)!, rcp);
      for (const g of home) for (const t of ['Read', 'Edit', 'Write']) expect(disallowed).toContain(`${t}(${g})`);
    }
  });
  it('omits placeholders for unset commands', () => {
    const def = loadAgents(FIX).get('dev-backend')!;
    const { allowed } = resolveTools(def, { ...rcp, commands: { test: 't' } });
    expect(allowed.some((t) => t.includes('project:'))).toBe(false);
    expect(allowed).toContain('Bash(t:*)');
  });
});

describe('buildPrompt', () => {
  it('includes contract and findings', () => {
    const def = loadAgents(FIX).get('dev-backend')!;
    const msg: MessageRow = {
      id: 'm1', task_id: 't1', subtask_id: 's1', kind: 'finding', from_role: 'qa', to_role: 'dev-backend',
      body: 'Missing null check in handler', created_at: 'x',
    };
    const task = { id: 't1', title: 'Add login', idea: 'users log in' } as TaskRow;
    const { system, user } = buildPrompt(def, {
      job: { role: 'dev-backend', mode: 'work', input: {} },
      task, snapshotSummary: 'SNAP-SUMMARY', messages: [msg], projectInstructionsNote: 'NOTE-X',
    });
    expect(system).toContain('You are the backend developer');
    expect(system).toContain('RESULT CONTRACT');
    expect(system).toContain('atrium-result');
    expect(system).toContain('changes_requested');
    expect(user).toContain('Add login');
    expect(user).toContain('Missing null check in handler');
    expect(user).toContain('SNAP-SUMMARY');
    expect(user).toContain('NOTE-X');
  });
});
