// The single typed client for the Task 13 REST API. Every page imports from here only (tests mock this module).

export type TaskStage =
  | "refining" | "planning" | "building" | "final_review" | "awaiting_approval" | "releasing" | "pr_opened" | "cancelled";

export interface Project {
  id: string; name: string; path: string; githubRepo: string | null; settings: unknown; createdAt: string;
}
export interface Task {
  id: string; projectId: string; title: string; idea: string; stage: TaskStage;
  branch: string | null; worktreePath: string | null; specMd: string | null; createdAt: string; updatedAt: string;
  readyToLock: 0 | 1; warning: string | null; prUrl: string | null;
}
export interface Subtask {
  id: string; taskId: string; key: string; title: string;
  /** The server returns the parsed spec object (`{description, acceptance[], ...}`); read it defensively. */
  spec: unknown;
  area: string; stage: string; tags?: string[];
  loopCount?: number; stepIndex?: number;
}
export interface Decision {
  id: string; taskId: string; subtaskId: string | null; kind: "escalation" | "final_approval"; card: unknown;
  status: "open" | "answered" | "invalidated"; answer: string | null; createdAt: string; answeredAt: string | null;
  /** final_approval only: the commit that passed final verification. */
  reviewedSha?: string | null;
}
export interface EscalationCard {
  title: string; context: string; recommendation: string;
  options: { label: string; tradeoffs: string; action?: "retry" | "cancel" }[];
}
export interface Run {
  id: string; jobId: string; runner: string; startedAt: string; endedAt: string | null; exitCode: number | null;
  rawOutput: string | null; status: string; modelObserved?: string | null;
}
export interface TaskEvent { id: number; taskId: string | null; type: string; payload: unknown; createdAt: string }
export type AttachmentKind = "text" | "image" | "pdf";
/** A file attached to a sent chat message (timeline `message.attachments`). */
export interface AttachmentRef { id: string; name: string; kind: AttachmentKind; mime: string; sizeBytes: number }
/** Result of a staged upload (not yet sent with a message). */
export interface StagedAttachment extends AttachmentRef { createdAt: string }
export interface Message {
  id: string; taskId: string; subtaskId: string | null; kind: string; fromRole: string; toRole: string | null;
  body: string; createdAt: string;
  /** The server always sends it on timeline messages (empty when none); optional only so older fixtures type-check. */
  attachments?: AttachmentRef[];
}
export type TimelineItem =
  | { source: "event"; at: string; event: TaskEvent }
  | { source: "message"; at: string; message: Message };

export interface TaskDetail {
  task: Task; subtasks: Subtask[]; decisions: Decision[]; warnings: string[];
  refinement: { specMarkdown: string | null; readyToLock: boolean };
}
export interface Runner { runner: string; pausedUntil: string | null; backoffLevel: number }

export type ActivityState = "working" | "queued" | "waiting" | "idle";
export interface AgentActivity {
  roles: {
    role: string; state: ActivityState; taskId?: string; since?: string;
    /** Not in the Task 13 contract yet; rendered when the server supplies them (budget:task|window|week, limit). */
    reason?: string; notBefore?: string;
  }[];
  counts: Record<ActivityState, number>;
  guardrails: { runsThisWindow: number; maxRunsPerWindow: number; runsThisWeek: number; maxRunsPerWeek: number };
}

export class ApiError extends Error {
  /** `body`: the parsed JSON error body (e.g. 409 `current` on a memory conflict, 429 `retryAfterSec`). */
  constructor(public status: number, message: string, public body?: unknown) {
    super(message);
    this.name = "ApiError";
  }
}

/** Read once; never logged, never put in a URL. */
const token: string =
  (typeof document !== "undefined" && document.querySelector('meta[name="atrium-token"]')?.getAttribute("content")) || "";

async function request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (method !== "GET") {
    headers["X-Atrium-Token"] = token;
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON body */
  }
  if (!res.ok) {
    const msg = (json as { error?: string } | null)?.error ?? `Request failed (${res.status})`;
    throw new ApiError(res.status, msg);
  }
  return json as T;
}

