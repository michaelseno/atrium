import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { openDb } from "../../src/server/db/connection";
import { Repo } from "../../src/server/db/repo";
import type { Runner } from "../../src/server/runners/types";
import { acquireLock, breakStale, LOCK_FILE, startAtrium } from "../../src/server/startup";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atrium-startup-")));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const ROOT = path.resolve(__dirname, "../..");
const idle: Runner = { id: "claude-cli", run: async () => ({ kind: "error", message: "not used", raw: "" }) };
const quiet = () => undefined;

/** A data dir whose db holds a job + run left `running` (as a live instance would have). */
function liveState() {
  const dataDir = path.join(tmp, `d${n++}`);
  const repo = new Repo(openDb(path.join(dataDir, "atrium.db")));
  const p = repo.insertProject({ name: "p", path: path.join(dataDir, "proj"), githubRepo: null, settings: { commands: { test: "true" }, deniedPaths: [], defaultBranch: "main" } });
  const t = repo.insertTask({ projectId: p.id, title: "T", idea: "i", pipelineId: "sdlc", pipelineVersion: 1 });
  const job = repo.insertJob({ taskId: t.id, role: "po", mode: "refine", input: {}, runner: "claude-cli" });
  const run = repo.insertRun({ jobId: job.id, runner: "claude-cli" });
  repo.updateJob(job.id, { status: "running", runId: run.id });
  repo.db.close();
  const snapshot = () => {
    const db = openDb(path.join(dataDir, "atrium.db"));
    try {
      return JSON.stringify({
        jobs: db.prepare("SELECT * FROM jobs ORDER BY id").all(), runs: db.prepare("SELECT * FROM runs ORDER BY id").all(),
        effects: db.prepare("SELECT * FROM pending_effects").all(), decisions: db.prepare("SELECT * FROM decisions").all(),
        events: db.prepare("SELECT COUNT(*) AS c FROM events").get(),
      });
    } finally { db.close(); }
  };
  return { dataDir, snapshot, jobId: job.id };
}

