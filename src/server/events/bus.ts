import type { Db } from "../db/connection";
import type { EventRow } from "../domain/types";

export class EventBus {
  private subs = new Set<(e: EventRow) => void>();
  constructor(private db: Db) {}

  append(taskId: string | null, type: string, payload: object): EventRow {
    const row = this.db
      .prepare("INSERT INTO events(task_id, type, payload_json, created_at) VALUES (?, ?, ?, ?) RETURNING *")
      .get(taskId, type, JSON.stringify(payload), new Date().toISOString()) as EventRow;
    for (const fn of [...this.subs]) {
      try { fn(row); } catch (err) { console.error("[event-bus] subscriber failed:", err); }
    }
    return row;
  }

  subscribe(fn: (e: EventRow) => void): () => void {
    this.subs.add(fn);
    return () => { this.subs.delete(fn); };
  }
}
