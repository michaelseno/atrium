#!/usr/bin/env node
// Fake `claude` binary for tests. Scenario via FAKE_CLAUDE_SCENARIO, or a per-role script via
// FAKE_CLAUDE_SCRIPT (e2e, see runScript below; it takes precedence when set).
import { writeFileSync, readFileSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { runScript, FAKE_USAGE, FAKE_MODEL_USAGE, MULTI_USAGE, MULTI_MODEL_USAGE } from "./fake-claude-script.mjs";

if (process.argv.includes("--version")) { process.stdout.write("9.9.9 (Fake Claude)\n"); process.exit(0); }

const scenario = process.env.FAKE_CLAUDE_SCENARIO ?? "ok";
const argvFile = process.env.FAKE_CLAUDE_ARGV_FILE;
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (stdin += c));
process.stdin.on("end", () => {
  if (process.env.FAKE_CLAUDE_SCRIPT) { runScript(process.env.FAKE_CLAUDE_SCRIPT, stdin); return; }
  if (argvFile) {
    const pf = process.argv[process.argv.indexOf("--append-system-prompt-file") + 1];
    let systemPrompt = null, promptMode = null;
    try { systemPrompt = readFileSync(pf, "utf8"); promptMode = statSync(pf).mode & 0o777; } catch {}
    writeFileSync(
      argvFile,
      JSON.stringify({
        argv: process.argv.slice(2),
        stdin,
        systemPrompt,
        promptMode,
        promptFile: pf,
        hasApiKey: "ANTHROPIC_API_KEY" in process.env,
        configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
        envKeys: Object.keys(process.env).sort(),
      }),
    );
  }
  const out = (o) => process.stdout.write(JSON.stringify(o));
  switch (scenario) {
    case "ok":
      out({ type: "result", is_error: false, result: "hello from fake", usage: FAKE_USAGE, modelUsage: FAKE_MODEL_USAGE });
      break;
    case "ok_multi":
      // Two models; the second key has the most output tokens, so it is the primary (model_observed).
      out({ type: "result", is_error: false, result: "hello from fake", usage: MULTI_USAGE, modelUsage: MULTI_MODEL_USAGE });
      break;
    case "error_with_usage":
      // The CLI reports an error result but still bills the tokens.
      out({ type: "result", is_error: true, result: "something failed", usage: FAKE_USAGE, modelUsage: FAKE_MODEL_USAGE });
      break;
    case "limit_with_reset":
      out({ type: "result", is_error: true, result: "Claude AI usage limit reached|1900000000" });
      process.exit(1);
      break;
    case "limit_no_reset":
      out({ type: "result", is_error: true, result: "You've hit your usage limit." });
      break;
    case "crash":
      process.stderr.write("boom\n");
      process.exit(2);
      break;
    case "grandchild": {
      // grandchild inherits stdio pipes and outlives SIGTERM of the direct child
      const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "inherit" });
      writeFileSync(process.env.FAKE_CLAUDE_PID_FILE, String(gc.pid));
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
      break;
    }
    case "orphan": {
      // S8: a grandchild in the same process group that ignores SIGTERM and does NOT hold the pipes;
      // the direct child dies on SIGTERM, so only a later group SIGKILL removes the grandchild.
      const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore" });
      writeFileSync(process.env.FAKE_CLAUDE_PID_FILE, String(gc.pid));
      setInterval(() => {}, 1000);
      break;
    }
    case "flood": {
      // S7: unbounded output.
      const chunk = "x".repeat(64 * 1024);
      const pump = () => { while (process.stdout.write(chunk)) { /* fill the pipe */ } process.stdout.once("drain", pump); };
      pump();
      break;
    }
    case "blocked_denied": {
      // Replay of a real run: the agent guessed test commands outside its allowlist and gave up blocked.
      const result = "Tests could not run.\n\n```atrium-result\n" + JSON.stringify({
        status: "blocked", summary: "pytest is not permitted", artifacts: [], findings: [], confidence: "low",
      }) + "\n```";
      out({ type: "result", is_error: false, result, usage: FAKE_USAGE, modelUsage: FAKE_MODEL_USAGE,
        permission_denials: [
          { tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: "python -m pytest tests/unit -q", description: "Run unit tests" } },
          { tool_name: "Bash", tool_use_id: "toolu_2", tool_input: { command: "pytest tests/unit -q" } },
          { tool_name: "Bash", tool_use_id: "toolu_3", tool_input: { command: "python -m pytest tests/unit -q" } },
          { tool_name: "Write", tool_use_id: "toolu_4", tool_input: { file_path: "/etc/x", content: "y" } },
        ] });
      break;
    }
    case "denied_malformed":
      out({ type: "result", is_error: false, result: "hello from fake", usage: FAKE_USAGE, modelUsage: FAKE_MODEL_USAGE,
        permission_denials: [null, 5, { tool_name: "Bash" }, { tool_name: "Bash", tool_input: { command: 42 } },
          { tool_name: "Bash", tool_input: { command: "  " } }, { tool_name: "Bash", tool_input: "ruff check ." }] });
      break;
    case "denied_not_array":
      out({ type: "result", is_error: false, result: "hello from fake", permission_denials: { tool_name: "Bash" } });
      break;
    case "error_denied":
      out({ type: "result", is_error: true, result: "stopped", permission_denials: [{ tool_name: "Bash", tool_input: { command: "npx vitest" } }] });
      break;
    case "garbage":
      process.stdout.write("not json at all");
      break;
    case "slow":
      setInterval(() => {}, 1000);
      break;
  }
});
