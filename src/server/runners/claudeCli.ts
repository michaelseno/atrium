import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { detectLimit } from "./limits";
import type { RunOutcome, RunRequest, Runner } from "./types";

export interface ClaudeCliOptions {
  bin?: string;
  isolation: "setting-sources" | "config-dir";
  configDir?: string;
  promptDir: string;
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

  async run(req: RunRequest): Promise<RunOutcome> {
    mkdirSync(this.opts.promptDir, { recursive: true });
    const promptFile = join(this.opts.promptDir, `system-${randomUUID()}.md`);
    writeFileSync(promptFile, req.system, "utf8");

    const args = [
      "-p",
      "--output-format", "json",
      "--model", req.model,
      "--append-system-prompt-file", promptFile,
      "--allowedTools", req.allowedTools.join(","),
      "--disallowedTools", req.disallowedTools.join(","),
      "--strict-mcp-config",
    ];
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.ANTHROPIC_API_KEY;
    if (this.opts.isolation === "setting-sources") {
      args.push("--setting-sources", "project,local");
    } else {
      if (!this.opts.configDir) {
        return { kind: "error", message: "config-dir isolation requires configDir", raw: "" };
      }
      env.CLAUDE_CONFIG_DIR = this.opts.configDir;
    }

    const started = Date.now();
    return new Promise<RunOutcome>((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;

      const child = spawn(this.bin, args, { cwd: req.cwd, env, stdio: ["pipe", "pipe", "pipe"], shell: false });

      const finish = (o: RunOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        resolve(o);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
        killTimer.unref();
      }, req.timeoutMs);

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (c: string) => (stdout += c));
      child.stderr.on("data", (c: string) => (stderr += c));
      child.stdin.on("error", () => {}); // EPIPE if child exits early
      child.on("error", (e) => finish({ kind: "error", message: `spawn failed: ${e.message}`, raw: stderr }));

      child.on("close", (code) => {
        const raw = stdout + (stderr ? `\n${stderr}` : "");
        if (timedOut) return finish({ kind: "error", message: "timeout", raw });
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
        finish({ kind: "ok", text, raw, ...(usage ? { usage } : {}), durationMs });
      });

      child.stdin.end(req.user);
    });
  }
}