const enc = encodeURIComponent;

export const listProjects = () => request<{ projects: Project[] }>("GET", "/api/projects").then((r) => r.projects);
export const listTasks = () => request<{ tasks: Task[] }>("GET", "/api/tasks").then((r) => r.tasks);
export const createTask = (b: { projectId: string; title: string; idea: string }) =>
  request<{ task: Task }>("POST", "/api/tasks", b).then((r) => r.task);
export const getTask = (id: string) => request<TaskDetail>("GET", `/api/tasks/${enc(id)}`);
export const getTimeline = (id: string) =>
  request<{ items: TimelineItem[] }>("GET", `/api/tasks/${enc(id)}/timeline`).then((r) => r.items);
/** `attachmentIds` are staged uploads of this task (max 5); `text` may be empty only when ids are given. */
export const sendMessage = (id: string, text: string, attachmentIds: string[] = []) =>
  request<{ ok: true }>("POST", `/api/tasks/${enc(id)}/messages`, attachmentIds.length ? { text, attachmentIds } : { text });

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
/** Extensions the server accepts (it still validates the content). */
export const ATTACHMENT_EXTENSIONS = [
  "md", "txt", "log", "json", "csv", "yaml", "yml", "xml",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cs",
  "php", "sh", "sql", "html", "css", "scss", "toml", "ini", "png", "jpg", "jpeg", "webp", "gif", "pdf",
] as const;

/** Stage one file (raw bytes, `application/octet-stream`). Rejects with ApiError (413 too large, 415 type/content, 409 not refining or too many staged). */
export async function uploadAttachment(taskId: string, file: File): Promise<StagedAttachment> {
  const res = await fetch(`/api/tasks/${enc(taskId)}/attachments?name=${enc(file.name)}`, {
    method: "POST",
    headers: { "X-Atrium-Token": token, "Content-Type": "application/octet-stream" },
    body: file,
  });
  let json: unknown = null;
  try { json = await res.json(); } catch { /* non-JSON body */ }
  if (!res.ok) throw new ApiError(res.status, (json as { error?: string } | null)?.error ?? `Request failed (${res.status})`);
  return (json as { attachment: StagedAttachment }).attachment;
}
/** Remove a staged (unsent) upload. A 404 means it is already gone; treat as done. */
export async function deleteAttachment(taskId: string, attachmentId: string): Promise<void> {
  const res = await fetch(`/api/tasks/${enc(taskId)}/attachments/${enc(attachmentId)}`, { method: "DELETE", headers: { "X-Atrium-Token": token } });
  if (res.ok) return;
  let json: unknown = null;
  try { json = await res.json(); } catch { /* non-JSON body */ }
  throw new ApiError(res.status, (json as { error?: string } | null)?.error ?? `Request failed (${res.status})`);
}
/** URL for `<img src>` / `<a href>`; GET needs no token. PDFs are served as a download. */
export const attachmentUrl = (attachmentId: string) => `/api/attachments/${enc(attachmentId)}/content`;
export const lockTask = (id: string) => request<{ ok: true }>("POST", `/api/tasks/${enc(id)}/lock`);
export const cancelTask = (id: string) => request<{ ok: true }>("POST", `/api/tasks/${enc(id)}/cancel`);
export const listOpenDecisions = () =>
  request<{ decisions: (Decision & { taskTitle: string })[] }>("GET", "/api/decisions?status=open").then((r) => r.decisions);
export const listRunners = () => request<{ runners: Runner[] }>("GET", "/api/runners").then((r) => r.runners);
export const getActivity = () => request<AgentActivity>("GET", "/api/agents/activity");
/** M2: names the final_approval decision and the commit the owner reviewed; the server refuses a mismatch (409). */
export const approve = (id: string, b: { decisionId: string; reviewedSha: string }) =>
  request<{ ok: true }>("POST", `/api/tasks/${enc(id)}/approve`, b);
