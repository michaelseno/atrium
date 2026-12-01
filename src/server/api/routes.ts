/**
 * HTTP API (Task 13): REST + SSE for the dashboard, plus the built UI (`dist/web`) in prod.
 *
 * Routes only read the repo; every mutation goes through an Engine owner-API method (the engine owns
 * gates, locks, approval shape and reviewed_sha). Error mapping: invalid body/query → 400; unknown id
 * → 404; engine refusal (stage / decision preconditions) → 409 `{ error: <engine message> }`.
 * Host / Origin / control-token checks run first, on every request (see guard.ts).
 */
import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyServerOptions } from "fastify";
import { z } from "zod";
import type { AddressInfo } from "node:net";
import type { Repo } from "../db/repo";
import type { EventBus } from "../events/bus";
import type { DispatchResult, Engine } from "../engine/scheduler";
import type { TaskStage } from "../domain/types";
import { createHash } from "node:crypto";
import { REPO_ROOT, resolvePaths } from "../config";
import { classify, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE, MAX_STAGED_PER_TASK, sanitizeName } from "../attachments/validate";
import { removeAttachmentFile, resolveExisting, ULID_RE, writeAttachment } from "../attachments/store";
import type { AttachmentRow } from "../domain/types";
import { dto, safeParse } from "./dto";
import { initEntryLines, MAX_MEMORY_BYTES, MemoryStore } from "../context/memory";
import { GitHubContext } from "../context/github";
import { toProject } from "../projects/registry";
import { git } from "../git/git";
import { injectTokenMeta, makeGuard } from "./guard";
import { HEARTBEAT_MS, registerStream } from "./sse";
import { taskUsage, usageSummary, usageTrend } from "../engine/tokenStats";

export const LISTEN_HOST = "127.0.0.1";
export const DEFAULT_PORT = 4317;

/** Where the server listens: always 127.0.0.1; port from `ATRIUM_PORT` (default 4317). */
export function listenConfig(env: Record<string, string | undefined>): { host: string; port: number } {
  const raw = env.ATRIUM_PORT ?? String(DEFAULT_PORT);
  const port = Number(raw);
  if (!/^\d{1,5}$/.test(raw) || port > 65535) throw new Error(`ATRIUM_PORT must be a port number 0-65535, got ${JSON.stringify(raw)}`);
  return { host: LISTEN_HOST, port };
}

export type EngineApi = Pick<Engine,
  "createTask" | "ownerMessage" | "lock" | "answerDecision" | "approve" | "sendBack" | "cancelTask" | "agentActivity">;

export interface ServerOptions {
  repo: Repo;
  bus: EventBus;
  engine: EngineApi;
  /** Port clients use in Host/Origin. 0 = take it from the listening socket (tests). */
  port: number;
  /** Per-launch control token required on mutating requests. */
  token: string;
  /** Atrium data dir (attachments live in `<dataDir>/attachments`). Default: ATRIUM_DATA_DIR or ./data, like the engine. */
  dataDir?: string;
  /** Built UI directory (default `<repo>/dist/web`). */
  webDir?: string;
  /** Extra allowed Origins (Vite dev server), already validated as loopback. */
  devOrigins?: string[];
  heartbeatMs?: number;
  /** False until engine.recover() + start() finished: engine-backed routes answer 503 meanwhile (default: ready). */
  isReady?: () => boolean;
  logger?: FastifyServerOptions["logger"];
  /** Shared with the engine (same per-project mutex). Default: the engine's, else a new one. */
  memory?: MemoryStore;
  /** Shared with the engine (same cache, single-flight and refresh throttle). Default: the engine's, else a new one. */
  github?: GitHubContext;
}

const TASK_STAGES = ["refining", "planning", "building", "final_review", "awaiting_approval", "releasing", "pr_opened", "cancelled"] as const satisfies readonly TaskStage[];
const DECISION_STATUSES = ["open", "answered", "invalidated"] as const;
const MAX_TEXT = 20_000;
const text = () => z.string().trim().min(1).max(MAX_TEXT);

