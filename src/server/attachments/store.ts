/**
 * Attachment file storage: `<data>/attachments/<taskId>/<id>.<ext>`, a sibling of the worktrees (never
 * inside one). Paths are derived from the row (ulid id + allow-listed extension), never from input.
 */
import fs from "node:fs";
import path from "node:path";
import type { Repo } from "../db/repo";
import type { AttachmentRow } from "../domain/types";

export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const EXT_RE = /^[a-z0-9]{1,8}$/;
const ORPHAN_NAME_RE = /^([0-9A-HJKMNP-TV-Z]{26})\.[a-z0-9]{1,8}(\.part)?$/;
export const STAGED_MAX_AGE_MS = 24 * 3600_000;
export const ORPHAN_MIN_AGE_MS = 3600_000;

type PathRow = Pick<AttachmentRow, "id" | "task_id" | "ext">;

/** Absolute path for a row; throws if the row's parts are not plain ids / extensions. */
export function pathFor(root: string, row: PathRow): string {
  if (!ULID_RE.test(row.id) || !ULID_RE.test(row.task_id) || !EXT_RE.test(row.ext)) throw new Error("invalid attachment path parts");
  return path.join(root, row.task_id, `${row.id}.${row.ext}`);
}

/** Real path of an existing regular file that stays inside `root`, else null. */
export function resolveExisting(root: string, row: PathRow): string | null {
  try {
    const real = fs.realpathSync(pathFor(root, row));
    if (!real.startsWith(fs.realpathSync(root) + path.sep)) return null;
    return fs.statSync(real).isFile() ? real : null;
  } catch { return null; }
}

/** `.part` → fsync → rename; dirs 0700, file 0600. Returns the final path. */
export function writeAttachment(root: string, row: PathRow, bytes: Buffer): string {
  const final = pathFor(root, row);
  fs.mkdirSync(path.dirname(final), { recursive: true, mode: 0o700 });
  const part = `${final}.part`;
  const fd = fs.openSync(part, "wx", 0o600);
  try { fs.writeSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(part, final);
  return final;
}

export function removeAttachmentFile(root: string, row: PathRow): void {
  try { fs.unlinkSync(pathFor(root, row)); } catch { /* already gone */ }
}

export interface SweepResult { staleRows: number; orphanFiles: number }

/**
 * Delete staged rows older than 24 h (or whose task left `refining`) with their files, then files with
 * no row and an mtime older than 1 h (crash leftovers, `.part` files). Claimed attachments are kept.
 */
export function sweep(repo: Repo, root: string, now: Date = new Date()): SweepResult {
  let staleRows = 0;
  for (const row of repo.listStaleStaged(new Date(now.getTime() - STAGED_MAX_AGE_MS).toISOString())) {
    repo.deleteAttachment(row.id);
    removeAttachmentFile(root, row);
    staleRows++;
  }
  let orphanFiles = 0;
  let taskDirs: string[] = [];
  try { taskDirs = fs.readdirSync(root); } catch { return { staleRows, orphanFiles }; }
  for (const td of taskDirs) {
    // Only real (non-symlink) ULID-named directories are descended into.
    if (!ULID_RE.test(td)) continue;
    const dir = path.join(root, td);
    try { if (!fs.lstatSync(dir).isDirectory()) continue; } catch { continue; }
    let entries: string[];
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const f of entries) {
      const m = ORPHAN_NAME_RE.exec(f);
      if (!m) continue; // never touch anything that is not one of our files
      const file = path.join(dir, f);
      try {
        const st = fs.lstatSync(file);
        if (!st.isFile() && !st.isSymbolicLink()) continue;
        if (now.getTime() - st.mtimeMs <= ORPHAN_MIN_AGE_MS) continue;
        if (!f.endsWith(".part") && repo.getAttachment(m[1]!) !== undefined) continue;
        fs.unlinkSync(file);
        orphanFiles++;
      } catch { /* raced with another delete */ }
    }
    try { fs.rmdirSync(dir); } catch { /* not empty */ }
  }
  return { staleRows, orphanFiles };
}
