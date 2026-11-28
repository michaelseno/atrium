/**
 * Phase 2 of applying a Transition: execute one `pending_effects` outbox row (worktree, spec and
 * role docs, context snapshot, guarded commit, verification, pull request). Every step is
 * idempotent so recover() can re-run a row the process died in. See ./effects for phase 1.
 */
import fs from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import type { AgentResult, JobRow, JobSpec, PendingEffectRow, SubtaskSpec, TaskRow } from "../domain/types";
import { buildSnapshot } from "../context/snapshot";
import { git } from "../git/git";
import { createTaskWorktree, identityArgs, writeSpec } from "../git/worktree";
import { openPullRequest } from "../release/release";
import { deniedGlobs, toProject } from "../projects/registry";
import type { EngineEvent } from "./machine";
import { applicableSteps } from "./subtasks";
import { dateOf, isCrash, jobRef, slugOf, stripId, type EffectsCtx, type Feedback, type SideEffects } from "./effects";

const DOC_DIR = { design: "docs/architecture", ui: "docs/uiux", qa: "docs/qa" } as const;
const DOC_SUFFIX = { design: "design", ui: "ui", qa: "qa" } as const;
const DOC_COLUMN = { design: "designPath", ui: "uiSpecPath", qa: "qaReportPath" } as const;

/**
 * Execute one outbox row. Throws only for failures that leave the task unable to continue
 * (no worktree); the Engine marks the row failed and surfaces a warning.
 */
export async function executeSideEffects(row: PendingEffectRow, ctx: EffectsCtx): Promise<Feedback | null> {
  const { repo, bus } = ctx;
  const fx = JSON.parse(row.payload_json) as SideEffects;
  const taskId = row.task_id;
  const projectOf = () => {
    const t = repo.getTask(taskId)!;
    return { task: t, project: toProject(repo.getProject(t.project_id)!) };
  };

  if (fx.ensureWorktree) {
    const { task, project } = projectOf();
    const wt = await createTaskWorktree(project, { id: task.id, title: task.title }, ctx.dataDir);
    repo.updateTask(taskId, { branch: wt.branch, worktreePath: wt.path });
    bus.append(taskId, "worktree_ready", { branch: wt.branch, path: wt.path });
    if (wt.warning) {
      repo.updateTask(taskId, { warning: wt.warning });
      bus.append(taskId, "warning", { message: wt.warning });
    }
  }

  if (fx.writeSpec) {
    const { task } = projectOf();
    const wt = requireWorktree(task);
    const slug = slugOf(task.title);
    const md = task.spec_md ?? `# ${task.title}\n\n${task.idea}\n`;
    // The file date is chosen once (engine clock) and persisted, so a re-run targets the same path.
    if (!fx.specDate) { fx.specDate = ctx.now().toISOString(); repo.updateEffectPayload(row.id, fx); }
    const date = new Date(fx.specDate);
    const rel = `docs/product/${dateOf(date)}-${slug}-spec.md`;
    if (await alreadyCommitted(wt, rel, md)) {
      bus.append(taskId, "spec_written", { path: rel, reused: true });
    } else {
      const written = await writeSpec(wt, slug, md, date);
      bus.append(taskId, "spec_written", { path: written });
    }
    repo.updateTask(taskId, { specPath: rel });
  }

  if (fx.snapshot) {
    const { task, project } = projectOf();
    try {
      const snap = await buildSnapshot(project, { gh: ctx.gh, taskText: `${task.title}\n${task.idea}\n${task.spec_md ?? ""}` });
      repo.insertSnapshot({ taskId, phase: fx.snapshot, json: snap });
      bus.append(taskId, "snapshot", { phase: fx.snapshot, warnings: snap.warnings.length, github: snap.github.available });
    } catch (e) {
    if (isCrash(e)) throw e;
      bus.append(taskId, "warning", { message: `context snapshot failed: ${(e as Error).message}` });
    }
  }

  for (const d of fx.docs ?? []) {
    const { task, project } = projectOf();
    const wt = requireWorktree(task);
    const rel = `${DOC_DIR[d.kind]}/${dateOf(ctx.now())}-${slugOf(task.title)}-${DOC_SUFFIX[d.kind]}.md`;
    if (picomatch(deniedGlobs(project.settings), { dot: true, nocase: true })(rel)) {
      bus.append(taskId, "warning", { message: `doc ${rel} matches a denied path; not written` });
      continue;
    }
    const committed = await commitDoc(wt, rel, d.markdown, `add ${DOC_SUFFIX[d.kind]} doc ${slugOf(task.title)}`);
    repo.updateTask(taskId, { [DOC_COLUMN[d.kind]]: rel });
    bus.append(taskId, "doc_written", { kind: d.kind, path: rel, committed });
  }

  if (fx.commit) {
    const fb = await commitStep(fx.commit, ctx, taskId, (blocked) => { fx.commit!.blocked = blocked; repo.updateEffectPayload(row.id, fx); });
    if (fb) return fb;
  }

  if (fx.verify) {
    const { task, project } = projectOf();
    const wt = requireWorktree(task);
    // I2: the verified commit is the HEAD recorded BEFORE the project commands (agent-written code) ran,
    // on a clean worktree; the commands must leave both HEAD and the clean status unchanged.
    const before = await headAndStatus(wt);
    let r: { passed: boolean; output: string };
    if (!before.head || before.status) {
      r = { passed: false, output: `[verification not run: ${before.head ? `the worktree has uncommitted changes:\n${before.status}` : "HEAD could not be read"}]` };
    } else {
      try { r = await ctx.verify(wt, project.settings); } catch (e) { if (isCrash(e)) throw e; r = { passed: false, output: `verification error: ${(e as Error).message}` }; }
      const after = await headAndStatus(wt);
      if (after.head !== before.head) {
        r = { passed: false, output: `${r.output}\n[verification failed: HEAD moved from ${before.head} to ${after.head || "?"} while the project commands ran]` };
      } else if (after.status) {
        r = { passed: false, output: `${r.output}\n[verification failed: the project commands left uncommitted changes:\n${after.status}]` };
      }
    }
    if (!fx.verify.subtaskId) {
      // Final verification: bind the owner's approval to exactly this commit (amendment 4).
      repo.updateTask(taskId, { verifiedSha: r.passed ? before.head : null });
    }
    bus.append(taskId, "verification", { subtaskId: fx.verify.subtaskId ?? null, passed: r.passed });
    const event: EngineEvent = { type: "verification", passed: r.passed, output: r.output };
    if (fx.verify.subtaskId) event.subtaskId = fx.verify.subtaskId;
    return { kind: "event", event };
  }

  if (fx.openPr) {
    const { task, project } = projectOf();
    try {
      const { url } = await openPullRequest(repo, project, task, { prTitle: fx.openPr.prTitle, prBody: fx.openPr.prBody }, ctx.gh);
      repo.updateTask(taskId, { prUrl: url });
      return { kind: "event", event: { type: "pr_opened", url } };
    } catch (e) {
    if (isCrash(e)) throw e;
      const msg = (e as Error).message;
      bus.append(taskId, "pr_failed", { error: msg });
      const src = fx.openPr.jobId ? repo.getJob(fx.openPr.jobId) : undefined;
      const resumeJob: JobSpec = src ? stripId(jobRef(src)) : { role: "release-manager", mode: "work", input: {} };
      return {
        kind: "escalate", resumeJob,
        card: { title: "Pull request could not be opened", context: msg,
          options: [{ label: "Retry", tradeoffs: "Re-runs release-manager and the push/PR step after you fix the cause." }],
          recommendation: "Fix the cause (remote, gh auth, branch) and retry." },
      };
    }
  }
  return null;
}

