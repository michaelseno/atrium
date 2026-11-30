export type Role = 'coordinator'|'po'|'architect'|'uiux'|'dev-backend'|'dev-frontend'
  |'design-reviewer'|'security-reviewer'|'qa'|'quality-reviewer'|'release-manager';
export type TaskStage = 'refining'|'planning'|'building'|'final_review'
  |'awaiting_approval'|'releasing'|'pr_opened'|'cancelled';
export type SubtaskStage = 'pending'|'in_progress'|'done'|'escalated';
export type JobMode = 'refine'|'work'|'answer'|'final'|'replan'|'summarize_blocker'|'release_summary'|'memory_update';
export type JobStatus = 'queued'|'running'|'waiting_runner'|'done'|'failed';
export interface Finding { severity: 'blocker'|'major'|'minor'; message: string; file?: string }
export interface AgentResult {
  status: 'done'|'changes_requested'|'question'|'blocked';
  summary: string; artifacts: string[]; findings: Finding[];
  question?: { to: Role|'owner'; text: string; options?: string[] };
  confidence: 'low'|'medium'|'high';
  data?: unknown;               // role-specific payload (subtasks, spec, decision card, pr)
}
export interface SubtaskSpec { key: string; title: string; description: string;
  acceptance: string[]; area: 'backend'|'frontend'; tags: ('ui'|'security')[]; dependsOn: string[] }
export interface DecisionCard { title: string; context: string;
  /** `action` (engine-error cards only): what answering with this option does. */
  options: { label: string; tradeoffs: string; action?: 'retry'|'cancel' }[]; recommendation: string }
export interface ProjectSettings { commands: { setup?: string; test: string; lint?: string };
  deniedPaths: string[]; defaultBranch: string;
  /** Extra env var NAMES passed to project commands and agent runs (allow-list; see runners/env.ts). */
  env?: string[] }
export interface JobSpec { role: Role; mode: JobMode; subtaskId?: string; input: Record<string, unknown> }

export const ROLES: readonly Role[] = [
  'coordinator','po','architect','uiux','dev-backend','dev-frontend',
  'design-reviewer','security-reviewer','qa','quality-reviewer','release-manager',
];

// Row types as stored (snake_case columns; *_json columns are raw JSON text).
export interface ProjectRow { id: string; name: string; path: string; github_repo: string | null; settings_json: string; created_at: string }
export interface TaskRow { id: string; project_id: string; title: string; idea: string; stage: TaskStage; branch: string | null; worktree_path: string | null; spec_md: string | null; pipeline_id: string; pipeline_version: number; created_at: string; updated_at: string;
  // migration 002 (optional so pre-002 fixtures still type-check)
  agent_questions_this_step?: number; ready_to_lock?: number; warning?: string | null; design_path?: string | null;
  ui_spec_path?: string | null; qa_report_path?: string | null; spec_path?: string | null; pr_url?: string | null; verified_sha?: string | null;
  // migration 003 (M4)
  pr_title?: string | null; pr_body?: string | null }
export interface SubtaskRow { id: string; task_id: string; key: string; title: string; spec_json: string; area: string; tags_json: string; depends_on_json: string; stage: SubtaskStage; step_index: number; loop_count: number }
export interface JobRow { id: string; task_id: string | null; subtask_id: string | null; role: Role; mode: JobMode; input_json: string; status: JobStatus; runner: string; attempts: number; not_before: string | null; wait_reason: string | null; created_at: string;
  retry_of?: string | null; run_id?: string | null; commit_sha?: string | null; finished_at?: string | null }
export interface RunRow { id: string; job_id: string; runner: string; prompt_version: string | null; started_at: string; ended_at: string | null; exit_code: number | null; raw_output: string | null; result_json: string | null; usage_json: string | null; status: string;
  model_requested?: string | null; model_observed?: string | null; cli_version?: string | null; policy_version?: string | null }
export interface MessageRow { id: string; task_id: string; subtask_id: string | null; kind: string; from_role: string | null; to_role: string | null; body: string; created_at: string }
export type AttachmentKind = 'text' | 'image' | 'pdf';
export interface AttachmentRow { id: string; task_id: string; message_id: string | null; name: string; kind: AttachmentKind; mime: string; ext: string; size_bytes: number; sha256: string; created_at: string; claimed_at: string | null }
export interface DecisionRow { id: string; task_id: string; subtask_id: string | null; kind: string; card_json: string; status: string; answer_json: string | null; created_at: string; answered_at: string | null; resume_job_json?: string | null; reviewed_sha?: string | null }
export interface EventRow { id: number; task_id: string | null; type: string; payload_json: string; created_at: string }
export interface SnapshotRow { id: string; task_id: string; phase: string; json: string; created_at: string }
export interface RunnerStateRow { runner: string; paused_until: string | null; backoff_level: number; pause_generation: number }
export interface PendingEffectRow { id: string; task_id: string; job_id: string | null; payload_json: string; status: 'pending'|'done'|'failed'|'cancelled'; error: string | null; created_at: string; finished_at: string | null }
export type MemoryTrigger = 'locked'|'approved'|'pr_opened'|'cancelled'|'init';
export interface MemoryEntryRow { id: string; project_id: string; task_id: string | null; job_id: string | null; trigger: MemoryTrigger; source: 'agent'|'engine'; body_md: string; status: 'pending'|'applied'; created_at: string; applied_at: string | null }
export interface GithubContextRow { project_id: string; status: 'ok'|'error'; attempted_at: string; last_ok_at: string | null; error: string | null; issues_json: string; prs_json: string }