const CreateTaskBody = z.object({ projectId: z.string().min(1).max(100), title: z.string().trim().min(1).max(200), idea: text() });
const AttId = z.string().regex(ULID_RE);
const MessageBody = z.object({
  text: z.string().trim().max(MAX_TEXT),
  attachmentIds: z.array(AttId).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
}).superRefine((b, ctx) => {
  const ids = b.attachmentIds ?? [];
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", path: ["attachmentIds"], message: "attachmentIds must be unique" });
  if (b.text === "" && ids.length === 0) ctx.addIssue({ code: "custom", path: ["text"], message: "text is required unless files are attached" });
});
const UploadQuery = z.object({ name: z.string().min(1).max(2000) });
const TaskAttParams = z.object({ id: z.string().min(1).max(100), attId: z.string() });
const AttParams = z.object({ attId: z.string() });
const attachmentDto = (a: AttachmentRow) => ({ id: a.id, name: a.name, kind: a.kind, mime: a.mime, sizeBytes: a.size_bytes });
const SendBackBody = z.object({ notes: text() });
const AnswerBody = z.object({ answer: text() });
/** M2: the approval names the decision and commit the owner reviewed. */
const ApproveBody = z.object({ decisionId: z.string().min(1).max(100), reviewedSha: z.string().regex(/^[0-9a-f]{40}$/) }).strict();
const TasksQuery = z.object({ stage: z.enum(TASK_STAGES).optional() });
const DecisionsQuery = z.object({ status: z.enum(DECISION_STATUSES).optional() });
const IdParams = z.object({ id: z.string().min(1).max(100) });
/** PUT /api/projects/:id/memory (§8). Size and NUL are checked after the schema (413 / 400). */
const MemoryPutBody = z.object({ content: z.string(), baseEtag: z.string().min(1).max(80) }).strict();
/** POST /api/projects/:id/memory/ack (R5): the owner accepts the current file (the etag they reviewed). */
const MemoryAckBody = z.object({ etag: z.string().min(1).max(80) }).strict();
/** Token accounting (design 2026-12-01 §8): windows of 7 or 30 local days. */
const UsageDays = z.coerce.number().pipe(z.union([z.literal(7), z.literal(30)])).default(7);
const UsageSummaryQuery = z.object({ days: UsageDays }).strict();
const UsageTrendQuery = z.object({ days: UsageDays, groupBy: z.enum(["model", "role"]).default("model") }).strict();
const BRANCH_ARG_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;

class HttpError extends Error {
  constructor(readonly statusCode: number, message: string, readonly details?: unknown) { super(message); }
}

