/**
 * Live, read-only GitHub context (design 2026-11-29 §10.5). Atrium itself runs `gh` with the owner's
 * login (owner decision §16 Q4) — agents never get `gh` or its credentials.
 *
 * - Only four argv templates exist (issue list, pr list, issue view, pr view); no `gh api`, no
 *   user-controlled flags. execFile (no shell), 15 s timeout, 4 MiB output cap, env from buildGhEnv().
 * - The repo is validated at use time with strict regexes and passed as `github.com/<owner>/<name>`
 *   (pins the host). Issue numbers are integers 1–999999.
 * - Per-project cache in `github_context` (TTL 5 min, single-flight). A failed attempt keeps the last
 *   good data: "stale" while it is < 24 h old, then "unavailable". Referenced items: in-memory LRU.
 * - All text from GitHub is third-party content: the prompt section is fenced and labelled untrusted.
 */
import { execFile } from "node:child_process";
import { z } from "zod";
import type { Repo } from "../db/repo";
import type { EventBus } from "../events/bus";
import type { GithubContextRow, ProjectRow } from "../domain/types";
import { buildGhEnv } from "../runners/env";
import { INVISIBLE_FORMAT } from "./memory";

export const GH_TIMEOUT_MS = 15_000;
export const GH_MAX_BUFFER = 4 * 1024 * 1024;
export const GITHUB_TTL_MS = 5 * 60_000;
export const GITHUB_STALE_MS = 24 * 3600_000;
export const REFRESH_THROTTLE_MS = 30_000;
export const LIST_LIMIT = 50;
export const PROMPT_GITHUB_BUDGET = 8 * 1024;
export const PROMPT_REFERENCED_BUDGET = 6 * 1024;
export const MAX_REFERENCED = 3;
const REF_CACHE_MAX = 100;

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

export interface RepoTarget { owner: string; name: string; /** `github.com/<owner>/<name>` (the -R value). */ target: string }

/** Validate `owner/name` (as stored in projects.github_repo). Null when absent or invalid. */
export function validateRepo(s: string | null | undefined): RepoTarget | null {
  if (typeof s !== "string") return null;
  const parts = s.split("/");
  if (parts.length !== 2) return null;
  const [owner, name] = parts as [string, string];
  if (!OWNER_RE.test(owner) || !NAME_RE.test(name) || name === "." || name === "..") return null;
  return { owner, name, target: `github.com/${owner}/${name}` };
}

const validNumber = (n: number) => Number.isInteger(n) && n >= 1 && n <= 999_999;

/** The ONLY argv templates the GitHub context runs. */
export const ghArgv = {
  issueList: (t: RepoTarget) => ["issue", "list", "-R", t.target, "--state", "open", "--limit", String(LIST_LIMIT), "--json", "number,title,labels,updatedAt,author,url"],
  prList: (t: RepoTarget) => ["pr", "list", "-R", t.target, "--state", "open", "--limit", String(LIST_LIMIT), "--json", "number,title,headRefName,isDraft,updatedAt,url,author"],
  // authorAssociation is not a top-level field of `gh issue|pr view --json` (gh 2.89); comments carry it.
  issueView: (n: number, t: RepoTarget) => {
    if (!validNumber(n)) throw new Error(`invalid issue number ${n}`);
    return ["issue", "view", String(n), "-R", t.target, "--json", "number,title,state,body,url,author,labels,comments"];
  },
  prView: (n: number, t: RepoTarget) => {
    if (!validNumber(n)) throw new Error(`invalid PR number ${n}`);
    return ["pr", "view", String(n), "-R", t.target, "--json", "number,title,state,body,url,headRefName,isDraft,author,comments"];
  },
};

// ---------------------------------------------------------------- exec

export interface GhRunResult { stdout: string; code: number; stderr?: string; timedOut?: boolean }
/** Compatible with the engine's GhExec (`{stdout, code}`), so tests can inject the same stub. */
export type GhRun = (args: string[]) => Promise<GhRunResult>;
type ExecFileLike = (file: string, args: string[], opts: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv; windowsHide: boolean },
  cb: (err: (Error & { code?: unknown; killed?: boolean; signal?: unknown }) | null, stdout: string, stderr: string) => void) => unknown;

