/**
 * e2e harness. One World = a temp dir holding:
 *   - origin.git: a bare "GitHub" remote; proj/: the owner's checkout (registered through the real CLI);
 *   - data/: ATRIUM_DATA_DIR; script.json: the fake claude's per-role script; gh/: the fake gh state.
 * The server runs as a child process (harness/server.ts → startAtrium) so a test can SIGKILL it mid-run
 * and start it again on the same data dir. All interaction is HTTP with the Host/Origin/token headers a
 * browser would send; the token is read from the served index.html, exactly like the UI does.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, "../../..");
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
/** tsx's loader, so the server is ONE node process (the tsx CLI forks a grandchild that a SIGKILL would miss). */
const TSX_LOADER = path.join(ROOT, "node_modules/tsx/dist/loader.mjs");
const FAKE_BIN = path.join(ROOT, "tests/fixtures/bin");
const GITHUB_REPO = "acme/demo";

/**
 * The child server's PATH: the fake gh first, a dir holding ONLY a `node` symlink (S2: the real node's
 * own bin dir may also hold npm, a global `claude`, …), the system tools. No Homebrew / ~/.local.
 */
const safePath = (nodeBin: string) => [FAKE_BIN, nodeBin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");

/** Canaries set in the server's env: the env allow-list must keep them from agents and project commands. */
export const CANARIES = { AWS_SECRET_ACCESS_KEY: "canary-aws-secret", GH_TOKEN: "canary-gh-token" };

export type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
export interface Resp { status: number; body: Json; text: string }
export interface Call { role: string; mode: string; subtask: string | null; key: string | null; index: number; argv: string[]; cwd: string; settingSources: string | null; hasApiKey: boolean; configDir: string | null; envKeys: string[]; stdin: string }

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) { last = e; }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${last ? `: ${(last as Error).message}` : ""}`);
    await sleep(100);
  }
}

export function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export class World {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atrium-e2e-")));
  readonly dataDir = path.join(this.root, "data");
  readonly origin = path.join(this.root, "origin.git");
  readonly proj = path.join(this.root, "proj");
  readonly ghDir = path.join(this.root, "gh");
  readonly scriptFile = path.join(this.root, "script", "script.json");
  readonly verifyEnvFile = path.join(this.root, "verify-env.txt");
  readonly serverLog = path.join(this.root, "server.log");
  /** S2: the server's HOME — a throwaway dir with a minimal .gitconfig, never the developer's. */
  readonly home = path.join(this.root, "home");
  readonly nodeBin = path.join(this.root, "nodebin");
  projectId = "";
  port = 0;
  token = "";
  private child: ChildProcess | undefined;

  constructor(steps: Record<string, Json[]>, opts: { test?: string } = {}) {
    try {
      this.setup(steps, opts);
    } catch (e) {
      rmRetry(this.root); // S2: a failed construction leaves no temp dir behind
      throw e;
    }
  }

  private setup(steps: Record<string, Json[]>, opts: { test?: string }): void {
    fs.mkdirSync(this.home);
    fs.writeFileSync(path.join(this.home, ".gitconfig"),
      "[user]\n\tname = Atrium E2E\n\temail = e2e@example.test\n[init]\n\tdefaultBranch = main\n");
    fs.mkdirSync(this.nodeBin);
    fs.symlinkSync(process.execPath, path.join(this.nodeBin, "node"));
    fs.mkdirSync(this.ghDir);
    fs.mkdirSync(path.dirname(this.scriptFile));
    fs.writeFileSync(this.scriptFile, JSON.stringify({ steps }, null, 2));

    // A project with a bare origin. Registered while origin points at a github.com URL (so the real
    // registration derives github_repo = acme/demo), then re-pointed at the bare repo: every fetch and
    // push goes to the local bare repo and nothing ever reaches GitHub.
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", this.origin]);
    execFileSync("git", ["init", "-q", "-b", "main", this.proj]);
    fs.writeFileSync(path.join(this.proj, "README.md"), "# demo\n");
    git(this.proj, ["add", "README.md"]);
    git(this.proj, ["-c", "user.name=Owner", "-c", "user.email=owner@example.test", "commit", "-q", "-m", "init"]);
    git(this.proj, ["remote", "add", "origin", this.origin]);
    git(this.proj, ["push", "-q", "-u", "origin", "main"]);
    git(this.proj, ["remote", "set-url", "origin", `https://github.com/${GITHUB_REPO}.git`]);
    const test = opts.test ?? `env > '${this.verifyEnvFile}'; test -f greet.txt`;
    const reg = spawnSync(TSX, ["src/server/cli.ts", "project", "add", this.proj, "--name", "demo",
      "--test", test, "--deny", "secrets/**"], {
      cwd: ROOT, encoding: "utf8", timeout: 60_000, env: { PATH: safePath(this.nodeBin), HOME: this.home, ATRIUM_DATA_DIR: this.dataDir },
    });
    if (reg.status !== 0) throw new Error(`project add failed: ${reg.stderr}${reg.stdout}`);
    const m = /registered demo \((\S+)\) github_repo=acme\/demo branch=main/.exec(reg.stdout);
    if (!m) throw new Error(`unexpected project add output: ${reg.stdout}`);
    this.projectId = m[1]!;
    git(this.proj, ["remote", "set-url", "origin", this.origin]);
  }

  /** The owner's checkout as it was before Atrium ran (HEAD, branch, porcelain status). */
  ownerCheckout(): string {
    return JSON.stringify([git(this.proj, ["rev-parse", "HEAD"]), git(this.proj, ["rev-parse", "--abbrev-ref", "HEAD"]),
      git(this.proj, ["status", "--porcelain", "--untracked-files=all"])]);
  }

  async start(): Promise<void> {
    const out = fs.openSync(this.serverLog, "a");
    const child = spawn(process.execPath, ["--import", pathToFileURL(TSX_LOADER).href, path.join(here, "server.ts")], {
      cwd: ROOT, stdio: ["ignore", "pipe", out],
      env: {
        PATH: safePath(this.nodeBin), HOME: this.home, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG, USER: process.env.USER,
        SHELL: process.env.SHELL, ATRIUM_DATA_DIR: this.dataDir, ATRIUM_PORT: "0", ATRIUM_LOG_LEVEL: "warn",
        // GH_CONFIG_DIR: where the fake gh keeps its state (it passes Atrium's gh env allow-list; FAKE_GH_DIR does not).
        FAKE_CLAUDE_SCRIPT: this.scriptFile, FAKE_GH_DIR: this.ghDir, GH_CONFIG_DIR: this.ghDir, ...CANARIES,
      },
    });
    this.child = child;
    const port = await new Promise<number>((resolve, reject) => {
      let buf = "";
      const t = setTimeout(() => reject(new Error(`server did not start; log:\n${fs.readFileSync(this.serverLog, "utf8")}`)), 30_000);
      child.stdout!.on("data", (c: Buffer) => {
        buf += c.toString();
        const line = buf.split("\n").find((l) => l.startsWith("{"));
        if (line) { clearTimeout(t); resolve((JSON.parse(line) as { port: number }).port); }
      });
      child.on("exit", (code) => { clearTimeout(t); reject(new Error(`server exited ${code}; log:\n${fs.readFileSync(this.serverLog, "utf8")}`)); });
    });
    child.removeAllListeners("exit");
    this.port = port;
    const page = await this.request("GET", "/");
    const tok = /<meta name="atrium-token" content="([^"]+)"/.exec(page.text)?.[1];
    if (page.status !== 200 || !tok) throw new Error(`index.html has no token (status ${page.status}): ${page.text.slice(0, 200)}`);
    this.token = tok;
  }

  /** Simulated crash: SIGKILL, no shutdown code runs. */
  async crash(): Promise<void> {
    const c = this.child;
    this.child = undefined;
    if (!c || c.exitCode !== null) return;
    const gone = new Promise((r) => c.once("exit", r));
    c.kill("SIGKILL");
    await gone;
  }

  /** Graceful stop (SIGTERM → close()). */
  async stop(): Promise<void> {
    const c = this.child;
    this.child = undefined;
    if (!c || c.exitCode !== null) return;
    const gone = new Promise((r) => c.once("exit", r));
    c.kill("SIGTERM");
    await Promise.race([gone, sleep(15_000).then(() => c.kill("SIGKILL"))]);
  }

  async dispose(): Promise<void> {
    await this.crash();
    for (const f of [...this.pidFiles(), path.join(this.ghDir, "gh-create.pid")]) killPidFile(f);
    if (!process.env.ATRIUM_E2E_KEEP) rmRetry(this.root);
  }

  private pidFiles(): string[] {
    const d = path.join(path.dirname(this.scriptFile), "pids");
    return fs.existsSync(d) ? fs.readdirSync(d).map((f) => path.join(d, f)) : [];
  }

  /** Kill the fake claude process that is hanging for `role` (left over after a crash). */
  killHungAgent(role: string): void { killPidFile(path.join(path.dirname(this.scriptFile), "pids", `${role}.pid`)); }
  killHungGh(): void { killPidFile(path.join(this.ghDir, "gh-create.pid")); }

  openGate(name: string): void {
    const d = path.join(path.dirname(this.scriptFile), "gates");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, name), "");
  }
  hangNextPrCreate(): void { fs.writeFileSync(path.join(this.ghDir, "hang-create"), ""); }

  calls(): Call[] { return readJsonl(`${this.scriptFile}.calls.jsonl`) as Call[]; }
  ghCalls(): { args: string[]; envKeys?: string[]; body?: string; unsupported?: boolean }[] { return readJsonl(path.join(this.ghDir, "calls.jsonl")); }
  prCreates() { return this.ghCalls().filter((c) => c.args[0] === "pr" && c.args[1] === "create"); }

  // ---------------------------------------------------------------- HTTP

  /** Raw request with browser-like headers. Mutations carry Origin + token unless overridden. */
  request(method: string, url: string, body?: unknown, h: { token?: string | null; origin?: string | null; host?: string } = {}): Promise<Resp> {
    const headers: Record<string, string> = { host: h.host ?? `127.0.0.1:${this.port}` };
    const mutating = method !== "GET" && method !== "HEAD";
    const origin = h.origin === undefined ? (mutating ? `http://127.0.0.1:${this.port}` : null) : h.origin;
    if (origin) headers.origin = origin;
    const token = h.token === undefined ? (mutating ? this.token : null) : h.token;
    if (token) headers["x-atrium-token"] = token;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined) headers["content-type"] = "application/json";
    return new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: this.port, method, path: url, headers }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (text += c));
        res.on("end", () => {
          let parsed: Json = null;
          try { parsed = JSON.parse(text); } catch { /* not json */ }
          resolve({ status: res.statusCode ?? 0, body: parsed, text });
        });
      });
      req.on("error", reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  async ok(method: string, url: string, body?: unknown): Promise<Json> {
    const r = await this.request(method, url, body);
    if (r.status < 200 || r.status >= 300) throw new Error(`${method} ${url} -> ${r.status} ${r.text}`);
    return r.body;
  }

  task(id: string): Promise<Json> { return this.ok("GET", `/api/tasks/${id}`); }
  async events(id: string): Promise<Json[]> {
    const t = await this.ok("GET", `/api/tasks/${id}/timeline`);
    return (t.items as Json[]).filter((i) => i.source === "event").map((i) => i.event);
  }
  async waitStage(id: string, stage: string, timeoutMs = 30_000): Promise<Json> {
    return waitFor(`stage ${stage}`, async () => {
      const t = await this.task(id);
      if (t.task.stage === "cancelled") throw new Error("task was cancelled");
      return t.task.stage === stage ? t : null;
    }, timeoutMs);
  }
  /** Wait for an open decision (optionally of one kind) on the task. */
  async waitDecision(id: string, kind?: "escalation" | "final_approval", timeoutMs = 30_000): Promise<Json> {
    return waitFor(`open ${kind ?? ""} decision`, async () => {
      const t = await this.task(id);
      return (t.decisions as Json[]).find((d) => d.status === "open" && (!kind || d.kind === kind)) ?? null;
    }, timeoutMs);
  }

  /** Approve like the dashboard does (M2): name the open final_approval decision and its reviewed commit. */
  async approve(id: string): Promise<Json> {
    const d = (await this.task(id)).decisions.find((x: Json) => x.status === "open" && x.kind === "final_approval");
    if (!d) throw new Error("no open final_approval decision to approve");
    return this.ok("POST", `/api/tasks/${id}/approve`, { decisionId: d.id, reviewedSha: d.reviewedSha });
  }

  async createTask(title: string, idea: string): Promise<string> {
    const r = await this.request("POST", "/api/tasks", { projectId: this.projectId, title, idea });
    if (r.status !== 201) throw new Error(`create task -> ${r.status} ${r.text}`);
    return r.body.task.id as string;
  }
}

