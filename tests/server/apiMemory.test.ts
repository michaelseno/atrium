import { describe, it, expect, afterAll, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { FastifyInstance } from "fastify";
import { openDb } from "../../src/server/db/connection";
import { Repo } from "../../src/server/db/repo";
import { EventBus } from "../../src/server/events/bus";
import { Engine } from "../../src/server/engine/scheduler";
import type { Runner } from "../../src/server/runners/types";
import { buildServer } from "../../src/server/api/routes";
import { MemoryStore, EMPTY_ETAG, etagOf } from "../../src/server/context/memory";
import { GitHubContext, type GhRun } from "../../src/server/context/github";
import { resolvePaths } from "../../src/server/config";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atrium-apimem-")));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const PORT = 4317;
const TOKEN = "k".repeat(64);
const HOST = { host: `127.0.0.1:${PORT}` };
const MUT = { ...HOST, origin: `http://127.0.0.1:${PORT}`, "x-atrium-token": TOKEN };
const idleRunner: Runner = { id: "claude-cli", run: async () => ({ kind: "error", message: "not used", raw: "" }) };
const apps: FastifyInstance[] = [];
const engines: Engine[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const e of engines.splice(0)) await e.stop();
});
let n = 0;

function setup(o: { githubRepo?: string | null; exec?: GhRun } = {}) {
  const repo = new Repo(openDb(":memory:"));
  const bus = new EventBus(repo.db);
  const dataDir = path.join(tmp, `data${n++}`);
  const clock = { t: new Date("2026-11-29T12:00:00.000Z") };
  const ghCalls: string[][] = [];
  const exec: GhRun = o.exec ?? (async (args) => {
    ghCalls.push(args);
    if (args[1] === "list") return { stdout: JSON.stringify(args[0] === "issue" ? [{ number: 3, title: "Bug", labels: [], updatedAt: "2026-11-28T00:00:00Z", author: { login: "a" }, url: "https://github.com/me/app/issues/3" }] : []), code: 0 };
    return { stdout: "", code: 1 };
  });
  const memory = new MemoryStore({ repo, bus, projectsDir: resolvePaths(dataDir).projects, now: () => clock.t });
  const github = new GitHubContext({ repo, bus, exec, now: () => clock.t });
  const engine = new Engine({ repo, bus, runner: idleRunner, gh: exec, dataDir, pollMs: 50, memory, github });
  engines.push(engine);
  const app = buildServer({ repo, bus, engine, memory, github, dataDir, port: PORT, token: TOKEN, webDir: path.join(tmp, "noweb") });
  apps.push(app);
  const projPath = path.join(tmp, `proj${n++}`);
  fs.mkdirSync(projPath);
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: projPath, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("commit", "-q", "--allow-empty", "-m", "first commit");
  g("commit", "-q", "--allow-empty", "-m", "second commit");
  const project = repo.insertProject({ name: "app", path: projPath, githubRepo: o.githubRepo === undefined ? "me/app" : o.githubRepo, settings: { commands: { test: "true" }, deniedPaths: [], defaultBranch: "main" } });
  return { repo, bus, app, project, memory, clock, ghCalls, dataDir };
}
const body = (r: { body: string }) => JSON.parse(r.body);

