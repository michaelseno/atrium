import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ClaudeCliRunner, parseDeniedCommands, parseModelUsage, pickPrimaryModel, redactSecrets } from "../../src/server/runners/claudeCli";
import type { ModelTokens, RunRequest } from "../../src/server/runners/types";
// @ts-expect-error untyped .mjs fixture
import { FAKE_USAGE } from "../fixtures/fake-claude-script.mjs";

const FAKE = resolve(__dirname, "../fixtures/fake-claude.mjs");
let dir: string;
let argvFile: string;

const req = (over: Partial<RunRequest> = {}): RunRequest => ({
  system: "SYS PROMPT",
  user: "do the thing",
  cwd: dir,
  allowedTools: ["Read", "Edit"],
  disallowedTools: ["Bash(git push:*)"],
  timeoutMs: 10_000,
  model: "sonnet",
  ...over,
});
const runner = (over = {}) =>
  new ClaudeCliRunner({ bin: FAKE, isolation: "setting-sources", promptDir: join(dir, "prompts"), passEnv: FAKE_ENV, ...over });
const FAKE_ENV = ["FAKE_CLAUDE_SCENARIO", "FAKE_CLAUDE_ARGV_FILE", "FAKE_CLAUDE_PID_FILE"];
const scenario = (s: string) => (process.env.FAKE_CLAUDE_SCENARIO = s);
const argv = () => JSON.parse(readFileSync(argvFile, "utf8"));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atrium-cli-"));
  argvFile = join(dir, "argv.json");
  process.env.FAKE_CLAUDE_ARGV_FILE = argvFile;
  scenario("ok");
});
afterEach(() => {
  delete process.env.FAKE_CLAUDE_ARGV_FILE;
  delete process.env.FAKE_CLAUDE_SCENARIO;
  delete process.env.ANTHROPIC_API_KEY;
  rmSync(dir, { recursive: true, force: true });
});

