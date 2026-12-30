-- 0012: learning-word priority (1..10, 10 = studied first), kept by the vocab API next to each word's status and read here.
-- (words.priority already exists: 0003 "move to front", a rank above every other word. The vocab priority is a separate column.)
-- vocab_cache holds what the vocab API says (every word, also ones Malmun has no row for); words.vocab_priority mirrors it
-- for the new-card queue order. NULL = the API did not send one (an old API, or a word that is not learning): the queue treats it as 5.
ALTER TABLE vocab_cache ADD COLUMN priority INTEGER;
ALTER TABLE vocab_cache ADD COLUMN priority_source TEXT; -- 'auto' | 'user'
ALTER TABLE words ADD COLUMN vocab_priority INTEGER;
ALTER TABLE words ADD COLUMN priority_source TEXT;
-- The next refresh reads the whole list again (a full read), so every learning word gets its priority; stored copies of the
-- tables lack the new columns and are rebuilt.
DELETE FROM meta WHERE key IN ('vocab_cursor', 'vocab_rules');
DELETE FROM snapshots;