/** execFile("gh", argv) — no shell, fixed timeout / buffer, allow-listed env. `impl` is injectable for tests. */
export function makeGhRun(impl: ExecFileLike = execFile as unknown as ExecFileLike, env: () => NodeJS.ProcessEnv = buildGhEnv): GhRun {
  return (args) => new Promise((resolve) => {
    impl("gh", args, { timeout: GH_TIMEOUT_MS, maxBuffer: GH_MAX_BUFFER, env: env(), windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), code: 0 });
      if (err.code === "ENOENT") return resolve({ stdout: "", stderr: "gh is not installed or not on PATH", code: 127 });
      if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve({ stdout: "", stderr: "gh output too large", code: 1 });
      if (err.killed || err.signal === "SIGTERM") return resolve({ stdout: "", stderr: "", code: 1, timedOut: true });
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), code: typeof err.code === "number" ? err.code : 1 });
    });
  });
}

/** First meaningful line, token-like strings redacted, ≤ 200 chars. */
export function sanitizeReason(s: string): string {
  const line = String(s).split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return line.replace(/\bgh[pousr]_\w+/g, "[redacted]").replace(/\bgithub_pat_\w+/g, "[redacted]").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200);
}

class GhError extends Error {}
/** gh's messages for a number that is a PR, or does not exist as an issue. */
const NOT_AN_ISSUE = /not found|could not resolve|is a pull request|not an issue|no issue/i;

// ---------------------------------------------------------------- audience (R3)

export type GitHubAudience = "full" | "restricted";
/** Roles that may see third-party titles and referenced items in full (planning, coordination, review). */
const FULL_ROLES = new Set(["po", "architect", "coordinator", "design-reviewer", "security-reviewer", "quality-reviewer"]);
/**
 * R3 (owner decision 2026-11-30): the full GitHub section only for planning / coordinating / reviewing roles
 * that neither write files nor run project commands; every other role (dev-*, qa, and any role with Bash,
 * e.g. security-reviewer's lint) gets counts plus collaborator-authored referenced items only.
 */
export function githubAudience(def: { role: string; access: string; tools: string[] }): GitHubAudience {
  const runsCommands = def.tools.some((t) => t.trim().toLowerCase().startsWith("bash"));
  return FULL_ROLES.has(def.role) && def.access !== "write" && !runsCommands ? "full" : "restricted";
}

// ---------------------------------------------------------------- data

export interface GhIssue { number: number; title: string; labels: string[]; updatedAt: string; author: string | null; url: string }
export interface GhPr { number: number; title: string; headRefName: string; isDraft: boolean; updatedAt: string; author: string | null; url: string }
/** Comment authors GitHub reports as trusted for this repository (R3). */
export const TRUSTED_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"] as const;
export interface GhComment { author: string | null; createdAt: string; body: string; /** authorAssociation is OWNER / MEMBER / COLLABORATOR */ trusted: boolean }
export type GhRefItem =
  | {
    number: number; kind: "issue" | "pr"; title: string; state: string; url: string; author: string | null; body: string;
    /**
     * The issue / PR author is a known collaborator: `gh issue|pr view --json` has no authorAssociation for
     * the author (gh 2.89), so this is true only when the author is the repo owner or one of the fetched
     * comments by the same login carries a trusted association. Otherwise the body is treated as untrusted.
     */
    authorTrusted: boolean;
    comments: GhComment[];
  }
  | { number: number; error: string };

export type GitHubState = "ok" | "stale" | "unavailable" | "none";
export interface GitHubStatus {
  status: GitHubState; fetchedAt: string | null; reason: string | null;
  openIssueCount: number; openPrCount: number; countsCapped: boolean;
  issues: GhIssue[]; prs: GhPr[];
}

