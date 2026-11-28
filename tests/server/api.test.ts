import { describe, it, expect, afterAll, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { openDb } from "../../src/server/db/connection";
import { Repo } from "../../src/server/db/repo";
import { EventBus } from "../../src/server/events/bus";
import { Engine } from "../../src/server/engine/scheduler";
import type { Runner } from "../../src/server/runners/types";
import type { GhExec } from "../../src/server/context/snapshot";
import type { DecisionCard } from "../../src/server/domain/types";
import { buildServer, listenConfig, LISTEN_HOST } from "../../src/server/api/routes";
import { devModeWarnings, injectTokenMeta, resolveControlToken, resolveDevOrigins } from "../../src/server/api/guard";
import { MAX_BUFFERED_BYTES, writeFrame } from "../../src/server/api/sse";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atrium-api-")));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const PORT = 4317;
const TOKEN = "t".repeat(32) + "0123456789abcdef0123456789abcdef";
const HOST = { host: `127.0.0.1:${PORT}` };
/** Headers the dashboard sends on a mutating request. */
const MUT = { ...HOST, origin: `http://127.0.0.1:${PORT}`, "x-atrium-token": TOKEN };

const idleRunner: Runner = { id: "claude-cli", run: async () => ({ kind: "error", message: "not used", raw: "" }) };
const fakeGh: GhExec = async () => ({ stdout: "", code: 1 });

const webDir = path.join(tmp, "web");
fs.mkdirSync(path.join(webDir, "assets"), { recursive: true });
fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><html><head><title>Atrium</title></head><body><div id=root></div></body></html>");
fs.writeFileSync(path.join(webDir, "assets", "app.js"), "console.log('app')");
fs.writeFileSync(path.join(tmp, "secret.txt"), "outside web dir");

const apps: FastifyInstance[] = [];
const engines: Engine[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const e of engines.splice(0)) await e.stop();
});

function setup(o: { port?: number; devOrigins?: string[]; isReady?: () => boolean } = {}) {
  const repo = new Repo(openDb(":memory:"));
  const bus = new EventBus(repo.db);
  const engine = new Engine({ repo, bus, runner: idleRunner, gh: fakeGh, dataDir: path.join(tmp, "data"), pollMs: 50 });
  engines.push(engine);
  const app = buildServer({ repo, bus, engine, port: o.port ?? PORT, token: TOKEN, webDir, devOrigins: o.devOrigins ?? [], heartbeatMs: 50, ...(o.isReady ? { isReady: o.isReady } : {}) });
  apps.push(app);
  // A real repo: the first refinement message creates the task worktree (I1).
  const projPath = path.join(tmp, `proj-${Math.random()}`);
  fs.mkdirSync(projPath);
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: projPath, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("commit", "-q", "--allow-empty", "-m", "init");
  const project = repo.insertProject({
    name: "app", path: projPath, githubRepo: null,
    settings: { commands: { test: "true" }, deniedPaths: [], defaultBranch: "main" },
  });
  return { repo, bus, engine, app, project };
}

function mkTask(s: ReturnType<typeof setup>, stage?: "refining" | "building" | "awaiting_approval") {
  const t = s.repo.insertTask({ projectId: s.project.id, title: "T", idea: "i", pipelineId: "sdlc", pipelineVersion: 1 });
  if (stage) s.repo.updateTask(t.id, { stage });
  return t;
}

const CARD: DecisionCard = { title: "Pick", context: "ctx", options: [{ label: "A", tradeoffs: "t" }], recommendation: "A" };

// ------------------------------------------------------------------ binding

describe("listen config", () => {
  it("binds localhost only", () => {
    expect(LISTEN_HOST).toBe("127.0.0.1");
    expect(listenConfig({})).toEqual({ host: "127.0.0.1", port: 4317 });
    expect(listenConfig({ ATRIUM_PORT: "5000" })).toEqual({ host: "127.0.0.1", port: 5000 });
    expect(() => listenConfig({ ATRIUM_PORT: "abc" })).toThrow();
    expect(() => listenConfig({ ATRIUM_PORT: "70000" })).toThrow();
  });

  it("actually listens on 127.0.0.1", async () => {
    const { app } = setup({ port: 0 });
    await app.listen(listenConfig({ ATRIUM_PORT: "0" }));
    expect((app.server.address() as AddressInfo).address).toBe("127.0.0.1");
  });
});

