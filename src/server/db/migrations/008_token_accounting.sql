-- P1 token accounting (design docs/architecture/2026-12-01-token-accounting-design.md §7 + review addendum).
-- One row per (run, model); the source of every token aggregate. task_id/role/occurred_at are copied from
-- jobs/runs at write time (rows are immutable). task_id is nullable because jobs.task_id is (001_init.sql).
CREATE TABLE IF NOT EXISTS run_usage (
  run_id TEXT NOT NULL REFERENCES runs(id),
  model TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'claude',
  occurred_at TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(id),
  role TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_creation_tokens >= 0),
  PRIMARY KEY (run_id, model)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_run_usage_time ON run_usage(occurred_at);
CREATE INDEX IF NOT EXISTS idx_run_usage_task ON run_usage(task_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_run_usage_role_time ON run_usage(role, occurred_at);

-- Backfill. Tolerant and re-runnable: JSON functions only ever see a json_valid-guarded value ('{}' otherwise),
-- inserts are OR IGNORE, and limit runs record nothing. A counter counts only when it is a JSON number >= 0.

-- Step 1: per-model rows from the CLI's `modelUsage` in runs.raw_output (valid only when stderr was empty).
INSERT OR IGNORE INTO run_usage(run_id, model, provider, occurred_at, task_id, role,
  input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens)
WITH src AS (
  SELECT r.id AS run_id,
         CASE r.runner WHEN 'claude-cli' THEN 'claude' ELSE r.runner END AS provider,
         COALESCE(r.ended_at, r.started_at) AS occurred_at, j.task_id, j.role,
         CASE WHEN json_valid(r.raw_output) THEN r.raw_output ELSE '{}' END AS doc
  FROM runs r JOIN jobs j ON j.id = r.job_id
  WHERE r.status <> 'limit'
), with_mu AS (
  SELECT * FROM src WHERE json_type(doc, '$.modelUsage') = 'object'
), per_model AS (
  SELECT s.run_id, s.provider, s.occurred_at, s.task_id, s.role,
         CASE WHEN m.key = '' THEN 'unknown' ELSE m.key END AS model,
         CASE WHEN json_type(m.value, '$.inputTokens') IN ('integer', 'real') AND json_extract(m.value, '$.inputTokens') >= 0
              THEN CAST(json_extract(m.value, '$.inputTokens') AS INTEGER) ELSE 0 END AS i,
         CASE WHEN json_type(m.value, '$.outputTokens') IN ('integer', 'real') AND json_extract(m.value, '$.outputTokens') >= 0
              THEN CAST(json_extract(m.value, '$.outputTokens') AS INTEGER) ELSE 0 END AS o,
         CASE WHEN json_type(m.value, '$.cacheReadInputTokens') IN ('integer', 'real') AND json_extract(m.value, '$.cacheReadInputTokens') >= 0
              THEN CAST(json_extract(m.value, '$.cacheReadInputTokens') AS INTEGER) ELSE 0 END AS cr,
         CASE WHEN json_type(m.value, '$.cacheCreationInputTokens') IN ('integer', 'real') AND json_extract(m.value, '$.cacheCreationInputTokens') >= 0
              THEN CAST(json_extract(m.value, '$.cacheCreationInputTokens') AS INTEGER) ELSE 0 END AS cc
  FROM with_mu s, json_each(s.doc, '$.modelUsage') m
  WHERE m.type = 'object'
)
SELECT run_id, model, provider, occurred_at, task_id, role, i, o, cr, cc
FROM per_model WHERE i + o + cr + cc > 0;

-- Step 2: runs still without rows -> one row from the aggregate snake_case runs.usage_json.
INSERT OR IGNORE INTO run_usage(run_id, model, provider, occurred_at, task_id, role,
  input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens)
WITH src AS (
  SELECT r.id AS run_id,
         COALESCE(NULLIF(r.model_observed, ''), NULLIF(r.model_requested, ''), 'unknown') AS model,
         CASE r.runner WHEN 'claude-cli' THEN 'claude' ELSE r.runner END AS provider,
         COALESCE(r.ended_at, r.started_at) AS occurred_at, j.task_id, j.role,
         CASE WHEN json_valid(r.usage_json) THEN r.usage_json ELSE '{}' END AS doc
  FROM runs r JOIN jobs j ON j.id = r.job_id
  WHERE r.status <> 'limit' AND NOT EXISTS (SELECT 1 FROM run_usage u WHERE u.run_id = r.id)
), agg AS (
  SELECT run_id, model, provider, occurred_at, task_id, role,
         CASE WHEN json_type(doc, '$.input_tokens') IN ('integer', 'real') AND json_extract(doc, '$.input_tokens') >= 0
              THEN CAST(json_extract(doc, '$.input_tokens') AS INTEGER) ELSE 0 END AS i,
         CASE WHEN json_type(doc, '$.output_tokens') IN ('integer', 'real') AND json_extract(doc, '$.output_tokens') >= 0
              THEN CAST(json_extract(doc, '$.output_tokens') AS INTEGER) ELSE 0 END AS o,
         CASE WHEN json_type(doc, '$.cache_read_input_tokens') IN ('integer', 'real') AND json_extract(doc, '$.cache_read_input_tokens') >= 0
              THEN CAST(json_extract(doc, '$.cache_read_input_tokens') AS INTEGER) ELSE 0 END AS cr,
         CASE WHEN json_type(doc, '$.cache_creation_input_tokens') IN ('integer', 'real') AND json_extract(doc, '$.cache_creation_input_tokens') >= 0
              THEN CAST(json_extract(doc, '$.cache_creation_input_tokens') AS INTEGER) ELSE 0 END AS cc
  FROM src WHERE json_type(doc) = 'object'
)
SELECT run_id, model, provider, occurred_at, task_id, role, i, o, cr, cc
FROM agg WHERE i + o + cr + cc > 0;

-- Step 3: multi-model runs -> model_observed = primary model (same order as pickPrimaryModel in claudeCli.ts).
UPDATE runs SET model_observed = (
  SELECT u.model FROM run_usage u WHERE u.run_id = runs.id
  ORDER BY u.output_tokens DESC, (u.input_tokens + u.cache_read_tokens + u.cache_creation_tokens) DESC, u.model ASC
  LIMIT 1
)
WHERE id IN (SELECT run_id FROM run_usage GROUP BY run_id HAVING COUNT(*) > 1);
