# Technical Design: P1 - Token accounting + trends

Status: draft for implementation. Branch: `feature/token-accounting`. Scope is observability only: no change to scheduling, guardrails, models or prompts.

## 1. Feature Overview
Record tokens per (run, model) in a provider-neutral table, fix `runs.model_observed` for multi-model runs, and expose totals (run/task/role/week) plus a daily trend. Show them on TaskDetail and Agents (inline-SVG chart, no new deps).

## 2. Requirements Summary (owner-confirmed)
Tokens only (input, output, cache read, cache creation); no cost or share-of-limit. Claude-only today, `provider` column for Codex later. Backfill from existing data, tolerant of bad data. Out of scope: budgets/caps, forecasting, per-project filters, alerts, cost.

## 3. Verified CLI usage shape
- `claudeCli.ts:174-187`: stdout is parsed as one JSON object; `usage` is kept as-is (`:183`); `modelObserved = Object.keys(modelUsage)[0]` (`:185-186`) - the bug for multi-model runs.
- Repo fixtures only exercise `usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: { "claude-fake-model": {} }` (`tests/fixtures/fake-claude.mjs:38`, `fake-claude-script.mjs:54`). `modelUsage` values are EMPTY in fixtures, and no real-CLI sample exists in the repo.
- Real CLI shape (from CLI behaviour, NOT verifiable in repo - see Risk R1): `usage` is snake_case (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`); `modelUsage` is keyed by model id with camelCase values (`inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`, plus ignored `costUSD`, `contextWindow`, ...).
- Parsing rules: every counter is read only if `Number.isFinite(n) && n >= 0`, floored; else 0. Unknown keys ignored.
- Persisted today: `runs.usage_json` (aggregate `usage` only; `scheduler.ts:348,360,387,403`) and `runs.raw_output` (full stdout+stderr, so `modelUsage` is recoverable for backfill when stdout is valid JSON).

## 4. Technical Scope
In: runner returns per-model usage; `run_usage` table; model_observed rule; backfill; read-only aggregation API; UI. Out: everything in section 2 out-of-scope, plus Codex runner, retention/pruning, export. Future: Codex fills `provider='codex'` rows with the same schema.

## 5. Architecture Overview
```
claude -p JSON -> claudeCli.ts (parse) -> RunOutcome.ok.modelUsage[] -> scheduler endRun() (inside existing tx)
   -> repo.updateRun + repo.replaceRunUsage -> run_usage (SQLite)
GET /api/usage/* , /api/tasks/:id/usage  -> repo aggregation reads -> web (TaskDetail, Agents)
```
No new service or process. Writes piggyback on the existing run-completion transaction.

## 6. Components
| Component | Change |
|---|---|
| `runners/types.ts` | Add `export interface ModelTokens { model: string; input: number; output: number; cacheRead: number; cacheCreation: number }`; `RunOutcome.ok` gains `modelUsage?: ModelTokens[]`. Keep `usage?: object` and `modelObserved?` (still populated). |
| `runners/claudeCli.ts` | New exported pure fn `parseModelUsage(parsed): ModelTokens[]` per section 3. If `modelUsage` yields no rows with tokens but `usage` has counters, return one row with `model = requested model (req.model)` (documented fallback). `modelObserved` = `pickPrimaryModel(rows)`. |
| `db/migrations/008_token_accounting.sql` | DDL + backfill (section 7). (007 is taken: `007_runner_pause_generation.sql`.) |
| `db/repo.ts` | New repo functions (section 7.3). |
| `engine/scheduler.ts` | `endRun` closure (`:~304`) also writes usage (section 10). |
| `engine/usage.ts` or new `engine/tokenStats.ts` | Thin shaping of repo rows into DTOs; keep `usage.ts` guardrails untouched. |
| `api/routes.ts` | 3 GET routes + zod query schemas. |
| `web/api.ts`, `web/pages/Agents.tsx`, `web/pages/TaskDetail.tsx`, new `web/shell/TokenTrend.tsx` | UI. |

## 7. Data Model

### 7.1 `run_usage` (migration 008)
Purpose: one row per (run, model); source for all token aggregates. PK `(run_id, model)`.
```sql
CREATE TABLE run_usage (
  run_id TEXT NOT NULL REFERENCES runs(id),
  model TEXT NOT NULL,                         -- model id as reported; 'unknown' when absent
  provider TEXT NOT NULL DEFAULT 'claude',     -- 'claude' | later 'codex'
  occurred_at TEXT NOT NULL,                   -- UTC ISO; = runs.ended_at (fallback started_at)
  task_id TEXT REFERENCES tasks(id),           -- denormalised from jobs (NULL for non-task jobs)
  role TEXT NOT NULL,                          -- denormalised from jobs.role
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_creation_tokens >= 0),
  PRIMARY KEY (run_id, model)
) WITHOUT ROWID;
CREATE INDEX idx_run_usage_time ON run_usage(occurred_at);
CREATE INDEX idx_run_usage_task ON run_usage(task_id);
CREATE INDEX idx_run_usage_role_time ON run_usage(role, occurred_at);
```
Denormalising task_id/role/occurred_at avoids joins in every aggregate and keeps rows immutable (jobs/runs never change role/task). Ownership: single local user; scoped by task. Lifecycle: inserted once at run completion (idempotent replace); never updated; no delete (no task deletion exists today; if added, delete by task_id).

### 7.2 Backfill (same migration, pure SQL, tolerant)
Wrapped by the existing per-migration transaction (`connection.ts:26-30`). All steps gated by `json_valid(...)`; invalid/missing rows are skipped, never fail the migration.
1. Runs with `json_valid(raw_output)` and `json_type(raw_output,'$.modelUsage')='object'`: `INSERT OR IGNORE ... FROM runs r JOIN jobs j, json_each(r.raw_output,'$.modelUsage') m`, reading `$.inputTokens` etc. via `COALESCE(json_extract(m.value,'$.x'),0)`. Rows where all four counters are 0 are skipped here.
2. Runs with `json_valid(usage_json)` and no row yet: one row, `model = COALESCE(model_observed, model_requested, 'unknown')`, counters from snake_case `usage_json`.
3. Only for runs backfilled in step 1 with >1 model: `UPDATE runs SET model_observed = <top-output model>`. Single-model runs unchanged. (Note: `raw_output` of ok runs is stdout+stderr; if stderr was non-empty `json_valid` fails and step 2 applies. Accept.)
Non-numeric JSON values yield 0 via `CASE WHEN typeof(x) IN ('integer','real') AND x>=0 THEN CAST(x AS INTEGER) ELSE 0 END`. `occurred_at = COALESCE(ended_at, started_at)`. `provider` defaults to 'claude' (only runner today).

### 7.3 model_observed rule
`pickPrimaryModel(rows)`: model with greatest `output` tokens; ties -> greatest `input+cacheRead+cacheCreation`; ties -> lexicographically first (deterministic). Empty -> undefined. Same function used by runner and (as SQL `ORDER BY output_tokens DESC, ...`) by backfill.

### 7.4 Repo functions (`db/repo.ts`)
- `replaceRunUsage(runId, rows: ModelTokens[])` - looks up job (task_id, role) and run.ended_at; `DELETE` then `INSERT` for the run (idempotent). Must be called inside caller's transaction. Provider from `providerOfRunner(runs.runner)` (`'claude-cli' -> 'claude'`, unknown -> runner string).
- `usageTotals(f: {from?: string; to?: string; taskId?: string; role?: string})` -> `{input, output, cacheRead, cacheCreation, runs}` (runs = `COUNT(DISTINCT run_id)`).
- `usageByRun(taskId)` -> rows joined to runs/jobs: `runId, jobId, role, mode, startedAt, status, models[]`.
- `usageByRole(from, to)`; `usageByWeek(weeks)`; `usageDaily(days, groupBy: 'model'|'role')` -> `{day, key, input, output, cacheRead, cacheCreation}`.
All use bound params; groupBy is mapped from a closed enum to a column name (never interpolated from input).

## 8. API Contracts
Auth: all routes pass the existing `makeGuard` Host/Origin checks (GET needs no token). No ownership model (single local user). Errors use existing `HttpError`/`parse(...)` helper: 400 on zod failure, 404 for unknown task. Shared DTO:
```ts
TokenCounts = { input:number; output:number; cacheRead:number; cacheCreation:number } // ints >= 0
```
Display total = sum of all four; UI shows the breakdown, because cache reads dominate (see R3).

### GET /api/usage/summary?days=7|30
Query (zod, strict): `days: z.coerce.number().pipe(z.union([z.literal(7), z.literal(30)])).default(7)`.
Response 200:
```json
{ "days":7, "window": {TokenCounts + "runs":n}, "allTime": {TokenCounts + "runs":n},
  "byRole": [{"role":"dev-backend", ...TokenCounts, "runs":n}],
  "byWeek": [{"weekStart":"2026-11-30", ...TokenCounts, "runs":n}] }
```
`byRole` covers the window, includes only roles with usage, sorted by total desc. `byWeek`: last 8 calendar weeks, Monday-start, local time, oldest first, zero-filled.

### GET /api/usage/trend?days=7|30&groupBy=model|role
Query: same `days`; `groupBy: z.enum(["model","role"]).default("model")`.
Response 200:
```json
{ "days":30, "groupBy":"model", "keys":["claude-sonnet-..."],
  "series":[{"day":"2026-11-02","values":{"claude-sonnet-...": TokenCounts}}] }
```
`series` has exactly `days` entries ending today (local), zero-filled, oldest first; `keys` sorted by window total desc, capped at 8 with remainder merged into `"other"`.

### GET /api/tasks/:id/usage
Params: `IdParams`. 404 if task missing. Response 200:
```json
{ "taskId":"...", "total": TokenCounts,
  "runs":[{"runId":"...","role":"po","mode":"...","startedAt":"...","status":"ok",
           "models":[{"model":"...", ...TokenCounts}], "total": TokenCounts}] }
```
Runs ordered by started_at; runs with no usage rows appear with zero total (`models: []`) so the UI can show "no data". Side effects: none (all GET, read-only). Idempotent.

## 9. Frontend Impact
- `web/api.ts`: `getUsageSummary(days)`, `getUsageTrend(days, groupBy)`, `getTaskUsage(id)` with matching TS types.
- TaskDetail: a "Tokens" card (task total + breakdown) and per-run token figure in the existing run list/timeline (via `runId` match). States: loading skeleton, error with Retry, empty "No token data recorded for this task."
- Agents: below `<UsageMeters>` (`Agents.tsx:41`) add "Token usage" section: window total + 4-way breakdown, byRole table, weekly list, and `TokenTrend` (inline SVG stacked bars per day; 7/30 toggle; group by model/role toggle). Chart a11y: `role="img"` with `aria-label` summary, plus a visually-hidden data table; colour not the only encoding (legend with labels); uses existing CSS tokens for light/dark. Same state trio as above.
- No new dependencies. UI copy never mentions cost or limits. Fetch on mount; no polling (refresh on task/run events is optional, not required).

## 10. Backend Logic
- Responsibilities: parse -> persist -> aggregate.
- Persistence path: in `execute()`, extend the `endRun` closure so that after `updateRun`, if `outcome.kind === "ok"` and `outcome.modelUsage?.length`, call `repo.replaceRunUsage(runId, outcome.modelUsage)`. All four finishing callers (`scheduler.ts:348, 360, 391, 403`) already invoke `endRun` inside `db.transaction`/`dispatchLocked inTx`, so usage commits atomically with run completion and rolls back with it when the `stillCurrent` guard drops the run. The `limit` branch (`:320`) has no usage and writes nothing. Error/unparseable runs with `ok` outcome (unparseable result text) still record tokens (they were spent).
- `model_observed` is passed to `updateRun` as today, now from `pickPrimaryModel`.
- Validation: runner clamps counters; repo CHECKs reject negatives (a violation must not fail run completion: `parseModelUsage` guarantees non-negative ints).
- Errors: aggregation read failures -> 500 via the existing error handler; write failures inside the tx abort the completion tx consistently with other writes (accepted; inputs are sanitised so this is not expected).
- Time bucketing: **server local time**. Atrium is a single-user local app running on the user's machine, so "today"/"this week" must match the user's calendar; UTC would split evening work across days. Implemented in SQL as `date(occurred_at,'localtime')` and week start `date(occurred_at,'localtime','weekday 0','-6 days')` (Monday). Timestamps stay UTC ISO in storage. Zero-filling is done in TS using the same local-date logic. Tests pin `TZ` (e.g. `process.env.TZ='America/New_York'` in the test file before opening the DB) and seed times away from midnight; add one DST-edge-free midnight-boundary case.

## 11. File Structure
New: `src/server/db/migrations/008_token_accounting.sql`, `src/web/shell/TokenTrend.tsx`, tests listed below. Edit: files in section 6. Design doc: this file.

## 12. Security
No new auth surface: routes are read-only GETs behind the existing Host/Origin guard. Inputs are strictly validated enums/ints; SQL uses bound params and a closed groupBy map. Backfill parses `raw_output` with SQLite JSON functions only (no eval, no row failure on garbage). Data exposed is token counts, role names and model ids, already visible locally. No secrets or paths are stored. Security review is not triggered beyond a quick check that routes sit under the guard.

## 13. Reliability
Idempotent writes (DELETE+INSERT per run, PK-protected). Migration is transactional and re-runnable only once via `schema_version`. Backfill cost is O(runs); acceptable for a local DB (R4). Read queries are index-backed (time, task, role+time). Logging: one `debug` line per recorded run (runId, models, total); nothing at higher level. Failure mode if CLI omits usage: no rows, UI shows "no data", never blocks the run.

## 14. Dependencies
better-sqlite3 JSON1 functions (built into bundled SQLite; verify in the migration test). zod, React (existing). No new packages.

## 15. Technical Assumptions Requiring Confirmation
- A1: Real `modelUsage` camelCase field names as in section 3 (see R1).
- A2: "Per week" = 8 calendar weeks, Monday start, local time; "per day" = last 7 or 30 local days.
- A3: `provider` derived from runner id (`claude-cli` -> `claude`).
- A4: Backfilled runs lacking per-model data are attributed to `model_observed`/`model_requested`/`unknown`.
- A5: Display total includes cache read and creation tokens.

## 16. Risks / Open Questions
- R1 (RESOLVED 2026-12-01): field names verified against 52 real runs in the local `data/atrium.db`: `modelUsage` values carry `inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens` (plus ignored `costUSD`, `thinkingTokens`, `contextWindow`, `canonicalModel`, `provider`, ...); `usage` is snake_case as stated. No multi-model run exists in that data yet. Build the fixture from the `usage`/`modelUsage` objects only (never copy `result` text). Original note: No real CLI JSON sample in repo; fixture `modelUsage` is empty. Mitigation: dev-backend captures one real `claude -p --output-format json` output (redacted) as a fixture, and updates `fake-claude.mjs` `ok` scenario to emit realistic `usage`/`modelUsage` (multi-model scenario `ok_multi`). Parser must be defensive meanwhile.
- R2: `raw_output` includes stderr, so step-1 backfill misses some runs; step 2 degrades to aggregate-only attribution.
- R3: Cache read tokens inflate totals by orders of magnitude; UI must show the breakdown, and chart default stacks by the 4 counters or total with legend note.
- R4: Large `raw_output` blobs make backfill slow on big DBs; acceptable, one-time.
- R5: Local timezone change between runs shifts buckets retroactively (derived at query time). Accepted.
- R6: `model_observed` semantics change for historical multi-model runs only via backfill step 3.

## 17. Implementation Notes and Test Plan
Order: types + parser -> migration + repo -> scheduler hook -> routes -> web. Keep `usage_json` writes unchanged.

Tests (vitest):
- Unit (`claudeCli.test.ts`): `parseModelUsage` with real shape, multi-model, empty `{}` values (fallback to aggregate + requested model), negative/NaN/string counters -> 0, missing `usage`; `pickPrimaryModel` tie-breaks; `ok_multi` scenario yields correct `modelObserved`.
- Migration/backfill (`db.test.ts`): schema at 008 has table + 3 indexes; seed pre-008 DB with runs having valid raw_output multi-model, valid usage_json only, malformed JSON, NULL, negative values, no `ended_at`; assert rows, tolerated skips, `model_observed` fix, no throw.
- Scheduler (`scheduler.test.ts`): ok run writes rows in same tx as run end; superseded run (`stillCurrent` false) leaves no rows; limit run writes none; unparseable-result run still records tokens; re-endRun does not duplicate.
- API (`api.test.ts`): each endpoint 200 shape, zero-filled series length 7/30, `days=14` or `groupBy=x` -> 400, unknown task -> 404, bad Host -> 421, groupBy role/model totals equal summary totals, week totals sum to window totals.
- Web (`tests/web`): TaskDetail renders task + per-run tokens, empty and error states; Agents renders summary, toggles 7/30 and model/role re-fetch, SVG has accessible name and one bar group per day, no network failure crash.

Acceptance criteria:
1. Every completed run with reported usage has >=1 `run_usage` row written atomically with run completion; superseded/limit runs have none.
2. Multi-model run: `model_observed` = model with most output tokens (deterministic ties).
3. Migration 008 applies on a DB with malformed/missing usage data without error, and backfills parseable runs.
4. Totals by run, task, role, week and daily trend (7/30, model/role) reconcile with each other for the same window.
5. TaskDetail shows task and per-run token totals; Agents shows summary and one inline-SVG trend chart; loading/error/empty states exist.
6. No change to guardrails, scheduling, prompts or model selection; no new dependencies; existing tests pass.

## Review addendum (2026-12-01)
Architecture-review REQUIRED changes, implemented as decisions. They override the sections above where they conflict.

1. **Backfill never parses raw text.** Migration 008 first selects runs through a CTE that guards each blob with `CASE WHEN json_valid(x) THEN x ELSE '{}' END` (for both `raw_output` and `usage_json`); `json_each`/`json_type`/`json_extract` only ever see the guarded value, and `json_type(guarded,'$.modelUsage')='object'` is checked on it. SQLite's `json_each` raises "malformed JSON" on invalid text even inside a WHERE-gated join (observed on the real DB), so this guard is mandatory. Truncated/empty/garbage `raw_output` is tested and never aborts the migration.
2. **Backfill is re-runnable.** All inserts are `INSERT OR IGNORE`; step 2 uses `NOT EXISTS (SELECT 1 FROM run_usage u WHERE u.run_id = r.id)`; step 3 updates `runs.model_observed` only for runs that have more than one `run_usage` row. Re-running 008 (schema_version reset) yields identical rows and does not touch pre-existing rows. Limit runs (`status='limit'`) are excluded (decision 5).
3. **task_id nullability (truth).** `jobs.task_id` is nullable in the schema (`001_init.sql:42`), while the engine asserts it (`scheduler.ts:303 job.task_id!`) because every job the engine enqueues today belongs to a task. `run_usage.task_id` is therefore nullable (`REFERENCES tasks(id)`), `replaceRunUsage` copies `jobs.task_id` as-is (NULL stays NULL), and every aggregate treats NULL task rows as normal rows (they count in summary/trend; they never match a task filter).
4. **Single write point.** `repo.replaceRunUsage` is called inside the `endRun` closure in `execute()`, so every caller that ends a run (job_unparseable/job_finished `inTx`, and both `finishMemoryJob` branches, which receive `endRun` and `modelUsage` rather than the outcome) records usage in the same transaction as the run update. The `dropped()` path (superseded run) records usage too, in its own transaction with the `superseded` status update (decision 5).
5. **Owner decision - what records usage.** Usage is recorded for `ok`, `unparseable`, `error` (including CLI `is_error:true` and non-zero exits whose stdout still parses, see `claudeCli.ts` failed branch) and `superseded` (dropped) runs whenever parseable usage exists. Limit runs record nothing. To guarantee usage can never change job/run state transitions, the write runs in a nested savepoint (`db.transaction` inside the caller's tx): if it throws, only the savepoint is rolled back, the error is logged (`[engine] recording token usage ...`), and the run/job completion commits unchanged. `RunOutcome.error` gains an optional `modelUsage`.
6. **Time bucketing in TS, filtered by UTC range.** Window boundaries are computed in TS from local midnights (`new Date(y, m, d)`) and converted to UTC ISO strings; SQL filters `occurred_at >= ? AND occurred_at < ?` (uses `idx_run_usage_time` / `idx_run_usage_task`), then rows are bucketed in TS with the same local-date function. SQL `'localtime'` is not used. Tests pin `TZ=America/New_York` via `test.env` of the server project in `vitest.config.ts` (not `process.env` in a test file) and include DST-transition cases.
7. **Day/week boundaries under DST.** A "day" is a local calendar date `[local 00:00, next local 00:00)` (23 or 25 hours on DST days). A week starts **Monday 00:00 local time**; `byWeek` is the current week plus the 7 preceding ones (8 entries), oldest first. Zero-filling iterates calendar dates with `new Date(y, m, d + i)` and labels them with the same `localDay()` used for bucketing, so labels never drift across DST.
8. **Additional tests** (all present): `parseModelUsage` with `modelUsage` but no `usage`; multi-model with an all-zero model (skipped, as in SQL); backfill idempotency (008 run twice via version reset); `INSERT OR IGNORE` vs a pre-existing row; memory_update jobs record usage; FK behaviour with `foreign_keys=ON`; `/api/usage/*` GETs work while the engine is not ready; per-run vs per-task vs trend vs summary totals reconcile; TS `pickPrimaryModel` vs SQL backfill ordering parity.

Optional suggestions adopted: covering index `idx_run_usage_task ON run_usage(task_id, occurred_at)` (replaces the single-column task index); routes reuse `IdParams`/`parse()` with `.strict()` query schemas. Responses are shaped explicitly in camelCase in `engine/tokenStats.ts` (the generic `dto()` row mapper is not used because responses are aggregates, not table rows).

Implementation clarifications (no contract change): model ids are stored as reported (empty id -> `'unknown'`); per-model rows whose four counters are all 0 are skipped (runner and backfill alike); trend `keys` hold at most 8 entries - when more than 8 keys have usage, the top 7 are kept and the rest are merged into `"other"`; every `series[].values` object carries every key (zero-filled).