// ------------------------------------------------------------------ local API protections (owner amendment)

describe("host / origin / token protections", () => {
  it("rejects a bad Host on API, static and SSE requests", async () => {
    const { app } = setup();
    for (const url of ["/api/projects", "/", "/assets/app.js", "/api/stream"]) {
      for (const host of ["evil.example:4317", "127.0.0.1:9999", "localhost", "attacker.localhost:4317", `127.0.0.1:${PORT}.evil.com`, "127.0.0.1", `127.0.0.1:${PORT}@evil.com`]) {
        const r = await app.inject({ method: "GET", url, headers: { host } });
        expect(r.statusCode, `${url} ${host}`).toBe(421);
      }
    }
  });

  it("accepts Host 127.0.0.1:<port> and localhost:<port>", async () => {
    const { app } = setup();
    for (const host of [`127.0.0.1:${PORT}`, `localhost:${PORT}`, `LOCALHOST:${PORT}`]) {
      expect((await app.inject({ method: "GET", url: "/api/projects", headers: { host } })).statusCode).toBe(200);
    }
  });

  it("rejects a mutation with a foreign or missing Origin", async () => {
    const s = setup();
    const t = mkTask(s, "refining");
    for (const origin of ["https://evil.example", `http://127.0.0.1:${PORT + 1}`, "null", undefined]) {
      const headers: Record<string, string> = { ...HOST, "x-atrium-token": TOKEN };
      if (origin) headers.origin = origin;
      const r = await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/lock`, headers });
      expect(r.statusCode, String(origin)).toBe(403);
    }
    expect(s.repo.getTask(t.id)!.stage).toBe("refining");
  });

  it("rejects a GET carrying a foreign Origin", async () => {
    const { app } = setup();
    const r = await app.inject({ method: "GET", url: "/api/projects", headers: { ...HOST, origin: "https://evil.example" } });
    expect(r.statusCode).toBe(403);
  });

  it("rejects a mutation with a missing or wrong token", async () => {
    const s = setup();
    const t = mkTask(s, "refining");
    const base = { ...HOST, origin: `http://127.0.0.1:${PORT}` };
    for (const tok of [undefined, "", "wrong", TOKEN.slice(0, -1), TOKEN + "x", TOKEN.toUpperCase()]) {
      const headers: Record<string, string> = { ...base };
      if (tok !== undefined) headers["x-atrium-token"] = tok;
      const r = await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/lock`, headers });
      expect(r.statusCode, String(tok)).toBe(403);
    }
    expect(s.repo.getTask(t.id)!.stage).toBe("refining");
  });

  it("rejection runs before body validation and side effects", async () => {
    const s = setup();
    const r = await s.app.inject({ method: "POST", url: "/api/tasks", headers: { ...HOST, origin: "https://evil.example" }, payload: {} });
    expect(r.statusCode).toBe(403);
    expect(s.repo.listTasks()).toHaveLength(0);
  });

  it("accepts the localhost origin and configured dev origins", async () => {
    const s = setup({ devOrigins: ["http://localhost:5173"] });
    const t = mkTask(s, "refining");
    const ok = await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/messages`,
      headers: { host: `localhost:${PORT}`, origin: `http://localhost:${PORT}`, "x-atrium-token": TOKEN }, payload: { text: "more" } });
    expect(ok.statusCode).toBe(200);
    const dev = await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/messages`,
      headers: { ...HOST, origin: "http://localhost:5173", "x-atrium-token": TOKEN }, payload: { text: "again" } });
    expect(dev.statusCode).toBe(200);
  });

  it("never exposes the token through any GET JSON endpoint", async () => {
    const s = setup();
    const t = mkTask(s, "refining");
    const d = s.repo.insertDecision({ taskId: t.id, kind: "escalation", card: CARD });
    const job = s.repo.insertJob({ taskId: t.id, role: "po", mode: "refine", input: {}, runner: "claude-cli" });
    const run = s.repo.insertRun({ jobId: job.id, runner: "claude-cli" });
    const urls = ["/api/projects", "/api/tasks", `/api/tasks/${t.id}`, `/api/tasks/${t.id}/timeline`, `/api/runs/${run.id}`,
      "/api/decisions", "/api/decisions?status=open", "/api/runners", "/api/agents/activity", "/api/nope", "/api/token", "/api/config"];
    for (const url of urls) {
      const r = await s.app.inject({ method: "GET", url, headers: HOST });
      expect(r.headers["content-type"], url).toMatch(/application\/json/);
      expect(r.body, url).not.toContain(TOKEN);
      expect(JSON.stringify(r.headers), url).not.toContain(TOKEN);
    }
    expect(d.id).toBeTruthy();
  });

  it("UI happy path: the HTML page carries the token, which then authorizes a mutation", async () => {
    const s = setup();
    const page = await s.app.inject({ method: "GET", url: "/", headers: HOST });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toMatch(/text\/html/);
    expect(page.headers["cache-control"]).toBe("no-store");
    const m = /<meta name="atrium-token" content="([^"]+)">/.exec(page.body);
    expect(m?.[1]).toBe(TOKEN);
    // SPA fallback serves the same page for client routes.
    const deep = await s.app.inject({ method: "GET", url: "/tasks/abc", headers: HOST });
    expect(deep.body).toContain(`content="${TOKEN}"`);
    // Static asset is served without the token.
    const js = await s.app.inject({ method: "GET", url: "/assets/app.js", headers: HOST });
    expect(js.statusCode).toBe(200);
    expect(js.headers["content-type"]).toMatch(/javascript/);
    expect(js.body).not.toContain(TOKEN);

    const r = await s.app.inject({ method: "POST", url: "/api/tasks", headers: { ...HOST, origin: `http://127.0.0.1:${PORT}`, "x-atrium-token": m![1]! },
      payload: { projectId: s.project.id, title: "Add login", idea: "users log in" } });
    expect(r.statusCode).toBe(201);
  });

  it("static serving refuses path traversal", async () => {
    const { app } = setup();
    for (const url of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt"]) {
      const r = await app.inject({ method: "GET", url, headers: HOST });
      expect(r.body, url).not.toContain("outside web dir");
    }
  });
});

