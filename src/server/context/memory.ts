/**
 * Project memory (design 2026-11-29 §7, §10.4): one Markdown file per project at
 * `<data>/projects/<projectId>/memory.md`, outside every repository.
 *
 * MemoryStore is the ONLY writer of that file. Agents never write it: a coordinator run returns a
 * structured entry, the engine renders and sanitises it into `memory_entries` (an outbox written in the
 * milestone / result transaction) and `applyPending()` projects pending rows into the file.
 *
 * File safety: a per-project async mutex shared by the engine and the HTTP routes; temp file +
 * rename + directory fsync; a backup in `history/` before every overwrite (newest 30 kept); an etag
 * (sha256 of the content) for the owner's optimistic concurrency, and a re-read before rename so an
 * external (Obsidian) edit made meanwhile is never overwritten. Idempotent: every entry carries an
 * `<!-- atrium:entry <id> -->` marker; a row whose marker is already in the file is only marked applied.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Repo } from "../db/repo";
import type { EventBus } from "../events/bus";
import type { MemoryTrigger, ProjectRow, TaskRow } from "../domain/types";

export const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
/** Owner PUT limit (UTF-8 bytes). Engine appends still go through above it (an entry is never lost). */
export const MAX_MEMORY_BYTES = 256 * 1024;
export const PROMPT_MEMORY_BUDGET = 12 * 1024;
export const PROMPT_PREAMBLE_BUDGET = 4 * 1024;
/** Rendered agent / engine entry cap (characters). */
export const MAX_ENTRY_CHARS = 1500;
/** The deterministic init entry may be longer (task list, commits, GitHub lists). */
export const MAX_INIT_ENTRY_CHARS = 8000;
export const HISTORY_KEEP = 30;
export const EMPTY_ETAG = "empty";
const MAX_EXTERNAL_EDIT_RETRIES = 3;

export const etagOf = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");
const markerOf = (id: string) => `<!-- atrium:entry ${id}`;
const LOG_HEADING = /^## Log[ \t]*$/m;

// ---------------------------------------------------------------- rendering (pure)

/** The structured entry a coordinator memory_update run returns (already length-capped by result.ts). */
export interface MemoryFields { status: string; decisions: string[]; openThreads: string[]; resumeAt: string }

const DELIMS = /<<<(?:END-)?ATRIUM-DATA-[^>\n]*>>>/g;
/** Bidi overrides/isolates, zero-width and other invisible format characters (R8): they can hide or reorder text. */
export const INVISIBLE_FORMAT = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u061C\u180E]/g;

/**
 * One single line of agent / owner / third-party text, safe inside an entry: no newlines or control
 * characters, no HTML comment delimiters (cannot forge an entry marker), no prompt fence delimiters,
 * no leading `#` (cannot forge a heading), at most `max` characters.
 */