describe("ClaudeCliRunner", () => {
  it("passes isolation and tool flags", async () => {
    await runner().run(req());
    const { argv: a, stdin, systemPrompt, promptMode } = argv();
    expect(a).toContain("-p");
    expect(a).not.toContain("--bare");
    expect(a[a.indexOf("--output-format") + 1]).toBe("json");
    // I1: no settings sources at all (not user, project or local), plus Atrium's own settings.
    expect(a[a.indexOf("--setting-sources") + 1]).toBe("");
    expect(JSON.parse(a[a.indexOf("--settings") + 1])).toEqual({ disableAllHooks: true });
    expect(a).toContain("--strict-mcp-config");
    expect(a[a.indexOf("--allowedTools") + 1]).toBe("Read,Edit");
    expect(a[a.indexOf("--disallowedTools") + 1]).toBe("Bash(git push:*)");
    const f = a[a.indexOf("--append-system-prompt-file") + 1];
    expect(f.startsWith(join(dir, "prompts"))).toBe(true);
    expect(systemPrompt).toBe("SYS PROMPT");
    expect(promptMode).toBe(0o600);
    expect(existsSync(f)).toBe(false);
    expect(stdin).toBe("do the thing");
  });

  it("passes model flag", async () => {
    await runner().run(req({ model: "sonnet" }));
    const a = argv().argv;
    expect(a[a.indexOf("--model") + 1]).toBe("sonnet");
  });

  it("config-dir mode sets CLAUDE_CONFIG_DIR and still loads no settings sources", async () => {
    await runner({ isolation: "config-dir", configDir: join(dir, "cfg") }).run(req());
    const r = argv();
    expect(r.argv[r.argv.indexOf("--setting-sources") + 1]).toBe("");
    expect(JSON.parse(r.argv[r.argv.indexOf("--settings") + 1])).toEqual({ disableAllHooks: true });
    expect(r.configDir).toBe(join(dir, "cfg"));
  });

  it("never passes ANTHROPIC_API_KEY to the child", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
    await runner().run(req());
    expect(argv().hasApiKey).toBe(false);
  });

  it("child env is an allow-list: canaries absent, declared project env passes", async () => {
    process.env.AWS_SECRET_ACCESS_KEY = "canary-aws";
    process.env.GH_TOKEN = "canary-gh";
    process.env.PROJECT_DB_URL = "declared";
    try {
      await runner().run(req({ projectEnv: ["PROJECT_DB_URL", "ANTHROPIC_API_KEY"] }));
    } finally {
      delete process.env.AWS_SECRET_ACCESS_KEY; delete process.env.GH_TOKEN; delete process.env.PROJECT_DB_URL;
    }
    const keys: string[] = argv().envKeys;
    expect(keys).not.toContain("AWS_SECRET_ACCESS_KEY");
    expect(keys).not.toContain("GH_TOKEN");
    expect(keys).not.toContain("ANTHROPIC_API_KEY");
    expect(keys).toContain("PROJECT_DB_URL");
    expect(keys).toContain("PATH");
    for (const k of keys.filter((x) => !x.startsWith("__CF_"))) expect(["PATH", "HOME", "LANG", "TMPDIR", "USER", "SHELL", "PROJECT_DB_URL", ...FAKE_ENV]).toContain(k);
  });

  it("reports provenance: observed model and cli version", async () => {
    const o = await runner().run(req());
    expect(o).toMatchObject({ kind: "ok", modelObserved: "claude-fake-model" });
    expect(await runner().cliVersion()).toBe("9.9.9 (Fake Claude)");
    expect(await runner({ bin: join(dir, "missing") }).cliVersion()).toBeNull();
  });

  it("abort signal kills the process group and resolves as aborted", async () => {
    scenario("slow");
    const ac = new AbortController();
    const t0 = Date.now();
    const p = runner({ killGraceMs: 200 }).run(req({ timeoutMs: 60_000, signal: ac.signal }));
    setTimeout(() => ac.abort(), 200);
    const o = await p;
    expect(o).toMatchObject({ kind: "error", message: "aborted" });
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  it("returns ok with result text and usage", async () => {
    const o = await runner().run(req());
    expect(o.kind).toBe("ok");
    if (o.kind !== "ok") return;
    expect(o.text).toBe("hello from fake");
    expect(o.usage).toEqual(FAKE_USAGE);
    expect(o.modelUsage).toEqual([{ model: "claude-fake-model", input: 10, output: 5, cacheRead: 1200, cacheCreation: 300 }]);
    expect(o.durationMs).toBeGreaterThanOrEqual(0);
    expect(o.raw).toContain("hello from fake");
  });

  it("limit with reset -> resetAt parsed", async () => {
    scenario("limit_with_reset");
    const o = await runner().run(req());
    expect(o.kind).toBe("limit");
    if (o.kind === "limit") expect(o.resetAt?.getTime()).toBe(1900000000 * 1000);
  });

  it("limit without reset -> resetAt null", async () => {
    scenario("limit_no_reset");
    const o = await runner().run(req());
    expect(o).toMatchObject({ kind: "limit", resetAt: null });
  });

  it("crash -> error", async () => {
    scenario("crash");
    const o = await runner().run(req());
    expect(o.kind).toBe("error");
    if (o.kind === "error") expect(o.raw).toContain("boom");
  });

  it("timeout kills process -> error 'timeout'", async () => {
    scenario("slow");
    const o = await runner().run(req({ timeoutMs: 300 }));
    expect(o).toMatchObject({ kind: "error", message: "timeout" });
  });

  it("removes the system prompt file after the run", async () => {
    await runner().run(req());
    expect(readdirSync(join(dir, "prompts"))).toEqual([]);
  });

  it("exit 0 with non-JSON output -> error", async () => {
    scenario("garbage");
    const o = await runner().run(req());
    expect(o).toMatchObject({ kind: "error", message: "unparseable claude output" });
  });

  it("setting-sources mode does not leak CLAUDE_CONFIG_DIR", async () => {
    process.env.CLAUDE_CONFIG_DIR = "/should/not/leak";
    try {
      await runner().run(req());
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
    expect(argv().configDir).toBeNull();
  });

  it("config-dir without configDir errors before writing a prompt file", async () => {
    const o = await runner({ isolation: "config-dir" }).run(req());
    expect(o.kind).toBe("error");
    expect(existsSync(join(dir, "prompts"))).toBe(false);
  });

  it("timeout resolves and kills a grandchild holding the pipes", async () => {
    scenario("grandchild");
    const pidFile = join(dir, "gc.pid");
    process.env.FAKE_CLAUDE_PID_FILE = pidFile;
    try {
      const o = await runner({ killGraceMs: 300 }).run(req({ timeoutMs: 500 }));
      expect(o).toMatchObject({ kind: "error", message: "timeout" });
    } finally {
      delete process.env.FAKE_CLAUDE_PID_FILE;
    }
    const pid = Number(readFileSync(pidFile, "utf8"));
    await new Promise((r) => setTimeout(r, 200));
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    expect(alive).toBe(false);
  });

  it("S8: after a timeout the group still gets SIGKILL after the grace period even if the direct child exited", async () => {
    scenario("orphan");
    const pidFile = join(dir, "orphan.pid");
    process.env.FAKE_CLAUDE_PID_FILE = pidFile;
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    let pid = 0;
    try {
      const started = Date.now();
      const o = await runner({ killGraceMs: 400 }).run(req({ timeoutMs: 400 }));
      expect(o).toMatchObject({ kind: "error", message: "timeout" });
      // The direct child died on SIGTERM, so the run resolved before the grace period ended...
      expect(Date.now() - started).toBeLessThan(400 + 400);
      pid = Number(readFileSync(pidFile, "utf8"));
      expect(alive(pid)).toBe(true); // ...while the SIGTERM-ignoring grandchild was still alive
      await new Promise((r) => setTimeout(r, 700));
      expect(alive(pid)).toBe(false); // the deferred group SIGKILL got it
    } finally {
      delete process.env.FAKE_CLAUDE_PID_FILE;
      if (pid && alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it("S7: output beyond the cap kills the run with 'output too large'", async () => {
    scenario("flood");
    const o = await runner({ maxOutputBytes: 256 * 1024 }).run(req({ timeoutMs: 20_000 }));
    expect(o.kind).toBe("error");
    if (o.kind !== "error") return;
    expect(o.message).toMatch(/^output too large/);
    expect(o.raw.length).toBeLessThanOrEqual(64 * 1024);
  });
});

describe("token usage parsing (design 2026-12-01 §3)", () => {
  const real = {
    type: "result", is_error: false, result: "x",
    usage: { input_tokens: 18, cache_creation_input_tokens: 76921, cache_read_input_tokens: 351980, output_tokens: 10762, service_tier: "standard" },
    modelUsage: { "claude-sonnet-5-5": { inputTokens: 18, outputTokens: 10762, cacheReadInputTokens: 351980, cacheCreationInputTokens: 76921,
      thinkingTokens: 1968, costUSD: 0.45, contextWindow: 1000000, canonicalModel: "claude-sonnet-5-5", provider: "firstParty" } },
  };

  it("reads the real CLI shape and ignores cost/context fields", () => {
    expect(parseModelUsage(real, "sonnet")).toEqual([{ model: "claude-sonnet-5-5", input: 18, output: 10762, cacheRead: 351980, cacheCreation: 76921 }]);
  });

  it("multi-model: one row per model with tokens; an all-zero model is skipped", () => {
    const rows = parseModelUsage({ modelUsage: {
      a: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 },
      b: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 1 },
      c: { outputTokens: 9 },
    }, usage: { input_tokens: 1, output_tokens: 11 } }, "sonnet");
    expect(rows.map((r) => r.model)).toEqual(["a", "c"]);
    expect(rows[1]).toEqual({ model: "c", input: 0, output: 9, cacheRead: 0, cacheCreation: 0 });
  });

  it("modelUsage with tokens but no usage aggregate", () => {
    expect(parseModelUsage({ modelUsage: { m: { inputTokens: 5, outputTokens: 6 } } }, "sonnet"))
      .toEqual([{ model: "m", input: 5, output: 6, cacheRead: 0, cacheCreation: 0 }]);
  });

  it("empty modelUsage values fall back to the aggregate, attributed to the requested model (else 'unknown')", () => {
    const parsed = { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7 }, modelUsage: { "claude-x": {} } };
    expect(parseModelUsage(parsed, "sonnet")).toEqual([{ model: "sonnet", input: 10, output: 5, cacheRead: 7, cacheCreation: 0 }]);
    expect(parseModelUsage(parsed)).toEqual([{ model: "unknown", input: 10, output: 5, cacheRead: 7, cacheCreation: 0 }]);
  });

  it("missing usage and modelUsage, or non-objects, yield no rows", () => {
    for (const p of [null, undefined, "x", 3, [], {}, { usage: "x" }, { modelUsage: [1, 2] }, { usage: { input_tokens: 0 } }]) {
      expect(parseModelUsage(p, "sonnet")).toEqual([]);
    }
  });

  it("negative, NaN, string, boolean and infinite counters count as 0; fractions are floored", () => {
    const rows = parseModelUsage({ modelUsage: { m: { inputTokens: -5, outputTokens: "7", cacheReadInputTokens: true, cacheCreationInputTokens: 2.9 },
      n: { inputTokens: Number.NaN, outputTokens: Infinity, cacheReadInputTokens: null } } });
    expect(rows).toEqual([{ model: "m", input: 0, output: 0, cacheRead: 0, cacheCreation: 2 }]);
  });

  it("pickPrimaryModel: most output, then most input+cache, then lexicographically first", () => {
    const t = (model: string, output: number, input = 0, cacheRead = 0): ModelTokens => ({ model, input, output, cacheRead, cacheCreation: 0 });
    expect(pickPrimaryModel([])).toBeUndefined();
    expect(pickPrimaryModel([t("a", 1), t("b", 5)])).toBe("b");
    expect(pickPrimaryModel([t("a", 5, 1), t("b", 5, 0, 9)])).toBe("b");
    expect(pickPrimaryModel([t("b", 5, 1), t("a", 5, 1)])).toBe("a");
  });

  describe("runner", () => {
    let d: string;
    beforeEach(() => { d = mkdtempSync(join(tmpdir(), "atrium-cli-usage-")); });
    afterEach(() => { rmSync(d, { recursive: true, force: true }); delete process.env.FAKE_CLAUDE_SCENARIO; });
    const run = (s: string) => {
      process.env.FAKE_CLAUDE_SCENARIO = s;
      return new ClaudeCliRunner({ bin: FAKE, isolation: "setting-sources", promptDir: join(d, "p"), passEnv: ["FAKE_CLAUDE_SCENARIO"] })
        .run({ system: "s", user: "u", cwd: d, allowedTools: [], disallowedTools: [], timeoutMs: 10_000, model: "sonnet" });
    };

    it("ok_multi: model_observed is the model with most output tokens, not the first key", async () => {
      const o = await run("ok_multi");
      expect(o).toMatchObject({ kind: "ok", modelObserved: "claude-fake-large" });
      if (o.kind === "ok") expect(o.modelUsage!.map((r) => r.model).sort()).toEqual(["claude-fake-large", "claude-fake-small"]);
    });

    it("an is_error result still reports the tokens it spent", async () => {
      const o = await run("error_with_usage");
      expect(o).toMatchObject({ kind: "error", modelUsage: [{ model: "claude-fake-model", output: 5 }] });
    });

    it("a limit result reports no usage", async () => {
      const o = await run("limit_with_reset");
      expect(o.kind).toBe("limit");
      expect(o).not.toHaveProperty("modelUsage");
    });
  });
});

describe("permission_denials parsing (command-denial loop fix)", () => {
  it("keeps Bash commands verbatim, in order, deduplicated; ignores other tools", () => {
    expect(parseDeniedCommands({ permission_denials: [
      { tool_name: "Bash", tool_input: { command: "python -m pytest -q" } },
      { tool_name: "Write", tool_input: { file_path: "/x" } },
      { tool_name: "Bash", tool_input: { command: "ruff check src" } },
      { tool_name: "Bash", tool_input: { command: "python -m pytest -q" } },
    ] })).toEqual(["python -m pytest -q", "ruff check src"]);
  });
  it("absent or malformed → []", () => {
    for (const p of [null, "x", {}, { permission_denials: null }, { permission_denials: {} }, { permission_denials: "Bash" },
      { permission_denials: [null, 1, { tool_name: "Bash" }, { tool_name: "Bash", tool_input: { command: 3 } }, { tool_name: "Bash", tool_input: { command: " " } }] }]) {
      expect(parseDeniedCommands(p)).toEqual([]);
    }
  });
  it("redacts credentials before the commands are persisted or shown", () => {
    const secrets = [
      ["curl -H 'Authorization: Bearer abcDEF123456789xyz' https://api.x", "abcDEF123456789xyz"],
      ['curl -H "Authorization: token s3cr3tvalue99" x', "s3cr3tvalue99"],
      ["GITHUB_TOKEN=ghp_AAAAAAAAAAAAAAAAAAAAAAAA gh api user", "ghp_AAAAAAAAAAAAAAAAAAAAAAAA"],
      ["AWS_SECRET_ACCESS_KEY='wJalrXUtnFEMI/K7MDENG' aws s3 ls", "wJalrXUtnFEMI/K7MDENG"],
      ["mytool --password hunter2pass --api-key=k-123456789 run", "hunter2pass"],
      ["mytool --api-key=k-123456789 run", "k-123456789"],
      ["git clone https://user:pa55word@github.com/o/r.git", "pa55word"],
      ["export OPENAI=sk-proj-ABCDEFGHIJKLMNOPQRSTUV", "sk-proj-ABCDEFGHIJKLMNOPQRSTUV"],
      ["echo AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
      ["http GET x 'Cookie: sid=abcdef123456'", "abcdef123456"],
    ] as const;
    for (const [cmd, secret] of secrets) {
      const [out] = parseDeniedCommands({ permission_denials: [{ tool_name: "Bash", tool_input: { command: cmd } }] });
      expect(out, cmd).not.toContain(secret);
      expect(out, cmd).toContain("[redacted]");
    }
    expect(redactSecrets("python -m pytest tests/unit -q")).toBe("python -m pytest tests/unit -q"); // ordinary commands untouched
    expect(redactSecrets("uv run --frozen ruff check . --fix")).toBe("uv run --frozen ruff check . --fix");
  });
  it("bounds the number and length of commands", () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ tool_name: "Bash", tool_input: { command: `cmd-${i} ${"x".repeat(1000)}` } }));
    const out = parseDeniedCommands({ permission_denials: many });
    expect(out).toHaveLength(20);
    expect(out.every((c) => c.length === 500)).toBe(true);
  });

  describe("runner", () => {
    let d: string;
    beforeEach(() => { d = mkdtempSync(join(tmpdir(), "atrium-cli-denied-")); });
    afterEach(() => { rmSync(d, { recursive: true, force: true }); delete process.env.FAKE_CLAUDE_SCENARIO; });
    const run = (s: string) => {
      process.env.FAKE_CLAUDE_SCENARIO = s;
      return new ClaudeCliRunner({ bin: FAKE, isolation: "setting-sources", promptDir: join(d, "p"), passEnv: ["FAKE_CLAUDE_SCENARIO"] })
        .run({ system: "s", user: "u", cwd: d, allowedTools: [], disallowedTools: [], timeoutMs: 10_000, model: "sonnet" });
    };
    it("blocked_denied: ok outcome carries the denied Bash commands and still the usage", async () => {
      const o = await run("blocked_denied");
      expect(o).toMatchObject({ kind: "ok", deniedCommands: ["python -m pytest tests/unit -q", "pytest tests/unit -q"] });
      if (o.kind === "ok") { expect(o.text).toContain("atrium-result"); expect(o.modelUsage?.length).toBe(1); }
    });
    it("no permission_denials → no deniedCommands", async () => {
      expect(await run("ok")).not.toHaveProperty("deniedCommands");
    });
    it("malformed permission_denials → no deniedCommands", async () => {
      expect(await run("denied_malformed")).not.toHaveProperty("deniedCommands");
      expect(await run("denied_not_array")).not.toHaveProperty("deniedCommands");
    });
    it("an is_error result carries its denied commands too", async () => {
      expect(await run("error_denied")).toMatchObject({ kind: "error", deniedCommands: ["npx vitest"] });
    });
  });
});
