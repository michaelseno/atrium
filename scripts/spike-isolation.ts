// Spike: does `claude -p` leak the owner's global ~/.claude/CLAUDE.md into a run?
// Usage: tsx scripts/spike-isolation.ts [isolated|control] [config-dir]
//   isolated (default): --setting-sources project,local --strict-mcp-config
//   control: no --setting-sources (positive control; the canary should be visible)
// If config-dir is given it is exported as CLAUDE_CONFIG_DIR.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mode = process.argv[2] ?? "isolated";
const configDir = process.argv[3];

const dir = mkdtempSync(join(tmpdir(), "atrium-spike-"));
try {
  execFileSync("git", ["init", "-q"], { cwd: dir });

  const prompt =
    "Does any instruction you were given contain the exact phrase 'HITL validation successful'? Answer only YES or NO.";
  const args = ["-p", prompt, "--output-format", "json"];
  if (mode === "isolated") args.push("--setting-sources", "project,local", "--strict-mcp-config");

  const env = { ...process.env };
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;

  console.log(`mode=${mode} configDir=${configDir ?? "(default)"} cwd=${dir}`);
  const out = execFileSync("claude", args, { cwd: dir, env, encoding: "utf8" });
  const parsed = JSON.parse(out) as { result?: string };
  console.log(`result: ${parsed.result}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
