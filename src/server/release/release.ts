import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Repo } from "../db/repo";
import type { TaskRow } from "../domain/types";
import type { GhExec } from "../context/snapshot";
import { git } from "../git/git";
import type { Project } from "../projects/registry";

export const PR_FOOTER = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_RE = /^(feature|bugfix)\/atrium-[A-Za-z0-9._\/-]+$/;
const BASE_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;
const PR_URL_RE = /https:\/\/\S+\/pull\/\d+/;

export class ReleaseError extends Error {
  constructor(msg: string) { super(msg); this.name = "ReleaseError"; }
}

/**
 * Approval contract (written by the engine when the owner answers the `final_approval` card):
 *   the task's LATEST final_approval decision: status = 'answered', answer_json = {"approved": true},
 *   reviewed_sha = the HEAD that passed final verification.
 * Anything else (false, missing key, non-boolean, unparseable, invalidated by a send-back, an older
 * approval superseded by a newer card, no reviewed_sha) is NOT approval. Returns the reviewed sha.
 */
function approvedSha(repo: Repo, taskId: string): string | null {
  const finals = repo.listDecisions({ taskId }).filter((d) => d.kind === "final_approval");
  const d = finals[finals.length - 1];
  if (!d || d.status !== "answered" || !d.answer_json || !d.reviewed_sha) return null;
  try {
    const a = JSON.parse(d.answer_json) as unknown;
    const ok = typeof a === "object" && a !== null && (a as { approved?: unknown }).approved === true;
    return ok ? d.reviewed_sha : null;
  } catch { return null; }
}

/**
 * The only code path in Atrium that writes to GitHub. All preconditions are checked before any process runs.
 * Idempotent: if an open PR already exists for the branch (re-run after crash), its URL is returned.
 * Not wired into engine effects here (Task 11 does that).
 */
export async function openPullRequest(
  repo: Repo, project: Project, task: TaskRow, pr: { prTitle: string; prBody: string }, gh: GhExec,
): Promise<{ url: string }> {
  const fresh = repo.getTask(task.id);
  if (!fresh || fresh.stage !== "releasing") throw new ReleaseError(`task stage must be 'releasing' (got '${fresh?.stage}')`);
  const reviewedSha = approvedSha(repo, task.id);
  if (!reviewedSha) throw new ReleaseError("no approved final_approval decision (with reviewed_sha) for task");
  if (fresh.project_id !== project.id) throw new ReleaseError("task does not belong to the given project");
  if (!project.github_repo) throw new ReleaseError("project has no GitHub remote (github_repo is null)");
  if (!REPO_RE.test(project.github_repo)) throw new ReleaseError(`invalid github_repo: ${project.github_repo}`);
  const branch = fresh.branch;
  if (!branch || !BRANCH_RE.test(branch) || branch.includes("..")) throw new ReleaseError(`refusing to release branch: ${branch}`);
  if (!fresh.worktree_path) throw new ReleaseError("task has no worktree_path");
  const ghRepo = project.github_repo;
  const base = project.settings.defaultBranch;
  if (typeof base !== "string" || !BASE_RE.test(base) || base.includes("..")) throw new ReleaseError(`invalid default branch: ${base}`);
  if (typeof pr.prTitle !== "string" || !pr.prTitle.trim() || /[\r\n]/.test(pr.prTitle)) throw new ReleaseError("PR title must be a non-empty single line");

  // The approval covers exactly the reviewed commit: refuse if HEAD moved or the worktree is dirty.
  const head = await git(fresh.worktree_path, ["rev-parse", "HEAD"]);
  if (head.code !== 0 || head.stdout.trim() !== reviewedSha) {
    throw new ReleaseError(`HEAD ${head.stdout.trim() || "?"} is not the reviewed commit ${reviewedSha}; approval does not cover it`);
  }
  const status = await git(fresh.worktree_path, ["status", "--porcelain"]);
  if (status.code !== 0 || status.stdout.trim() !== "") throw new ReleaseError("worktree has uncommitted changes; refusing to release");

  // Plain push of exactly this branch; never force.
  // Credentials need the owner env; hooks stay off (git() always disables them, R10).
  const push = await git(fresh.worktree_path, ["push", "-u", "origin", branch], { env: "inherit" });
  if (push.code !== 0) throw new ReleaseError(`git push failed: ${push.stderr.trim() || push.stdout.trim()}`);

  const existing = await gh(["pr", "list", "-R", ghRepo, "--head", branch, "--state", "open", "--json", "url"]);
  if (existing.code === 0) {
    try {
      const list = JSON.parse(existing.stdout) as { url?: string }[];
      const u = Array.isArray(list) ? list[0]?.url : undefined;
      if (typeof u === "string" && PR_URL_RE.test(u)) return { url: u.match(PR_URL_RE)![0] };
    } catch { /* unparseable list: fall through to create */ }
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-pr-"));
  const bodyFile = path.join(dir, "body.md");
  try {
    fs.writeFileSync(bodyFile, pr.prBody.includes(PR_FOOTER) ? `${pr.prBody}\n` : `${pr.prBody}\n\n${PR_FOOTER}\n`, { mode: 0o600 });
    const r = await gh(["pr", "create", "-R", ghRepo, "--base", base, "--head", branch, `--title=${pr.prTitle}`, "--body-file", bodyFile]);
    if (r.code !== 0) throw new ReleaseError(`gh pr create failed (exit ${r.code}): ${r.stdout.trim()}`);
    const url = r.stdout.match(PR_URL_RE)?.[0];
    if (!url) throw new ReleaseError(`could not parse PR URL from gh output: ${r.stdout.trim()}`);
    return { url };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
