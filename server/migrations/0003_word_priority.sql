-- Move to front of the new-card queue: higher priority is introduced first (ties: created_at, lemma).
ALTER TABLE words ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
