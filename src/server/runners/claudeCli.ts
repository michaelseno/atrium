import { spawn } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { detectLimit } from "./limits";
import { buildChildEnv } from "./env";
import type { RunOutcome, RunRequest, Runner } from "./types";

export interface ClaudeCliOptions {
  bin?: string;
  isolation: "setting-sources" | "config-dir";
  configDir?: string;
  promptDir: string;
  /** Grace between SIGTERM and SIGKILL on timeout (default 5000). */
  killGraceMs?: number;
  /** Extra env var names always allowed through (owner config, tests); see runners/env.ts. */
  passEnv?: string[];
}

const KILL_GRACE_MS = 5000;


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
    ];
    // Allow-list only (never ANTHROPIC_API_KEY / CLAUDE_CONFIG_DIR from the parent).
    const env = buildChildEnv([...(this.opts.passEnv ?? []), ...(req.projectEnv ?? [])]);
    if (this.opts.isolation === "setting-sources") {
      args.push("--setting-sources", "project,local");
    } else {
      env.CLAUDE_CONFIG_DIR = this.opts.configDir;
    }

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
        if (killTimer) clearTimeout(killTimer);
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
      child.stdout.on("data", (c: string) => (stdout += c));
      child.stderr.on("data", (c: string) => (stderr += c));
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

        const failed = code !== 0 || parsed?.is_error === true;
        if (failed) {
          const lim = detectLimit(`${text}\n${raw}`, new Date());
          if (lim.hit) return finish({ kind: "limit", resetAt: lim.resetAt, raw });
          return finish({
            kind: "error",
            message: code !== 0 ? `exit code ${code}` : text || "claude reported an error",
            raw,
          });
        }
        if (!parsed || typeof parsed.result !== "string") {
          return finish({ kind: "error", message: "unparseable claude output", raw });
        }
        const usage = parsed.usage && typeof parsed.usage === "object" ? parsed.usage : undefined;
        const mu = (parsed as { modelUsage?: unknown }).modelUsage;
        const modelObserved = mu && typeof mu === "object" ? Object.keys(mu)[0] : undefined;
        finish({ kind: "ok", text, raw, ...(usage ? { usage } : {}), ...(modelObserved ? { modelObserved } : {}), durationMs });
      });

      child.stdin.end(req.user);
    });
  }
}
