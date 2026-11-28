import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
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
