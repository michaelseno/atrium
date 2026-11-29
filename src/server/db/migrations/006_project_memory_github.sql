-- Project memory (outbox of entries projected into <data>/projects/<id>/memory.md) and the cached
-- read-only GitHub context. Design: docs/architecture/2026-11-29-project-memory-and-github-context-design.md §7.
CREATE TABLE memory_entries (
  id TEXT PRIMARY KEY,                              -- ulid; also the marker written into the file
  project_id TEXT NOT NULL REFERENCES projects(id),
  task_id TEXT REFERENCES tasks(id),                -- NULL for 'init'
  job_id TEXT REFERENCES jobs(id),                  -- the memory_update job; NULL for engine lines
  trigger TEXT NOT NULL CHECK (trigger IN ('locked','approved','pr_opened','cancelled','init')),
  source TEXT NOT NULL CHECK (source IN ('agent','engine')),
  body_md TEXT NOT NULL,                            -- fully rendered + sanitised entry
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','applied')),
  created_at TEXT NOT NULL,
  applied_at TEXT
);
CREATE INDEX idx_memory_entries_pending ON memory_entries(status, project_id);
CREATE UNIQUE INDEX ux_memory_entries_job ON memory_entries(job_id) WHERE job_id IS NOT NULL;

CREATE TABLE github_context (
  project_id TEXT PRIMARY KEY REFERENCES projects(id),
  status TEXT NOT NULL CHECK (status IN ('ok','error')),  -- outcome of the LAST attempt
  attempted_at TEXT NOT NULL,
  last_ok_at TEXT,
  error TEXT,                                             -- sanitised first line, <= 200 chars
  issues_json TEXT NOT NULL DEFAULT '[]',                 -- last GOOD data
  prs_json TEXT NOT NULL DEFAULT '[]'
);
