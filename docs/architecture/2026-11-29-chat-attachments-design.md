# Technical Design: Refinement chat attachments

Date: 2026-11-29 · Status: Proposed · Branch: `feature/ui-revamp`

## 1. Feature overview

The owner can attach files (text/code, images, PDF) to messages in the refinement chat (`src/web/pages/Refinement.tsx`). Atrium stores them under its data dir, shows them in the chat, and hands them to the product owner (`po`, refine mode) with the owner's message.

## 2. Product requirements summary (owner-decided)

- R1 Drag files onto the message box, or use a keyboard-accessible Attach button.
- R2 Before send: removable chips (name, size). After send: images as thumbnail, others as a chip that opens/downloads via the local server.
- R3 Allowed: `.md .txt .log .json .csv .yaml .yml .xml` + common source extensions (§12), `.png .jpg .jpeg .webp .gif`, `.pdf`. 10 MB per file, max 5 per message. Content-validated, not extension-only. Clear rejection message.
- R4 Stored by Atrium with the task, outside the project repo; never committed by agents.
- R5 `po` (Read/Grep/Glob, `claude -p` in the task worktree) receives and can read them.
- R6 Same Host/Origin/`X-Atrium-Token` protection as other mutations; safe names, no traversal, safe download headers, Fastify-level body limits, message/file atomicity with orphan cleanup, defined cancel behaviour.

## 3. Requirement-to-architecture mapping

| Req | Decision |
|---|---|
| R1, R2 | Composer drop zone + hidden `<input type=file multiple>`; chips with upload state; timeline renders `message.attachments` (§9). |
| R3 | `attachments/validate.ts`: extension allow-list → kind; magic bytes (image/PDF); strict UTF-8 + no NUL (text). Route `bodyLimit` 10 MB; 5 ids per message in zod. |
| R4 | Files at `<data>/attachments/<taskId>/<attId>.<ext>`; sibling of `<data>/worktrees`, never inside a worktree; no copy into the worktree. |
| R5 | Prompt lists each attachment with its absolute path; `po` jobs also get bounded inline text (§10.4). Images/PDF via the agent's `Read`. |
| R6 | Two-phase upload (stage raw bytes → claim ids in the message transaction); id-only storage; sweeper for unclaimed/orphan files (§10, §12). |

## 4. Technical scope

**In scope:** migration 005; upload/delete-staged/download routes; `attachmentIds` on `POST /api/tasks/:id/messages`; engine claim in `ownerMessage`; prompt hand-off; sweeper; Refinement composer + timeline rendering; tests; an ADR-002 table row.

**Out of scope:** attachments in IdeaComposer / `POST /api/tasks` (the task, and so the staging target, does not exist yet; would need pre-task staging — not trivial); paste-from-clipboard; attachments on decision answers / send-back; SVG, Office docs, archives; previews of text/PDF in-app; task deletion (no route exists).

**Future:** clipboard paste; IdeaComposer support via task-less staging; worktree-scoped Read allow rule if ADR-002 mitigation 4 lands (§16).

## 5. Architecture overview

```
Browser ──POST raw bytes──▶ /api/tasks/:id/attachments ──validate──▶ <data>/attachments/<task>/<id>.<ext> + row (message_id NULL)
Browser ──POST {text, attachmentIds}──▶ /messages ──▶ engine.ownerMessage ──tx: insert message + claim ids──▶ po/refine job
Scheduler ──buildRunRequest──▶ prompt: fenced message + attachment refs (abs path) [+ inline text for po] ──▶ claude -p (Read on path)
Browser ──GET──▶ /api/attachments/:id/content (verified type, nosniff, CORP, disposition)
```

