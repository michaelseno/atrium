import { spawn } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { detectLimit } from "./limits";
import { buildChildEnv } from "./env";
import type { ModelTokens, RunOutcome, RunRequest, Runner } from "./types";

export interface ClaudeCliOptions {
  bin?: string;
  isolation: "setting-sources" | "config-dir";
  configDir?: string;
  promptDir: string;
  /** Grace between SIGTERM and SIGKILL on timeout (default 5000). */
  killGraceMs?: number;
  /** Extra env var names always allowed through (owner config, tests); see runners/env.ts. */
  passEnv?: string[];
  /** Combined stdout+stderr cap; beyond it the run's process group is killed (default 10 MB, S7). */
  maxOutputBytes?: number;
}

const KILL_GRACE_MS = 5000;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
/** How much of an oversized output is kept as the run's raw output. */
const RAW_KEEP = 64 * 1024;

/**
 * Setting sources loaded by agent runs: none (ADR-001, re-spiked 2026-11-28). Excludes user, project and
 * local settings, so neither ~/.claude nor the target repo's tracked `.claude/settings.json` /
 * `.claude/settings.local.json` can inject hooks, permissions.allow rules, env or apiKeyHelper. The CLI
 * accepts the empty value (verified on v2.1.332).
 */
export const AGENT_SETTING_SOURCES = "";
/** Atrium-owned settings for every agent run: hooks off; no env, no permissions.allow, nothing else. */
export const AGENT_SETTINGS = JSON.stringify({ disableAllHooks: true });

/** A token counter as reported: finite and >= 0, floored; anything else (missing, negative, NaN, string, bool) is 0. */
function counter(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), Number.MAX_SAFE_INTEGER) : 0;
}
const hasTokens = (r: ModelTokens) => r.input + r.output + r.cacheRead + r.cacheCreation > 0;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Per-model token usage of one `claude -p --output-format json` result (design 2026-12-01 §3).
 * `modelUsage` is keyed by model id with camelCase counters; models whose four counters are all 0 are
 * skipped (as in the 008 backfill). When no model row has tokens but the aggregate snake_case `usage`
 * does, one row is attributed to `fallbackModel` (the requested model), else `'unknown'`.
 */
export function parseModelUsage(parsed: unknown, fallbackModel?: string): ModelTokens[] {
  if (!isObject(parsed)) return [];
  const rows: ModelTokens[] = [];
  if (isObject(parsed.modelUsage)) {
    for (const [model, v] of Object.entries(parsed.modelUsage)) {
      if (!isObject(v)) continue;
      const row: ModelTokens = {
        model: model === "" ? "unknown" : model,
        input: counter(v.inputTokens), output: counter(v.outputTokens),
        cacheRead: counter(v.cacheReadInputTokens), cacheCreation: counter(v.cacheCreationInputTokens),
      };
      if (hasTokens(row)) rows.push(row);
    }
  }
  if (rows.length === 0 && isObject(parsed.usage)) {
    const u = parsed.usage;
    const row: ModelTokens = {
      model: fallbackModel || "unknown",
      input: counter(u.input_tokens), output: counter(u.output_tokens),
      cacheRead: counter(u.cache_read_input_tokens), cacheCreation: counter(u.cache_creation_input_tokens),
    };
    if (hasTokens(row)) rows.push(row);
  }
  return rows;
}

/**
 * The run's primary model (`runs.model_observed`): most output tokens; ties -> most input + cache tokens;
 * ties -> lexicographically first id. Mirrors the ORDER BY of the 008 backfill. Empty -> undefined.
 */
export function pickPrimaryModel(rows: readonly ModelTokens[]): string | undefined {
  const rest = (r: ModelTokens) => r.input + r.cacheRead + r.cacheCreation;
  return [...rows].sort((a, b) =>
    b.output - a.output || rest(b) - rest(a) || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))[0]?.model;
}

/** Bound on the denied commands kept per run, and on each command's length (they reach prompts and cards). */
const MAX_DENIED = 20;
const MAX_DENIED_LEN = 500;
const R = "[redacted]";

/**
 * Best-effort removal of credentials from a command line before it is persisted (events, job input,
 * decision cards) or echoed into a prompt: auth headers, secret-named env assignments and flags,
 * URL userinfo, and well-known token shapes. Over-redacting is acceptable; leaking is not.
 */
