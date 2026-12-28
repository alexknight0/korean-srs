-- 0011 (0010_blame is already applied in production from the experimental branch, which main lacks).
-- cards.suspended: one card switched off for a word ("spelling off": practised elsewhere, only listening is studied here).
-- The existing cards_log_u trigger already logs every cards update, so the held deck copy sees the column.
ALTER TABLE cards ADD COLUMN suspended INTEGER NOT NULL DEFAULT 0;

-- Split fixes: a corrected split of a space-delimited chunk of a sentence (e.g. 발 + 밑 -> 발밑), keyed by the chunk text
-- without edge punctuation so it applies to every sentence that contains the chunk. segs: JSON [[a, b, lemma], ...] with
-- offsets relative to the chunk start; glosses: JSON {lemma: {en, hanja?}} for the lemmas of segs.
CREATE TABLE split_fixes (
  chunk TEXT PRIMARY KEY,
  segs TEXT NOT NULL,
  glosses TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
