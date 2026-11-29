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
  constructor(public status: number, message: string) {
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
