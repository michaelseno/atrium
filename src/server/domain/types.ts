export type Role = 'coordinator'|'po'|'architect'|'uiux'|'dev-backend'|'dev-frontend'
  |'design-reviewer'|'security-reviewer'|'qa'|'quality-reviewer'|'release-manager';
export type TaskStage = 'refining'|'planning'|'building'|'final_review'
  |'awaiting_approval'|'releasing'|'pr_opened'|'cancelled';
export type SubtaskStage = 'pending'|'in_progress'|'done'|'escalated';
export type JobMode = 'refine'|'work'|'answer'|'final'|'replan'|'summarize_blocker'|'release_summary';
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
  options: { label: string; tradeoffs: string }[]; recommendation: string }
export interface ProjectSettings { commands: { setup?: string; test: string; lint?: string };
  deniedPaths: string[]; defaultBranch: string }
export interface JobSpec { role: Role; mode: JobMode; subtaskId?: string; input: Record<string, unknown> }

export const ROLES: readonly Role[] = [
  'coordinator','po','architect','uiux','dev-backend','dev-frontend',
  'design-reviewer','security-reviewer','qa','quality-reviewer','release-manager',
];

// Row types as stored (snake_case columns; *_json columns are raw JSON text).
export interface ProjectRow { id: string; name: string; path: string; github_repo: string | null; settings_json: string; created_at: string }
export interface TaskRow { id: string; project_id: string; title: string; idea: string; stage: TaskStage; branch: string | null; worktree_path: string | null; spec_md: string | null; pipeline_id: string; pipeline_version: number; created_at: string; updated_at: string }
export interface SubtaskRow { id: string; task_id: string; key: string; title: string; spec_json: string; area: string; tags_json: string; depends_on_json: string; stage: SubtaskStage; step_index: number; loop_count: number }
export interface JobRow { id: string; task_id: string | null; subtask_id: string | null; role: Role; mode: JobMode; input_json: string; status: JobStatus; runner: string; attempts: number; not_before: string | null; wait_reason: string | null; created_at: string }
export interface RunRow { id: string; job_id: string; runner: string; prompt_version: string | null; started_at: string; ended_at: string | null; exit_code: number | null; raw_output: string | null; result_json: string | null; usage_json: string | null; status: string }
export interface MessageRow { id: string; task_id: string; subtask_id: string | null; kind: string; from_role: string | null; to_role: string | null; body: string; created_at: string }
export interface DecisionRow { id: string; task_id: string; subtask_id: string | null; kind: string; card_json: string; status: string; answer_json: string | null; created_at: string; answered_at: string | null }
export interface EventRow { id: number; task_id: string | null; type: string; payload_json: string; created_at: string }
export interface SnapshotRow { id: string; task_id: string; phase: string; json: string; created_at: string }
export interface RunnerStateRow { runner: string; paused_until: string | null; backoff_level: number }