function parse<T>(schema: z.ZodType<T>, data: unknown, what: string): T {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    throw new HttpError(400, `invalid ${what}`, r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
  return r.data;
}

/** Engine refusal → 409 with its message (404 if the engine reports the id missing). */
function result(reply: FastifyReply, r: DispatchResult) {
  if (r.ok) return { ok: true };
  reply.request.log.info({ error: r.error }, "engine refused owner action");
  return reply.code(/^(task|decision) not found/.test(r.error) ? 404 : 409).send({ error: r.error });
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8", ".map": "application/json; charset=utf-8",
};

export function buildServer(o: ServerOptions): FastifyInstance {
  const { repo, bus, engine } = o;
  const app = Fastify({ logger: o.logger ?? false, bodyLimit: 1024 * 1024 });
  const webDir = path.resolve(o.webDir ?? path.join(REPO_ROOT, "dist", "web"));
  const paths = resolvePaths(o.dataDir ?? process.env.ATRIUM_DATA_DIR ?? "./data");
  const attachmentsRoot = paths.attachments;
  const shared = engine as Partial<Pick<Engine, "memory" | "github">>;
  const memory = o.memory ?? shared.memory ?? new MemoryStore({ repo, bus, projectsDir: paths.projects });
  const github = o.github ?? shared.github ?? new GitHubContext({ repo, bus });

  const port = () => o.port !== 0 ? o.port : ((app.server.address() as AddressInfo | null)?.port ?? 0);
  app.addHook("onRequest", makeGuard({ port, token: o.token, devOrigins: (o.devOrigins ?? []).map((s) => s.toLowerCase()) }));
  // Mutations and live engine reads need a started engine (startup binds the port first).
  app.addHook("onRequest", async (req, reply) => {
    if (o.isReady?.() === false && (req.method !== "GET" && req.method !== "HEAD" || req.url.split("?")[0] === "/api/agents/activity")) {
      await reply.code(503).header("retry-after", "1").send({ error: "engine is starting" });
      return reply;
    }
  });
  app.addHook("onSend", async (_req, reply) => { reply.header("x-content-type-options", "nosniff"); });

  // JSON bodies; an empty body counts as {} so bodyless POSTs may still send content-type JSON.
  app.removeContentTypeParser("application/json");
  app.removeContentTypeParser("text/plain"); // only JSON bodies are accepted (anything else → 415)
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    const s = String(body);
    if (s.trim() === "") { done(null, {}); return; }
    try { done(null, JSON.parse(s)); } catch { done(new HttpError(400, "malformed JSON body"), undefined); }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      return reply.code(err.statusCode).send(err.details === undefined ? { error: err.message } : { error: err.message, issues: err.details });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 413 && req.routeOptions?.url === "/api/tasks/:id/attachments") {
      return reply.code(413).send({ error: "file is larger than 10 MB" });
    }
    if (status && status >= 400 && status < 500) return reply.code(status).send({ error: (err as Error).message });
    req.log.error({ err }, "unhandled error");
    return reply.code(500).send({ error: "internal error" });
  });

  const requireTask = (id: string) => {
    const t = repo.getTask(id);
    if (!t) throw new HttpError(404, `task not found: ${id}`);
    return t;
  };
  const taskId = (params: unknown) => requireTask(parse(IdParams, params, "path").id).id;
  const requireProject = (params: unknown) => {
    const { id } = parse(IdParams, params, "path");
    const p = repo.getProject(id);
    if (!p) throw new HttpError(404, `project not found: ${id}`);
    return p;
  };

  // ------------------------------------------------------------ reads

  app.get("/api/projects", async () => ({ projects: repo.listProjects().map(dto) }));

  app.get("/api/tasks", async (req) => {
    const q = parse(TasksQuery, req.query, "query");
    return { tasks: repo.listTasks(q.stage ? { stage: q.stage } : {}).map(dto) };
  });

  app.get("/api/tasks/:id", async (req) => {
    const t = requireTask(parse(IdParams, req.params, "path").id);
    const latest = repo.listSnapshots(t.id).at(-1);
    const snap = (latest ? safeParse(latest.json) : null) as { warnings?: unknown } | null;
    const w = snap?.warnings;
    const warnings = Array.isArray(w) ? w.filter((x): x is string => typeof x === "string") : [];
    return {
      task: dto(t),
      subtasks: repo.listSubtasks(t.id).map(dto),
      decisions: repo.listDecisions({ taskId: t.id }).map(dto),
      warnings,
      refinement: { specMarkdown: t.spec_md ?? null, readyToLock: Boolean(t.ready_to_lock) },
    };
  });

  app.get("/api/tasks/:id/timeline", async (req) => {
    const id = taskId(req.params);
    const byMessage = new Map<string, ReturnType<typeof attachmentDto>[]>();
    for (const a of repo.listAttachments(id)) byMessage.set(a.message_id!, [...(byMessage.get(a.message_id!) ?? []), attachmentDto(a)]);
    const items = [
      ...repo.listEvents(id).map((e) => ({ source: "event" as const, at: e.created_at, event: dto(e) })),
      ...repo.listMessages(id).map((m) => ({ source: "message" as const, at: m.created_at, message: { ...dto(m), attachments: byMessage.get(m.id) ?? [] } })),
    ];
    // Stable sort: by time; on equal timestamps events precede messages, each in insertion order.
    items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    return { items };
  });

  app.get("/api/runs/:id", async (req) => {
    const { id } = parse(IdParams, req.params, "path");
    const run = repo.getRun(id);
    if (!run) throw new HttpError(404, `run not found: ${id}`);
    return { run: dto(run) };
  });

  app.get("/api/decisions", async (req) => {
    const q = parse(DecisionsQuery, req.query, "query");
    const titles = new Map<string, string>();
    const title = (id: string) => {
      if (!titles.has(id)) titles.set(id, repo.getTask(id)?.title ?? "");
      return titles.get(id)!;
    };
    return { decisions: repo.listDecisions(q.status ? { status: q.status } : {}).map((d) => ({ ...dto(d), taskTitle: title(d.task_id) })) };
  });

  app.get("/api/runners", async () => {
    // M1 has exactly one runner (Global Constraints).
    const rs = repo.getRunnerState("claude-cli");
    return { runners: [{ runner: "claude-cli", pausedUntil: rs?.paused_until ?? null, backoffLevel: rs?.backoff_level ?? 0 }] };
  });

  /** Download / display one sent or staged attachment (stored, verified type; never html/svg). */
  app.get("/api/attachments/:attId/content", async (req, reply) => {
    const { attId } = parse(AttParams, req.params, "path");
    const row = ULID_RE.test(attId) ? repo.getAttachment(attId) : undefined;
    const file = row ? resolveExisting(attachmentsRoot, row) : null;
    if (!row || !file) throw new HttpError(404, "attachment not found");
    const ascii = row.name.replace(/[^\x20-\x7e]|["\\%;]/g, "_");
    const star = encodeURIComponent(row.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return reply
      .header("content-type", row.mime)
      .header("content-length", fs.statSync(file).size)
      .header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "same-origin")
      .header("content-security-policy", "default-src 'none'; img-src 'self'; sandbox")
      .header("cache-control", "private, no-store")
      .header("content-disposition", `${row.kind === "pdf" ? "attachment" : "inline"}; filename="${ascii}"; filename*=UTF-8''${star}`)
      .send(fs.createReadStream(file));
  });

  app.get("/api/agents/activity", async () => engine.agentActivity());

  // ------------------------------------------------------------ token accounting (design 2026-12-01 §8; repo reads only)

  app.get("/api/usage/summary", async (req) => {
    const q = parse(UsageSummaryQuery, req.query, "query");
    return usageSummary(repo, q.days, new Date());
  });

  app.get("/api/usage/trend", async (req) => {
    const q = parse(UsageTrendQuery, req.query, "query");
    return usageTrend(repo, q.days, q.groupBy, new Date());
  });

  app.get("/api/tasks/:id/usage", async (req) => taskUsage(repo, taskId(req.params)));

  // ------------------------------------------------------------ project memory + GitHub context (design 2026-11-29 §8)

  app.get("/api/projects/:id/memory", async (req, reply) => {
    const p = requireProject(req.params);
    const f = memory.read(p.id);
    reply.header("cache-control", "no-store");
    return {
      exists: f.exists, content: f.content, etag: f.etag, sizeBytes: f.sizeBytes, updatedAt: f.updatedAt,
      externallyModified: f.externallyModified,
      entryCount: memory.entryCount(f.content), pendingEntries: repo.listPendingMemoryEntries(p.id).length,
      path: memory.paths(p.id).file,
    };
  });

  app.put("/api/projects/:id/memory", async (req, reply) => {
    const p = requireProject(req.params);
    const b = parse(MemoryPutBody, req.body, "body");
    if (Buffer.byteLength(b.content, "utf8") > MAX_MEMORY_BYTES) throw new HttpError(413, `memory is larger than ${MAX_MEMORY_BYTES / 1024} KiB`);
    if (b.content.includes("\0")) throw new HttpError(400, "invalid body", [{ path: "content", message: "must not contain NUL characters" }]);
    const r = await memory.write(p.id, b.content, b.baseEtag);
    if (!r.ok) return reply.code(409).send({ error: "memory changed", current: r.current });
    if (r.changed) req.log.info({ projectId: p.id, bytes: Buffer.byteLength(b.content, "utf8") }, "project memory edited");
    return { etag: r.etag, updatedAt: r.updatedAt };
  });

  app.post("/api/projects/:id/memory/ack", async (req, reply) => {
    const p = requireProject(req.params);
    const b = parse(MemoryAckBody, req.body, "body");
    const r = await memory.acknowledge(p.id, b.etag);
    if (!r.ok) return reply.code(409).send({ error: "memory changed", current: r.current });
    req.log.info({ projectId: p.id }, "external memory change acknowledged");
    return { etag: r.etag };
  });

  app.post("/api/projects/:id/memory/init", async (req, reply) => {
    const row = requireProject(req.params);
    const cur = memory.read(row.id);
    if (cur.exists && cur.content.trim()) throw new HttpError(409, "memory already exists");
    const project = toProject(row);
    const branch = project.settings.defaultBranch;
    let commits: string[] = [];
    if (BRANCH_ARG_RE.test(branch)) {
      // R2: hashes only; commit subjects are not persisted into memory.
      const r = await git(project.path, ["log", "--format=%h", "-n", "15", branch, "--"]).catch(() => null);
      if (r?.code === 0) commits = r.stdout.split("\n").map((l) => l.trim()).filter((l) => /^[0-9a-f]{4,40}$/.test(l));
    }
    const gh = await github.get(row).catch(() => null); // refreshes once when older than the TTL
    const lines = initEntryLines({ project: row, defaultBranch: branch, tasks: repo.listTasks({ projectId: row.id }), commits, github: gh });
    const r = await memory.seed(row, lines);
    if (!r.ok) throw new HttpError(409, r.error);
    req.log.info({ projectId: row.id }, "project memory initialized");
    return reply.code(201).send({ etag: r.etag });
  });

  app.get("/api/projects/:id/github", async (req, reply) => {
    const p = requireProject(req.params);
    reply.header("cache-control", "no-store");
    return github.status(p);
  });

  app.post("/api/projects/:id/github/refresh", async (req, reply) => {
    const p = requireProject(req.params);
    const r = await github.refresh(p);
    if ("retryAfterSec" in r) {
      return reply.code(429).header("retry-after", String(r.retryAfterSec)).send({ error: "GitHub was refreshed moments ago; try again shortly", retryAfterSec: r.retryAfterSec });
    }
    reply.header("cache-control", "no-store");
    return r;
  });

  registerStream(app, bus, o.heartbeatMs ?? HEARTBEAT_MS);

  // ------------------------------------------------------------ owner actions (all via the Engine)

  app.post("/api/tasks", async (req, reply) => {
    const b = parse(CreateTaskBody, req.body, "body");
    if (!repo.getProject(b.projectId)) throw new HttpError(404, `project not found: ${b.projectId}`);
    const task = await engine.createTask({ projectId: b.projectId, title: b.title, idea: b.idea });
    req.log.info({ taskId: task.id }, "task created");
    return reply.code(201).send({ task: dto(task) });
  });

  app.post("/api/tasks/:id/messages", async (req, reply) => {
    const id = taskId(req.params);
    const b = parse(MessageBody, req.body, "body");
    const ids = b.attachmentIds ?? [];
    for (const attId of ids) {
      const a = repo.getAttachment(attId);
      if (!a || a.task_id !== id || a.message_id !== null) throw new HttpError(409, `attachment ${attId} is not available`);
    }
    const r = await engine.ownerMessage(id, b.text, ids);
    if (r.ok && ids.length) req.log.info({ taskId: id, count: ids.length }, "attachments claimed");
    return result(reply, r);
  });

  // Raw-bytes upload (no multipart): an encapsulated plugin gives this route its own octet-stream parser
  // and a 10 MiB limit while the app-wide limit stays 1 MiB. Hooks and the error handler are inherited.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers(); // anything but octet-stream is refused (415) before it is parsed
    scope.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: MAX_ATTACHMENT_BYTES }, (_req, body, done) => done(null, body));
    scope.post("/api/tasks/:id/attachments", { bodyLimit: MAX_ATTACHMENT_BYTES }, async (req, reply) => {
      const id = taskId(req.params);
      const q = parse(UploadQuery, req.query, "query");
      const task = requireTask(id);
      if (task.stage !== "refining") throw new HttpError(409, `attachments can only be added while refining (stage ${task.stage})`);
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/octet-stream")) {
        throw new HttpError(415, "send the file as application/octet-stream");
      }
      const name = sanitizeName(q.name);
      if (!name) throw new HttpError(400, "invalid file name");
      const bytes = req.body;
      if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new HttpError(400, "file is empty");
      if (repo.countStagedAttachments(id) >= MAX_STAGED_PER_TASK) throw new HttpError(409, `too many unsent attachments (max ${MAX_STAGED_PER_TASK}); send or remove some first`);
      const c = classify(name, bytes);
      if ("error" in c) {
        req.log.info({ taskId: id, reason: "rejected" }, "attachment rejected");
        throw new HttpError(415, c.error);
      }
      const attId = repo.newAttachmentId();
      const parts = { id: attId, task_id: id, ext: c.ext };
      writeAttachment(attachmentsRoot, parts, bytes); // file first, row second: a crash leaves a row-less file for the sweeper
      let row: AttachmentRow | undefined;
      try {
        row = repo.insertAttachmentIfRoom({ id: attId, taskId: id, name, kind: c.kind, mime: c.mime, ext: c.ext, sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }, MAX_STAGED_PER_TASK);
      } catch (e) { removeAttachmentFile(attachmentsRoot, parts); throw e; }
      if (!row) { // lost a race with a concurrent upload: the cap is enforced atomically with the insert
        removeAttachmentFile(attachmentsRoot, parts);
        throw new HttpError(409, `too many unsent attachments (max ${MAX_STAGED_PER_TASK}); send or remove some first`);
      }
      req.log.info({ taskId: id, attachmentId: attId, kind: c.kind, sizeBytes: bytes.length }, "attachment staged");
      return reply.code(201).send({ attachment: { ...attachmentDto(row), createdAt: row.created_at } });
    });
  });

  app.delete("/api/tasks/:id/attachments/:attId", async (req, reply) => {
    const p = parse(TaskAttParams, req.params, "path");
    const id = taskId({ id: p.id });
    const a = ULID_RE.test(p.attId) ? repo.getAttachment(p.attId) : undefined;
    if (!a || a.task_id !== id) throw new HttpError(404, "attachment not found");
    if (a.message_id !== null) throw new HttpError(409, "attachment was already sent");
    repo.deleteAttachment(a.id);
    removeAttachmentFile(attachmentsRoot, a);
    return reply.code(204).send();
  });

  app.post("/api/tasks/:id/lock", async (req, reply) => result(reply, await engine.lock(taskId(req.params))));

  app.post("/api/tasks/:id/approve", async (req, reply) => {
    const id = taskId(req.params);
    const b = parse(ApproveBody, req.body, "body");
    return result(reply, await engine.approve(id, b));
  });

  app.post("/api/tasks/:id/send-back", async (req, reply) => {
    const id = taskId(req.params);
    const b = parse(SendBackBody, req.body, "body");
    return result(reply, await engine.sendBack(id, b.notes));
  });

  app.post("/api/tasks/:id/cancel", async (req, reply) => result(reply, await engine.cancelTask(taskId(req.params))));

  app.post("/api/decisions/:id/answer", async (req, reply) => {
    const { id } = parse(IdParams, req.params, "path");
    if (!repo.getDecision(id)) throw new HttpError(404, `decision not found: ${id}`);
    const b = parse(AnswerBody, req.body, "body");
    return result(reply, await engine.answerDecision(id, b.answer));
  });

  // ------------------------------------------------------------ UI (prod build) + 404s

  app.setNotFoundHandler(async (req, reply) => {
    const urlPath = req.url.split("?")[0] ?? "/";
    if (urlPath === "/api" || urlPath.startsWith("/api/") || (req.method !== "GET" && req.method !== "HEAD")) {
      return reply.code(404).send({ error: "not found" });
    }
    return serveWeb(webDir, urlPath, o.token, reply);
  });

  return app;
}