export const sendBack = (id: string, notes: string) => request<{ ok: true }>("POST", `/api/tasks/${enc(id)}/send-back`, { notes });
export const answerDecision = (id: string, answer: string) =>
  request<{ ok: true }>("POST", `/api/decisions/${enc(id)}/answer`, { answer });
export const getRun = (id: string) => request<{ run: Run }>("GET", `/api/runs/${enc(id)}`).then((r) => r.run);

// ---------------------------------------------------------------- token accounting
// (design 2026-12-01-token-accounting-design.md §8). Tokens only: no cost, no share of limit.

/** Non-negative integer token counters. Display total = sum of all four. */
export interface TokenCounts { input: number; output: number; cacheRead: number; cacheCreation: number }
export interface TokenCountsWithRuns extends TokenCounts { runs: number }
export type UsageDays = 7 | 30;
export type UsageGroupBy = "model" | "role";
export interface UsageSummary {
  days: UsageDays;
  window: TokenCountsWithRuns;
  allTime: TokenCountsWithRuns;
  /** Window only; roles with usage; total desc. */
  byRole: (TokenCountsWithRuns & { role: string })[];
  /** Last 8 calendar weeks (Monday start, local `YYYY-MM-DD`), oldest first, zero-filled. */
  byWeek: (TokenCountsWithRuns & { weekStart: string })[];
}
export interface UsageTrend {
  days: UsageDays;
  groupBy: UsageGroupBy;
  /** Window total desc, at most 8 plus "other". */
  keys: string[];
  /** Exactly `days` local dates ending today, oldest first, zero-filled. */
  series: { day: string; values: Record<string, TokenCounts> }[];
}
export interface ModelTokenCounts extends TokenCounts { model: string }
export interface RunUsage {
  runId: string; role: string; mode: string; startedAt: string; status: string;
  /** Empty when the run recorded no usage ("no data"). */
  models: ModelTokenCounts[];
  total: TokenCounts;
}
export interface TaskUsage { taskId: string; total: TokenCounts; runs: RunUsage[] }

export const getUsageSummary = (days: UsageDays = 7) => request<UsageSummary>("GET", `/api/usage/summary?days=${days}`);
export const getUsageTrend = (days: UsageDays = 7, groupBy: UsageGroupBy = "model") =>
  request<UsageTrend>("GET", `/api/usage/trend?days=${days}&groupBy=${groupBy}`);
/** 404 when the task does not exist. */
export const getTaskUsage = (id: string) => request<TaskUsage>("GET", `/api/tasks/${enc(id)}/usage`);

// ---------------------------------------------------------------- project memory + GitHub context
// (design 2026-11-29-project-memory-and-github-context-design.md §8)

/** Owner edit limit for project memory (UTF-8 bytes); larger saves are refused with 413. */
export const MAX_MEMORY_BYTES = 256 * 1024;
/** `etag` of a project without a memory file. */
export const EMPTY_MEMORY_ETAG = "empty";

/**
 * Like request() (same token header on mutations), but keeps the parsed error body on the ApiError
 * (409 `current`, 429 `retryAfterSec`) and supports PUT. request() itself is pinned (X4).
 */
async function requestWithBody<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (method !== "GET") {
    headers["X-Atrium-Token"] = token;
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json: unknown = null;
  try { json = await res.json(); } catch { /* non-JSON body */ }
  if (!res.ok) throw new ApiError(res.status, (json as { error?: string } | null)?.error ?? `Request failed (${res.status})`, json ?? undefined);
  return json as T;
}

