CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  github_repo TEXT,
  settings_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  idea TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'refining',
  branch TEXT,
  worktree_path TEXT,
  spec_md TEXT,
  pipeline_id TEXT NOT NULL,
  pipeline_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE subtasks (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  area TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  stage TEXT NOT NULL DEFAULT 'pending',
  step_index INTEGER NOT NULL DEFAULT 0,
  loop_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE (task_id, key)
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  subtask_id TEXT REFERENCES subtasks(id),
  role TEXT NOT NULL,
  mode TEXT NOT NULL,
  input_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  runner TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  not_before TEXT,
  wait_reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_jobs_status ON jobs(status);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  runner TEXT NOT NULL,
  prompt_version TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  exit_code INTEGER,
  raw_output TEXT,
  result_json TEXT,
  usage_json TEXT,
  status TEXT NOT NULL DEFAULT 'running'
);
CREATE INDEX idx_runs_started ON runs(started_at);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  subtask_id TEXT REFERENCES subtasks(id),
  kind TEXT NOT NULL,
  from_role TEXT,
  to_role TEXT,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  subtask_id TEXT REFERENCES subtasks(id),
  kind TEXT NOT NULL,
  card_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  answer_json TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;

CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  phase TEXT NOT NULL,
  json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE runner_state (
  runner TEXT PRIMARY KEY,
  paused_until TEXT,
  backoff_level INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);

INSERT INTO settings(key, value_json) VALUES
 ('concurrency', '1'),
 ('runnerForRole', '{"coordinator":"claude-cli","po":"claude-cli","architect":"claude-cli","uiux":"claude-cli","dev-backend":"claude-cli","dev-frontend":"claude-cli","design-reviewer":"claude-cli","security-reviewer":"claude-cli","qa":"claude-cli","quality-reviewer":"claude-cli","release-manager":"claude-cli"}'),
 ('modelForRole', '{"coordinator":"sonnet","po":"sonnet","architect":"opus","uiux":"sonnet","dev-backend":"sonnet","dev-frontend":"sonnet","design-reviewer":"sonnet","security-reviewer":"sonnet","qa":"sonnet","quality-reviewer":"sonnet","release-manager":"sonnet"}'),
 ('guardrails', '{"windowHours":5,"maxRunsPerWindow":25,"maxRunsPerTaskPerWindow":10,"maxRunsPerWeek":150,"runTimeoutMin":30}');