describe("lockfile", () => {
  it("refuses while a live pid holds it, replaces a stale one, releases only its own", () => {
    const dir = path.join(tmp, `l${n++}`);
    fs.mkdirSync(dir);
    const file = path.join(dir, LOCK_FILE);
    fs.writeFileSync(file, `${process.ppid}\n`); // a live process
    expect(() => acquireLock(dir)).toThrow(/another Atrium instance \(pid \d+\)/);
    expect(fs.readFileSync(file, "utf8").trim()).toBe(String(process.ppid));

    fs.writeFileSync(file, "999999999\n"); // dead pid
    const release = acquireLock(dir);
    expect(fs.readFileSync(file, "utf8")).toMatch(new RegExp(`^${process.pid} [0-9a-f]{32}\n$`));
    expect(() => acquireLock(dir)).toThrow(/another Atrium instance/); // we hold it now
    release();
    expect(fs.existsSync(file)).toBe(false);

    fs.writeFileSync(file, "garbage");
    acquireLock(dir)();
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("lockfile races", () => {
  const fresh = () => { const d = path.join(tmp, `r${n++}`); fs.mkdirSync(d); return { d, file: path.join(d, LOCK_FILE) }; };

  it("release() checks the nonce, not only the pid", () => {
    const { d, file } = fresh();
    const release = acquireLock(d);
    fs.writeFileSync(file, `${process.pid} ${"0".repeat(32)}\n`); // same pid, someone else's lock
    release();
    expect(fs.existsSync(file)).toBe(true);
  });

  it("a starter that judged a lock stale cannot delete the lock another starter took meanwhile", () => {
    const { d, file } = fresh();
    const stale = "999999999 deadbeef\n";
    fs.writeFileSync(file, stale);
    const releaseA = acquireLock(d); // A breaks the stale lock and takes it
    const aContent = fs.readFileSync(file, "utf8");
    breakStale(file, `${file}.breaking`, stale); // B acts on its earlier (stale) reading
    expect(fs.readFileSync(file, "utf8")).toBe(aContent);
    expect(() => acquireLock(d)).toThrow(/another Atrium instance/); // and B then refuses
    releaseA();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("an abandoned breaking mutex is cleared; no temp files are left behind", () => {
    const { d, file } = fresh();
    fs.writeFileSync(file, "999999999 x\n");
    fs.writeFileSync(`${file}.breaking`, "999999999\n");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${file}.breaking`, old, old);
    const release = acquireLock(d);
    expect(fs.readFileSync(file, "utf8").startsWith(`${process.pid} `)).toBe(true);
    release();
    expect(fs.readdirSync(d)).toEqual([]);
  });
});

describe("startAtrium", () => {
  it("refuses a data dir with a space or comma before touching it (agent permission rules embed the path)", async () => {
    const bad = path.join(os.tmpdir(), `atrium bad,${process.pid}`);
    await expect(startAtrium({ ATRIUM_DATA_DIR: bad, ATRIUM_PORT: "0" }, { runner: idle, log: quiet })).rejects.toThrow(/must not contain spaces or commas/);
    expect(fs.existsSync(bad)).toBe(false);
  });

  it("a second start against a locked data dir changes no job/run rows", async () => {
    const s = liveState();
    fs.writeFileSync(path.join(s.dataDir, LOCK_FILE), `${process.ppid}\n`);
    const before = s.snapshot();
    await expect(startAtrium({ ATRIUM_DATA_DIR: s.dataDir, ATRIUM_PORT: "0" }, { runner: idle, log: quiet })).rejects.toThrow(/another Atrium instance/);
    expect(s.snapshot()).toBe(before);
    expect(fs.readFileSync(path.join(s.dataDir, LOCK_FILE), "utf8").trim()).toBe(String(process.ppid));
  });

  it("port in use: fails before recover(), unwinds db and lock", async () => {
    const s = liveState();
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
    const port = (blocker.address() as AddressInfo).port;
    try {
      const before = s.snapshot();
      await expect(startAtrium({ ATRIUM_DATA_DIR: s.dataDir, ATRIUM_PORT: String(port), ATRIUM_LOG_LEVEL: "silent" }, { runner: idle, log: quiet }))
        .rejects.toThrow(/EADDRINUSE/);
      expect(s.snapshot()).toBe(before);
      expect(fs.existsSync(path.join(s.dataDir, LOCK_FILE))).toBe(false);
    } finally { blocker.close(); }
  });

  it("happy path: listens, then recovers; close() releases the lock", async () => {
    const s = liveState();
    const started = await startAtrium({ ATRIUM_DATA_DIR: s.dataDir, ATRIUM_PORT: "0", ATRIUM_LOG_LEVEL: "silent" }, { runner: idle, log: quiet });
    try {
      expect(fs.readFileSync(path.join(s.dataDir, LOCK_FILE), "utf8").split(" ")[0]).toBe(String(process.pid));
      const port = (started.app.server.address() as AddressInfo).port;
      const r = await started.app.inject({ method: "GET", url: "/api/agents/activity", headers: { host: `127.0.0.1:${port}` } });
      expect(r.statusCode).toBe(200); // ready after recover + start
    } finally { await started.close(); }
    expect(fs.existsSync(path.join(s.dataDir, LOCK_FILE))).toBe(false);
    const db = openDb(path.join(s.dataDir, "atrium.db"));
    const job = db.prepare("SELECT status, attempts FROM jobs WHERE id = ?").get(s.jobId) as { status: string; attempts: number };
    db.close();
    expect(job.status).not.toBe("running"); // recover() handled the interrupted job
  });

  it("main.ts exits non-zero and leaves rows untouched when another instance holds the lock", () => {
    const s = liveState();
    fs.writeFileSync(path.join(s.dataDir, LOCK_FILE), `${process.ppid}\n`);
    const before = s.snapshot();
    const r = spawnSync(path.join(ROOT, "node_modules/.bin/tsx"), ["src/server/main.ts"], {
      cwd: ROOT, encoding: "utf8", timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ATRIUM_DATA_DIR: s.dataDir, ATRIUM_PORT: "0" },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/failed to start: another Atrium instance/);
    expect(s.snapshot()).toBe(before);
  }, 40_000);
});