describe("token / origin helpers", () => {
  it("injects the meta tag before </head>", () => {
    expect(injectTokenMeta("<html><head></head></html>", "abc")).toBe('<html><head><meta name="atrium-token" content="abc"></head></html>');
  });
  it("generates a fresh 32-byte token per launch unless a dev token is set", () => {
    const a = resolveControlToken({});
    const b = resolveControlToken({});
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    expect(resolveControlToken({ ATRIUM_DEV: "1", ATRIUM_DEV_TOKEN: TOKEN })).toBe(TOKEN);
    expect(() => resolveControlToken({ ATRIUM_DEV: "1", ATRIUM_DEV_TOKEN: "short" })).toThrow();
    // without ATRIUM_DEV=1 the pinned token is ignored
    expect(resolveControlToken({ ATRIUM_DEV_TOKEN: TOKEN })).not.toBe(TOKEN);
    expect(resolveControlToken({ ATRIUM_DEV: "true", ATRIUM_DEV_TOKEN: TOKEN })).not.toBe(TOKEN);
  });
  it("dev origins must be loopback http origins", () => {
    const dev = { ATRIUM_DEV: "1" };
    expect(resolveDevOrigins(dev)).toEqual([]);
    expect(resolveDevOrigins({ ...dev, ATRIUM_DEV_ORIGIN: "http://localhost:5173, http://127.0.0.1:5173" }))
      .toEqual(["http://localhost:5173", "http://127.0.0.1:5173"]);
    expect(() => resolveDevOrigins({ ...dev, ATRIUM_DEV_ORIGIN: "https://evil.example" })).toThrow();
    expect(() => resolveDevOrigins({ ...dev, ATRIUM_DEV_ORIGIN: "http://localhost:5173/path" })).toThrow();
    expect(resolveDevOrigins({ ATRIUM_DEV_ORIGIN: "http://localhost:5173" })).toEqual([]); // needs ATRIUM_DEV=1
  });
  it("warns prominently about active dev overrides, and about ignored ones", () => {
    expect(devModeWarnings({})).toEqual([]);
    expect(devModeWarnings({ ATRIUM_DEV_TOKEN: TOKEN }).join("\n")).toMatch(/ignoring ATRIUM_DEV_TOKEN.*ATRIUM_DEV=1/);
    const w = devModeWarnings({ ATRIUM_DEV: "1", ATRIUM_DEV_TOKEN: TOKEN, ATRIUM_DEV_ORIGIN: "http://localhost:5173" }).join("\n");
    expect(w).toMatch(/DEV MODE/);
    expect(w).toContain("http://localhost:5173");
    expect(w).toMatch(/PINNED/);
    expect(w).not.toContain(TOKEN);
  });
});

