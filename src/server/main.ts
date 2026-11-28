/**
 * Atrium server entry (see startup.ts for the order: lock → db → listen → recover/start).
 * SIGINT/SIGTERM shut down gracefully; a second signal falls back to Node's default (kill).
 *
 * Env: ATRIUM_DATA_DIR (default ./data), ATRIUM_PORT (default 4317), ATRIUM_CLAUDE_ISOLATION
 * (setting-sources | config-dir, default setting-sources per ADR-001), ATRIUM_LOG_LEVEL (default info).
 * Dev only, honoured only with ATRIUM_DEV=1: ATRIUM_DEV_TOKEN (pins the control token so the Vite dev
 * page can inject it) and ATRIUM_DEV_ORIGIN (extra allowed loopback Origins, e.g. http://localhost:5173).
 */
import { startAtrium } from "./startup";

try {
  const s = await startAtrium(process.env);
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    s.app.log.info(`${signal}: shutting down`);
    s.close().catch((e) => { console.error(`[atrium] error during shutdown: ${(e as Error).message}`); process.exitCode = 1; });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
} catch (e) {
  console.error(`[atrium] failed to start: ${(e as Error).message}`);
  process.exit(1);
}
