import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { git } from "../git/git";
import type { Project } from "../projects/registry";
import { buildGhEnv } from "../runners/env";

export type GhExec = (args: string[]) => Promise<{ stdout: string; code: number }>;

export interface Snapshot {
  local: { branch: string; dirtyFiles: string[]; untracked: string[]; instructions: string | null; docsTree: string[] };
  github: {
    available: boolean; reason?: string;
    issues: { number: number; title: string; labels: unknown[]; updatedAt: string }[];
    openPrs: { number: number; title: string; headRefName: string }[];
    recentMergedPrs: { number: number; title: string }[];
    ci: { status: string; conclusion: string; name: string }[];
  };
  divergence: { behindBy: number; aheadBy: number };
  warnings: string[];
}

/** Default runner: execFile (no shell), allow-listed env (buildGhEnv). Used by the snapshot and release. */
export const defaultGh: GhExec = (args) =>
  new Promise((resolve) => {
    execFile("gh", args, { maxBuffer: 16 * 1024 * 1024, timeout: 30_000, env: buildGhEnv() }, (err, stdout) => {
      if (!err) return resolve({ stdout, code: 0 });
      const code = (err as { code?: unknown }).code;
      resolve({ stdout: stdout ?? "", code: typeof code === "number" ? code : 1 });
    });
  });

const FETCH_TIMEOUT_MS = 60_000;
const MAX_INSTRUCTIONS_BYTES = 50 * 1024;

const STOP = new Set(["this", "that", "with", "from", "have", "will", "into", "when", "then", "than", "them",
  "they", "their", "there", "about", "should", "would", "could", "which", "what", "your", "also", "make", "need", "some"]);

function sigWords(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !STOP.has(w)));
}
function overlaps(a: Set<string>, title: string): boolean {
  let shared = 0;
  for (const w of sigWords(title)) if (a.has(w) && ++shared >= 2) return true;
  return false;
}

const lines = (s: string) => s.split("\n").map((l) => l.trimEnd()).filter(Boolean);

function listDocs(root: string, max = 200): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    if (out.length >= max) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= max) return;
      const r = path.posix.join(rel, e.name);
      if (e.isDirectory()) walk(r); else if (e.isFile()) out.push(r);
    }
  };
  walk("docs");
  return out;
}

async function ghJson<T>(gh: GhExec, args: string[]): Promise<T[]> {
  const r = await gh(args);
  if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} exited ${r.code}`);
  const v = JSON.parse(r.stdout || "[]");
  if (!Array.isArray(v)) throw new Error(`gh ${args.slice(0, 2).join(" ")} returned non-list`);
  return v as T[];
}

export async function buildSnapshot(project: Project, opts: { gh?: GhExec; taskText?: string } = {}): Promise<Snapshot> {
  const gh = opts.gh ?? defaultGh;
  const cwd = project.path;
  const warnings: string[] = [];

  // git() already sets GIT_TERMINAL_PROMPT=0; add a timeout here so a hung remote cannot stall the snapshot.
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ code: number; stderr: string; stdout: string }>((resolve) => {
    timer = setTimeout(() => resolve({ code: 1, stderr: "fetch timed out", stdout: "" }), FETCH_TIMEOUT_MS);
  });
  const fetch = await Promise.race([
    git(cwd, ["fetch", "--quiet", "origin"], { env: "inherit" }).catch((e: Error) => ({ code: 1, stderr: e.message, stdout: "" })),
    timeout,
  ]);
  clearTimeout(timer);
  if (fetch.code !== 0) warnings.push(`git fetch origin failed: ${fetch.stderr.trim().split("\n")[0] || "unknown error"}`);

  const branch = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
  const status = await git(cwd, ["status", "--porcelain"]);
  const dirtyFiles: string[] = [];
  const untracked: string[] = [];
  for (const l of lines(status.stdout)) {
    const file = l.slice(3).replace(/^.* -> /, "");
    (l.startsWith("??") ? untracked : dirtyFiles).push(file);
  }

  let instructions: string | null = null;
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    try {
      const buf = fs.readFileSync(path.join(cwd, f));
      instructions = buf.subarray(0, MAX_INSTRUCTIONS_BYTES).toString("utf8");
      if (buf.length > MAX_INSTRUCTIONS_BYTES) {
        instructions += "\n…[truncated]";
        warnings.push(`${f} truncated to ${MAX_INSTRUCTIONS_BYTES} bytes`);
      }
      break;
    } catch { /* try next */ }
  }

  // Divergence of the local base branch vs origin's.
  const base = project.settings.defaultBranch;
  let behindBy = 0, aheadBy = 0;
  let lr = await git(cwd, ["rev-list", "--left-right", "--count", `${base}...origin/${base}`]);
  let compared = `Base branch ${base}`;
  if (lr.code !== 0) {
    lr = await git(cwd, ["rev-list", "--left-right", "--count", `HEAD...origin/${base}`]);
    compared = "HEAD"; // S5: no local base branch; the count is for the checkout's HEAD
  }
  if (lr.code !== 0) {
    warnings.push(`Cannot compare ${base} with origin/${base}: ${lr.stderr.trim().split("\n")[0] || "unknown error"}`);
  } else {
    const [a, b] = lr.stdout.trim().split(/\s+/).map(Number);
    aheadBy = a || 0; behindBy = b || 0;
  }
  if (behindBy > 0) warnings.push(`${compared} is behind origin/${base} by ${behindBy} commit(s)`);

  const github: Snapshot["github"] = { available: false, issues: [], openPrs: [], recentMergedPrs: [], ci: [] };
  if (!project.github_repo) {
    github.reason = "no GitHub remote";
  } else {
    const R = project.github_repo;
    try {
      github.issues = await ghJson(gh, ["issue", "list", "-R", R, "--limit", "30", "--json", "number,title,labels,updatedAt"]);
      github.openPrs = await ghJson(gh, ["pr", "list", "-R", R, "--state", "open", "--json", "number,title,headRefName"]);
      github.recentMergedPrs = await ghJson(gh, ["pr", "list", "-R", R, "--state", "merged", "--limit", "10", "--json", "number,title"]);
      github.ci = await ghJson(gh, ["run", "list", "-R", R, "--limit", "5", "--json", "status,conclusion,name"]);
      github.available = true;
    } catch (e) {
      github.available = false;
      github.reason = (e as Error).message;
      github.issues = []; github.openPrs = []; github.recentMergedPrs = []; github.ci = [];
    }
  }
  if (!github.available) warnings.push(`GitHub unavailable: ${github.reason}`);

  if (opts.taskText && github.available) {
    const words = sigWords(opts.taskText);
    for (const p of github.openPrs) if (overlaps(words, p.title)) warnings.push(`Possible overlap: PR #${p.number}`);
    for (const i of github.issues) if (overlaps(words, i.title)) warnings.push(`Possible overlap: issue #${i.number}`);
  }

  return {
    local: { branch, dirtyFiles, untracked, instructions, docsTree: listDocs(cwd) },
    github, divergence: { behindBy, aheadBy }, warnings,
  };
}

