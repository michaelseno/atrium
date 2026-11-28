/**
 * Server startup, in an order that keeps a second launch from touching a live instance's state:
 *   1. validate env → 2. exclusive lockfile in the data dir → 3. open db → 4. bind the port →
 *   5. only then engine.recover() + engine.start().
 * Any failure unwinds what was set up (engine.stop(), server close, db close, lock release).
 * Engine-backed routes answer 503 until step 5 completes.
 */
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { openDb } from "./db/connection";
import { Repo } from "./db/repo";
import { EventBus } from "./events/bus";
import { Engine } from "./engine/scheduler";
import { ClaudeCliRunner } from "./runners/claudeCli";
import type { Runner } from "./runners/types";
import { resolvePaths } from "./config";
import { buildServer, listenConfig } from "./api/routes";
import { devModeWarnings, resolveControlToken, resolveDevOrigins } from "./api/guard";

export const LOCK_FILE = "atrium.lock";

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/**
 * Take `<dataDir>/atrium.lock` exclusively (O_EXCL). A lock held by a live pid refuses the start;
 * a stale one (dead pid / unreadable) is replaced. Returns the release function.
 */
export function acquireLock(dataDir: string): () => void {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
      return () => {
        try { if (fs.readFileSync(file, "utf8").trim() === String(process.pid)) fs.unlinkSync(file); } catch { /* already gone */ }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let pid = NaN;
      try { pid = Number.parseInt(fs.readFileSync(file, "utf8").trim(), 10); } catch { /* vanished meanwhile */ }
      if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) {
        throw new Error(`another Atrium instance (pid ${pid}) is using data dir ${dataDir}; stop it first (lock: ${file})`);
      }
      try { fs.unlinkSync(file); } catch { /* raced: retry */ }
    }
  }
  throw new Error(`could not acquire lock ${file}`);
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
  const release = acquireLock(paths.dataDir);
  let db: ReturnType<typeof openDb> | undefined;
  let app: FastifyInstance | undefined;
  let engine: Engine | undefined;
  let engineStarted = false;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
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
    engine = new Engine({ repo, bus, runner, dataDir: paths.dataDir });
    let ready = false;
    app = buildServer({
      repo, bus, engine, port: listen.port, token, devOrigins, isReady: () => ready,
      logger: { level: env.ATRIUM_LOG_LEVEL ?? "info" },
    });

    // 4. port
    await app.listen(listen);

    // 5. engine
    engineStarted = true;
    await engine.recover();
    engine.start();
    ready = true;
    const url = `http://${listen.host}:${listen.port}`;
    app.log.info(`Atrium listening on ${url}`); // never log the control token
    return { app, engine, url, close };
  } catch (e) {
    await close().catch(() => undefined);
    throw e;
  }
}