// ------------------------------------------------------------------ routes

describe("routes", () => {
  it("create task validates body", async () => {
    const s = setup();
    for (const payload of [{}, { projectId: s.project.id, title: "", idea: "x" }, { projectId: s.project.id, title: "t" },
      { projectId: 5, title: "t", idea: "i" }, { projectId: s.project.id, title: "x".repeat(201), idea: "i" }]) {
      const r = await s.app.inject({ method: "POST", url: "/api/tasks", headers: MUT, payload });
      expect(r.statusCode, JSON.stringify(payload)).toBe(400);
      expect(r.json().error).toBeTruthy();
    }
    const bad = await s.app.inject({ method: "POST", url: "/api/tasks", headers: { ...MUT, "content-type": "application/json" }, payload: "{nope" });
    expect(bad.statusCode).toBe(400);
    expect(s.repo.listTasks()).toHaveLength(0);
  });

  it("create task → stage refining plus a first po job", async () => {
    const s = setup();
    const r = await s.app.inject({ method: "POST", url: "/api/tasks", headers: MUT, payload: { projectId: s.project.id, title: " Add login ", idea: "users log in" } });
    expect(r.statusCode).toBe(201);
    const { task } = r.json();
    expect(task).toMatchObject({ projectId: s.project.id, title: "Add login", stage: "refining", idea: "users log in" });
    const jobs = s.repo.listJobs({ taskId: task.id });
    expect(jobs.map((j) => `${j.role}/${j.mode}`)).toEqual(["po/refine"]);
    const unknown = await s.app.inject({ method: "POST", url: "/api/tasks", headers: MUT, payload: { projectId: "nope", title: "t", idea: "i" } });
    expect(unknown.statusCode).toBe(404);
  });

  it("lists projects and tasks (stage filter validated)", async () => {
    const s = setup();
    const a = mkTask(s, "refining");
    mkTask(s, "building");
    const p = (await s.app.inject({ method: "GET", url: "/api/projects", headers: HOST })).json();
    expect(p.projects).toEqual([expect.objectContaining({ id: s.project.id, name: "app", githubRepo: null, settings: expect.objectContaining({ defaultBranch: "main" }) })]);
    const all = (await s.app.inject({ method: "GET", url: "/api/tasks", headers: HOST })).json();
    expect(all.tasks).toHaveLength(2);
    const refining = (await s.app.inject({ method: "GET", url: "/api/tasks?stage=refining", headers: HOST })).json();
    expect(refining.tasks.map((t: { id: string }) => t.id)).toEqual([a.id]);
    expect((await s.app.inject({ method: "GET", url: "/api/tasks?stage=bogus", headers: HOST })).statusCode).toBe(400);
  });

  it("GET /api/tasks/:id returns task, subtasks, decisions, snapshot warnings and refinement", async () => {
    const s = setup();
    const t = mkTask(s, "refining");
    s.repo.updateTask(t.id, { specMd: "# Spec", readyToLock: 1 });
    s.repo.insertSnapshot({ taskId: t.id, phase: "refine", json: { warnings: ["old"] } });
    s.repo.insertSnapshot({ taskId: t.id, phase: "plan", json: { warnings: ["GitHub unavailable: x"] } });
    s.repo.insertSubtask({ taskId: t.id, spec: { key: "s1", title: "API", description: "d", acceptance: ["a"], area: "backend", tags: [], dependsOn: [] } });
    s.repo.insertDecision({ taskId: t.id, kind: "escalation", card: CARD });
    const r = await s.app.inject({ method: "GET", url: `/api/tasks/${t.id}`, headers: HOST });
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.task).toMatchObject({ id: t.id, stage: "refining", specMd: "# Spec" });
    expect(b.subtasks).toEqual([expect.objectContaining({ key: "s1", spec: expect.objectContaining({ title: "API" }), tags: [], dependsOn: [] })]);
    expect(b.decisions).toEqual([expect.objectContaining({ kind: "escalation", status: "open", card: CARD })]);
    expect(b.warnings).toEqual(["GitHub unavailable: x"]);
    expect(b.refinement).toEqual({ specMarkdown: "# Spec", readyToLock: true });
    expect((await s.app.inject({ method: "GET", url: "/api/tasks/nope", headers: HOST })).statusCode).toBe(404);
  });

  it("timeline merges events and messages in order", async () => {
    const s = setup();
    const t = mkTask(s, "refining");
    s.bus.append(t.id, "task_created", { title: "T" });
    await sleep(3);
    s.repo.insertMessage({ taskId: t.id, kind: "owner", fromRole: "owner", toRole: "po", body: "hello" });
    await sleep(3);
    s.bus.append(t.id, "job_enqueued", { role: "po" });
    s.bus.append(null, "runner_paused", {});
    const r = await s.app.inject({ method: "GET", url: `/api/tasks/${t.id}/timeline`, headers: HOST });
    const items = r.json().items as { source: string; at: string; event?: { type: string; payload: unknown }; message?: { body: string } }[];
    expect(items.map((i) => i.source === "event" ? i.event!.type : `msg:${i.message!.body}`)).toEqual(["task_created", "msg:hello", "job_enqueued"]);
    expect(items[0]!.event!.payload).toEqual({ title: "T" });
    expect((await s.app.inject({ method: "GET", url: "/api/tasks/nope/timeline", headers: HOST })).statusCode).toBe(404);
  });

  it("GET /api/runs/:id returns raw output, result and usage", async () => {
    const s = setup();
    const t = mkTask(s);
    const job = s.repo.insertJob({ taskId: t.id, role: "po", mode: "refine", input: {}, runner: "claude-cli" });
    const run = s.repo.insertRun({ jobId: job.id, runner: "claude-cli" });
    s.repo.updateRun(run.id, { status: "ok", rawOutput: "RAW", result: { status: "done" }, usage: { input_tokens: 3 } });
    const b = (await s.app.inject({ method: "GET", url: `/api/runs/${run.id}`, headers: HOST })).json();
    expect(b.run).toMatchObject({ id: run.id, jobId: job.id, rawOutput: "RAW", result: { status: "done" }, usage: { input_tokens: 3 }, status: "ok" });
    expect((await s.app.inject({ method: "GET", url: "/api/runs/nope", headers: HOST })).statusCode).toBe(404);
  });

  it("messages: refinement turn accepted in refining, 409 otherwise, 400 on empty text", async () => {
    const s = setup();
    const t = mkTask(s, "refining");
    const ok = await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/messages`, headers: MUT, payload: { text: "add SSO" } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true });
    expect(s.repo.listMessages(t.id).map((m) => m.body)).toEqual(["add SSO"]);
    expect((await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/messages`, headers: MUT, payload: { text: "  " } })).statusCode).toBe(400);
    const b = mkTask(s, "building");
    const r = await s.app.inject({ method: "POST", url: `/api/tasks/${b.id}/messages`, headers: MUT, payload: { text: "x" } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/only accepted in refining/);
    expect((await s.app.inject({ method: "POST", url: "/api/tasks/nope/messages", headers: MUT, payload: { text: "x" } })).statusCode).toBe(404);
  });

  it("lock rejected unless stage refining", async () => {
    const s = setup();
    const t = mkTask(s, "building");
    const r = await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/lock`, headers: MUT });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/owner_locked not valid in stage building/);
    expect((await s.app.inject({ method: "POST", url: "/api/tasks/nope/lock", headers: MUT })).statusCode).toBe(404);
  });

  it("lock in refining moves the task on (empty JSON body accepted)", async () => {
    const s = setup();
    const t = mkTask(s, "refining");
    const r = await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/lock`, headers: { ...MUT, "content-type": "application/json" }, payload: "" });
    expect(r.statusCode).toBe(200);
    expect(s.repo.getTask(t.id)!.stage).toBe("planning");
  });

  it("approve rejected unless awaiting_approval", async () => {
    const s = setup();
    const t = mkTask(s, "building");
    const body = { decisionId: "d1", reviewedSha: "a".repeat(40) };
    const r = await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/approve`, headers: MUT, payload: body });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/no open final_approval decision/);
    const w = mkTask(s, "awaiting_approval"); // stage right but no decision open
    expect((await s.app.inject({ method: "POST", url: `/api/tasks/${w.id}/approve`, headers: MUT, payload: body })).statusCode).toBe(409);
    expect((await s.app.inject({ method: "POST", url: "/api/tasks/nope/approve", headers: MUT, payload: body })).statusCode).toBe(404);
  });

  it("approve requires {decisionId, reviewedSha} matching the open final_approval decision (M2)", async () => {
    const s = setup();
    const t = mkTask(s, "awaiting_approval");
    const sha = "b".repeat(40);
    const d = s.repo.insertDecision({ taskId: t.id, kind: "final_approval", card: { summaryMarkdown: "ok" }, reviewedSha: sha });
    const post = (payload?: object) => s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/approve`, headers: MUT, ...(payload ? { payload } : {}) });
    expect((await post()).statusCode).toBe(400);
    expect((await post({ decisionId: d.id })).statusCode).toBe(400);
    expect((await post({ decisionId: d.id, reviewedSha: "nothex" })).statusCode).toBe(400);
    const wrongSha = await post({ decisionId: d.id, reviewedSha: "c".repeat(40) });
    expect(wrongSha.statusCode).toBe(409);
    expect(wrongSha.json().error).toMatch(/does not match the decision's reviewed commit/);
    const wrongId = await post({ decisionId: "01OTHER", reviewedSha: sha });
    expect(wrongId.statusCode).toBe(409);
    expect(wrongId.json().error).toMatch(/is not the open final_approval decision/);
    expect(s.repo.getDecision(d.id)!.status).toBe("open");
    expect(s.repo.getTask(t.id)!.stage).toBe("awaiting_approval");
    const okRes = await post({ decisionId: d.id, reviewedSha: sha });
    expect(okRes.statusCode).toBe(200);
    expect(s.repo.getDecision(d.id)!.status).toBe("answered");
    expect(s.repo.getTask(t.id)!.stage).toBe("releasing");
  });

  it("send-back requires notes and an open final approval", async () => {
    const s = setup();
    const t = mkTask(s, "awaiting_approval");
    expect((await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/send-back`, headers: MUT, payload: {} })).statusCode).toBe(400);
    const r = await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/send-back`, headers: MUT, payload: { notes: "fix it" } });
    expect(r.statusCode).toBe(409);
  });

  it("answer requires open decision", async () => {
    const s = setup();
    const t = mkTask(s, "building");
    const d = s.repo.insertDecision({ taskId: t.id, kind: "escalation", card: CARD });
    s.repo.updateDecision(d.id, { status: "answered", answer: { answer: "A" } });
    const r = await s.app.inject({ method: "POST", url: `/api/decisions/${d.id}/answer`, headers: MUT, payload: { answer: "A" } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/is answered/);
    expect((await s.app.inject({ method: "POST", url: `/api/decisions/${d.id}/answer`, headers: MUT, payload: {} })).statusCode).toBe(400);
    expect((await s.app.inject({ method: "POST", url: "/api/decisions/nope/answer", headers: MUT, payload: { answer: "A" } })).statusCode).toBe(404);
  });

  it("answer on an open escalation resumes the job", async () => {
    const s = setup();
    const t = mkTask(s, "refining");
    const d = s.repo.insertDecision({ taskId: t.id, kind: "escalation", card: CARD, resumeJob: { role: "po", mode: "refine", input: {} } });
    const r = await s.app.inject({ method: "POST", url: `/api/decisions/${d.id}/answer`, headers: MUT, payload: { answer: "A" } });
    expect(r.statusCode).toBe(200);
    expect(s.repo.getDecision(d.id)!.status).toBe("answered");
    expect(JSON.parse(s.repo.listJobs({ taskId: t.id })[0]!.input_json)).toMatchObject({ ownerAnswer: "A" });
  });

  it("answer with an engine-error 'cancel' action cancels the task", async () => {
    const s = setup();
    const t = mkTask(s, "building");
    const card: DecisionCard = { title: "Engine error", context: "x", recommendation: "Retry",
      options: [{ label: "Retry", tradeoffs: "", action: "retry" }, { label: "Cancel task", tradeoffs: "", action: "cancel" }] };
    const d = s.repo.insertDecision({ taskId: t.id, kind: "escalation", card });
    const r = await s.app.inject({ method: "POST", url: `/api/decisions/${d.id}/answer`, headers: MUT, payload: { answer: "cancel" } });
    expect(r.statusCode).toBe(200);
    expect(s.repo.getTask(t.id)!.stage).toBe("cancelled");
  });

  it("cancel goes through the engine; repeated cancel → 409", async () => {
    const s = setup();
    const t = mkTask(s, "building");
    expect((await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/cancel`, headers: MUT })).statusCode).toBe(200);
    expect(s.repo.getTask(t.id)!.stage).toBe("cancelled");
    const again = await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/cancel`, headers: MUT });
    expect(again.statusCode).toBe(409);
    expect((await s.app.inject({ method: "POST", url: "/api/tasks/nope/cancel", headers: MUT })).statusCode).toBe(404);
  });

  it("lists decisions by status (validated)", async () => {
    const s = setup();
    const t = mkTask(s);
    const open = s.repo.insertDecision({ taskId: t.id, kind: "escalation", card: CARD });
    const done = s.repo.insertDecision({ taskId: t.id, kind: "escalation", card: CARD });
    s.repo.updateDecision(done.id, { status: "answered" });
    const r = (await s.app.inject({ method: "GET", url: "/api/decisions?status=open", headers: HOST })).json();
    expect(r.decisions.map((d: { id: string }) => d.id)).toEqual([open.id]);
    expect(r.decisions[0]).toMatchObject({ taskId: t.id, taskTitle: "T", card: CARD });
    expect((await s.app.inject({ method: "GET", url: "/api/decisions", headers: HOST })).json().decisions).toHaveLength(2);
    expect((await s.app.inject({ method: "GET", url: "/api/decisions?status=zzz", headers: HOST })).statusCode).toBe(400);
  });

  it("runners and agent activity", async () => {
    const s = setup();
    expect((await s.app.inject({ method: "GET", url: "/api/runners", headers: HOST })).json())
      .toEqual({ runners: [{ runner: "claude-cli", pausedUntil: null, backoffLevel: 0 }] });
    s.repo.setRunnerState("claude-cli", { pausedUntil: "2026-11-28T13:00:00.000Z", backoffLevel: 2 });
    expect((await s.app.inject({ method: "GET", url: "/api/runners", headers: HOST })).json().runners[0])
      .toEqual({ runner: "claude-cli", pausedUntil: "2026-11-28T13:00:00.000Z", backoffLevel: 2 });
    const a = (await s.app.inject({ method: "GET", url: "/api/agents/activity", headers: HOST })).json();
    expect(a).toEqual(s.engine.agentActivity());
    expect(a.guardrails).toHaveProperty("maxRunsPerWindow");
  });

  it("agent activity JSON carries reason / notBefore / taskId for waiting roles", async () => {
    const s = setup();
    const t = mkTask(s, "building");
    const j = s.repo.insertJob({ taskId: t.id, role: "dev-backend", mode: "work", input: {}, runner: "claude-cli" });
    s.repo.updateJob(j.id, { status: "waiting_runner", waitReason: "budget:task", notBefore: "2026-11-28T15:00:00.000Z" });
    const a = (await s.app.inject({ method: "GET", url: "/api/agents/activity", headers: HOST })).json();
    expect(a.roles.find((r: { role: string }) => r.role === "dev-backend")).toEqual({
      role: "dev-backend", state: "waiting", taskId: t.id, since: j.created_at, reason: "budget:task", notBefore: "2026-11-28T15:00:00.000Z",
    });
    expect(a.roles.find((r: { role: string }) => r.role === "po")).toEqual({ role: "po", state: "idle" });
    expect(a.counts.waiting).toBe(1);
  });

  it("non-JSON bodies are refused (415) even with a valid token", async () => {
    const s = setup();
    const t = mkTask(s, "refining");
    const r = await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/messages`, headers: { ...MUT, "content-type": "text/plain" }, payload: "hello" });
    expect(r.statusCode).toBe(415);
    expect(s.repo.listMessages(t.id)).toHaveLength(0);
  });

  it("malformed snapshot JSON yields no warnings instead of a 500", async () => {
    const s = setup();
    const t = mkTask(s, "refining");
    const snap = s.repo.insertSnapshot({ taskId: t.id, phase: "refine", json: {} });
    s.repo.db.prepare("UPDATE snapshots SET json = '{broken' WHERE id = ?").run(snap.id);
    const r = await s.app.inject({ method: "GET", url: `/api/tasks/${t.id}`, headers: HOST });
    expect(r.statusCode).toBe(200);
    expect(r.json().warnings).toEqual([]);
  });

  it("engine-backed routes answer 503 until the engine is ready", async () => {
    let ready = false;
    const s = setup({ isReady: () => ready });
    const t = mkTask(s, "refining");
    const post = () => s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/lock`, headers: MUT });
    expect((await post()).statusCode).toBe(503);
    expect((await s.app.inject({ method: "GET", url: "/api/agents/activity", headers: HOST })).statusCode).toBe(503);
    expect((await s.app.inject({ method: "GET", url: "/api/projects", headers: HOST })).statusCode).toBe(200);
    // the guard still runs first
    expect((await s.app.inject({ method: "POST", url: `/api/tasks/${t.id}/lock`, headers: { host: "evil.example" } })).statusCode).toBe(421);
    expect(s.repo.getTask(t.id)!.stage).toBe("refining");
    ready = true;
    expect((await post()).statusCode).toBe(200);
  });

  it("unknown API route → 404 JSON", async () => {
    const { app } = setup();
    const r = await app.inject({ method: "GET", url: "/api/nope", headers: HOST });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: "not found" });
  });
});

