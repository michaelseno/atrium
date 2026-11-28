import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT } from "./world";

/** The e2e drives the served UI page (token meta tag), so the UI must be built. */
export default function setup(): void {
  if (fs.existsSync(path.join(ROOT, "dist/web/index.html"))) return;
  const r = spawnSync(path.join(ROOT, "node_modules/.bin/vite"), ["build", "--logLevel", "warn"], { cwd: ROOT, encoding: "utf8", timeout: 120_000 });
  if (r.status !== 0) throw new Error(`vite build failed: ${r.stderr}${r.stdout}`);
}
