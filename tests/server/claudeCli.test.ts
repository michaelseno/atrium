import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ClaudeCliRunner } from "../../src/server/runners/claudeCli";
import type { RunRequest } from "../../src/server/runners/types";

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
  new ClaudeCliRunner({ bin: FAKE, isolation: "setting-sources", promptDir: join(dir, "prompts"), ...over });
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
    const { argv: a, stdin } = argv();
    expect(a).toContain("-p");
    expect(a).not.toContain("--bare");
    expect(a[a.indexOf("--output-format") + 1]).toBe("json");
    expect(a[a.indexOf("--setting-sources") + 1]).toBe("project,local");
    expect(a).toContain("--strict-mcp-config");
    expect(a[a.indexOf("--allowedTools") + 1]).toBe("Read,Edit");
    expect(a[a.indexOf("--disallowedTools") + 1]).toBe("Bash(git push:*)");
    const f = a[a.indexOf("--append-system-prompt-file") + 1];
    expect(f.startsWith(join(dir, "prompts"))).toBe(true);
    expect(readFileSync(f, "utf8")).toBe("SYS PROMPT");
    expect(stdin).toBe("do the thing");
  });

  it("passes model flag", async () => {
    await runner().run(req({ model: "sonnet" }));
    const a = argv().argv;
    expect(a[a.indexOf("--model") + 1]).toBe("sonnet");
  });

  it("config-dir mode sets CLAUDE_CONFIG_DIR and omits --setting-sources", async () => {
    await runner({ isolation: "config-dir", configDir: join(dir, "cfg") }).run(req());
    const r = argv();
    expect(r.argv).not.toContain("--setting-sources");
    expect(r.configDir).toBe(join(dir, "cfg"));
  });

  it("never passes ANTHROPIC_API_KEY to the child", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
    await runner().run(req());
    expect(argv().hasApiKey).toBe(false);
  });

  it("returns ok with result text and usage", async () => {
    const o = await runner().run(req());
    expect(o.kind).toBe("ok");
    if (o.kind !== "ok") return;
    expect(o.text).toBe("hello from fake");
    expect(o.usage).toEqual({ input_tokens: 10, output_tokens: 5 });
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

  it("writes system prompt file into promptDir", async () => {
    await runner().run(req());
    expect(readdirSync(join(dir, "prompts")).length).toBeGreaterThan(0);
  });
});
