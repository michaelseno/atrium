/**
 * e2e server process: the real startup module (lock → db → listen → recover/start) with the real
 * ClaudeCliRunner pointed at tests/fixtures/fake-claude.mjs. Everything else (env, port, data dir)
 * comes from the environment the test sets. Prints one JSON line `{"port":N}` once ready.
 * SIGTERM/SIGINT shut down gracefully like main.ts; the tests also SIGKILL it to simulate a crash.
 */
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { startAtrium } from "../../../src/server/startup";
import { ClaudeCliRunner } from "../../../src/server/runners/claudeCli";
import { resolvePaths } from "../../../src/server/config";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = path.resolve(here, "../../fixtures/fake-claude.mjs");

try {
  const paths = resolvePaths(process.env.ATRIUM_DATA_DIR ?? "./data");
  const runner = new ClaudeCliRunner({
    bin: FAKE_CLAUDE, isolation: "setting-sources", promptDir: paths.promptDir,
    passEnv: ["FAKE_CLAUDE_SCRIPT"], killGraceMs: 500,
  });
  const s = await startAtrium(process.env, { runner });
  const port = (s.app.server.address() as AddressInfo).port;
  process.stdout.write(`${JSON.stringify({ port })}\n`);
  const shutdown = () => { s.close().then(() => process.exit(0), () => process.exit(1)); };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
} catch (e) {
  console.error(`[e2e-server] failed to start: ${(e as Error).message}`);
  process.exit(1);
}