const author = z.object({ login: z.string() }).passthrough().nullable().optional().transform((a) => a?.login ?? null);
const str = z.string().max(100_000);
const issueSchema = z.object({
  number: z.number().int(), title: str, labels: z.array(z.object({ name: z.string() }).passthrough()).default([]).transform((l) => l.map((x) => x.name)),
  updatedAt: z.string(), author, url: z.string(),
});
const prSchema = z.object({
  number: z.number().int(), title: str, headRefName: z.string().default(""), isDraft: z.boolean().default(false),
  updatedAt: z.string(), author, url: z.string(),
});
const commentSchema = z.object({ author, createdAt: z.string().default(""), body: z.string().default(""), authorAssociation: z.string().optional() })
  .transform((c) => ({ author: c.author, createdAt: c.createdAt, body: c.body, trusted: (TRUSTED_ASSOCIATIONS as readonly string[]).includes(c.authorAssociation ?? "") }));
const viewSchema = z.object({
  number: z.number().int(), title: str, state: z.string().default(""), body: z.string().nullable().default("").transform((b) => b ?? ""),
  url: z.string(), author, comments: z.array(commentSchema).default([]),
});

function urlOk(url: string, t: RepoTarget): boolean {
  return url.toLowerCase().startsWith(`https://github.com/${t.owner}/${t.name}/`.toLowerCase());
}
/** Parse a list; items failing validation (or pointing outside the repo) are dropped, unknown fields too. */
function parseList<T extends { url: string }>(raw: unknown, schema: z.ZodType<T>, t: RepoTarget): T[] {
  if (!Array.isArray(raw)) throw new GhError("gh returned a non-list");
  const out: T[] = [];
  for (const item of raw) {
    const r = schema.safeParse(item);
    if (r.success && urlOk(r.data.url, t)) out.push(r.data);
  }
  return out;
}

/**
 * Issue / PR numbers referenced in `text` as `#N` or as an issues/pull URL of THIS repo, in order of
 * appearance, unique, at most MAX_REFERENCED.
 */
