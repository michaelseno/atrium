/**
 * P1 token accounting (design docs/architecture/2026-12-01-token-accounting-design.md + review addendum):
 * migration 008 + backfill, repo writes/reads, local-time bucketing (TZ pinned to America/New_York in
 * vitest.config.ts), and the /api/usage/* + /api/tasks/:id/usage routes.
 */
import { describe, it, expect, afterAll, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { openDb } from "../../src/server/db/connection";
import { Repo } from "../../src/server/db/repo";
import { EventBus } from "../../src/server/events/bus";
import { Engine } from "../../src/server/engine/scheduler";
import { buildServer } from "../../src/server/api/routes";
import { parseModelUsage, pickPrimaryModel } from "../../src/server/runners/claudeCli";
import type { ModelTokens, Runner } from "../../src/server/runners/types";
import type { GhExec } from "../../src/server/context/snapshot";
import { dayWindow, localDay, taskUsage, totalOf, usageSummary, usageTrend, weekStart, type TokenCounts } from "../../src/server/engine/tokenStats";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atrium-tokens-")));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;

function base(repo: Repo) {
  const project = repo.insertProject({ name: `p${n}`, path: path.join(tmp, `proj${n++}`), githubRepo: null,
    settings: { commands: { test: "true" }, deniedPaths: [], defaultBranch: "main" } });
  const task = repo.insertTask({ projectId: project.id, title: "T", idea: "i", pipelineId: "sdlc", pipelineVersion: 1 });
  return { project, task };
}

/** A finished run with arbitrary columns (raw SQL so malformed JSON can be stored). */
function seedRun(repo: Repo, o: { taskId: string | null; role?: string; mode?: string; status?: string; startedAt?: string; endedAt?: string | null;
  raw?: string | null; usageJson?: string | null; modelObserved?: string | null; modelRequested?: string | null }) {
  const job = repo.insertJob({ taskId: o.taskId, role: (o.role ?? "po") as never, mode: (o.mode ?? "work") as never, input: {}, runner: "claude-cli" });
  const run = repo.insertRun({ jobId: job.id, runner: "claude-cli", startedAt: o.startedAt ?? "2026-11-20T15:00:00.000Z", modelRequested: o.modelRequested ?? "sonnet" });
  repo.db.prepare("UPDATE runs SET status = ?, ended_at = ?, raw_output = ?, usage_json = ?, model_observed = ? WHERE id = ?")
    .run(o.status ?? "ok", o.endedAt === undefined ? "2026-11-20T15:05:00.000Z" : o.endedAt, o.raw ?? null, o.usageJson ?? null, o.modelObserved ?? null, run.id);
  return { job, run };
}

const usageRows = (repo: Repo, runId: string) =>
  repo.db.prepare("SELECT * FROM run_usage WHERE run_id = ? ORDER BY model").all(runId) as Record<string, unknown>[];
const mu = (m: Record<string, Partial<Record<"inputTokens" | "outputTokens" | "cacheReadInputTokens" | "cacheCreationInputTokens", unknown>>>) =>
  JSON.stringify({ type: "result", is_error: false, result: "r", usage: { input_tokens: 1 }, modelUsage: m });

/** Reopen `file` after forgetting migration 008 (optionally dropping its table first): 008 runs again on open. */
function rerun008(file: string, opts: { drop?: boolean } = {}): Repo {
  const db = openDb(file);
  if (opts.drop) db.exec("DROP TABLE run_usage");
  db.prepare("DELETE FROM schema_version WHERE version = 8").run();
  db.close();
  return new Repo(openDb(file));
}

describe("migration 008: schema", () => {
  it("creates run_usage with its three indexes; JSON1 is available", () => {
    const db = openDb(":memory:");
    expect((db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v).toBeGreaterThanOrEqual(8);
    const idx = (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='run_usage' AND name LIKE 'idx_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    expect(idx).toEqual(["idx_run_usage_role_time", "idx_run_usage_task", "idx_run_usage_time"]);
    expect(db.prepare("SELECT json_valid('{}') AS v").get()).toEqual({ v: 1 });
  });

  it("time and task range reads use the indexes", () => {
    const db = openDb(":memory:");
    const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join(" | ");
    expect(plan("SELECT SUM(output_tokens) FROM run_usage WHERE occurred_at >= '2026-01-01' AND occurred_at < '2026-02-01'")).toMatch(/idx_run_usage_time/);
    expect(plan("SELECT SUM(output_tokens) FROM run_usage WHERE task_id = 'x'")).toMatch(/idx_run_usage_task/);
  });

  it("foreign keys are enforced (foreign_keys=ON): unknown run or task is rejected", () => {
    const repo = new Repo(openDb(":memory:"));
    const { task } = base(repo);
    const { run } = seedRun(repo, { taskId: task.id });
    const ins = repo.db.prepare("INSERT INTO run_usage(run_id,model,occurred_at,task_id,role,output_tokens) VALUES (?,?,?,?,?,?)");
    expect(() => ins.run("no-such-run", "m", "t", task.id, "po", 1)).toThrow(/FOREIGN KEY/);
    expect(() => ins.run(run.id, "m", "t", "no-such-task", "po", 1)).toThrow(/FOREIGN KEY/);
    expect(() => ins.run(run.id, "m", "t", task.id, "po", -1)).toThrow(/CHECK/);
    ins.run(run.id, "m", "t", null, "po", 1); // task_id is nullable
    expect(() => repo.db.prepare("DELETE FROM runs WHERE id = ?").run(run.id)).toThrow(/FOREIGN KEY/);
  });
});

describe("migration 008: backfill", () => {
  function seeded() {
    const file = path.join(tmp, `bf${n++}.db`);
    const repo = new Repo(openDb(file));
    const { task } = base(repo);
    const r = {
      multi: seedRun(repo, { taskId: task.id, role: "dev-backend", modelObserved: "a",
        raw: mu({ a: { inputTokens: 1, outputTokens: 5, cacheReadInputTokens: 100, cacheCreationInputTokens: 10 }, b: { inputTokens: 2, outputTokens: 50 } }) }),
      single: seedRun(repo, { taskId: task.id, modelObserved: "claude-solo", raw: mu({ "claude-solo": { inputTokens: 3, outputTokens: 4 } }) }),
      stderr: seedRun(repo, { taskId: task.id, modelObserved: "m-obs", raw: mu({ x: { outputTokens: 1 } }) + "\nsome stderr",
        usageJson: JSON.stringify({ input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 5, cache_creation_input_tokens: 6 }) }),
      truncated: seedRun(repo, { taskId: task.id, raw: '{"type":"result","modelUsage":{"x":{"inputTokens":1', usageJson: null }),
      empty: seedRun(repo, { taskId: task.id, raw: "", usageJson: "" }),
      badUsage: seedRun(repo, { taskId: task.id, raw: null, usageJson: '{"input_tok' }),
      garbage: seedRun(repo, { taskId: task.id, status: "error", raw: "not json at all", usageJson: "[1,2" }),
      weird: seedRun(repo, { taskId: task.id, raw: mu({ w: { inputTokens: -5, outputTokens: "7", cacheReadInputTokens: true, cacheCreationInputTokens: 2.9 } }) }),
      noEnd: seedRun(repo, { taskId: task.id, endedAt: null, startedAt: "2026-11-21T10:00:00.000Z", modelObserved: null, modelRequested: "sonnet",
        usageJson: JSON.stringify({ input_tokens: 7, output_tokens: 8 }) }),
      limit: seedRun(repo, { taskId: task.id, status: "limit", raw: mu({ l: { outputTokens: 9 } }), usageJson: JSON.stringify({ output_tokens: 9 }) }),
      error: seedRun(repo, { taskId: task.id, status: "error", raw: JSON.stringify({ is_error: true, result: "x", modelUsage: { e: { outputTokens: 11 } } }) }),
      noTask: seedRun(repo, { taskId: null, role: "coordinator", raw: mu({ n: { outputTokens: 12 } }) }),
      muNotObject: seedRun(repo, { taskId: task.id, modelObserved: "fallback-m", raw: JSON.stringify({ modelUsage: [1], usage: {} }),
        usageJson: JSON.stringify({ output_tokens: 13 }) }),
      zeroModel: seedRun(repo, { taskId: task.id, raw: mu({ z: { outputTokens: 0 }, y: { outputTokens: 14 } }) }),
      allZero: seedRun(repo, { taskId: task.id, raw: mu({ z: {} }), usageJson: JSON.stringify({ input_tokens: 0 }) }),
    };
    repo.db.close();
    return { file, task, r };
  }

  it("never aborts on malformed JSON and backfills every parseable run", () => {
    const { file, task, r } = seeded();
    const repo = rerun008(file, { drop: true });
    const models = (k: keyof typeof r) => usageRows(repo, r[k].run.id).map((x) => x.model);

    expect(usageRows(repo, r.multi.run.id)).toMatchObject([
      { model: "a", input_tokens: 1, output_tokens: 5, cache_read_tokens: 100, cache_creation_tokens: 10, role: "dev-backend", task_id: task.id, provider: "claude", occurred_at: "2026-11-20T15:05:00.000Z" },
      { model: "b", input_tokens: 2, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 },
    ]);
    expect(repo.getRun(r.multi.run.id)!.model_observed).toBe("b"); // step 3: top output model
    expect(models("single")).toEqual(["claude-solo"]);
    expect(repo.getRun(r.single.run.id)!.model_observed).toBe("claude-solo");
    // stdout+stderr is not valid JSON -> aggregate usage_json attributed to model_observed
    expect(usageRows(repo, r.stderr.run.id)).toMatchObject([{ model: "m-obs", input_tokens: 3, output_tokens: 4, cache_read_tokens: 5, cache_creation_tokens: 6 }]);
    for (const k of ["truncated", "empty", "badUsage", "garbage", "limit", "allZero"] as const) expect(models(k), k).toEqual([]);
    expect(usageRows(repo, r.weird.run.id)).toMatchObject([{ model: "w", input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 2 }]);
    expect(usageRows(repo, r.noEnd.run.id)).toMatchObject([{ model: "sonnet", occurred_at: "2026-11-21T10:00:00.000Z", input_tokens: 7, output_tokens: 8 }]);
    expect(models("error")).toEqual(["e"]); // error runs record usage (owner decision)
    expect(usageRows(repo, r.noTask.run.id)).toMatchObject([{ model: "n", task_id: null, role: "coordinator" }]);
    expect(usageRows(repo, r.muNotObject.run.id)).toMatchObject([{ model: "fallback-m", output_tokens: 13 }]);
    expect(models("zeroModel")).toEqual(["y"]);
  });

  it("is idempotent: running 008 again yields identical rows and keeps pre-existing rows (INSERT OR IGNORE)", () => {
    const { file, r } = seeded();
    let repo = rerun008(file, { drop: true });
    const before = repo.db.prepare("SELECT * FROM run_usage ORDER BY run_id, model").all();
    const obsBefore = repo.db.prepare("SELECT id, model_observed FROM runs ORDER BY id").all();
    // A pre-existing row (e.g. written live) for a run whose raw_output is also parseable must not be overwritten.
    repo.db.prepare("UPDATE run_usage SET output_tokens = 999 WHERE run_id = ? AND model = 'claude-solo'").run(r.single.run.id);
    // A live row for a stderr run (step 2 must skip it: NOT EXISTS).
    repo.db.prepare("UPDATE run_usage SET model = 'live-model' WHERE run_id = ?").run(r.stderr.run.id);
    repo.db.close();

    repo = rerun008(file);
    const after = repo.db.prepare("SELECT * FROM run_usage ORDER BY run_id, model").all() as Record<string, unknown>[];
    expect(after).toHaveLength(before.length);
    expect(usageRows(repo, r.single.run.id)).toMatchObject([{ model: "claude-solo", output_tokens: 999 }]);
    expect(usageRows(repo, r.stderr.run.id).map((x) => x.model)).toEqual(["live-model"]);
    expect(repo.db.prepare("SELECT id, model_observed FROM runs ORDER BY id").all()).toEqual(obsBefore);
    repo.db.close();
  });

  it("TS parser + pickPrimaryModel and the SQL backfill agree on rows and on the primary model (ties included)", () => {
    const file = path.join(tmp, `parity${n++}.db`);
    let repo = new Repo(openDb(file));
    const { task } = base(repo);
    const cases: Record<string, Record<string, unknown>>[] = [
      { a: { outputTokens: 5 }, b: { outputTokens: 9 } },
      { a: { outputTokens: 5, inputTokens: 1 }, b: { outputTokens: 5, cacheReadInputTokens: 2 } }, // tie on output -> rest
      { b: { outputTokens: 5, inputTokens: 1 }, a: { outputTokens: 5, cacheCreationInputTokens: 1 } }, // full tie -> lexicographic
      { "claude-z": { outputTokens: 1 }, "claude-a": { outputTokens: 0, inputTokens: 100 }, zero: {} },
      { m: { outputTokens: 2.7, inputTokens: "3" }, k: { outputTokens: 2, inputTokens: -1, cacheReadInputTokens: 1 } },
    ];
    const runs = cases.map((c) => seedRun(repo, { taskId: task.id, modelObserved: "first-key", raw: mu(c as never) }).run.id);
    repo.db.close();
    repo = rerun008(file, { drop: true });
    cases.forEach((c, i) => {
      const ts = parseModelUsage(JSON.parse(mu(c as never)), "sonnet");
      const sql: ModelTokens[] = usageRows(repo, runs[i]!).map((x) => ({ model: String(x.model), input: Number(x.input_tokens),
        output: Number(x.output_tokens), cacheRead: Number(x.cache_read_tokens), cacheCreation: Number(x.cache_creation_tokens) }));
      const byModel = (a: ModelTokens, b: ModelTokens) => (a.model < b.model ? -1 : 1);
      expect(sql.sort(byModel), `case ${i}`).toEqual([...ts].sort(byModel));
      const expected = ts.length > 1 ? pickPrimaryModel(ts) : "first-key"; // step 3 touches multi-model runs only
      expect(repo.getRun(runs[i]!)!.model_observed, `case ${i}`).toBe(expected);
      expect(repo.listRunUsage(runs[i]!)[0]?.model, `case ${i}`).toBe(pickPrimaryModel(ts)); // repo order = primary first
    });
    repo.db.close();
  });
});

describe("repo.replaceRunUsage", () => {
  it("is idempotent (replace, not append), copies role/task/ended_at, merges duplicate models, no-op for unknown run", () => {
    const repo = new Repo(openDb(":memory:"));
    const { task } = base(repo);
    const { run } = seedRun(repo, { taskId: task.id, role: "qa", endedAt: "2026-11-25T01:00:00.000Z" });
    const rows: ModelTokens[] = [{ model: "m", input: 1, output: 2, cacheRead: 3, cacheCreation: 4 }, { model: "m", input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }];
    repo.replaceRunUsage(run.id, rows);
    repo.replaceRunUsage(run.id, rows);
    expect(usageRows(repo, run.id)).toEqual([{ run_id: run.id, model: "m", provider: "claude", occurred_at: "2026-11-25T01:00:00.000Z", task_id: task.id, role: "qa",
      input_tokens: 2, output_tokens: 3, cache_read_tokens: 3, cache_creation_tokens: 4 }]);
    repo.replaceRunUsage("missing", rows);
    expect(repo.db.prepare("SELECT COUNT(*) AS c FROM run_usage").get()).toEqual({ c: 1 });
  });

  it("stores NULL task_id for a job without task", () => {
    const repo = new Repo(openDb(":memory:"));
    const { run } = seedRun(repo, { taskId: null, role: "coordinator" });
    repo.replaceRunUsage(run.id, [{ model: "m", input: 0, output: 1, cacheRead: 0, cacheCreation: 0 }]);
    expect(usageRows(repo, run.id)[0]).toMatchObject({ task_id: null, role: "coordinator" });
  });
});

// ------------------------------------------------------------------ local-time bucketing (TZ=America/New_York)

describe("local-time windows (TZ pinned in vitest.config.ts)", () => {
  it("runs in the pinned zone", () => {
    expect(process.env.TZ).toBe("America/New_York");
    expect(new Date("2026-07-01T12:00:00Z").getTimezoneOffset()).toBe(240);
    expect(new Date("2026-12-01T12:00:00Z").getTimezoneOffset()).toBe(300);
  });

  it("dayWindow: local midnights across spring-forward (23 h day)", () => {
    const w = dayWindow(new Date(2026, 2, 10, 12), 7); // Tue 10 Mar 2026; DST began Sun 8 Mar
    expect(w.labels).toEqual(["2026-03-04", "2026-03-05", "2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09", "2026-03-10"]);
    expect(w.from).toBe("2026-03-04T05:00:00.000Z"); // EST midnight
    expect(w.to).toBe("2026-03-11T04:00:00.000Z"); // EDT midnight
  });

  it("weekStart is Monday 00:00 local, also across fall-back", () => {
    expect(localDay(weekStart(new Date(2026, 10, 1, 23)))).toBe("2026-10-26"); // Sun 1 Nov (DST ends) -> Mon 26 Oct
    expect(localDay(weekStart(new Date(2026, 10, 2, 0, 0)))).toBe("2026-11-02");
    expect(weekStart(new Date(2026, 10, 4)).toISOString()).toBe("2026-11-02T05:00:00.000Z");
  });

  function repoWith(rows: { at: string; role?: string; model?: string; taskId?: string | null; c?: Partial<TokenCounts> }[]) {
    const repo = new Repo(openDb(":memory:"));
    const { task } = base(repo);
    const runs = rows.map((r) => {
      const { run } = seedRun(repo, { taskId: r.taskId === undefined ? task.id : r.taskId, role: r.role ?? "po", endedAt: r.at, startedAt: r.at });
      repo.replaceRunUsage(run.id, [{ model: r.model ?? "m1", input: 1, output: 10, cacheRead: 100, cacheCreation: 1000, ...r.c }]);
      return run.id;
    });
    return { repo, task, runs };
  }

  it("trend buckets by local day around the DST change and excludes rows outside the window", () => {
    const { repo } = repoWith([
      { at: "2026-03-04T04:59:00.000Z" }, // 3 Mar 23:59 EST: outside
      { at: "2026-03-04T05:00:00.000Z" }, // 4 Mar 00:00 EST
      { at: "2026-03-08T04:30:00.000Z" }, // 7 Mar 23:30 EST
      { at: "2026-03-08T05:30:00.000Z" }, // 8 Mar 00:30 EST
      { at: "2026-03-09T03:59:00.000Z" }, // 8 Mar 23:59 EDT
      { at: "2026-03-09T04:00:00.000Z" }, // 9 Mar 00:00 EDT
      { at: "2026-03-11T03:59:00.000Z" }, // 10 Mar 23:59 EDT
      { at: "2026-03-11T04:00:00.000Z" }, // 11 Mar: outside (future)
    ]);
    const t = usageTrend(repo, 7, "model", new Date(2026, 2, 10, 12));
    expect(t.series.map((s) => s.day)).toEqual(["2026-03-04", "2026-03-05", "2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09", "2026-03-10"]);
    expect(t.series.map((s) => s.values.m1!.output)).toEqual([10, 0, 0, 10, 20, 10, 10]);
  });

  it("summary byWeek: 8 Monday-start weeks, oldest first, zero-filled, split at local Monday midnight", () => {
    const { repo } = repoWith([
      { at: "2026-11-02T04:59:00.000Z" }, // Sun 1 Nov 23:59 EST -> week of 26 Oct
      { at: "2026-11-02T05:00:00.000Z" }, // Mon 2 Nov 00:00 EST -> week of 2 Nov
      { at: "2026-09-14T04:00:00.000Z" }, // Mon 14 Sep 00:00 EDT -> oldest week
      { at: "2026-09-14T03:59:00.000Z" }, // before the 8 weeks
    ]);
    const s = usageSummary(repo, 7, new Date(2026, 10, 3, 12));
    expect(s.byWeek.map((w) => w.weekStart)).toEqual(["2026-09-14", "2026-09-21", "2026-09-28", "2026-10-05", "2026-10-12", "2026-10-19", "2026-10-26", "2026-11-02"]);
    expect(s.byWeek.map((w) => w.runs)).toEqual([1, 0, 0, 0, 0, 0, 1, 1]);
    expect(s.allTime.runs).toBe(4);
  });

  it("totals reconcile: per-run vs per-task vs trend (model and role) vs summary (window, byRole, byWeek)", () => {
    const now = new Date(2026, 10, 28, 15); // Sat 28 Nov
    const day = (d: number, h: number) => new Date(2026, 10, d, h).toISOString();
    const { repo, task, runs } = repoWith([
      { at: day(22, 9), role: "po", model: "a" },
      { at: day(23, 23), role: "dev-backend", model: "b", c: { output: 7 } },
      { at: day(25, 0), role: "qa", model: "a", c: { cacheRead: 5 } },
      { at: day(27, 12), role: "dev-backend", model: "c" },
      { at: day(28, 14), role: "coordinator", model: "b", taskId: null },
      { at: day(28, 1), role: "po", model: "c", c: { input: 0 } },
    ]);
    // a second model on one run
    repo.replaceRunUsage(runs[1]!, [{ model: "b", input: 1, output: 7, cacheRead: 100, cacheCreation: 1000 }, { model: "a", input: 2, output: 3, cacheRead: 4, cacheCreation: 5 }]);
    const sum = (xs: TokenCounts[]) => xs.reduce((a, c) => ({ input: a.input + c.input, output: a.output + c.output, cacheRead: a.cacheRead + c.cacheRead, cacheCreation: a.cacheCreation + c.cacheCreation }),
      { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 });
    const strip = ({ input, output, cacheRead, cacheCreation }: TokenCounts) => ({ input, output, cacheRead, cacheCreation });

    const s = usageSummary(repo, 7, now);
    const window = strip(s.window);
    expect(s.window.runs).toBe(6);
    expect(sum(s.byRole)).toEqual(window);
    expect(s.byRole.map((r) => r.role)[0]).toBe("dev-backend"); // sorted by total desc
    expect(sum(s.byWeek)).toEqual(strip(s.allTime)); // all data within the 8 weeks
    expect(s.byWeek.reduce((a, w) => a + w.runs, 0)).toBe(6);
    for (const g of ["model", "role"] as const) {
      const t = usageTrend(repo, 7, g, now);
      expect(t.series).toHaveLength(7);
      expect(sum(t.series.flatMap((d) => Object.values(d.values))), g).toEqual(window);
      const keyTotals = t.keys.map((k) => totalOf(sum(t.series.map((d) => d.values[k]!))));
      expect([...keyTotals].sort((a, b) => b - a), g).toEqual(keyTotals); // keys sorted by window total desc
    }
    const tu = taskUsage(repo, task.id);
    expect(sum(tu.runs.map((r) => r.total))).toEqual(tu.total);
    for (const r of tu.runs) expect(sum(r.models)).toEqual(r.total);
    const noTask = strip(repo.usageTotals({ from: dayWindow(now, 7).from }));
    expect(tu.total).toEqual(strip(repo.usageTotals({ taskId: task.id })));
    expect(sum([tu.total, strip(repo.usageTotals({ role: "coordinator" }))])).toEqual(noTask);
    expect(usageSummary(repo, 30, now).window).toEqual(s.window);
  });

  it("trend caps keys at 8, merging the smallest into 'other' without losing tokens", () => {
    const now = new Date(2026, 10, 28, 15);
    const { repo } = repoWith(Array.from({ length: 10 }, (_, i) => ({ at: new Date(2026, 10, 27, 10).toISOString(), model: `m${i}`, c: { output: 100 - i } })));
    const t = usageTrend(repo, 7, "model", now);
    expect(t.keys).toEqual(["m0", "m1", "m2", "m3", "m4", "m5", "m6", "other"]);
    const d = t.series.find((x) => x.day === "2026-11-27")!;
    expect(d.values.other!.output).toBe(93 + 92 + 91);
    expect(Object.keys(t.series[0]!.values)).toEqual(t.keys); // every day carries every key
  });
});

// ------------------------------------------------------------------ API

const PORT = 4317;
const HOST = { host: `127.0.0.1:${PORT}` };
const idleRunner: Runner = { id: "claude-cli", run: async () => ({ kind: "error", message: "not used", raw: "" }) };
const fakeGh: GhExec = async () => ({ stdout: "", code: 1 });
const apps: FastifyInstance[] = [];
const engines: Engine[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const e of engines.splice(0)) await e.stop();
});

function api(o: { isReady?: () => boolean } = {}) {
  const repo = new Repo(openDb(":memory:"));
  const bus = new EventBus(repo.db);
  const engine = new Engine({ repo, bus, runner: idleRunner, gh: fakeGh, dataDir: path.join(tmp, `data${n++}`), pollMs: 50 });
  engines.push(engine);
  const app = buildServer({ repo, bus, engine, port: PORT, token: "t".repeat(64), webDir: tmp, ...(o.isReady ? { isReady: o.isReady } : {}) });
  apps.push(app);
  const { task } = base(repo);
  const get = async (url: string, headers: Record<string, string> = HOST) => {
    const r = await app.inject({ method: "GET", url, headers });
    return { status: r.statusCode, body: r.json() as Record<string, unknown> };
  };
  return { repo, task, get };
}

const COUNTS = { input: expect.any(Number), output: expect.any(Number), cacheRead: expect.any(Number), cacheCreation: expect.any(Number) };

describe("usage API (design §8)", () => {
  function seedRecent(s: ReturnType<typeof api>) {
    const at = new Date(Date.now() - 60_000).toISOString();
    const a = seedRun(s.repo, { taskId: s.task.id, role: "po", mode: "refine", startedAt: at, endedAt: at });
    s.repo.replaceRunUsage(a.run.id, [{ model: "claude-x", input: 1, output: 2, cacheRead: 3, cacheCreation: 4 }, { model: "claude-y", input: 1, output: 9, cacheRead: 0, cacheCreation: 0 }]);
    const b = seedRun(s.repo, { taskId: s.task.id, role: "qa", startedAt: new Date(Date.now() - 30_000).toISOString(), endedAt: null, status: "running" });
    return { a, b };
  }

  it("GET /api/usage/summary: shape and defaults", async () => {
    const s = api();
    seedRecent(s);
    const r = await s.get("/api/usage/summary");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      days: 7,
      window: { input: 2, output: 11, cacheRead: 3, cacheCreation: 4, runs: 1 },
      allTime: { input: 2, output: 11, cacheRead: 3, cacheCreation: 4, runs: 1 },
      byRole: [{ role: "po", input: 2, output: 11, cacheRead: 3, cacheCreation: 4, runs: 1 }],
      byWeek: expect.any(Array),
    });
    const weeks = r.body.byWeek as { weekStart: string; runs: number }[];
    expect(weeks).toHaveLength(8);
    expect(weeks[7]).toEqual({ weekStart: localDay(weekStart(new Date())), ...COUNTS, runs: 1 });
    expect((await s.get("/api/usage/summary?days=30")).body.days).toBe(30);
  });

  it("GET /api/usage/trend: zero-filled series of 7/30 days ending today, groupBy model|role", async () => {
    const s = api();
    seedRecent(s);
    for (const days of [7, 30]) {
      const r = await s.get(`/api/usage/trend?days=${days}&groupBy=role`);
      expect(r.status).toBe(200);
      const series = r.body.series as { day: string; values: Record<string, TokenCounts> }[];
      expect(series).toHaveLength(days);
      expect(series.at(-1)!.day).toBe(localDay(new Date()));
      expect(r.body).toMatchObject({ days, groupBy: "role", keys: ["po"] });
    }
    const m = await s.get("/api/usage/trend");
    // Both models total 10 tokens: tie -> key order is lexicographic.
    expect(m.body).toMatchObject({ days: 7, groupBy: "model", keys: ["claude-x", "claude-y"] });
    expect((m.body.series as { values: Record<string, TokenCounts> }[]).at(-1)!.values).toEqual({
      "claude-y": { input: 1, output: 9, cacheRead: 0, cacheCreation: 0 }, "claude-x": { input: 1, output: 2, cacheRead: 3, cacheCreation: 4 },
    });
  });

  it("GET /api/tasks/:id/usage: runs by start time, primary model first, runs without rows have zero totals", async () => {
    const s = api();
    const { a, b } = seedRecent(s);
    const r = await s.get(`/api/tasks/${s.task.id}/usage`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      taskId: s.task.id,
      total: { input: 2, output: 11, cacheRead: 3, cacheCreation: 4 },
      runs: [
        { runId: a.run.id, role: "po", mode: "refine", startedAt: a.run.started_at, status: "ok",
          models: [{ model: "claude-y", input: 1, output: 9, cacheRead: 0, cacheCreation: 0 }, { model: "claude-x", input: 1, output: 2, cacheRead: 3, cacheCreation: 4 }],
          total: { input: 2, output: 11, cacheRead: 3, cacheCreation: 4 } },
        { runId: b.run.id, role: "qa", mode: "work", startedAt: b.run.started_at, status: "running", models: [], total: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } },
      ],
    });
  });

  it("400 on invalid query (days not 7|30, unknown groupBy, extra keys); 404 unknown task; 421 bad Host", async () => {
    const s = api();
    for (const url of ["/api/usage/summary?days=14", "/api/usage/summary?days=abc", "/api/usage/summary?days=7&x=1",
      "/api/usage/trend?groupBy=x", "/api/usage/trend?days=0", "/api/usage/trend?groupBy=task", "/api/usage/summary?days=7&days=30"]) {
      const r = await s.get(url);
      expect(r.status, url).toBe(400);
      expect(r.body.error, url).toBe("invalid query");
    }
    expect((await s.get("/api/tasks/nope/usage")).status).toBe(404);
    for (const url of ["/api/usage/summary", "/api/usage/trend", `/api/tasks/${s.task.id}/usage`]) {
      expect((await s.get(url, { host: "evil.example" })).status, url).toBe(421);
    }
  });

  it("usage GETs work while the engine is still starting (read-only, not gated)", async () => {
    const s = api({ isReady: () => false });
    for (const url of ["/api/usage/summary", "/api/usage/trend?days=30&groupBy=role", `/api/tasks/${s.task.id}/usage`]) {
      expect((await s.get(url)).status, url).toBe(200);
    }
    expect((await s.get("/api/agents/activity")).status).toBe(503);
  });
});