describe("project memory routes", () => {
  it("GET: absent file, then content/etag/counts/path; no-store; 404 for unknown and traversal ids", async () => {
    const s = setup();
    const r = await s.app.inject({ method: "GET", url: `/api/projects/${s.project.id}/memory`, headers: HOST });
    expect(r.statusCode).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(body(r)).toEqual({ exists: false, content: "", etag: EMPTY_ETAG, sizeBytes: 0, updatedAt: null, externallyModified: false, entryCount: 0, pendingEntries: 0, path: s.memory.paths(s.project.id).file });
    expect(body(r).path).toBe(path.join(resolvePaths(s.dataDir).projects, s.project.id, "memory.md"));
    for (const id of ["nope", "..", "%2e%2e", "..%2F..%2Fetc"]) {
      expect((await s.app.inject({ method: "GET", url: `/api/projects/${id}/memory`, headers: HOST })).statusCode).toBe(404);
    }
  });

  it("PUT: token required; 400 strict body / NUL; 413 over 256 KiB; 409 with current on a stale etag; idempotent retry", async () => {
    const s = setup();
    const url = `/api/projects/${s.project.id}/memory`;
    const put = (payload: unknown, headers: Record<string, string> = MUT) => s.app.inject({ method: "PUT", url, headers, payload: payload as object });
    expect((await put({ content: "x", baseEtag: EMPTY_ETAG }, { ...HOST, origin: MUT.origin })).statusCode).toBe(403);
    expect((await put({ content: "x", baseEtag: EMPTY_ETAG }, { ...MUT, "x-atrium-token": "wrong" })).statusCode).toBe(403);
    expect((await put({ content: "x" })).statusCode).toBe(400);
    expect((await put({ content: "x", baseEtag: EMPTY_ETAG, extra: 1 })).statusCode).toBe(400);
    expect((await put({ content: "x", baseEtag: "e".repeat(81) })).statusCode).toBe(400);
    expect((await put({ content: "a\u0000b", baseEtag: EMPTY_ETAG })).statusCode).toBe(400);
    const big = await put({ content: "é".repeat(131_073), baseEtag: EMPTY_ETAG }); // 262,146 bytes UTF-8
    expect(big.statusCode).toBe(413);
    expect(fs.existsSync(s.memory.paths(s.project.id).file)).toBe(false);

    const ok = await put({ content: "# Notes\n", baseEtag: EMPTY_ETAG });
    expect(ok.statusCode).toBe(200);
    expect(body(ok)).toMatchObject({ etag: etagOf("# Notes\n") });
    expect(typeof body(ok).updatedAt).toBe("string");
    const conflict = await put({ content: "# Other\n", baseEtag: EMPTY_ETAG });
    expect(conflict.statusCode).toBe(409);
    expect(body(conflict)).toEqual({ error: "memory changed", current: { content: "# Notes\n", etag: etagOf("# Notes\n") } });
    const retry = await put({ content: "# Notes\n", baseEtag: EMPTY_ETAG });
    expect(retry.statusCode).toBe(200);
    expect(body(retry).etag).toBe(etagOf("# Notes\n"));
    expect((await s.app.inject({ method: "PUT", url: "/api/projects/nope/memory", headers: MUT, payload: { content: "x", baseEtag: EMPTY_ETAG } })).statusCode).toBe(404);
    const ev = s.repo.db.prepare("SELECT payload_json FROM events WHERE type = 'memory_edited'").all() as { payload_json: string }[];
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload_json).not.toContain("Notes");
  });

  it("POST init: token required; seeds tasks, commits and GitHub (no agent run); 409 when memory exists", async () => {
    const s = setup();
    s.repo.insertTask({ projectId: s.project.id, title: "Earlier task", idea: "i", pipelineId: "sdlc", pipelineVersion: 3 });
    const url = `/api/projects/${s.project.id}/memory/init`;
    expect((await s.app.inject({ method: "POST", url, headers: { ...HOST, origin: MUT.origin } })).statusCode).toBe(403);
    const r = await s.app.inject({ method: "POST", url, headers: MUT });
    expect(r.statusCode).toBe(201);
    const g = body(await s.app.inject({ method: "GET", url: `/api/projects/${s.project.id}/memory`, headers: HOST }));
    expect(body(r)).toEqual({ etag: g.etag });
    expect(g.entryCount).toBe(1);
    expect(g.content).toContain("Earlier task — refining");
    // R2: counts only — no commit subjects, no third-party issue titles persisted
    expect(g.content).toMatch(/- Recent commits on main: 2 \(latest [0-9a-f]{7,}\)/);
    expect(g.content).toContain("- GitHub: 1 open issues, 0 open PRs");
    expect(g.content).not.toContain("second commit");
    expect(g.content).not.toContain("Bug");
    expect(g.externallyModified).toBe(false);
    expect(s.ghCalls.filter((c) => c[1] === "list")).toHaveLength(2);
    expect((await s.app.inject({ method: "POST", url, headers: MUT })).statusCode).toBe(409);
    expect((await s.app.inject({ method: "POST", url: "/api/projects/nope/memory/init", headers: MUT })).statusCode).toBe(404);
  });
});

