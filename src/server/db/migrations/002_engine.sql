-- Task 11: engine state that 001 lacks. Never edit 001.

-- Machine state persisted on the task (TaskState.agentQuestionsThisStep) and engine-written task facts.
ALTER TABLE tasks ADD COLUMN agent_questions_this_step INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN ready_to_lock INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN warning TEXT;
ALTER TABLE tasks ADD COLUMN design_path TEXT;
ALTER TABLE tasks ADD COLUMN ui_spec_path TEXT;
ALTER TABLE tasks ADD COLUMN qa_report_path TEXT;
ALTER TABLE tasks ADD COLUMN spec_path TEXT;
ALTER TABLE tasks ADD COLUMN pr_url TEXT;

-- The job an escalation resumes once the owner answers (Transition.decision.resumeJob).
ALTER TABLE decisions ADD COLUMN resume_job_json TEXT;

-- Job result linkage and crash idempotency.
ALTER TABLE jobs ADD COLUMN retry_of TEXT REFERENCES jobs(id);   -- reissue after unparseable output
ALTER TABLE jobs ADD COLUMN run_id TEXT;                          -- run whose result finished the job
ALTER TABLE jobs ADD COLUMN commit_sha TEXT;                      -- commit made for this (dev) job
ALTER TABLE jobs ADD COLUMN finished_at TEXT;
CREATE INDEX idx_jobs_task ON jobs(task_id, status);
CREATE INDEX idx_runs_job ON runs(job_id);

-- Outbox: the side effects of an applied Transition, written in the same SQLite transaction
-- as the DB state, executed afterwards, re-executed by recover() if the process died first.
CREATE TABLE pending_effects (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  job_id TEXT REFERENCES jobs(id),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | done | failed
  error TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_pending_effects_status ON pending_effects(status, task_id);

-- Owner amendment (2026-11-28): per-task window cap 10 -> 20, only if the owner has not changed it.
UPDATE settings SET value_json = json_set(value_json, '$.maxRunsPerTaskPerWindow', 20)
 WHERE key = 'guardrails' AND json_extract(value_json, '$.maxRunsPerTaskPerWindow') = 10;

-- Run provenance (null when unknown). policy_version = sha of the runnerForRole/modelForRole settings.
ALTER TABLE runs ADD COLUMN model_requested TEXT;
ALTER TABLE runs ADD COLUMN model_observed TEXT;
ALTER TABLE runs ADD COLUMN cli_version TEXT;
ALTER TABLE runs ADD COLUMN policy_version TEXT;

-- Approval is bound to the commit that passed final verification.
ALTER TABLE tasks ADD COLUMN verified_sha TEXT;          -- HEAD when final verification last passed
ALTER TABLE decisions ADD COLUMN reviewed_sha TEXT;      -- copied onto the final_approval decision