export function extractReferences(text: string, t: RepoTarget, max = MAX_REFERENCED): number[] {
  const hits: { at: number; n: number }[] = [];
  for (const m of text.matchAll(/(?<![\w&/#])#(\d{1,6})\b/g)) hits.push({ at: m.index!, n: Number(m[1]) });
  for (const m of text.matchAll(/https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/(?:issues|pull)\/(\d{1,6})\b/gi)) {
    if (m[1]!.toLowerCase() === t.owner.toLowerCase() && m[2]!.toLowerCase() === t.name.toLowerCase()) hits.push({ at: m.index!, n: Number(m[3]) });
  }
  const out: number[] = [];
  for (const h of hits.sort((a, b) => a.at - b.at)) {
    if (validNumber(h.n) && !out.includes(h.n)) out.push(h.n);
    if (out.length >= max) break;
  }
  return out;
}

// ---------------------------------------------------------------- service

export interface GitHubContextOptions {
  repo: Repo;
  bus: EventBus;
  exec?: GhRun;
  now?: () => Date;
  /** Bound on each gh call even if the injected exec hangs (default GH_TIMEOUT_MS). */
  timeoutMs?: number;
  ttlMs?: number;
}

export class GitHubContext {
  private readonly exec: GhRun;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly lastForced = new Map<string, number>();
  private readonly refCache = new Map<string, { at: number; item: GhRefItem }>();

  constructor(private readonly o: GitHubContextOptions) {
    this.exec = o.exec ?? makeGhRun();
    this.now = o.now ?? (() => new Date());
    this.timeoutMs = o.timeoutMs ?? GH_TIMEOUT_MS;
    this.ttlMs = o.ttlMs ?? GITHUB_TTL_MS;
  }

  /** Cache only (never runs gh): the GET route. */
  status(project: ProjectRow): GitHubStatus {
    if (!project.github_repo) return none("no GitHub remote");
    if (!validateRepo(project.github_repo)) return none(`repository name ${JSON.stringify(project.github_repo.slice(0, 120))} is not a valid owner/name`);
    const row = this.o.repo.getGithubContext(project.id);
    if (!row) return { ...empty(), status: "unavailable", reason: "not fetched yet" };
    return this.fromRow(row);
  }

  /** Cached status, fetched first when the last attempt is older than `maxAgeMs` (default TTL). */
  async get(project: ProjectRow, o: { maxAgeMs?: number } = {}): Promise<GitHubStatus> {
    const t = validateRepo(project.github_repo);
    if (!t) return this.status(project);
    const row = this.o.repo.getGithubContext(project.id);
    const age = row ? this.now().getTime() - Date.parse(row.attempted_at) : Infinity;
    if (!(age < (o.maxAgeMs ?? this.ttlMs))) await this.fetch(project, t);
    return this.status(project);
  }

  /** Forced fetch for the owner's Refresh button (joins an in-flight fetch); throttled to one per 30 s. */
  async refresh(project: ProjectRow): Promise<GitHubStatus | { retryAfterSec: number }> {
    const nowMs = this.now().getTime();
    const last = this.lastForced.get(project.id);
    if (last !== undefined && nowMs - last < REFRESH_THROTTLE_MS) {
      return { retryAfterSec: Math.max(1, Math.ceil((REFRESH_THROTTLE_MS - (nowMs - last)) / 1000)) };
    }
    this.lastForced.set(project.id, nowMs);
    const t = validateRepo(project.github_repo);
    if (t) await this.fetch(project, t);
    return this.status(project);
  }

  /** Bodies and recent comments of referenced issues / PRs (≤ 3), LRU-cached for the TTL. Never throws. */
  async referenced(project: ProjectRow, numbers: number[]): Promise<GhRefItem[]> {
    const t = validateRepo(project.github_repo);
    if (!t) return [];
    const out: GhRefItem[] = [];
    for (const n of numbers.filter(validNumber).slice(0, MAX_REFERENCED)) {
      const key = `${t.target.toLowerCase()}#${n}`;
      const hit = this.refCache.get(key);
      if (hit && this.now().getTime() - hit.at < this.ttlMs) { out.push(hit.item); continue; }
      let item: GhRefItem;
      try {
        let raw: unknown; let kind: "issue" | "pr" = "issue";
        try { raw = await this.run(ghArgv.issueView(n, t)); } catch (e) {
          // R9: only "not an issue / not found" falls back to pr view — never a timeout or auth error (no double wait).
          if (!(e instanceof GhError) || !NOT_AN_ISSUE.test(e.message)) throw e;
          kind = "pr"; raw = await this.run(ghArgv.prView(n, t));
        }
        const v = viewSchema.safeParse(raw);
        if (!v.success || !urlOk(v.data.url, t)) throw new GhError("unexpected gh output");
        const login = v.data.author?.toLowerCase() ?? null;
        const authorTrusted = login !== null && (login === t.owner.toLowerCase()
          || v.data.comments.some((c) => c.trusted && c.author?.toLowerCase() === login));
        item = { number: n, kind, title: v.data.title, state: v.data.state, url: v.data.url, author: v.data.author, body: v.data.body, authorTrusted, comments: v.data.comments.slice(-3) };
      } catch (e) {
        item = { number: n, error: sanitizeReason((e as Error).message) || "could not be loaded" };
      }
      this.refCache.delete(key);
      this.refCache.set(key, { at: this.now().getTime(), item });
      while (this.refCache.size > REF_CACHE_MAX) this.refCache.delete(this.refCache.keys().next().value!);
      out.push(item);
    }
    return out;
  }

  // -------------------------------------------------------------- internals

  private fetch(project: ProjectRow, t: RepoTarget): Promise<void> {
    const cur = this.inflight.get(project.id);
    if (cur) return cur;
    const p = this.doFetch(project, t).finally(() => this.inflight.delete(project.id));
    this.inflight.set(project.id, p);
    return p;
  }

  private async doFetch(project: ProjectRow, t: RepoTarget): Promise<void> {
    const started = Date.now();
    const attemptedAt = this.now().toISOString();
    try {
      const [issuesRaw, prsRaw] = await Promise.all([this.run(ghArgv.issueList(t)), this.run(ghArgv.prList(t))]);
      const issues = parseList(issuesRaw, issueSchema as unknown as z.ZodType<GhIssue>, t);
      const prs = parseList(prsRaw, prSchema as unknown as z.ZodType<GhPr>, t);
      this.o.repo.upsertGithubContext({ projectId: project.id, attemptedAt, ok: true, issues, prs });
      this.o.bus.append(null, "github_refresh", { projectId: project.id, status: "ok", ms: Date.now() - started, issues: issues.length, prs: prs.length });
    } catch (e) {
      const error = sanitizeReason((e as Error).message) || "unknown error";
      this.o.repo.upsertGithubContext({ projectId: project.id, attemptedAt, ok: false, error });
      this.o.bus.append(null, "github_refresh", { projectId: project.id, status: "error", ms: Date.now() - started, error });
    }
  }

  /** Run one argv template with the hard timeout; parsed JSON or a GhError with a sanitised reason. */
  private async run(args: string[]): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<GhRunResult>((resolve) => { timer = setTimeout(() => resolve({ stdout: "", code: 1, timedOut: true }), this.timeoutMs); });
    let r: GhRunResult;
    try {
      r = await Promise.race([this.exec(args).catch((e: Error) => ({ stdout: "", code: 1, stderr: e.message })), timeout]);
    } finally { clearTimeout(timer); }
    if (r.timedOut) throw new GhError(`gh timed out after ${Math.round(this.timeoutMs / 1000)} s`);
    if (r.code !== 0) throw new GhError(sanitizeReason(r.stderr ?? "") || `gh ${args[0]} ${args[1]} exited ${r.code}`);
    try { return JSON.parse(r.stdout || "null"); } catch { throw new GhError("gh returned invalid JSON"); }
  }

  private fromRow(row: GithubContextRow): GitHubStatus {
    const issues = safeArray<GhIssue>(row.issues_json);
    const prs = safeArray<GhPr>(row.prs_json);
    const base = {
      fetchedAt: row.last_ok_at, openIssueCount: issues.length, openPrCount: prs.length,
      countsCapped: issues.length >= LIST_LIMIT || prs.length >= LIST_LIMIT, issues, prs,
    };
    if (row.status === "ok") return { ...base, status: "ok", reason: null };
    const okAge = row.last_ok_at ? this.now().getTime() - Date.parse(row.last_ok_at) : Infinity;
    if (okAge < GITHUB_STALE_MS) return { ...base, status: "stale", reason: row.error };
    return { ...empty(), fetchedAt: row.last_ok_at, status: "unavailable", reason: row.error };
  }
}

function safeArray<T>(s: string): T[] {
  try { const v = JSON.parse(s) as unknown; return Array.isArray(v) ? v as T[] : []; } catch { return []; }
}
const empty = (): Omit<GitHubStatus, "status" | "reason"> => ({ fetchedAt: null, openIssueCount: 0, openPrCount: 0, countsCapped: false, issues: [], prs: [] });
const none = (reason: string): GitHubStatus => ({ ...empty(), status: "none", reason });

// ---------------------------------------------------------------- prompt rendering

const MAX_TITLE = 200;
const MAX_BODY = 2048;
const MAX_COMMENT = 500;
const oneLine = (s: string, max = MAX_TITLE) => {
  const t = String(s).replace(/[\r\n\t]+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").replace(INVISIBLE_FORMAT, "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const day = (iso: string) => (iso ? iso.slice(0, 10) : "?");
const byteLen = (s: string) => Buffer.byteLength(s, "utf8");
function cut(s: string, max: number): string {
  const b = Buffer.from(s.replace(INVISIBLE_FORMAT, ""), "utf8");
  return b.length <= max ? s : `${b.subarray(0, max).toString("utf8").replace(/�$/, "")}…[truncated]`;
}
function age(fromIso: string, now: Date): string {
  const m = Math.max(0, Math.round((now.getTime() - Date.parse(fromIso)) / 60_000));
  return m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}

/**
 * Text of the prompt's GitHub section (fenced by the caller), within PROMPT_GITHUB_BUDGET bytes.
 * Audience "full": header (fetch time / stale / unavailable reason), open PRs (≤ 15) and issues (≤ 20,
 * newest first) by title, then referenced items (≤ 3, own 6 KiB sub-budget): title always, body only from a
 * trusted author, comments only from OWNER / MEMBER / COLLABORATOR (others replaced by a placeholder).
 * Audience "restricted" (R3): header, counts only (no third-party titles), and only referenced items whose
 * author is trusted, with trusted comments only.
 */
export function renderGitHubForPrompt(project: ProjectRow, st: GitHubStatus, refs: GhRefItem[], now: Date = new Date(), budget = PROMPT_GITHUB_BUDGET, audience: GitHubAudience = "full"): string {
  const t = validateRepo(project.github_repo);
  if (st.status === "none" || !t) return `No GitHub repository for this project (${st.reason ?? "no GitHub remote"}).`;
  if (st.status === "unavailable") return `GitHub unavailable: ${st.reason ?? "unknown error"}`;
  const header = st.status === "stale"
    ? `Repository ${t.target} · STALE data fetched ${st.fetchedAt} (${age(st.fetchedAt!, now)}); refresh failed: ${st.reason ?? "unknown error"}`
    : `Repository ${t.target} · fetched ${st.fetchedAt}`;
  const full = audience === "full";

  let refText = "";
  if (refs.length) {
    const blocks: string[] = [];
    for (const r of refs) {
      if ("error" in r) { blocks.push(`#### #${r.number}: could not be loaded (${oneLine(r.error)})`); continue; }
      if (!full && !r.authorTrusted) { blocks.push(`#### #${r.number}: omitted (not authored by a repository collaborator)`); continue; }
      const L = [`#### ${r.kind === "pr" ? "PR" : "Issue"} #${r.number}: ${oneLine(r.title)} (${oneLine(r.state, 20)}) by ${oneLine(r.author ?? "unknown", 60)}${r.authorTrusted ? "" : " (not a known collaborator)"}`, r.url];
      if (!r.authorTrusted) L.push("[description omitted: author is not a known repository collaborator]");
      else L.push(r.body.trim() ? cut(r.body.trim(), MAX_BODY) : "(no description)");
      for (const c of r.comments) {
        if (c.trusted) L.push(`- comment by ${oneLine(c.author ?? "unknown", 60)} on ${day(c.createdAt)}: ${cut(c.body.trim(), MAX_COMMENT)}`);
        else if (full) L.push("- [comment by a non-collaborator omitted]");
      }
      blocks.push(L.join("\n"));
    }
    refText = `\n\nReferenced issues / PRs (from the owner's task text and messages):\n${blocks.join("\n\n")}`;
    if (byteLen(refText) > PROMPT_REFERENCED_BUDGET) refText = cut(refText, PROMPT_REFERENCED_BUDGET - 16);
  }

  const cap = (n: number) => `${n}${n >= LIST_LIMIT ? "+" : ""}`;
  if (!full) return `${header}\nOpen pull requests: ${cap(st.openPrCount)} · open issues: ${cap(st.openIssueCount)} (titles are not shown to this role)${refText}`;

  const lines: string[] = [];
  let left = budget - byteLen(header) - byteLen(refText) - 64;
  const add = (l: string) => { const n = byteLen(l) + 1; if (n > left) return false; lines.push(l); left -= n; return true; };
  const sorted = <T extends { updatedAt: string }>(a: T[]) => [...a].sort((x, y) => (y.updatedAt ?? "").localeCompare(x.updatedAt ?? ""));
  const sections: [string, string[]][] = [
    [`Open pull requests (${cap(st.openPrCount)}):`,
      sorted(st.prs).slice(0, 15).map((p) => `- #${p.number} ${oneLine(p.title)}${p.isDraft ? " [draft]" : ""} (${oneLine(p.headRefName, 100)}) updated ${day(p.updatedAt)} by ${p.author ?? "unknown"}`)],
    [`Open issues (${cap(st.openIssueCount)}):`,
      sorted(st.issues).slice(0, 20).map((i) => `- #${i.number} ${oneLine(i.title)}${i.labels.length ? ` [${i.labels.slice(0, 5).map((l) => oneLine(l, 40)).join(", ")}]` : ""} updated ${day(i.updatedAt)} by ${i.author ?? "unknown"}`)],
  ];
  for (const [title, items] of sections) {
    if (!add(title)) break;
    if (items.length === 0) add("- none");
    let shown = 0;
    for (const l of items) { if (!add(l)) break; shown++; }
    if (shown < items.length) lines.push(`- …[${items.length - shown} more omitted]`);
  }
  return `${header}\n${lines.join("\n")}${refText}`;
}