export function redactSecrets(s: string): string {
  return s
    .replace(/\b(authorization|proxy-authorization|x-api-key|api-key|cookie)(\s*[:=]\s*)("[^"]*"|'[^']*'|(?:(?:bearer|basic|token)\s+)?[^\s"']+)/gi, `$1$2${R}`)
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${R}`)
    .replace(/\b([A-Za-z0-9_]*(?:token|secret|passw(?:or)?d|api_?key|access_?key|private_?key|credentials?)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi, `$1=${R}`)
    .replace(/(--?(?:token|password|passwd|secret|api-?key|access-?key|auth)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi, `$1${R}`)
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${R}@`)
    .replace(/\b(?:gh[pousr]_\w{8,}|github_pat_\w{8,}|sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16})\b/g, R)
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, R);
}

/**
 * Bash commands the CLI refused in one run, from the result's `permission_denials` array
 * (`[{ tool_name: "Bash", tool_input: { command } }]`). Other tools and malformed entries are ignored;
 * duplicates are dropped, order kept, bounded by MAX_DENIED / MAX_DENIED_LEN.
 */
export function parseDeniedCommands(parsed: unknown): string[] {
  if (!isObject(parsed) || !Array.isArray(parsed.permission_denials)) return [];
  const out: string[] = [];
  for (const d of parsed.permission_denials) {
    if (!isObject(d) || d.tool_name !== "Bash" || !isObject(d.tool_input)) continue;
    const cmd = d.tool_input.command;
    if (typeof cmd !== "string" || !cmd.trim()) continue;
    const c = redactSecrets(cmd.trim()).slice(0, MAX_DENIED_LEN); // redact before truncating: a cut must not expose a partial secret's context
    if (!out.includes(c)) out.push(c);
    if (out.length >= MAX_DENIED) break;
  }
  return out;
}

/**
 * Runs `claude -p`. Never uses --bare and never forwards ANTHROPIC_API_KEY,
 * either of which would bypass the subscription login (ADR-001).
 */
export class ClaudeCliRunner implements Runner {
  readonly id = "claude-cli" as const;
  private readonly bin: string;

  constructor(private readonly opts: ClaudeCliOptions) {
    this.bin = opts.bin ?? "claude";
  }

  private version: Promise<string | null> | undefined;
  /** `claude --version`, cached per runner; null when it cannot be read. */
  cliVersion(): Promise<string | null> {
    this.version ??= new Promise((resolve) => {
      execFile(this.bin, ["--version"], { timeout: 10_000, env: buildChildEnv(this.opts.passEnv ?? []) }, (err, stdout) => {
        const v = String(stdout ?? "").trim().split("\n")[0];
        resolve(err || !v ? null : v.slice(0, 100));
      });
    });
    return this.version;
  }

