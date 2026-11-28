/**
 * Atrium server entry: open the db, recover the engine, start it, and serve the API + UI on
 * 127.0.0.1:${ATRIUM_PORT ?? 4317}. SIGINT/SIGTERM shut down gracefully.
 *
 * Env: ATRIUM_DATA_DIR (default ./data), ATRIUM_PORT, ATRIUM_CLAUDE_ISOLATION (setting-sources | config-dir,
 * default setting-sources per ADR-001). Dev only: ATRIUM_DEV_TOKEN (pins the control token so the Vite
 * dev page can inject it) and ATRIUM_DEV_ORIGIN (extra allowed loopback Origins, e.g. http://localhost:5173).
 */
import { openDb } from "./db/connection";
import { Repo } from "./db/repo";
import { EventBus } from "./events/bus";
import { Engine } from "./engine/scheduler";
import { ClaudeCliRunner } from "./runners/claudeCli";
import { resolvePaths } from "./config";
import { buildServer, listenConfig } from "./api/routes";
import { resolveControlToken, resolveDevOrigins } from "./api/guard";

async function main(): Promise<void> {
  const env = process.env;
  const listen = listenConfig(env);
  const isolation = env.ATRIUM_CLAUDE_ISOLATION ?? "setting-sources";
  if (isolation !== "setting-sources" && isolation !== "config-dir") {
    throw new Error(`ATRIUM_CLAUDE_ISOLATION must be setting-sources or config-dir, got ${isolation}`);
  }
  const token = resolveControlToken(env);
  const devOrigins = resolveDevOrigins(env);

  const paths = resolvePaths();
  const db = openDb(paths.dbFile);
  const repo = new Repo(db);
  const bus = new EventBus(db);
  const runner = new ClaudeCliRunner({ isolation, configDir: paths.claudeConfigDir, promptDir: paths.promptDir });
  const engine = new Engine({ repo, bus, runner, dataDir: paths.dataDir });

  await engine.recover();
  engine.start();

  const app = buildServer({ repo, bus, engine, port: listen.port, token, devOrigins, logger: { level: env.ATRIUM_LOG_LEVEL ?? "info" } });
  await app.listen(listen);
  // Never log the control token.
  app.log.info(`Atrium listening on http://${listen.host}:${listen.port}${env.ATRIUM_DEV_TOKEN ? " (dev token pinned)" : ""}`);

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    app.log.info(`${signal}: shutting down`);
    try {
      await app.close();      // stop accepting requests, end SSE streams
      await engine.stop();    // stop polling, wait for in-flight jobs
    } catch (e) {
      app.log.error({ err: e }, "error during shutdown");
      process.exitCode = 1;
    } finally {
      db.close();
    }
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((e) => {
  console.error(`[atrium] failed to start: ${(e as Error).message}`);
  process.exit(1);
});
