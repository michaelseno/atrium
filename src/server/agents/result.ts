import { z } from 'zod';
import { ROLES, type AgentResult, type JobMode, type Role } from '../domain/types.js';

const role = z.enum(ROLES as unknown as [Role, ...Role[]]);

const finding = z.object({
  severity: z.enum(['blocker', 'major', 'minor']),
  message: z.string(),
  file: z.string().optional(),
});

export const agentResultSchema = z.object({
  status: z.enum(['done', 'changes_requested', 'question', 'blocked']),
  summary: z.string(),
  artifacts: z.array(z.string()).default([]),
  findings: z.array(finding).default([]),
  question: z.object({
    to: z.union([role, z.literal('owner')]),
    text: z.string(),
    options: z.array(z.string()).optional(),
  }).optional(),
  confidence: z.enum(['low', 'medium', 'high']),
  data: z.unknown().optional(),
}).superRefine((v, ctx) => {
  if (v.status === 'question' && !v.question) {
    ctx.addIssue({ code: 'custom', path: ['question'], message: 'required when status is question' });
  }
});

const subtaskSpec = z.object({
  key: z.string().min(1),
  title: z.string(),
  description: z.string(),
  acceptance: z.array(z.string()),
  area: z.enum(['backend', 'frontend']),
  tags: z.array(z.enum(['ui', 'security'])).default([]),
  dependsOn: z.array(z.string()).default([]),
});

const decisionCard = z.object({
  title: z.string(),
  context: z.string(),
  options: z.array(z.object({ label: z.string(), tradeoffs: z.string() })).min(1),
  recommendation: z.string(),
});

const doc = z.string().min(1);

/** Over-long values are truncated, not rejected (a memory entry is better short than missing). */
const capped = (max: number) => z.string().transform((v) => (v.length > max ? `${v.slice(0, max - 1)}…` : v));
const cappedList = (n: number, max: number) => z.array(z.string()).default([]).transform((a) => a.slice(0, n).map((v) => (v.length > max ? `${v.slice(0, max - 1)}…` : v)));
/** coordinator / memory_update: the structured entry the engine renders into project memory. */
export const memoryEntrySchema = z.object({
  status: capped(200),
  decisions: cappedList(5, 200),
  openThreads: cappedList(5, 200),
  resumeAt: capped(300),
});

/**
 * Role payload schema for a given mode, or null when the role/mode carries no required payload.
 * `mode` is optional for callers that do not know it; mode-specific requirements
 * (architect designMarkdown in work/replan, qa reportMarkdown in final) apply only when it is given.
 */
function dataSchemaFor(role: Role, mode?: JobMode): z.ZodType | null {
  switch (role) {
    case 'architect': {
      const design = mode === 'work' || mode === 'replan' ? doc : doc.optional();
      return z.object({ subtasks: z.array(subtaskSpec).min(1), designMarkdown: design });
    }
    case 'po':
      return z.object({ specMarkdown: z.string(), readyToLock: z.boolean() });
    case 'uiux':
      return z.object({ uiSpecMarkdown: doc });
    case 'qa':
      return mode === 'final' ? z.object({ reportMarkdown: doc }) : null;
    case 'coordinator':
      if (mode === 'memory_update') return z.object({ memoryEntry: memoryEntrySchema });
      return z.union([z.object({ card: decisionCard }), z.object({ summaryMarkdown: z.string() })]);
    case 'release-manager':
      return z.object({ prTitle: z.string(), prBody: z.string() });
    default:
      return null;
  }
}

const BLOCK = /(?:^|\n)```atrium-result[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/g;

export function parseResult(text: string, forRole: Role, mode?: JobMode): AgentResult | { error: string } {
  const matches = [...text.matchAll(BLOCK)];
  const last = matches[matches.length - 1];
  if (!last) return { error: 'no atrium-result block found' };
  let json: unknown;
  try {
    json = JSON.parse(last[1]!);
  } catch (e) {
    return { error: `atrium-result is not valid JSON: ${(e as Error).message}` };
  }
  const parsed = agentResultSchema.safeParse(json);
  if (!parsed.success) return { error: `invalid atrium-result: ${formatIssues(parsed.error)}` };
  const result = parsed.data as AgentResult;

  // Answer-mode results only answer a question; they carry no role payload.
  if (mode === 'answer') {
    result.data = undefined;
    return result;
  }
  const ds = dataSchemaFor(forRole, mode);
  // Role payloads are only required on a completed step; other statuses carry no deliverable.
  const requiresData = result.status === 'done';
  if (ds && (requiresData || result.data !== undefined)) {
    const d = ds.safeParse(result.data);
    if (!d.success) return { error: `invalid data for role ${forRole}: ${formatIssues(d.error)}` };
    result.data = d.data;
  }
  return result;
}

function formatIssues(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}
