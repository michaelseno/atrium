import type { AgentActivity, Subtask, Task } from "./api";
import { agoText, formatClock, safeUrl, waitReasonText } from "./format";
import { roleInfo } from "./roles";
import type { NeedsYouItem } from "./shell/ShellContext";

export type NowTone = "needs" | "working" | "queued" | "waiting" | "idle" | "done" | "unknown";
export interface Now {
  tone: NowTone;
  /** Bold lead (a role name), rendered before `text`. */
  lead?: string;
  text: string;
  item?: NeedsYouItem;
  prUrl?: string;
}

type RoleRow = AgentActivity["roles"][number];
const STATE_RANK: Record<string, number> = { working: 0, queued: 1, waiting: 2 };

/** The role activity currently attached to a task (working > queued > waiting). */
export function roleForTask(activity: AgentActivity | undefined, taskId: string): RoleRow | undefined {
  return (activity?.roles ?? [])
    .filter((r) => r.taskId === taskId && r.state !== "idle")
    .sort((a, b) => (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9))[0];
}

/**
 * One sentence per task (spec §7.2 NowLine rules, first match wins). Returns `undefined` while activity is still
 * loading and no activity-independent rule applies.
 */
export function nowLine(o: {
  task: Task; item?: NeedsYouItem; activity?: AgentActivity; activityFailed?: boolean; subtasks?: Subtask[]; now?: number;
}): Now | undefined {
  const { task, item, activity } = o;
  const now = o.now ?? Date.now();
  if (item) return { tone: "needs", text: `Waiting for you: ${item.title}.`, item };
  if (task.stage === "pr_opened") {
    const url = safeUrl(task.prUrl);
    return { tone: "done", text: "Pull request opened.", ...(url ? { prUrl: url } : {}) };
  }
  if (task.stage === "cancelled") return { tone: "idle", text: "Cancelled. The branch and worktree were kept." };
  if (task.stage === "releasing") {
    return { tone: "working", text: "Pushing the branch and opening the pull request · nothing needed from you." };
  }
  if (!activity) return o.activityFailed ? { tone: "unknown", text: "Status unavailable." } : undefined;
  const r = roleForTask(activity, task.id);
  if (task.stage === "refining" && r?.role === "po" && r.state === "working") {
    return { tone: "working", lead: "Product owner", text: "is writing a reply · nothing needed from you yet." };
  }
  if (r) {
    const info = roleInfo(r.role);
    if (r.state === "working") {
      const inProgress = (o.subtasks ?? []).filter((s) => s.stage === "in_progress");
      const forSub = inProgress.length === 1 ? ` for “${inProgress[0]!.title}”` : "";
      const since = r.since ? ` · started ${agoText(r.since, now)}` : "";
      return { tone: "working", lead: info.name, text: `${info.verb}${forSub}${since} · nothing needed from you.` };
    }
    if (r.state === "queued") return { tone: "queued", lead: info.name, text: "is up next · nothing needed from you." };
    if (r.state === "waiting") {
      const until = r.notBefore ? ` until ${formatClock(r.notBefore)}` : "";
      return { tone: "waiting", lead: info.name, text: `is paused: ${waitReasonText(r.reason)}${until} · resumes automatically, nothing needed from you.` };
    }
  }
  return { tone: "idle", text: "Between steps — the next agent starts shortly · nothing needed from you." };
}

/** Plain text of a NowLine (for tests and accessible names). */
export const nowText = (n: Now): string => (n.lead ? `${n.lead} ${n.text}` : n.text);