  async run(req: RunRequest): Promise<RunOutcome> {
    if (this.opts.isolation === "config-dir" && !this.opts.configDir) {
      return { kind: "error", message: "config-dir isolation requires configDir", raw: "" };
    }
    const promptDir = resolvePath(this.opts.promptDir);
    mkdirSync(promptDir, { recursive: true });
    const promptFile = join(promptDir, `system-${randomUUID()}.md`);
    writeFileSync(promptFile, req.system, { encoding: "utf8", mode: 0o600 });

    const args = [
      "-p",
      "--output-format", "json",
      "--model", req.model,
      "--append-system-prompt-file", promptFile,
      "--allowedTools", req.allowedTools.join(","),
      "--disallowedTools", req.disallowedTools.join(","),
      "--strict-mcp-config",
      // Both isolation modes: no settings files at all, only Atrium's own (I1).
      "--setting-sources", AGENT_SETTING_SOURCES,
      "--settings", AGENT_SETTINGS,
    ];
    // Allow-list only (never ANTHROPIC_API_KEY / CLAUDE_CONFIG_DIR from the parent).
    const env = buildChildEnv([...(this.opts.passEnv ?? []), ...(req.projectEnv ?? [])]);
    if (this.opts.isolation === "config-dir") env.CLAUDE_CONFIG_DIR = this.opts.configDir;

    const started = Date.now();
    return new Promise<RunOutcome>((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;

      const child = spawn(this.bin, args, { cwd: req.cwd, env, stdio: ["pipe", "pipe", "pipe"], shell: false, detached: true });

      const finish = (o: RunOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
        // S8: a pending group SIGKILL (after timeout/abort) is NOT cancelled when the direct child exits
        // early: descendants that ignored SIGTERM must still die.
        try { unlinkSync(promptFile); } catch { /* already gone */ }
        resolve(o);
      };

      const killGroup = (sig: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, sig);
        } catch {
          try { child.kill(sig); } catch { /* already dead */ }
        }
      };

      let aborted = false;
      const stop = (why: "timeout" | "aborted") => {
        if (timedOut || aborted || killTimer) return; // already stopping
        if (why === "timeout") timedOut = true; else aborted = true;
        killGroup("SIGTERM");
        killTimer = setTimeout(() => {
          killGroup("SIGKILL");
          child.stdout.destroy();
          child.stderr.destroy();
          finish({ kind: "error", message: why, raw: stdout + (stderr ? `\n${stderr}` : "") });
        }, this.opts.killGraceMs ?? KILL_GRACE_MS);
      };
      const timer = setTimeout(() => stop("timeout"), req.timeoutMs);
      const onAbort = () => { clearTimeout(timer); stop("aborted"); };
      if (req.signal?.aborted) queueMicrotask(onAbort);
      else req.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      // S7: cap the combined output; a flood kills the whole group at once (no grace needed).
      const maxOut = this.opts.maxOutputBytes ?? MAX_OUTPUT_BYTES;
      let outBytes = 0;
      const take = (which: "out" | "err") => (c: string) => {
        if (settled) return;
        outBytes += Buffer.byteLength(c);
        if (outBytes > maxOut) {
          killGroup("SIGKILL");
          child.stdout.destroy();
          child.stderr.destroy();
          const raw = (stdout + (stderr ? `\n${stderr}` : "")).slice(0, RAW_KEEP);
          return finish({ kind: "error", message: `output too large (over ${maxOut} bytes); run killed`, raw });
        }
        if (which === "out") stdout += c; else stderr += c;
      };
      child.stdout.on("data", take("out"));
      child.stderr.on("data", take("err"));
      child.stdin.on("error", () => {}); // EPIPE if child exits early
      child.on("error", (e) => finish({ kind: "error", message: `spawn failed: ${e.message}`, raw: stderr }));

      child.on("close", (code) => {
        const raw = stdout + (stderr ? `\n${stderr}` : "");
        if (timedOut) return finish({ kind: "error", message: "timeout", raw });
        if (aborted) return finish({ kind: "error", message: "aborted", raw });
        const durationMs = Date.now() - started;

        let parsed: { result?: unknown; is_error?: unknown; usage?: unknown } | null = null;
        try {
          const p = JSON.parse(stdout);
          if (p && typeof p === "object") parsed = p;
        } catch {
          parsed = null;
        }
        const text = typeof parsed?.result === "string" ? parsed.result : "";
        // Tokens were spent whenever the CLI reported them, even on an error result (owner decision, §addendum 5).
        const modelUsage = parseModelUsage(parsed, req.model);
        const denied = parseDeniedCommands(parsed);
        const withUsage = { ...(modelUsage.length ? { modelUsage } : {}), ...(denied.length ? { deniedCommands: denied } : {}) };

        const failed = code !== 0 || parsed?.is_error === true;
        if (failed) {
          const lim = detectLimit(`${text}\n${raw}`, new Date());
          if (lim.hit) return finish({ kind: "limit", resetAt: lim.resetAt, raw });
          return finish({
            kind: "error",
            message: code !== 0 ? `exit code ${code}` : text || "claude reported an error",
            raw, ...withUsage,
          });
        }
        if (!parsed || typeof parsed.result !== "string") {
          return finish({ kind: "error", message: "unparseable claude output", raw, ...withUsage });
        }
        const usage = parsed.usage && typeof parsed.usage === "object" ? parsed.usage : undefined;
        // Primary model among the reported ones; when none reported tokens, the first reported id (as before).
        const mu = (parsed as { modelUsage?: unknown }).modelUsage;
        const reported = isObject(mu) ? Object.keys(mu) : [];
        const modelObserved = pickPrimaryModel(modelUsage.filter((r) => reported.includes(r.model))) ?? reported[0];
        finish({ kind: "ok", text, raw, ...(usage ? { usage } : {}), ...(modelObserved ? { modelObserved } : {}), ...withUsage, durationMs });
      });

      child.stdin.end(req.user);
    });
  }
}
