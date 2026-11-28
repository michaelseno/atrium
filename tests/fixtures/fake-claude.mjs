#!/usr/bin/env node
// Fake `claude` binary for tests. Scenario via FAKE_CLAUDE_SCENARIO.
import { writeFileSync } from "node:fs";

const scenario = process.env.FAKE_CLAUDE_SCENARIO ?? "ok";
const argvFile = process.env.FAKE_CLAUDE_ARGV_FILE;
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (stdin += c));
process.stdin.on("end", () => {
  if (argvFile) {
    writeFileSync(
      argvFile,
      JSON.stringify({
        argv: process.argv.slice(2),
        stdin,
        hasApiKey: "ANTHROPIC_API_KEY" in process.env,
        configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
      }),
    );
  }
  const out = (o) => process.stdout.write(JSON.stringify(o));
  switch (scenario) {
    case "ok":
      out({ type: "result", is_error: false, result: "hello from fake", usage: { input_tokens: 10, output_tokens: 5 } });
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
    case "slow":
      setInterval(() => {}, 1000);
      break;
  }
});
