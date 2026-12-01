import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { openDb } from "../../src/server/db/connection";
import { Repo } from "../../src/server/db/repo";

const TABLES = ["projects","tasks","subtasks","jobs","runs","messages","decisions","events","snapshots","runner_state","settings"];

describe("db", () => {
  it("migrates fresh db", () => {
    const db = openDb(":memory:");
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of TABLES) expect(names).toContain(t);
    expect(names).toContain("schema_version");
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
  });

  it("events are append-only", () => {
    const db = openDb(":memory:");
    db.prepare("INSERT INTO events(task_id,type,payload_json,created_at) VALUES (NULL,'x','{}','t')").run();
    expect(() => db.prepare("UPDATE events SET type='y'").run()).toThrow();
    expect(() => db.prepare("DELETE FROM events").run()).toThrow();
  });

  it("seeds settings", () => {
    const repo = new Repo(openDb(":memory:"));
    expect(repo.getSetting("concurrency")).toBe(1);
    const r = repo.getSetting<Record<string, string>>("runnerForRole")!;
    expect(Object.keys(r)).toHaveLength(11);
    expect(new Set(Object.values(r))).toEqual(new Set(["claude-cli"]));
    const m = repo.getSetting<Record<string, string>>("modelForRole")!;
    expect(m.architect).toBe("opus");
    expect(m.qa).toBe("sonnet");
    expect(repo.getSetting("guardrails")).toEqual({ windowHours: 5, maxRunsPerWindow: 25, maxRunsPerTaskPerWindow: 20, maxRunsPerWeek: 150, runTimeoutMin: 30 });
  });

  it("migration 002 raises the per-task cap only when it is still the default", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-db-"));
    try {
      const sql001 = fs.readFileSync(path.join(__dirname, "../../src/server/db/migrations/001_init.sql"), "utf8");
      for (const [name, value] of [["default", 10], ["custom", 7]] as const) {
        const file = path.join(dir, `${name}.db`);
        const raw = new Database(file);
        raw.exec(sql001);
        raw.exec("CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL); INSERT INTO schema_version VALUES (1, 'x')");
        raw.prepare("UPDATE settings SET value_json = json_set(value_json, '$.maxRunsPerTaskPerWindow', ?) WHERE key = 'guardrails'").run(value);
        raw.close();
        const repo = new Repo(openDb(file));
        expect(repo.getSetting<{ maxRunsPerTaskPerWindow: number }>("guardrails")!.maxRunsPerTaskPerWindow).toBe(name === "default" ? 20 : 7);
        repo.db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("repo round-trips project, task, subtask, job, run", () => {
    const repo = new Repo(openDb(":memory:"));
    const p = repo.insertProject({ name: "p", path: "/tmp/p", githubRepo: null, settings: { commands: { test: "npm test" }, deniedPaths: [], defaultBranch: "main" } });
    expect(repo.getProject(p.id)?.path).toBe("/tmp/p");
    const t = repo.insertTask({ projectId: p.id, title: "t", idea: "i", pipelineId: "default", pipelineVersion: 1 });
    expect(t.stage).toBe("refining");
    repo.updateTask(t.id, { stage: "planning", branch: "b" });
    expect(repo.getTask(t.id)).toMatchObject({ stage: "planning", branch: "b" });
    const s = repo.insertSubtask({ taskId: t.id, spec: { key: "a", title: "A", description: "d", acceptance: [], area: "backend", tags: [], dependsOn: [] } });
    expect(() => repo.insertSubtask({ taskId: t.id, spec: { key: "a", title: "A", description: "d", acceptance: [], area: "backend", tags: [], dependsOn: [] } })).toThrow();
    repo.updateSubtask(s.id, { stage: "done", loopCount: 2 });
    expect(repo.listSubtasks(t.id)[0]).toMatchObject({ stage: "done", loop_count: 2 });
    const j = repo.insertJob({ taskId: t.id, subtaskId: s.id, role: "po", mode: "work", input: { a: 1 }, runner: "claude-cli" });
    expect(j.status).toBe("queued");
    repo.updateJob(j.id, { status: "waiting_runner", waitReason: "budget:task", notBefore: "2026-01-01T00:00:00Z" });
    expect(repo.getJob(j.id)).toMatchObject({ status: "waiting_runner", wait_reason: "budget:task" });
    expect(repo.listJobs({ status: "waiting_runner" })).toHaveLength(1);
    const r = repo.insertRun({ jobId: j.id, runner: "claude-cli", promptVersion: "v1" });
    repo.updateRun(r.id, { status: "done", exitCode: 0, rawOutput: "o", result: { ok: 1 }, usage: { n: 1 }, endedAt: "e" });
    expect(repo.getRun(r.id)).toMatchObject({ status: "done", exit_code: 0 });
    expect(repo.listRunsSince("2000-01-01T00:00:00Z")).toHaveLength(1);
  });

  it("repo round-trips messages, decisions, snapshots, runner_state, settings", () => {
    const repo = new Repo(openDb(":memory:"));
    const p = repo.insertProject({ name: "p", path: "/p", githubRepo: null, settings: { commands: { test: "t" }, deniedPaths: [], defaultBranch: "main" } });
    const t = repo.insertTask({ projectId: p.id, title: "t", idea: "i", pipelineId: "d", pipelineVersion: 1 });
    repo.insertMessage({ taskId: t.id, kind: "note", fromRole: "po", toRole: null, body: "hi" });
    expect(repo.listMessages(t.id)).toHaveLength(1);
    const d = repo.insertDecision({ taskId: t.id, kind: "approval", card: { title: "x", context: "", options: [], recommendation: "" } });
    expect(d.status).toBe("open");
    repo.updateDecision(d.id, { status: "answered", answer: { choice: 0 }, answeredAt: "now" });
    expect(repo.getDecision(d.id)).toMatchObject({ status: "answered" });
    expect(repo.listDecisions({ status: "open" })).toHaveLength(0);
    repo.insertSnapshot({ taskId: t.id, phase: "plan", json: { a: 1 } });
    expect(repo.listSnapshots(t.id)).toHaveLength(1);
    repo.setRunnerState("claude-cli", { pausedUntil: "x", backoffLevel: 2 });
    expect(repo.getRunnerState("claude-cli")).toEqual({ runner: "claude-cli", paused_until: "x", backoff_level: 2, pause_generation: 1 });
    repo.setSetting("concurrency", 2);
    expect(repo.getSetting("concurrency")).toBe(2);
  });

  it("preserves an existing pause when adding generations and clears only the expected generation", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-db-"));
    try {
      const file = path.join(dir, "atrium.db");
      const raw = new Database(file);
      const migrations = path.join(__dirname, "../../src/server/db/migrations");
      for (const migration of fs.readdirSync(migrations).sort().filter((name) => /^00[1-6]_/.test(name))) {
        raw.exec(fs.readFileSync(path.join(migrations, migration), "utf8"));
      }
      raw.exec("CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      raw.exec("INSERT INTO schema_version VALUES (6, 'x')");
      const runner = "claude-cli";
      const later = "2026-11-28T13:00:00.000Z";
      const sooner = "2026-11-28T12:30:00.000Z";
      raw.prepare("INSERT INTO runner_state(runner, paused_until, backoff_level) VALUES (?, ?, ?)").run(runner, later, 2);
      raw.close();

      const repo = new Repo(openDb(file));
      try {
        expect(repo.getRunnerState(runner)).toMatchObject({ paused_until: later, backoff_level: 2, pause_generation: 0 });
        expect(repo.setRunnerState(runner, { pausedUntil: sooner, backoffLevel: 3 })).toBe(later);
        repo.clearRunnerPause(runner, 0);
        expect(repo.getRunnerState(runner)).toMatchObject({ paused_until: later, backoff_level: 3, pause_generation: 1 });
        repo.clearRunnerPause(runner, 1);
        expect(repo.getRunnerState(runner)).toMatchObject({ paused_until: null, backoff_level: 0, pause_generation: 1 });
        expect(repo.setRunnerState(runner, { pausedUntil: sooner, backoffLevel: 1 })).toBe(sooner);
        expect(repo.getRunnerState(runner)?.pause_generation).toBe(2);
      } finally {
        repo.db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reopening a file db is idempotent (one schema_version row, wal, no duplicate seeds)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-db-"));
    try {
      const file = path.join(dir, "sub", "atrium.db");
      const db1 = openDb(file);
      const before = new Repo(db1).db.prepare("SELECT key, value_json FROM settings ORDER BY key").all();
      db1.close();
      const db2 = openDb(file);
      expect(db2.prepare("SELECT version FROM schema_version").all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }]);
      expect(db2.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(db2.prepare("SELECT key, value_json FROM settings ORDER BY key").all()).toEqual(before);
      db2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists rows in insertion order even within one millisecond", () => {
    const repo = new Repo(openDb(":memory:"));
    const p = repo.insertProject({ name: "p", path: "/p", githubRepo: null, settings: { commands: { test: "t" }, deniedPaths: [], defaultBranch: "main" } });
    const t = repo.insertTask({ projectId: p.id, title: "t", idea: "i", pipelineId: "d", pipelineVersion: 1 });
    const keys: string[] = [];
    const jobIds: string[] = [];
    for (let i = 0; i < 50; i++) {
      const key = `k${i}`;
      keys.push(key);
      repo.insertSubtask({ taskId: t.id, spec: { key, title: key, description: "", acceptance: [], area: "backend", tags: [], dependsOn: [] } });
      jobIds.push(repo.insertJob({ taskId: t.id, role: "po", mode: "work", input: {}, runner: "claude-cli" }).id);
    }
    expect(repo.listSubtasks(t.id).map((s) => s.key)).toEqual(keys);
    expect(repo.listJobs({ taskId: t.id }).map((j) => j.id)).toEqual(jobIds);
  });

  it("migration 004 backfills po refine replies from job_finished events, once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atrium-db-"));
    try {
      const mig = path.join(__dirname, "../../src/server/db/migrations");
      const file = path.join(dir, "bf.db");
      const raw = new Database(file);
      for (const f of ["001_init.sql", "002_engine.sql", "003_pr_text.sql"]) raw.exec(fs.readFileSync(path.join(mig, f), "utf8"));
      raw.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL); INSERT OR IGNORE INTO schema_version VALUES (1,'x'),(2,'x'),(3,'x')");
      raw.prepare("INSERT INTO projects(id,name,path,settings_json,created_at) VALUES ('p','p','/tmp/bf','{}','2026-01-01T00:00:00.000Z')").run();
      raw.prepare("INSERT INTO tasks(id,project_id,title,idea,pipeline_id,pipeline_version,created_at,updated_at) VALUES ('t','p','t','i','sdlc',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')").run();
      const ev = raw.prepare("INSERT INTO events(task_id,type,payload_json,created_at) VALUES (?,?,?,?)");
      const fin = (o: object) => JSON.stringify({ jobId: "j", ...o });
      ev.run("t", "job_finished", fin({ role: "po", mode: "refine", status: "done", summary: "Q1?" }), "2026-01-01T00:00:01.000Z");
      ev.run("t", "job_finished", fin({ role: "po", mode: "refine", status: "done", summary: "  " }), "2026-01-01T00:00:02.000Z");
      ev.run("t", "job_finished", fin({ role: "po", mode: "refine", status: "blocked", summary: "no" }), "2026-01-01T00:00:03.000Z");
      ev.run("t", "job_finished", fin({ role: "architect", mode: "work", status: "done", summary: "no" }), "2026-01-01T00:00:04.000Z");
      ev.run("t", "job_finished", fin({ role: "po", mode: "answer", status: "done", summary: "no" }), "2026-01-01T00:00:05.000Z");
      ev.run("t", "job_finished", fin({ role: "po", mode: "refine", status: "done", summary: "Q2?" }), "2026-01-01T00:00:06.000Z");
      raw.prepare("INSERT INTO messages(id,task_id,kind,from_role,to_role,body,created_at) VALUES ('m1','t','owner_message','owner','po','idea','2026-01-01T00:00:00.500Z')").run();
      raw.close();

      let repo = new Repo(openDb(file));
      const msgs = repo.listMessages("t");
      expect(msgs.map((m) => [m.kind, m.from_role, m.to_role, m.body, m.created_at])).toEqual([
        ["owner_message", "owner", "po", "idea", "2026-01-01T00:00:00.500Z"],
        ["reply", "po", "owner", "Q1?", "2026-01-01T00:00:01.000Z"],
        ["reply", "po", "owner", "Q2?", "2026-01-01T00:00:06.000Z"],
      ]);
      repo.db.close();
      // Re-opening (and re-running the SQL by hand) must not duplicate.
      repo = new Repo(openDb(file));
      repo.db.exec(fs.readFileSync(path.join(mig, "004_po_refine_replies.sql"), "utf8"));
      expect(repo.listMessages("t")).toHaveLength(3);
      repo.db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