export interface ProjectMemory {
  exists: boolean;
  /** Full Markdown ("" when absent). */
  content: string;
  /** Pass back as `baseEtag` when saving. "empty" when the file does not exist. */
  etag: string;
  sizeBytes: number;
  updatedAt: string | null;
  /**
   * The file was changed outside Atrium (Obsidian, a script, code run by a project command). Until the
   * owner acknowledges it (acknowledgeProjectMemory with this `etag`), agents keep seeing the last known
   * content. Show a banner; `content` is the current file.
   */
  externallyModified: boolean;
  /** `### ` entries under `## Log`. */
  entryCount: number;
  /** Entries recorded but not yet written to the file ("1 entry waiting to be written"). */
  pendingEntries: number;
  /** Absolute file path (to open in Obsidian / copy). */
  path: string;
}
export interface SavedMemory { etag: string; updatedAt: string | null }

export type GitHubContextStatus = "ok" | "stale" | "unavailable" | "none";
export interface GitHubIssue { number: number; title: string; labels: string[]; updatedAt: string; author: string | null; url: string }
export interface GitHubPr { number: number; title: string; headRefName: string; isDraft: boolean; updatedAt: string; author: string | null; url: string }
export interface GitHubContext {
  /** ok: fresh fetch; stale: last fetch failed, data from `fetchedAt` (< 24 h); unavailable: no usable data; none: no GitHub repo (hide the line). */
  status: GitHubContextStatus;
  /** Time of the last SUCCESSFUL fetch. */
  fetchedAt: string | null;
  /** Why the last attempt failed (stale / unavailable) or why there is no repo (none). */
  reason: string | null;
  openIssueCount: number;
  openPrCount: number;
  /** True when a list hit the 50-item limit: show "50+". */
  countsCapped: boolean;
  issues: GitHubIssue[];
  prs: GitHubPr[];
}

export const getProjectMemory = (projectId: string) => requestWithBody<ProjectMemory>("GET", `/api/projects/${enc(projectId)}/memory`);
/**
 * Save the owner's edit. Rejects with ApiError: 409 when the file changed since `baseEtag` (use
 * `memoryConflictOf(err)` for the current content/etag), 413 over MAX_MEMORY_BYTES, 400 invalid body.
 */
export const saveProjectMemory = (projectId: string, content: string, baseEtag: string) =>
  requestWithBody<SavedMemory>("PUT", `/api/projects/${enc(projectId)}/memory`, { content, baseEtag });
/**
 * Accept an external change: the file as of `etag` (what the owner reviewed) becomes the known content and
 * enters prompts again. 409 when the file changed since (`memoryConflictOf(err)` gives the newer content).
 */
export const acknowledgeProjectMemory = (projectId: string, etag: string) =>
  requestWithBody<{ etag: string }>("POST", `/api/projects/${enc(projectId)}/memory/ack`, { etag });
/** Deterministic seed (no agent run). 409 when memory already exists. */
export const initProjectMemory = (projectId: string) => requestWithBody<{ etag: string }>("POST", `/api/projects/${enc(projectId)}/memory/init`);
/** Cached GitHub context (never triggers a fetch). */
export const getGitHubContext = (projectId: string) => requestWithBody<GitHubContext>("GET", `/api/projects/${enc(projectId)}/github`);
/** Forced fetch. 429 when refreshed < 30 s ago (use `retryAfterOf(err)` for the seconds to wait). */
export const refreshGitHubContext = (projectId: string) => requestWithBody<GitHubContext>("POST", `/api/projects/${enc(projectId)}/github/refresh`);

/** The server's current memory when a save failed with 409, else null. */
export function memoryConflictOf(e: unknown): { content: string; etag: string } | null {
  if (!(e instanceof ApiError) || e.status !== 409) return null;
  const cur = (e.body as { current?: { content?: unknown; etag?: unknown } } | undefined)?.current;
  return cur && typeof cur.content === "string" && typeof cur.etag === "string" ? { content: cur.content, etag: cur.etag } : null;
}
/** Seconds to wait when a refresh was throttled (429), else null. */
export function retryAfterOf(e: unknown): number | null {
  if (!(e instanceof ApiError) || e.status !== 429) return null;
  const n = (e.body as { retryAfterSec?: unknown } | undefined)?.retryAfterSec;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}
