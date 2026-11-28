import { z } from 'zod';
import { ROLES, type AgentResult, type Role } from '../domain/types.js';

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

const dataSchemas: Partial<Record<Role, z.ZodType>> = {
  architect: z.object({ subtasks: z.array(subtaskSpec).min(1) }),
  po: z.object({ specMarkdown: z.string(), readyToLock: z.boolean() }),
  coordinator: z.union([
    z.object({ card: decisionCard }),
    z.object({ summaryMarkdown: z.string() }),
  ]),
  'release-manager': z.object({ prTitle: z.string(), prBody: z.string() }),
};

const BLOCK = /(?:^|\n)```atrium-result[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/g;

export function parseResult(text: string, forRole: Role): AgentResult | { error: string } {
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

  const ds = dataSchemas[forRole];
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
