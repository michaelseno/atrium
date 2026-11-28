-- M4 (final fix wave): the PR title/body are written by release-manager in final_review, BEFORE the
-- owner's approval, so the approval dialog shows exactly the text that will be published.
-- Stored sanitized (no @mentions, no closing keywords for unlinked issues). Never edit 001/002.
ALTER TABLE tasks ADD COLUMN pr_title TEXT;
ALTER TABLE tasks ADD COLUMN pr_body TEXT;