async function commitStep(
  c: NonNullable<SideEffects["commit"]>, ctx: EffectsCtx, taskId: string, recordBlocked: (paths: string[]) => void,
): Promise<Feedback | null> {
  const { repo, bus } = ctx;
  const job = repo.getJob(c.jobId);
  if (job?.commit_sha) return null; // already committed for this job (recovered run)
  if (c.blocked?.length) return blockedFeedback(c, ctx, c.blocked, job); // a re-run after the revert: same finding
  const task = repo.getTask(taskId)!;
  const project = toProject(repo.getProject(task.project_id)!);
  const wt = requireWorktree(task);
  const devJob: JobSpec | undefined = job ? stripId(jobRef(job)) : undefined;
  let r: { committed: boolean; blocked: string[] };
  try {
    r = await ctx.commit(wt, project.settings, c.message);
  } catch (e) {
    if (isCrash(e)) throw e;
    const msg = (e as Error).message;
    bus.append(taskId, "commit_failed", { jobId: c.jobId, error: msg });
    const sub = repo.getSubtask(c.subtaskId)!;
    const pipelineSteps = applicableSteps(JSON.parse(sub.spec_json) as SubtaskSpec, ctx.pipelineFor(task));
    const stepIndex = Math.max(0, pipelineSteps.findIndex((s) => s.commit));
    return {
      kind: "escalate", supersede: c.followUpJobIds, subtaskId: c.subtaskId,
      resetStep: { subtaskId: c.subtaskId, stepIndex },
      resumeJob: { ...(devJob ?? { role: "dev-backend", mode: "work", input: {} }), subtaskId: c.subtaskId,
        input: { ...(devJob?.input ?? {}), commitError: msg } },
      card: { title: `Commit failed for subtask ${sub.key}`, context: msg,
        options: [{ label: "Retry", tradeoffs: "Re-runs the dev step; its changes are committed again." }],
        recommendation: "Inspect the worktree; resolve the cause, then retry." },
    };
  }
  if (r.committed) {
    ctx.fault?.("after_commit");
    const sha = (await git(wt, ["rev-parse", "HEAD"])).stdout.trim();
    repo.updateJob(c.jobId, { commitSha: sha });
    bus.append(taskId, "commit", { jobId: c.jobId, subtaskId: c.subtaskId, sha, message: c.message });
    return null;
  }
  if (r.blocked.length === 0) {
    // Nothing to commit. After a crash between the commit and recording it, HEAD is that commit:
    // attribute it to the job instead of committing again.
    const head = await git(wt, ["log", "-1", "--format=%H%x00%s"]);
    const [sha, subject] = head.stdout.trim().split("\0");
    const claimed = sha ? repo.db.prepare("SELECT 1 FROM jobs WHERE commit_sha = ?").get(sha) : undefined;
    if (sha && subject === `atrium: ${c.message}` && !claimed) {
      repo.updateJob(c.jobId, { commitSha: sha });
      bus.append(taskId, "commit", { jobId: c.jobId, subtaskId: c.subtaskId, sha, message: c.message, recovered: true });
      return null;
    }
    bus.append(taskId, "commit_empty", { jobId: c.jobId, subtaskId: c.subtaskId });
    return null;
  }
  recordBlocked(r.blocked);
  bus.append(taskId, "commit_blocked", { jobId: c.jobId, subtaskId: c.subtaskId, paths: r.blocked });
  ctx.fault?.("after_commit_blocked");
  return blockedFeedback(c, ctx, r.blocked, job);
}