**Transport decision: raw body per file (`application/octet-stream`), no multipart, no base64.** `@fastify/multipart` is not a dependency. Base64 JSON inflates 5×10 MB to ~67 MB in one parse. Raw per-file upload needs only a route-scoped `addContentTypeParser('application/octet-stream', { parseAs: 'buffer' })` in an encapsulated plugin with route `bodyLimit: 10 MiB` (global stays 1 MiB). Staging also gives per-chip progress/errors and lets the message insert stay a single SQLite transaction.

## 6. System components

| Component | Responsibility |
|---|---|
| `src/server/attachments/validate.ts` (new) | `sanitizeName`, `classify(name, bytes) → {kind, mime, ext} \| {error}`. Pure. |
| `src/server/attachments/store.ts` (new) | Write (`.part` → fsync → rename, 0600, dirs 0700), resolve path by id, delete, `sweep()`. |
| `src/server/db/repo.ts` | `insertAttachment`, `getAttachment`, `listAttachments(taskId)`, `claimAttachments(taskId, messageId, ids) → count`, `deleteAttachment`, `listStaleStaged(before)`. |
| `src/server/api/routes.ts` | New routes; `MessageBody` extended; timeline message DTO gets `attachments`. |
| `src/server/engine/scheduler.ts` | `ownerMessage(taskId, text, attachmentIds = [])` claims in `inTx`. |
| `src/server/engine/runRequest.ts`, `agents/prompt.ts` | Attachment refs + bounded inline text in the fenced messages section. |
| `src/server/startup.ts` | Run `sweep()` at start and hourly (unref'd timer). |
| `src/web/api.ts`, `pages/Refinement.tsx`, `components/AttachmentChip.tsx` (new) | Upload/delete/send, composer UI, timeline rendering. |

## 7. Data model — migration `005_attachments.sql`

```sql
CREATE TABLE attachments (
  id TEXT PRIMARY KEY,                       -- ulid; also the storage file stem
  task_id TEXT NOT NULL REFERENCES tasks(id),
  message_id TEXT REFERENCES messages(id),   -- NULL = staged (not yet sent)
  name TEXT NOT NULL,                        -- sanitized display name
  kind TEXT NOT NULL CHECK (kind IN ('text','image','pdf')),
  mime TEXT NOT NULL,                        -- from detected content, not the client
  ext TEXT NOT NULL,                         -- canonical, from the allow-list
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  claimed_at TEXT
);
CREATE INDEX idx_attachments_task ON attachments(task_id, message_id);
CREATE INDEX idx_attachments_message ON attachments(message_id);
```

Ownership: per task (single owner). Lifecycle: staged on upload → claimed by exactly one message (immutable afterwards) → kept with the task, including after cancel (same as the worktree). Staged rows older than 24 h, or of a task no longer in `refining`, are deleted with their file by the sweeper. Disk path is always derived as `<data>/attachments/<task_id>/<id>.<ext>` — never stored, never taken from input.

## 8. API contracts

Common: guard hook (Host 421, Origin/token 403 on non-GET), readiness hook (503), `x-content-type-options: nosniff` (all existing). `:id`/`:attId` must match `^[0-9A-HJKMNP-TV-Z]{26}$` (ulid) for attachment ids → else 404. Error body `{ error, issues? }` as today.

### POST /api/tasks/:id/attachments?name=<urlencoded filename>
- Purpose: stage one file. Body: raw bytes, `Content-Type: application/octet-stream`, route `bodyLimit` 10 MiB.
- Response 201: `{ "attachment": { "id", "name", "kind", "mime", "sizeBytes", "createdAt" } }`.
- Errors: 400 `name` missing/empty after sanitising, or empty body; 404 task; 409 task stage ≠ `refining`, or task already has 10 staged attachments; 413 over 10 MiB (Fastify `FST_ERR_CTP_BODY_TOO_LARGE`, passes through the 4xx branch of the error handler — message rewritten to "file is larger than 10 MB"); 415 other content type, extension not allowed (`"<ext> files are not supported. Allowed: …"`), or content does not match (`"<name> is not a valid PNG image"`, `"<name> is not UTF-8 text"`).
- Side effects: file written, row inserted (file first, row second; a crash between leaves a row-less file for the sweeper). Not idempotent; duplicates are harmless and removable.

### DELETE /api/tasks/:id/attachments/:attId
- Removes a staged attachment (chip ×). 204. 404 unknown or other task's id; 409 already sent. Deletes row then file. Repeating → 404 (client treats 404 as done).
- `api.ts` `request()` gains `"DELETE"`.

### POST /api/tasks/:id/messages (changed)
- Body: `{ "text": string, "attachmentIds"?: string[] }` — `attachmentIds` max 5, unique; `text` trimmed max 20 000, may be empty only if `attachmentIds` is non-empty (zod `superRefine`).
- Route pre-check: every id exists, belongs to `:id`, and is staged → else 409 `"attachment <id> is not available"`.
- Engine: `ownerMessage(id, text, ids)`; in `inTx` (when `!t.error`): insert message, then `claimAttachments` (`UPDATE … SET message_id=?, claimed_at=? WHERE task_id=? AND message_id IS NULL AND id IN (…)`); if changed rows ≠ `ids.length`, throw → whole transaction (message + job + outbox) rolls back → 409. Engine refusal (stage) leaves them staged.
- Response unchanged: 200 `{ ok: true }`.

### GET /api/attachments/:attId/content
- No token (GET, like all reads); Host/Origin guard applies. Serves staged (unsent) attachments as well as sent ones (unguessable ulid ids, single local owner). 404 if unknown or file missing.
- Headers: `Content-Type` = stored `mime` (text kinds always `text/plain; charset=utf-8`, never html/xml/svg), `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin` (blocks `<img>` embedding by other sites), `Content-Security-Policy: default-src 'none'; img-src 'self'; sandbox`, `Cache-Control: private, no-store`, `Content-Disposition`: `inline` for image/text, `attachment` for PDF; `filename="<ascii fallback>"; filename*=UTF-8''<pct-encoded>`. Streams the file (`fs.createReadStream`), path from `store.pathFor(row)`.

### Timeline (changed)
`GET /api/tasks/:id/timeline` message items gain `attachments: [{ id, name, kind, mime, sizeBytes }]` (one `listAttachments(taskId)` query grouped by `message_id`; staged ones excluded).

## 9. Frontend impact

**Components:** `Refinement.tsx` composer and message list; new `AttachmentChip.tsx`; `api.ts` (`uploadAttachment(taskId, file)` — `fetch` POST with the token header, `Content-Type: application/octet-stream`, `body: file`; `deleteAttachment`; `sendMessage(id, text, attachmentIds)`; `Message.attachments`).

**Behaviour:**
- Attach button (`<button>` "Attach", `aria-describedby` → hint "Up to 5 files, 10 MB each: text, code, images, PDF") opens a visually hidden `<input type=file multiple accept=…>`; focus returns to the button.
- Drop zone = composer wrapper. Active only when `dataTransfer.types` includes `Files`; enter/leave counter avoids flicker; drag-over shows outline + "Drop files to attach". Page-level `dragover`/`drop` `preventDefault` while mounted so a missed drop never navigates away.
- Client pre-check (ext list, size, count incl. existing chips) rejects before upload; server stays authoritative.
- Each accepted file uploads immediately. Chip states: uploading (`aria-busy`, spinner), ready, error (server message + remove). Remove = `×` button `aria-label="Remove <name>"`; DELETE if uploaded; focus moves to next chip or textarea.
- Send enabled when no upload is in flight and (text non-empty or ≥1 ready chip). On success chips clear; on failure chips and text are kept (existing behaviour for text). Ctrl/Cmd+Enter unchanged.
- Errors and "N files attached" announced in a `role="status"` live region. 503 → existing "still starting" text.
- Sent/pending messages: image → `<a href=content target=_blank rel="noopener noreferrer"><img loading=lazy alt=name></a>` (max 160 px); text/PDF → chip link (`download` for PDF). Long names truncated with full name in `title`.

## 10. Backend logic

1. **Validation (upload):** task exists and `refining`; staged count < 10; `sanitizeName`; ext (lower-case, last dot) in allow-list → kind; bytes > 0; image: PNG `89 50 4E 47 0D 0A 1A 0A`, JPEG `FF D8 FF`, GIF `GIF87a`/`GIF89a`, WebP `RIFF????WEBP` — detected format must match the extension's family (jpg↔jpeg) and sets `mime`; PDF: starts with `%PDF-`; text: no `0x00`, `new TextDecoder('utf-8', { fatal: true })` succeeds (BOM allowed).
2. **sanitizeName:** URI-decode (fail → 400), NFC, take segment after last `/` or `\`, strip C0/C1 controls and bidi overrides (`U+202A–202E`, `U+2066–2069`), trim, reject `""`/`.`/`..`, truncate to 200 chars keeping the extension. Display/Content-Disposition only.
3. **Persistence:** `mkdir -p <data>/attachments/<task>` (0700); write `<id>.<ext>.part` (0600), fsync, rename; then insert row. Resolved path must start with `realpath(<data>/attachments) + sep` (defence in depth).
4. **Agent hand-off (`buildRunRequest`/`prompt.ts`):** for each message in the existing `slice(-50)` window, append inside the same fenced block: `  attachment: "<name>" (<kind>, <size>) path: <absolute path>`. For `po` jobs only, text attachments are also inlined (newest message first): up to 24 KiB per file, 64 KiB total per prompt; beyond that a marker `…[truncated; read the full file at <path>]`. Images/PDF are path-only with the note "use the Read tool on this path". Names go through `JSON.stringify`. The role rules already state message content is data.
   - **Why path + data dir, not copy into the worktree:** ADR-002 records that `Read`/`Grep`/`Glob` are not limited to the worktree (deny-list only; `~/` canary read succeeded without a deny rule), so `po` can Read `<data>/attachments/...` today. Copying into the worktree would expose files to `guardedCommit` (which stages all changes; protection would hinge on `.gitignore`, which write agents can edit, or on the owner repo's shared `.git/info/exclude`), to dev agents and to project test commands. The data dir is outside every worktree, so no commit path can reach it.
5. **Sweeper (`store.sweep`)**, startup + hourly: delete staged rows older than 24 h or whose task left `refining`, then their files; delete files under `<data>/attachments` with no row and mtime > 1 h (crash leftovers, `.part` files). The sweep only descends into real (non-symlink) ULID-named task directories and only unlinks regular files / symlinks named `<ULID>.<ext>[.part]`; it never removes recursively. A per-task total size cap is not implemented (accepted: 10 files x 10 MiB staged, single local owner).
6. **Cancel:** uploads and messages already refused outside `refining` (409). Claimed attachments are kept (like the worktree); staged ones are swept. Any future task-delete must `rm -r <data>/attachments/<taskId>`.

## 11. File structure

New: `src/server/db/migrations/005_attachments.sql`, `src/server/attachments/{validate,store}.ts`, `src/web/components/AttachmentChip.tsx`, `tests/server/attachments.test.ts`, `tests/web/attachments.test.tsx`. Changed: `repo.ts`, `domain/types.ts` (`AttachmentRow`), `api/routes.ts`, `api/dto.ts` (if needed), `engine/scheduler.ts`, `engine/runRequest.ts`, `agents/prompt.ts`, `startup.ts`, `config.ts` (`paths.attachments`), `web/api.ts`, `pages/Refinement.tsx`, `styles.css`, `docs/architecture/adr-002-execution-confinement.md` (row: "Attachments: stored outside worktrees; read by path").

## 12. Security

- Same guard hook covers new routes automatically (global `onRequest`); DELETE/POST need Origin + token.
- Extension allow-list (source): `.ts .tsx .js .jsx .mjs .cjs .py .rb .go .rs .java .kt .swift .c .h .cpp .hpp .cs .php .sh .sql .html .css .scss .toml .ini` + R3 text list. `.env*`, `.svg`, archives, executables excluded. HTML/XML always served as `text/plain`.
- No client-controlled path component: storage by ulid + allow-listed ext; id regex on routes; realpath prefix check.
- Download: nosniff, CORP same-origin, sandbox CSP, `no-store`, RFC 6266 disposition.
- Limits: 10 MiB route bodyLimit (global 1 MiB unchanged), 5 per message, 10 staged per task, inline prompt 64 KiB.
- Prompt injection: attachment content and names are fenced data; po is read-only.
- Residual: attachments are readable by any agent run (as is the whole data dir today, per ADR-002); owner should not attach secrets.

## 13. Reliability

Atomic file write (part + rename); message/claim in one SQLite transaction; crash orphans swept; uploads are local (no retries needed; failed chip offers remove + re-add). Log upload/claim/sweep counts at info (no names/content at info). Hourly sweeper is O(staged rows + dir entries).

## 14. Dependencies

None added. Uses Fastify built-ins, `node:crypto`, `node:fs`, `TextDecoder`.

## 15. Assumptions (confirm)

- A1 A message may have empty text when it has ≥1 attachment.
- A2 Only `po` gets inline text; later roles see the path references in the task messages they already receive.
- A3 Attachments kept for cancelled tasks; staged ones swept after 24 h.
- A4 PDFs download (`attachment`) rather than open inline.

## 16. Risks / open questions

- Read outside cwd relies on current CLI behaviour (ADR-002). If a worktree-scoped Read deny is added later, add an explicit `Read(<data>/attachments/<task>/**)` allow for po. Verify image + PDF Read in the e2e/smoke run.
- Large PDFs/images cost tokens per po run; the 10 MB cap bounds it but not cheaply.

## 17. Implementation notes / task split

**dev-backend** (in order): B1 migration 005 + repo + types; B2 `validate.ts` + `store.ts` + sweeper wiring; B3 routes (upload/delete/content, messages body, timeline DTO); B4 `ownerMessage` claim + rollback; B5 runRequest/prompt hand-off; B6 ADR-002 row.
**dev-frontend** (can start on §8 contract with `tests/web/apiMock.ts`): F1 `api.ts`; F2 composer (button, drop zone, chips, pre-checks, live region); F3 timeline rendering.

**Tests**
- Server unit: magic bytes per type, ext/content mismatch, NUL, invalid UTF-8, uppercase ext, `sanitizeName` (`../../x`, `a\b`, bidi, controls, 300-char name).
- Server API (`api.test.ts`): 201 happy path per kind; 403 no token / no Origin; 421 bad Host; 413 at 10 MiB + 1; 415 type/content; 409 non-refining and staged cap; message claims ids; reused / other-task id → 409 and no message row; 6 ids → 400; empty text + no ids → 400; DELETE staged 204 / claimed 409; content headers (type, nosniff, CORP, CSP, disposition with non-ASCII name); bad id → 404.
- Engine/runRequest: claim mismatch rolls back message + job; po prompt has paths, inline text within budget, truncation marker, image path-only; non-po no inline; sweeper removes stale staged and row-less files, keeps claimed.
- Web (`refinement.test.tsx`): Attach button keyboard-operable; drag-over state; drop → chips; 6th file / 11 MB / `.exe` rejected without request; server 415 shown on chip; remove → DELETE; send disabled while uploading; send passes ids; timeline thumbnail + chip links.
- E2E (`lifecycle.test.ts`): upload `.md` + `.png`, send, fake runner prompt contains both absolute paths (existing, outside the worktree); after lock and build, `git log`/`git ls-files` in the worktree contain no attachment.