/** Docs paths listed in the summary; the rest are counted. */
export const MAX_DOCS_IN_SUMMARY = 50;

/**
 * Compact text for agent prompts; hard-capped at maxChars. `includeGithubLists: false` drops the open
 * issues / PRs lists (the prompt's live GitHub section carries them); merged PRs and CI stay.
 */
export function summarizeSnapshot(s: Snapshot, opts: number | { maxChars?: number; includeGithubLists?: boolean } = {}): string {
  const o = typeof opts === "number" ? { maxChars: opts } : opts;
  const maxChars = o.maxChars ?? 6000;
  const lists = o.includeGithubLists ?? true;
  const L: string[] = [];
  if (s.warnings.length) L.push("## Warnings", ...s.warnings.map((w) => `- ${w}`));
  L.push("## Local", `branch: ${s.local.branch}`,
    `dirty: ${s.local.dirtyFiles.join(", ") || "none"}`, `untracked: ${s.local.untracked.join(", ") || "none"}`,
    `divergence: ahead ${s.divergence.aheadBy}, behind ${s.divergence.behindBy}`);
  if (s.local.docsTree.length) {
    // N1: a large docs tree must not crowd the GitHub section out of the budget.
    const shown = s.local.docsTree.slice(0, MAX_DOCS_IN_SUMMARY);
    L.push("docs:", ...shown.map((d) => `- ${d}`));
    const more = s.local.docsTree.length - shown.length;
    if (more > 0) L.push(`- … and ${more} more`);
  }
  L.push("## GitHub");
  if (!s.github.available) L.push(`unavailable: ${s.github.reason}`);
  else {
    if (lists) {
      L.push("open PRs:", ...s.github.openPrs.map((p) => `- #${p.number} ${p.title} (${p.headRefName})`));
      L.push("issues:", ...s.github.issues.map((i) => `- #${i.number} ${i.title}`));
    } else L.push("(open issues and PRs: see the GitHub context section)");
    L.push("recently merged:", ...s.github.recentMergedPrs.map((p) => `- #${p.number} ${p.title}`));
    L.push("CI:", ...s.github.ci.map((c) => `- ${c.name}: ${c.status}/${c.conclusion}`));
  }
  // N1: project instructions are NOT part of this budget; buildRunRequest delivers them as their own section.
  const out = L.join("\n");
  if (out.length <= maxChars) return out;
  const note = "\n…[truncated]";
  return out.slice(0, Math.max(0, maxChars - note.length)) + note.slice(0, maxChars);
}