/** Serve a file from the built UI, or index.html (with the control token) for client-side routes. */
async function serveWeb(webDir: string, urlPath: string, token: string, reply: FastifyReply) {
  let rel: string;
  try { rel = decodeURIComponent(urlPath); } catch { return reply.code(400).type("text/plain; charset=utf-8").send("bad path"); }
  if (rel.includes("\0")) return reply.code(400).type("text/plain; charset=utf-8").send("bad path");
  const file = path.resolve(webDir, "." + path.posix.normalize("/" + rel.replace(/\\/g, "/")));
  const inside = file === webDir || file.startsWith(webDir + path.sep);

  if (inside && path.basename(file) !== "index.html") {
    let stat: fs.Stats | undefined;
    try { stat = fs.statSync(file); } catch { stat = undefined; }
    if (stat?.isFile()) {
      const real = fs.realpathSync(file);
      if (real.startsWith(fs.realpathSync(webDir) + path.sep)) {
        const type = MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
        return reply.type(type).header("cache-control", "no-cache").send(fs.createReadStream(real));
      }
    }
  }
  // Outside the web dir, or a missing file (has an extension, not index.html): plain 404. Else: SPA page.
  const isPage = path.basename(file) === "index.html" || path.extname(file) === "";
  if (!inside || !isPage) return reply.code(404).type("text/plain; charset=utf-8").send("not found");
  let html: string;
  try { html = fs.readFileSync(path.join(webDir, "index.html"), "utf8"); } catch {
    return reply.code(404).type("text/plain; charset=utf-8").send("Atrium UI is not built (dist/web/index.html missing).");
  }
  return reply
    .type("text/html; charset=utf-8")
    .header("cache-control", "no-store")
    .header("x-frame-options", "DENY")
    .header("content-security-policy", "frame-ancestors 'none'")
    .header("referrer-policy", "no-referrer")
    .send(injectTokenMeta(html, token));
}
