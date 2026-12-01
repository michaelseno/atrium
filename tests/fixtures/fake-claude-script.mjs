// Scripted mode of the fake `claude` (e2e). FAKE_CLAUDE_SCRIPT names a JSON file:
//
//   { "steps": { "<role>/<mode>#<subtaskKey>" | "<role>/<mode>" | "<role>": [Response, ...] } }
//
// The role, mode and subtask key are read from the user prompt the engine sends on stdin
// ("## Job\nRole: <role>\nMode: <mode>", "## Subtask\nKey: <key>"), so no test-only runner change
// is needed. The most specific key that exists wins. Responses are consumed in order per key (the
// counter lives in `<script>.state.json`); the last one repeats once the list is exhausted.
//
// Response fields (all optional except what the result contract needs):
//   status, summary, artifacts, findings, question, confidence, data -> the atrium-result block
//   files: { "rel/path": "content" }  written into the cwd (the task worktree) before replying
//   gate: "name"        wait until `<script dir>/gates/<name>` exists before replying
//   hang: true          write `<script dir>/pids/<role>.pid` and never reply (the test kills us)
//   limitResetInSec: n  reply like the CLI does on a usage limit, resetting n seconds from now
//   expectInPrompt: [s] reply `blocked` if any string is missing from the prompt (makes the miss visible)
//
// Every call is appended to `<script>.calls.jsonl` (role, mode, key, argv, cwd, env names, stdin).
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";

// Token usage in the real CLI shape (verified against real runs, design 2026-12-01 R1): `usage` is the
// snake_case aggregate; `modelUsage` is keyed by model id with camelCase counters (cost fields are ignored).
const modelEntry = (model, inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens) => ({
  inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, webSearchRequests: 0, costUSD: 0.0123,
  contextWindow: 200000, maxOutputTokens: 32000, thinkingTokens: 2, canonicalModel: model, provider: "firstParty", costBasis: "list",
});
const usageOf = (input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens) => ({
  input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens,
  output_tokens_details: { thinking_tokens: 2 }, server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
  service_tier: "standard", cache_creation: { ephemeral_1h_input_tokens: cache_creation_input_tokens, ephemeral_5m_input_tokens: 0 },
});
export const FAKE_USAGE = usageOf(10, 5, 1200, 300);
export const FAKE_MODEL_USAGE = { "claude-fake-model": modelEntry("claude-fake-model", 10, 5, 1200, 300) };
export const MULTI_USAGE = usageOf(17, 905, 3400, 500);
export const MULTI_MODEL_USAGE = {
  "claude-fake-small": modelEntry("claude-fake-small", 7, 5, 400, 0),
  "claude-fake-large": modelEntry("claude-fake-large", 10, 900, 3000, 500),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runScript(scriptFile, stdin) {
  const dir = dirname(scriptFile);
  const script = JSON.parse(readFileSync(scriptFile, "utf8"));
  const role = /^Role: (\S+)$/m.exec(stdin)?.[1] ?? "unknown";
  const mode = /^Mode: (\S+)$/m.exec(stdin)?.[1] ?? "unknown";
  const subtask = /^## Subtask\nKey: (\S+)$/m.exec(stdin)?.[1];
  const candidates = [subtask ? `${role}/${mode}#${subtask}` : null, `${role}/${mode}`, role].filter(Boolean);
  const key = candidates.find((k) => script.steps?.[k]) ?? null;

  const stateFile = `${scriptFile}.state.json`;
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
  const n = key ? state[key] ?? 0 : 0;
  if (key) { state[key] = n + 1; writeFileSync(stateFile, JSON.stringify(state)); }
  const list = key ? script.steps[key] : [];
  const r = list[Math.min(n, list.length - 1)];

  const sp = process.argv.indexOf("--setting-sources");
  appendFileSync(`${scriptFile}.calls.jsonl`, JSON.stringify({
    role, mode, subtask: subtask ?? null, key, index: n, at: new Date().toISOString(), cwd: process.cwd(),
    argv: process.argv.slice(2), settingSources: sp >= 0 ? process.argv[sp + 1] : null,
    hasApiKey: "ANTHROPIC_API_KEY" in process.env, configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
    envKeys: Object.keys(process.env).sort(), stdin,
  }) + "\n");

  const out = (o) => process.stdout.write(JSON.stringify(o));
  const reply = (res) => {
    const block = { summary: "scripted", artifacts: [], findings: [], confidence: "high", ...res };
    out({
      type: "result", is_error: false,
      result: `scripted ${role}/${mode}\n\n\`\`\`atrium-result\n${JSON.stringify(block)}\n\`\`\``,
      usage: FAKE_USAGE, modelUsage: FAKE_MODEL_USAGE,
    });
  };

  if (!r) return reply({ status: "blocked", summary: `fake-claude: no scripted response for ${candidates.join(" | ")}` });
  const { files, gate, hang, limitResetInSec, expectInPrompt, ...result } = r;

  for (const [rel, content] of Object.entries(files ?? {})) {
    const p = normalize(rel);
    if (isAbsolute(p) || p.startsWith("..")) throw new Error(`fake-claude: refusing to write ${rel}`);
    mkdirSync(dirname(join(process.cwd(), p)), { recursive: true });
    writeFileSync(join(process.cwd(), p), content);
  }

  if (hang) {
    mkdirSync(join(dir, "pids"), { recursive: true });
    writeFileSync(join(dir, "pids", `${role}.pid`), String(process.pid));
    setInterval(() => {}, 1000);
    return;
  }
  if (gate) {
    const g = join(dir, "gates", gate);
    const deadline = Date.now() + 60_000;
    while (!existsSync(g)) {
      if (Date.now() > deadline) return reply({ status: "blocked", summary: `fake-claude: gate ${gate} never opened` });
      await sleep(50);
    }
  }
  if (limitResetInSec !== undefined) {
    const epoch = Math.floor(Date.now() / 1000) + limitResetInSec;
    out({ type: "result", is_error: true, result: `Claude AI usage limit reached|${epoch}` });
    process.exitCode = 1;
    return;
  }
  const missing = (expectInPrompt ?? []).filter((s) => !stdin.includes(s));
  if (missing.length) return reply({ status: "blocked", summary: `fake-claude: prompt is missing ${JSON.stringify(missing)}` });
  reply(result);
}