// ------------------------------------------------------------------ SSE

function openStream(port: number, host = `127.0.0.1:${port}`): Promise<{ res: http.IncomingMessage; req: http.ClientRequest; chunks: string[] }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/stream", headers: { host } }, (res) => {
      const chunks: string[] = [];
      res.setEncoding("utf8");
      res.on("data", (c: string) => chunks.push(c));
      resolve({ res, req, chunks });
    });
    req.on("error", reject);
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error("timeout waiting"); await sleep(10); }
}

describe("SSE /api/stream", () => {
  it("drops a client that stops reading (backpressure)", () => {
    const mk = (ok: boolean, buffered: number) => {
      const r = { destroyed: false, writableLength: buffered, write: () => ok, destroy() { r.destroyed = true; return r as never; } };
      return r;
    };
    const slow = mk(false, MAX_BUFFERED_BYTES + 1);
    writeFrame(slow as never, "x");
    expect(slow.destroyed).toBe(true);
    const briefly = mk(false, 10);
    writeFrame(briefly as never, "x");
    expect(briefly.destroyed).toBe(false);
    const fine = mk(true, MAX_BUFFERED_BYTES + 1);
    writeFrame(fine as never, "x");
    expect(fine.destroyed).toBe(false);
  });

  it("stream emits appended event", async () => {
    const s = setup({ port: 0 });
    let subs = 0;
    const orig = s.bus.subscribe.bind(s.bus);
    s.bus.subscribe = (fn) => { subs++; const off = orig(fn); return () => { subs--; off(); }; };
    await s.app.listen({ host: "127.0.0.1", port: 0 });
    const port = (s.app.server.address() as AddressInfo).port;
    s.bus.append(null, "before_connect", {});
    const { res, req, chunks } = await openStream(port);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/text\/event-stream/);
    await until(() => subs === 1);
    const t = mkTask(s);
    const row = s.bus.append(t.id, "stage_changed", { from: "refining", to: "planning" });
    await until(() => chunks.join("").includes("stage_changed"));
    const text = chunks.join("");
    expect(text).not.toContain("before_connect");
    const frame = text.split("\n\n").find((f) => f.includes("stage_changed"))!;
    expect(frame).toContain(`id: ${row.id}\n`);
    const data = JSON.parse(frame.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
    expect(data).toEqual({ id: row.id, taskId: t.id, type: "stage_changed", payload: { from: "refining", to: "planning" }, createdAt: row.created_at });
    // heartbeat comment (heartbeatMs = 50 in tests; 15s in prod)
    await until(() => chunks.join("").includes(": ping\n\n"));
    req.destroy();
    await until(() => subs === 0);
  });

  it("stream rejects a bad Host", async () => {
    const s = setup({ port: 0 });
    await s.app.listen({ host: "127.0.0.1", port: 0 });
    const port = (s.app.server.address() as AddressInfo).port;
    const { res, req } = await openStream(port, "evil.example");
    expect(res.statusCode).toBe(421);
    req.destroy();
  });

  it("server close ends open streams", async () => {
    const s = setup({ port: 0 });
    await s.app.listen({ host: "127.0.0.1", port: 0 });
    const port = (s.app.server.address() as AddressInfo).port;
    const { res } = await openStream(port);
    const ended = new Promise<void>((r) => res.on("close", () => r()));
    await s.app.close();
    await ended;
  });
});
