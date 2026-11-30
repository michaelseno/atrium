-- Backfill po refinement replies that were logged as job_finished events but never posted to the chat.
-- Ids are 'bf-po-<event id>' (deterministic; the timeline and Repo.listMessages order by created_at, then id).
-- Idempotent: skipped when an identical po->owner reply (same task, body, created_at) already exists.
INSERT INTO messages(id, task_id, subtask_id, kind, from_role, to_role, body, created_at)
SELECT 'bf-po-' || e.id, e.task_id, NULL, 'reply', 'po', 'owner',
       json_extract(e.payload_json, '$.summary'), e.created_at
FROM events e
WHERE e.type = 'job_finished'
  AND e.task_id IN (SELECT id FROM tasks)
  AND json_valid(e.payload_json)
  AND json_extract(e.payload_json, '$.role') = 'po'
  AND json_extract(e.payload_json, '$.mode') = 'refine'
  AND json_extract(e.payload_json, '$.status') = 'done'
  AND trim(COALESCE(json_extract(e.payload_json, '$.summary'), '')) <> ''
  AND NOT EXISTS (
    SELECT 1 FROM messages m
    WHERE m.task_id = e.task_id AND m.kind = 'reply' AND m.from_role = 'po' AND m.to_role = 'owner'
      AND m.body = json_extract(e.payload_json, '$.summary') AND m.created_at = e.created_at
  );
