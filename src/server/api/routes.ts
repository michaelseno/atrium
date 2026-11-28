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
import { REPO_ROOT } from "../config";
import { dto, safeParse } from "./dto";
import { injectTokenMeta, makeGuard } from "./guard";
import { HEARTBEAT_MS, registerStream } from "./sse";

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
  /** Built UI directory (default `<repo>/dist/web`). */
  webDir?: string;
  /** Extra allowed Origins (Vite dev server), already validated as loopback. */
  devOrigins?: string[];
  heartbeatMs?: number;
  /** False until engine.recover() + start() finished: engine-backed routes answer 503 meanwhile (default: ready). */
  isReady?: () => boolean;
  logger?: FastifyServerOptions["logger"];
}

const TASK_STAGES = ["refining", "planning", "building", "final_review", "awaiting_approval", "releasing", "pr_opened", "cancelled"] as const satisfies readonly TaskStage[];
const DECISION_STATUSES = ["open", "answered", "invalidated"] as const;
const MAX_TEXT = 20_000;
const text = () => z.string().trim().min(1).max(MAX_TEXT);

const CreateTaskBody = z.object({ projectId: z.string().min(1).max(100), title: z.string().trim().min(1).max(200), idea: text() });
const MessageBody = z.object({ text: text() });
const SendBackBody = z.object({ notes: text() });
const AnswerBody = z.object({ answer: text() });
/** M2: the approval names the decision and commit the owner reviewed. */
const ApproveBody = z.object({ decisionId: z.string().min(1).max(100), reviewedSha: z.string().regex(/^[0-9a-f]{40}$/) }).strict();
const TasksQuery = z.object({ stage: z.enum(TASK_STAGES).optional() });
const DecisionsQuery = z.object({ status: z.enum(DECISION_STATUSES).optional() });
const IdParams = z.object({ id: z.string().min(1).max(100) });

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
    const items = [
      ...repo.listEvents(id).map((e) => ({ source: "event" as const, at: e.created_at, event: dto(e) })),
      ...repo.listMessages(id).map((m) => ({ source: "message" as const, at: m.created_at, message: dto(m) })),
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

  app.get("/api/agents/activity", async () => engine.agentActivity());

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
    return result(reply, await engine.ownerMessage(id, b.text));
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
