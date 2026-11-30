/**
 * Server startup, in an order that keeps a second launch from touching a live instance's state:
 *   1. validate env → 2. exclusive lockfile in the data dir → 3. open db → 4. bind the port →
 *   5. only then engine.recover() + engine.start().
 * Any failure unwinds what was set up (engine.stop(), server close, db close, lock release).
 * Engine-backed routes answer 503 until step 5 completes.
 */
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { openDb } from "./db/connection";
import { Repo } from "./db/repo";
import { EventBus } from "./events/bus";
import { Engine } from "./engine/scheduler";
import { ClaudeCliRunner } from "./runners/claudeCli";
import type { Runner } from "./runners/types";
import { resolvePaths } from "./config";
import { sweep } from "./attachments/store";
import { MemoryStore } from "./context/memory";
import { assertRuleSafeDataDir } from "./agents/loader";
import { GitHubContext } from "./context/github";
import { buildServer, listenConfig } from "./api/routes";
import { devModeWarnings, resolveControlToken, resolveDevOrigins } from "./api/guard";

export const LOCK_FILE = "atrium.lock";

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Breaking a stale lock is serialized by this short-lived mutex; one older than this is itself stale. */
const BREAK_STALE_MS = 10_000;
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const readOrNull = (f: string) => { try { return fs.readFileSync(f, "utf8"); } catch { return null; } };

/**
 * Take `<dataDir>/atrium.lock` exclusively. The lock holds `<pid> <nonce>` and is created atomically
 * (unique temp file + link(), which fails if the lock exists). A lock whose pid is alive refuses the start.
 * A stale one (dead pid / unreadable) is removed only under the `atrium.lock.breaking` mutex and only if it
 * still has the exact content judged stale, so two starters racing on the same stale lock cannot both win
 * or delete each other's lock. release() removes the lock only if it still holds this pid AND nonce.
 */
export function acquireLock(dataDir: string): () => void {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, LOCK_FILE);
  const breaking = `${file}.breaking`;
  const mine = `${process.pid} ${randomBytes(16).toString("hex")}\n`;
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, mine, { flag: "wx", mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        fs.linkSync(tmp, file);
        return () => { if (readOrNull(file) === mine) { try { fs.unlinkSync(file); } catch { /* gone */ } } };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const seen = readOrNull(file);
      if (seen === null) continue; // vanished meanwhile: retry the link
      const pid = Number.parseInt(seen.trim().split(/\s+/)[0] ?? "", 10);
      if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) {
        throw new Error(`another Atrium instance (pid ${pid}) is using data dir ${dataDir}; stop it first (lock: ${file})`);
      }
      breakStale(file, breaking, seen);
    }
    throw new Error(`could not acquire lock ${file}`);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

/** Remove `file` iff it still contains `stale`, holding the breaking mutex; waits briefly if another starter holds it. */
export function breakStale(file: string, breaking: string, stale: string): void {
  try {
    fs.writeFileSync(breaking, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    try {
      if (Date.now() - fs.statSync(breaking).mtimeMs > BREAK_STALE_MS) fs.unlinkSync(breaking); // crashed breaker
    } catch { /* gone meanwhile */ }
    sleepSync(10);
    return; // caller retries from the top
  }
  try {
    if (readOrNull(file) === stale) fs.unlinkSync(file);
  } finally {
    try { fs.unlinkSync(breaking); } catch { /* ignore */ }
  }
}

export interface Started {
  app: FastifyInstance;
  engine: Engine;
  url: string;
  /** Close server (ends SSE), stop engine, close db, release lock. Idempotent. */
  close(): Promise<void>;
}

export async function startAtrium(env: Record<string, string | undefined>, o: { runner?: Runner; log?: (msg: string) => void } = {}): Promise<Started> {
  const log = o.log ?? ((m: string) => console.error(`[atrium] ${m}`));
  // 1. env (throws before anything is touched)
  const listen = listenConfig(env);
  const isolation = env.ATRIUM_CLAUDE_ISOLATION ?? "setting-sources";
  if (isolation !== "setting-sources" && isolation !== "config-dir") {
    throw new Error(`ATRIUM_CLAUDE_ISOLATION must be setting-sources or config-dir, got ${isolation}`);
  }
  const token = resolveControlToken(env);
  const devOrigins = resolveDevOrigins(env);
  for (const w of devModeWarnings(env)) log(w);

  // 2. lock
  const paths = resolvePaths(env.ATRIUM_DATA_DIR ?? "./data");
  assertRuleSafeDataDir(paths.dataDir); // before the lock: nothing touched yet
  const release = acquireLock(paths.dataDir);
  let db: ReturnType<typeof openDb> | undefined;
  let app: FastifyInstance | undefined;
  let engine: Engine | undefined;
  let engineStarted = false;
  let closed = false;
  let sweepTimer: NodeJS.Timeout | undefined;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (sweepTimer) clearInterval(sweepTimer);
    try {
      if (app) await app.close();
      if (engine && engineStarted) await engine.stop();
    } finally {
      try { db?.close(); } finally { release(); }
    }
  };

  try {
    // 3. db + objects (no engine work yet)
    db = openDb(paths.dbFile);
    const repo = new Repo(db);
    const bus = new EventBus(db);
    const runner = o.runner ?? new ClaudeCliRunner({ isolation, configDir: paths.claudeConfigDir, promptDir: paths.promptDir });
    // One MemoryStore / GitHubContext shared by the engine and the routes (one file mutex, one gh cache).
    const memory = new MemoryStore({ repo, bus, projectsDir: paths.projects });
    const github = new GitHubContext({ repo, bus });
    engine = new Engine({ repo, bus, runner, dataDir: paths.dataDir, memory, github });
    let ready = false;
    app = buildServer({
      repo, bus, engine, memory, github, dataDir: paths.dataDir, port: listen.port, token, devOrigins, isReady: () => ready,
      logger: { level: env.ATRIUM_LOG_LEVEL ?? "info" },
    });

    // 4. port
    await app.listen(listen);

    // 5. engine
    engineStarted = true;
    await engine.recover();
    engine.start();
    ready = true;
    // Unclaimed uploads / crash leftovers: sweep now and hourly (never fatal, never keeps the process alive).
    const runSweep = () => {
      try {
        const r = sweep(repo, paths.attachments);
        if (r.staleRows || r.orphanFiles) app?.log.info(r, "attachment sweep");
      } catch (e) { app?.log.warn({ err: e }, "attachment sweep failed"); }
    };
    runSweep();
    sweepTimer = setInterval(runSweep, 3600_000);
    sweepTimer.unref();
    const url = `http://${listen.host}:${listen.port}`;
    app.log.info(`Atrium listening on ${url}`); // never log the control token
    return { app, engine, url, close };
  } catch (e) {
    await close().catch(() => undefined);
    throw e;
  }
}