function readJsonl(f: string): Json[] {
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** S2: killed children may still be releasing files; retry instead of leaking the temp dir. */
function rmRetry(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best effort */ }
}

function killPidFile(f: string): void {
  try {
    const pid = Number(fs.readFileSync(f, "utf8"));
    if (pid > 0) process.kill(pid, "SIGKILL");
  } catch { /* gone */ }
}

// ---------------------------------------------------------------- scripted agent responses

export const SUBTASK = {
  key: "greet", title: "Add greeting", description: "Create greet.txt with a greeting.",
  acceptance: ["greet.txt exists"], area: "backend", tags: [] as string[], dependsOn: [] as string[],
};

/** The happy path for every role; scenarios override individual keys. */
export function baseSteps(over: Record<string, Json[]> = {}, subtask: Json = SUBTASK): Record<string, Json[]> {
  return {
    "po/refine": [
      { status: "done", summary: "drafted", data: { specMarkdown: "# Greeting\n\nDraft.", readyToLock: false } },
      { status: "done", summary: "spec ready", expectInPrompt: ["plain text file"],
        data: { specMarkdown: "# Greeting\n\nA plain text greeting file.\n\n## Acceptance\n- greet.txt exists", readyToLock: true } },
    ],
    "architect/work": [
      { status: "done", summary: "design", data: { subtasks: [subtask], designMarkdown: "# Design\n\nOne file." } },
    ],
    "coordinator/summarize_blocker": [
      { status: "done", summary: "card", data: { card: { title: "Architect needs a decision", context: "Which format?",
        options: [{ label: "Plain text", tradeoffs: "simplest" }, { label: "JSON", tradeoffs: "structured" }], recommendation: "Plain text" } } },
    ],
    "dev-backend/work": [{ status: "done", summary: "added greet.txt", artifacts: ["greet.txt"], files: { "greet.txt": "hello\n" } }],
    "security-reviewer/work": [{ status: "done", summary: "approved" }],
    "qa/work": [{ status: "done", summary: "checked" }],
    "qa/final": [{ status: "done", summary: "final qa", data: { reportMarkdown: "# QA\n\nAll green." } }],
    "quality-reviewer/work": [{ status: "done", summary: "ready" }],
    "coordinator/release_summary": [{ status: "done", summary: "summary", data: { summaryMarkdown: "## Ready\n\nAdds greet.txt." } }],
    "release-manager/work": [{ status: "done", summary: "pr text", data: { prTitle: "Add greeting", prBody: "Adds greet.txt." } }],
    "coordinator/memory_update": [{ status: "done", summary: "memory", data: { memoryEntry: {
      status: "Greeting milestone reached", decisions: ["Plain text file"], openThreads: [], resumeAt: "greet.txt" } } }],
    ...over,
  };
}

/** refine (two turns) → lock → planning, the way the owner drives it. */
export async function refineAndLock(w: World, title = "Greeting", idea = "Add a greeting file"): Promise<string> {
  const id = await w.createTask(title, idea);
  await waitFor("first po draft", async () => (await w.task(id)).task.specMd?.includes("Draft."));
  await w.ok("POST", `/api/tasks/${id}/messages`, { text: "Make it a plain text file." });
  await waitFor("readyToLock", async () => (await w.task(id)).refinement.readyToLock);
  await w.ok("POST", `/api/tasks/${id}/lock`);
  return id;
}

export const subjects = (cwd: string, ref: string): string[] => git(cwd, ["log", "--format=%s", ref]).split("\n");