describe("R5 external-change routes", () => {
  it("GET flags an external edit; POST ack needs the token, refuses a stale etag (409) and clears the flag", async () => {
    const s = setup();
    const url = `/api/projects/${s.project.id}/memory`;
    await s.app.inject({ method: "PUT", url, headers: MUT, payload: { content: "# Notes\n", baseEtag: EMPTY_ETAG } });
    fs.appendFileSync(s.memory.paths(s.project.id).file, "planted\n");
    const g = body(await s.app.inject({ method: "GET", url, headers: HOST }));
    expect(g).toMatchObject({ externallyModified: true, content: "# Notes\nplanted\n" });
    const ack = (payload: unknown, headers: Record<string, string> = MUT) => s.app.inject({ method: "POST", url: `${url}/ack`, headers, payload: payload as object });
    expect((await ack({ etag: g.etag }, { ...HOST, origin: MUT.origin })).statusCode).toBe(403);
    expect((await ack({})).statusCode).toBe(400);
    expect((await ack({ etag: g.etag, x: 1 })).statusCode).toBe(400);
    const stale = await ack({ etag: etagOf("# Notes\n") });
    expect(stale.statusCode).toBe(409);
    expect(body(stale)).toEqual({ error: "memory changed", current: { content: "# Notes\nplanted\n", etag: g.etag } });
    const ok = await ack({ etag: g.etag });
    expect(ok.statusCode).toBe(200);
    expect(body(ok)).toEqual({ etag: g.etag });
    expect(body(await s.app.inject({ method: "GET", url, headers: HOST })).externallyModified).toBe(false);
    expect((await s.app.inject({ method: "POST", url: "/api/projects/nope/memory/ack", headers: MUT, payload: { etag: "x" } })).statusCode).toBe(404);
  });
});

describe("GitHub context routes", () => {
  it("GET is cache-only; POST refresh needs the token, fetches, and is throttled (429 + retryAfterSec)", async () => {
    const s = setup();
    const get = () => s.app.inject({ method: "GET", url: `/api/projects/${s.project.id}/github`, headers: HOST });
    const g0 = await get();
    expect(g0.statusCode).toBe(200);
    expect(g0.headers["cache-control"]).toBe("no-store");
    expect(body(g0)).toMatchObject({ status: "unavailable", reason: "not fetched yet", fetchedAt: null });
    expect(s.ghCalls).toEqual([]);
    const url = `/api/projects/${s.project.id}/github/refresh`;
    expect((await s.app.inject({ method: "POST", url, headers: { ...HOST, origin: MUT.origin } })).statusCode).toBe(403);
    const r1 = await s.app.inject({ method: "POST", url, headers: MUT });
    expect(r1.statusCode).toBe(200);
    expect(body(r1)).toEqual({
      status: "ok", fetchedAt: s.clock.t.toISOString(), reason: null, openIssueCount: 1, openPrCount: 0, countsCapped: false,
      issues: [{ number: 3, title: "Bug", labels: [], updatedAt: "2026-11-28T00:00:00Z", author: "a", url: "https://github.com/me/app/issues/3" }], prs: [],
    });
    s.clock.t = new Date(s.clock.t.getTime() + 5_000);
    const r2 = await s.app.inject({ method: "POST", url, headers: MUT });
    expect(r2.statusCode).toBe(429);
    expect(r2.headers["retry-after"]).toBe("25");
    expect(body(r2)).toMatchObject({ retryAfterSec: 25 });
    expect(body(await get()).status).toBe("ok");
    expect(s.ghCalls).toHaveLength(2);
    expect((await s.app.inject({ method: "GET", url: "/api/projects/nope/github", headers: HOST })).statusCode).toBe(404);
  });

  it("gh failures are 200 with stale / unavailable, never 5xx; no remote → none", async () => {
    const s = setup({ exec: async () => ({ stdout: "", stderr: "gh: not logged in", code: 4 }) });
    const r = await s.app.inject({ method: "POST", url: `/api/projects/${s.project.id}/github/refresh`, headers: MUT });
    expect(r.statusCode).toBe(200);
    expect(body(r)).toMatchObject({ status: "unavailable", reason: "gh: not logged in" });
    const s2 = setup({ githubRepo: null });
    expect(body(await s2.app.inject({ method: "GET", url: `/api/projects/${s2.project.id}/github`, headers: HOST }))).toMatchObject({ status: "none", reason: "no GitHub remote" });
  });
});
