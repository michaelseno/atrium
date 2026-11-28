import { describe, it, expect } from 'vitest';
import { parseResult } from '../../src/server/agents/result.js';

const block = (o: unknown) => '```atrium-result\n' + JSON.stringify(o) + '\n```';
const base = { status: 'done', summary: 's', artifacts: [], findings: [], confidence: 'high' };

describe('parseResult', () => {
  it('parses last result block', () => {
    const text = `${block({ ...base, summary: 'first' })}\nmore\n${block({ ...base, summary: 'second' })}`;
    const r = parseResult(text, 'qa');
    expect('error' in r).toBe(false);
    expect((r as any).summary).toBe('second');
  });
  it('missing block -> error', () => {
    expect('error' in parseResult('no block here', 'qa')).toBe(true);
  });
  it('invalid JSON -> error', () => {
    expect('error' in parseResult('```atrium-result\n{nope\n```', 'qa')).toBe(true);
  });
  it('bad status -> error', () => {
    expect('error' in parseResult(block({ ...base, status: 'weird' }), 'qa')).toBe(true);
  });
  it('architect without subtasks -> error', () => {
    expect('error' in parseResult(block(base), 'architect')).toBe(true);
    expect('error' in parseResult(block({ ...base, data: {} }), 'architect')).toBe(true);
  });
  it('architect with subtasks ok', () => {
    const st = { key: 'a', title: 't', description: 'd', acceptance: ['x'], area: 'backend', tags: [], dependsOn: [] };
    expect('error' in parseResult(block({ ...base, data: { subtasks: [st] } }), 'architect')).toBe(false);
  });
  it('po requires specMarkdown and readyToLock', () => {
    expect('error' in parseResult(block({ ...base, data: { specMarkdown: 'x' } }), 'po')).toBe(true);
    expect('error' in parseResult(block({ ...base, data: { specMarkdown: 'x', readyToLock: true } }), 'po')).toBe(false);
  });
  it('coordinator accepts card or summaryMarkdown', () => {
    const card = { title: 't', context: 'c', options: [{ label: 'l', tradeoffs: 't' }], recommendation: 'r' };
    expect('error' in parseResult(block({ ...base, data: { card } }), 'coordinator')).toBe(false);
    expect('error' in parseResult(block({ ...base, data: { summaryMarkdown: 'm' } }), 'coordinator')).toBe(false);
    expect('error' in parseResult(block({ ...base, data: {} }), 'coordinator')).toBe(true);
  });
  it('release-manager requires prTitle and prBody', () => {
    expect('error' in parseResult(block({ ...base, data: { prTitle: 't' } }), 'release-manager')).toBe(true);
    expect('error' in parseResult(block({ ...base, data: { prTitle: 't', prBody: 'b' } }), 'release-manager')).toBe(false);
  });
  it('inline ``` inside the summary string is fine', () => {
    const r = parseResult(block({ ...base, summary: 'use ```code``` here' }), 'qa');
    expect((r as any).summary).toBe('use ```code``` here');
  });
  it('a normal code block after the result block does not break parsing', () => {
    const text = `${block({ ...base, summary: 'real' })}\n\n\`\`\`js\nconsole.log(1)\n\`\`\`\n`;
    expect((parseResult(text, 'qa') as any).summary).toBe('real');
  });
  it('quoted earlier atrium-result block: last valid one wins', () => {
    const quoted = '> quoting:\n' + block({ ...base, summary: 'quoted' }).replace(/^/gm, '> ');
    const text = `${quoted}\n\n${block({ ...base, summary: 'final' })}`;
    expect((parseResult(text, 'qa') as any).summary).toBe('final');
  });
  it('question status requires question', () => {
    expect('error' in parseResult(block({ ...base, status: 'question' }), 'qa')).toBe(true);
    const q = { to: 'owner', text: 'why?' };
    expect('error' in parseResult(block({ ...base, status: 'question', question: q }), 'qa')).toBe(false);
  });
});
