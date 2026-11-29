-- Refinement chat attachments. A row is "staged" (message_id NULL) after upload and claimed by exactly
-- one owner message (in the same transaction that inserts it). The file lives at
-- <data>/attachments/<task_id>/<id>.<ext>; the path is always derived, never stored.
CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  message_id TEXT REFERENCES messages(id),
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text','image','pdf')),
  mime TEXT NOT NULL,
  ext TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  claimed_at TEXT
);
CREATE INDEX idx_attachments_task ON attachments(task_id, message_id);
CREATE INDEX idx_attachments_message ON attachments(message_id);