function blockedFeedback(c: NonNullable<SideEffects["commit"]>, ctx: EffectsCtx, blocked: string[], job: JobRow | undefined): Feedback {
  const { repo } = ctx;
  const devJob: JobSpec | undefined = job ? stripId(jobRef(job)) : undefined;
  const r = { blocked };
  const followUp = c.followUpJobIds.map((id) => repo.getJob(id)).find((j): j is JobRow => !!j);
  const finding = { severity: "blocker" as const, message: `commit blocked: changes to denied paths were reverted: ${r.blocked.join(", ")}`, file: r.blocked[0] };
  if (followUp) {
    // The follow-up step is the subtask's current step: report the block as its review result so
    // the machine sends the dev back with the finding (and counts it against the loop cap).
    const result: AgentResult = {
      status: "changes_requested", summary: finding.message, artifacts: [], findings: [finding], confidence: "high",
    };
    return { kind: "event", event: { type: "job_finished", job: jobRef(followUp), result }, supersede: c.followUpJobIds };
  }
  return {
    kind: "escalate", supersede: [], subtaskId: c.subtaskId,
    resumeJob: { ...(devJob ?? { role: "dev-backend", mode: "work", input: {} }), subtaskId: c.subtaskId,
      input: { ...(devJob?.input ?? {}), findings: [finding] } },
    card: { title: "Commit blocked on denied paths", context: finding.message,
      options: [{ label: "Retry", tradeoffs: "The dev step reruns with the finding." }], recommendation: "Retry." },
  };
}

/** HEAD sha ("" if unreadable) and `git status --porcelain` output ("" when clean; first 2000 chars). */
async function headAndStatus(wt: string): Promise<{ head: string; status: string }> {
  const h = await git(wt, ["rev-parse", "HEAD"]);
  const s = await git(wt, ["status", "--porcelain"]);
  const status = s.code === 0 ? s.stdout.trim().slice(0, 2000) : `git status failed: ${s.stderr.trim()}`;
  return { head: h.code === 0 ? h.stdout.trim() : "", status };
}

function requireWorktree(task: TaskRow): string {
  if (!task.worktree_path || !fs.existsSync(task.worktree_path)) throw new Error(`task ${task.id} has no worktree`);
  return task.worktree_path;
}

/** True when `rel` exists with exactly `md` and has no uncommitted change. */
async function alreadyCommitted(wt: string, rel: string, md: string): Promise<boolean> {
  const abs = path.join(wt, rel);
  if (!fs.existsSync(abs) || fs.readFileSync(abs, "utf8") !== md) return false;
  const st = await git(wt, ["status", "--porcelain", "--", rel]);
  return st.code === 0 && st.stdout.trim() === "";
}

/** Write one engine-owned doc and commit only that path. Idempotent: no commit when unchanged. */
export async function commitDoc(wt: string, rel: string, md: string, message: string): Promise<boolean> {
  const abs = path.join(wt, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, md.endsWith("\n") ? md : `${md}\n`);
  const add = await git(wt, ["add", "--", rel]);
  if (add.code !== 0) throw new Error(`git add ${rel} failed: ${add.stderr.trim()}`);
  const diff = await git(wt, ["diff", "--cached", "--quiet", "--", rel]);
  if (diff.code === 0) return false;
  const c = await git(wt, [...(await identityArgs(wt)), "commit", "--quiet", "-m", `atrium: ${message}`, "--", rel]);
  if (c.code !== 0) throw new Error(`git commit ${rel} failed: ${c.stderr.trim() || c.stdout.trim()}`);
  return true;
}