export function sanitizeLine(s: string, max = 300): string {
  let out = String(s).replace(/[\r\n\t]+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").replace(INVISIBLE_FORMAT, "");
  for (let prev = ""; prev !== out;) { prev = out; out = out.replace(DELIMS, "").replace(/<!--|-->/g, ""); }
  out = out.replace(/\s+/g, " ").trim().replace(/^#/, "\\#");
  return out.length > max ? `${out.slice(0, Math.max(0, max - 1)).trimEnd()}…` : out;
}

const TRIGGER_LABEL: Record<MemoryTrigger, string> = {
  locked: "locked", approved: "approved", pr_opened: "PR opened", cancelled: "cancelled", init: "initialized",
};

/**
 * Render a full entry (heading, marker, body). Body is either the coordinator's fields or engine lines
 * (each a bullet). Every value is sanitised here; the entry is capped at `maxChars`.
 */
export const SOURCE_LABEL = { agent: "agent summary", engine: "engine record" } as const;

export function renderEntry(o: {
  id: string; date: Date; title: string; trigger: MemoryTrigger; taskId: string | null;
  /** Provenance shown in the heading (R7): an agent-written summary or a deterministic engine record. */
  source: "agent" | "engine";
  fields?: MemoryFields; lines?: string[]; maxChars?: number;
}): string {
  const head = `### ${o.date.toISOString().slice(0, 10)} · ${sanitizeLine(o.title, 120) || "(untitled)"} · ${TRIGGER_LABEL[o.trigger]} · ${SOURCE_LABEL[o.source]}`;
  const marker = `${markerOf(o.id)}${o.taskId ? ` task:${o.taskId}` : ""} -->`;
  const body: string[] = [];
  if (o.fields) {
    const list = (a: string[]) => a.map((x) => sanitizeLine(x, 200)).filter(Boolean).join("; ") || "none";
    body.push(`- **Status:** ${sanitizeLine(o.fields.status, 200) || "(none)"}`);
    body.push(`- **Decisions:** ${list(o.fields.decisions)}`);
    body.push(`- **Open threads:** ${list(o.fields.openThreads)}`);
    body.push(`- **Resume:** ${sanitizeLine(o.fields.resumeAt, 300) || "(none)"}`);
  }
  for (const l of o.lines ?? []) {
    // A line starting with two spaces stays a nested bullet (init entry lists).
    const nested = l.startsWith("  ");
    const t = sanitizeLine(l, 400);
    if (t) body.push(`${nested ? "  " : ""}- ${t}`);
  }
  const max = o.maxChars ?? MAX_ENTRY_CHARS;
  let text = body.join("\n");
  const room = Math.max(0, max - head.length - marker.length - 2);
  if (text.length > room) text = `${text.slice(0, Math.max(0, room - 14)).trimEnd()}\n…[truncated]`;
  return `${head}\n${marker}\n${text}`.trimEnd();
}

/** Split a memory file into the owner preamble (before `## Log`) and its entries (`### ` blocks). */
export function parseMemory(content: string): { preamble: string; entries: string[] } {
  const m = LOG_HEADING.exec(content);
  if (!m) return { preamble: content, entries: [] };
  let preamble = content.slice(0, m.index);
  const log = content.slice(m.index + m[0].length);
  const chunks = log.split(/^(?=### )/m);
  const entries: string[] = [];
  for (const c of chunks) {
    if (c.startsWith("### ")) entries.push(c.trim());
    else if (c.trim()) preamble += `\n${c.trim()}\n`; // text between "## Log" and the first entry
  }
  return { preamble, entries };
}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");
function truncateBytes(s: string, max: number): string {
  const b = Buffer.from(s, "utf8");
  return b.length <= max ? s : b.subarray(0, max).toString("utf8").replace(/�$/, "");
}

/**
 * The memory text for prompts (§10.3), or null when there is none: the owner preamble (≤ 4 KiB, marked
 * when truncated), then the newest entries that fit the 12 KiB budget, with a marker counting the older
 * entries left out (placed before the kept ones).
 */
export function renderMemoryForPrompt(content: string, budget = PROMPT_MEMORY_BUDGET, preambleBudget = PROMPT_PREAMBLE_BUDGET): string | null {
  if (!content.trim()) return null;
  const { preamble, entries } = parseMemory(content);
  let pre = preamble.trim();
  if (bytes(pre) > preambleBudget) pre = `${truncateBytes(pre, preambleBudget - 24).trimEnd()}\n…[notes truncated]`;
  let left = budget - bytes(pre) - 64; // headings + omitted marker
  const kept: string[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const need = bytes(entries[i]!) + 2;
    if (need > left) break;
    kept.unshift(entries[i]!);
    left -= need;
  }
  const omitted = entries.length - kept.length;
  const parts: string[] = [];
  if (pre) parts.push(pre);
  if (entries.length) {
    parts.push("## Log");
    if (omitted > 0) parts.push(`…[${omitted} older ${omitted === 1 ? "entry" : "entries"} omitted]`);
    parts.push(...kept);
  }
  return parts.join("\n\n") || null;
}

export function memoryTemplate(projectName: string): string {
  return `# Project memory: ${sanitizeLine(projectName, 120)}\n\n`
    + "<!-- Owner notes: everything above \"## Log\" is included in every agent prompt. Keep it short; never put secrets here. -->\n\n"
    + "## Log\n";
}

// ---------------------------------------------------------------- store

/** External = the file differs from (or exists without / was deleted despite) the last known content. */
function isExternal(cur: { exists: boolean; etag: string }, known: string | null): boolean {
  return cur.exists ? known === null || etagOf(known) !== cur.etag : known !== null;
}
function appendEntries(content: string, rows: { body_md: string }[]): string {
  if (rows.length === 0) return content;
  let out = LOG_HEADING.test(content) ? content : `${content.replace(/\s*$/, "")}\n\n## Log\n`;
  for (const r of rows) out = `${out.replace(/\n*$/, "\n")}\n${r.body_md.trim()}\n`;
  return out;
}

export interface MemoryFile {
  exists: boolean; content: string; etag: string; sizeBytes: number; updatedAt: string | null;
  /**
   * R5: the file differs from the last content Atrium or the owner (through the API) wrote — it was
   * changed outside Atrium (Obsidian, a script, code run by a project command). Until the owner
   * acknowledges it, prompts use the last known content instead.
   */
  externallyModified: boolean;
}
export type WriteResult = { ok: true; etag: string; updatedAt: string | null; changed: boolean } | { ok: false; current: { content: string; etag: string } };
export type AckResult = { ok: true; etag: string } | { ok: false; current: { content: string; etag: string } };

export interface MemoryStoreOptions {
  repo: Repo;
  bus: EventBus;
  /** `<data>/projects` (resolvePaths().projects). */
  projectsDir: string;
  now?: () => Date;
  /** Test hook: runs after the temp file is written, before the conflict re-read and rename. */
  beforeRename?: (file: string) => void;
}

export class MemoryStore {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly now: () => Date;
  constructor(private readonly o: MemoryStoreOptions) { this.now = o.now ?? (() => new Date()); }

  /** Paths for a project; throws on an id that could escape `<data>/projects`. */
  paths(projectId: string): { dir: string; file: string; history: string } {
    if (!PROJECT_ID_RE.test(projectId)) throw new Error(`invalid project id: ${JSON.stringify(projectId)}`);
    const root = path.resolve(this.o.projectsDir);
    const dir = path.resolve(root, projectId);
    if (path.dirname(dir) !== root) throw new Error(`invalid project id: ${JSON.stringify(projectId)}`);
    return { dir, file: path.join(dir, "memory.md"), history: path.join(dir, "history") };
  }

  /** Serialize all writes of one project (engine appends, owner PUT, init). */
  withLock<T>(projectId: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.locks.get(projectId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.locks.set(projectId, tail);
    void tail.then(() => { if (this.locks.get(projectId) === tail) this.locks.delete(projectId); });
    return next;
  }

  read(projectId: string): MemoryFile {
    const raw = this.readRaw(projectId);
    return { ...raw, externallyModified: isExternal(raw, this.readKnown(projectId)) };
  }

  private readRaw(projectId: string): Omit<MemoryFile, "externallyModified"> {
    const { file } = this.paths(projectId);
    let content: string;
    let st: fs.Stats;
    try { content = fs.readFileSync(file, "utf8"); st = fs.statSync(file); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, content: "", etag: EMPTY_ETAG, sizeBytes: 0, updatedAt: null };
      throw e;
    }
    return { exists: true, content, etag: etagOf(content), sizeBytes: bytes(content), updatedAt: st.mtime.toISOString() };
  }

  /** Last content Atrium or the owner (API) wrote: `<dir>/.memory.known.md`; null when none. */
  private readKnown(projectId: string): string | null {
    try { return fs.readFileSync(this.knownPath(projectId), "utf8"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }
  private knownPath(projectId: string): string { return path.join(this.paths(projectId).dir, ".memory.known.md"); }
  private setKnown(projectId: string, content: string | null): void {
    const file = this.knownPath(projectId);
    if (content === null) { fs.rmSync(file, { force: true }); return; }
    const { dir } = this.ensureDirs(projectId);
    const tmp = path.join(dir, `.memory.known.tmp-${randomBytes(6).toString("hex")}`);
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  }

  /**
   * R5: the owner accepts the file as it is now (`etag` = what they reviewed): it becomes the known
   * content and enters prompts again. 409-style result when the file changed since.
   */
  acknowledge(projectId: string, etag: string): Promise<AckResult> {
    return this.withLock(projectId, () => {
      const cur = this.readRaw(projectId);
      if (cur.etag !== etag) return { ok: false, current: { content: cur.content, etag: cur.etag } } as AckResult;
      this.setKnown(projectId, cur.exists ? cur.content : null);
      this.o.bus.append(null, "memory_external_acknowledged", { projectId, bytes: cur.sizeBytes });
      return { ok: true, etag: cur.etag } as AckResult;
    });
  }

  /** Count of `### ` entries under `## Log`. */
  entryCount(content: string): number { return parseMemory(content).entries.length; }

  /** Prompt text; an unacknowledged external change is left out (the last known content is used). */
  renderForPrompt(projectId: string): string | null {
    const cur = this.readRaw(projectId);
    const known = this.readKnown(projectId);
    if (isExternal(cur, known)) return known === null ? null : renderMemoryForPrompt(known);
    return renderMemoryForPrompt(cur.content);
  }

  /**
   * Owner edit with optimistic concurrency. A retried PUT whose content already equals the file
   * succeeds without writing (even with an outdated baseEtag); otherwise baseEtag must match.
   */
  write(projectId: string, content: string, baseEtag: string): Promise<WriteResult> {
    return this.withLock(projectId, () => {
      const cur = this.readRaw(projectId);
      // The owner saved exactly this content: it is now known (also accepts an identical external edit).
      if (cur.exists && cur.content === content) { this.setKnown(projectId, content); return { ok: true, etag: cur.etag, updatedAt: cur.updatedAt, changed: false } as WriteResult; }
      if (cur.etag !== baseEtag) return { ok: false, current: { content: cur.content, etag: cur.etag } } as WriteResult;
      if (cur.exists) this.backup(projectId, "owner");
      this.atomicWrite(projectId, content, cur.exists ? cur.etag : null);
      this.setKnown(projectId, content);
      this.o.bus.append(null, "memory_edited", { projectId, bytes: bytes(content) });
      const after = this.read(projectId);
      return { ok: true, etag: after.etag, updatedAt: after.updatedAt, changed: true } as WriteResult;
    });
  }

  /**
   * Project pending `memory_entries` rows into the files (one project, or all). Never throws for one
   * project's failure: the rows stay pending and the next call (or recover()) retries them.
   */
  async applyPending(projectId?: string): Promise<number> {
    const ids = [...new Set(this.o.repo.listPendingMemoryEntries(projectId).map((r) => r.project_id))];
    let n = 0;
    for (const pid of ids) {
      try { n += await this.withLock(pid, () => this.applyProject(pid)); } catch (e) {
        console.error(`[memory] applying entries for project ${pid} failed: ${(e as Error).message}`);
        try { this.o.bus.append(null, "memory_apply_failed", { projectId: pid, error: (e as Error).message }); } catch { /* db closed */ }
      }
    }
    return n;
  }

  private applyProject(projectId: string): number {
    const { repo, bus } = this.o;
    const rows = repo.listPendingMemoryEntries(projectId);
    if (rows.length === 0) return 0;
    const project = repo.getProject(projectId);
    if (!project) return 0;
    for (let attempt = 0; attempt < MAX_EXTERNAL_EDIT_RETRIES; attempt++) {
      const cur = this.readRaw(projectId);
      const known = this.readKnown(projectId);
      const external = isExternal(cur, known);
      const template = memoryTemplate(project.name);
      const base = cur.exists ? cur.content : template;
      const toAdd = rows.filter((r) => !base.includes(markerOf(r.id)));
      const content = appendEntries(base, toAdd);
      if (toAdd.length > 0) {
        if (cur.exists) this.backup(projectId, "engine");
        if (!this.atomicWrite(projectId, content, cur.exists ? cur.etag : null)) continue; // edited meanwhile: re-read
      }
      // R5: the known copy never absorbs an unacknowledged external change; it only gains Atrium's entries.
      if (!external) { if (toAdd.length > 0 || known === null) this.setKnown(projectId, content); }
      else {
        const k = known ?? template;
        const missing = rows.filter((r) => !k.includes(markerOf(r.id)));
        if (missing.length > 0) this.setKnown(projectId, appendEntries(k, missing));
      }
      const at = this.now().toISOString();
      repo.db.transaction(() => {
        for (const r of rows) repo.markMemoryEntryApplied(r.id, at);
        for (const r of toAdd) bus.append(r.task_id, "memory_written", { projectId, entryId: r.id, trigger: r.trigger, bytes: bytes(r.body_md) });
      })();
      return toAdd.length;
    }
    throw new Error("memory.md kept changing while entries were appended; they stay pending");
  }

  /**
   * "Initialize memory": write the template plus one deterministic `init` entry (zero agent runs).
   * Refuses when the file exists and is not blank.
   */
  seed(project: ProjectRow, lines: string[]): Promise<{ ok: true; etag: string } | { ok: false; error: string }> {
    return this.withLock(project.id, () => {
      const cur = this.readRaw(project.id);
      if (cur.exists && cur.content.trim()) return { ok: false as const, error: "memory already exists" };
      const { repo, bus } = this.o;
      const id = repo.newMemoryEntryId();
      const body = renderEntry({ id, date: this.now(), title: project.name, trigger: "init", taskId: null, source: "engine", lines, maxChars: MAX_INIT_ENTRY_CHARS });
      repo.insertMemoryEntry({ id, projectId: project.id, taskId: null, jobId: null, trigger: "init", source: "engine", bodyMd: body, createdAt: this.now().toISOString() });
      if (cur.exists) this.backup(project.id, "init");
      const content = `${memoryTemplate(project.name)}\n${body}\n`;
      if (!this.atomicWrite(project.id, content, cur.exists ? cur.etag : null)) return { ok: false as const, error: "memory changed while it was initialized; reload" };
      this.setKnown(project.id, content);
      repo.markMemoryEntryApplied(id, this.now().toISOString());
      bus.append(null, "memory_written", { projectId: project.id, entryId: id, trigger: "init", bytes: bytes(body) });
      return { ok: true as const, etag: etagOf(content) };
    });
  }

  // -------------------------------------------------------------- file primitives

  private ensureDirs(projectId: string): { dir: string; file: string; history: string } {
    const p = this.paths(projectId);
    fs.mkdirSync(path.resolve(this.o.projectsDir), { recursive: true, mode: 0o700 });
    fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
    return p;
  }

  /**
   * temp + fsync + rename + dir fsync. `expectedEtag` (null = the file must still be absent) is checked
   * right before the rename; on a mismatch the temp file is removed and false is returned.
   */
  private atomicWrite(projectId: string, content: string, expectedEtag: string | null): boolean {
    const { dir, file } = this.ensureDirs(projectId);
    const tmp = path.join(dir, `.memory.md.tmp-${randomBytes(6).toString("hex")}`);
    const fd = fs.openSync(tmp, "wx", 0o600);
    try { fs.writeSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try {
      this.o.beforeRename?.(file);
      const now = this.readRaw(projectId);
      const same = expectedEtag === null ? !now.exists : now.exists && now.etag === expectedEtag;
      if (!same) { fs.rmSync(tmp, { force: true }); return false; }
      fs.renameSync(tmp, file);
    } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
    try { const d = fs.openSync(dir, "r"); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* fsync of a dir is best effort */ }
    return true;
  }

  /** Copy the current file to history/ (0600) and keep the newest HISTORY_KEEP backups. */
  private backup(projectId: string, kind: "owner" | "engine" | "init"): void {
    const { file, history } = this.ensureDirs(projectId);
    if (!fs.existsSync(file)) return;
    fs.mkdirSync(history, { recursive: true, mode: 0o700 });
    const stamp = this.now().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    let name = `memory-${stamp}-${kind}.md`;
    for (let i = 2; fs.existsSync(path.join(history, name)); i++) name = `memory-${stamp}-${kind}-${i}.md`;
    fs.copyFileSync(file, path.join(history, name), fs.constants.COPYFILE_EXCL);
    fs.chmodSync(path.join(history, name), 0o600);
    const all = fs.readdirSync(history).filter((f) => /^memory-.*\.md$/.test(f))
      .map((f) => ({ f, t: fs.statSync(path.join(history, f)).mtimeMs }))
      .sort((a, b) => a.t - b.t || a.f.localeCompare(b.f));
    for (const { f } of all.slice(0, Math.max(0, all.length - HISTORY_KEEP))) fs.rmSync(path.join(history, f), { force: true });
  }
}

/**
 * Lines of the deterministic `init` entry (§8 POST …/memory/init). Security follow-up R2: only owner /
 * engine data is persisted (project facts, Atrium task titles the owner wrote, stages, branches, PR urls)
 * plus COUNTS of commits, issues and PRs — never third-party issue / PR titles or commit subjects, which
 * would otherwise become a permanent injection channel. Live titles reach prompts through the fenced,
 * untrusted GitHub section instead.
 */
export function initEntryLines(o: {
  project: ProjectRow; defaultBranch: string; tasks: TaskRow[];
  /** Short hashes of recent commits on the default branch, newest first (subjects are not stored). */
  commits: string[];
  github: { status: string; reason: string | null; openIssueCount: number; openPrCount: number; countsCapped: boolean } | null;
}): string[] {
  const L: string[] = [];
  L.push(`Project: ${o.project.name} · GitHub: ${o.project.github_repo ?? "none"} · default branch: ${o.defaultBranch}`);
  L.push(`Atrium tasks (${o.tasks.length}):`);
  for (const t of o.tasks.slice(-30)) {
    L.push(`  ${t.title} — ${t.stage}${t.branch ? ` · branch ${t.branch}` : ""}${t.pr_url ? ` · PR ${t.pr_url}` : ""} · updated ${t.updated_at.slice(0, 10)}`);
  }
  const latest = o.commits[0]?.match(/^[0-9a-f]{4,40}$/) ? ` (latest ${o.commits[0]})` : "";
  L.push(`Recent commits on ${o.defaultBranch}: ${o.commits.length}${o.commits.length >= 15 ? "+" : ""}${latest}`);
  if (!o.github || o.github.status === "none") L.push("GitHub: no repository configured");
  else if (o.github.status === "unavailable") L.push(`GitHub unavailable: ${o.github.reason ?? "unknown"}`);
  else {
    const cap = o.github.countsCapped ? "+" : "";
    L.push(`GitHub: ${o.github.openIssueCount}${cap} open issues, ${o.github.openPrCount}${cap} open PRs (titles: see the live GitHub context)`);
  }
  return L;
}
