-- Word senses: a variant is one specific meaning of a word, studied as a separate word.
-- Malmun key of a variant = '<base lemma>#<sense>' (words.lemma, cards.lemma, sentences.lemma ...).
-- All five columns are NULL for ordinary words except `senses`, which holds the covered senses of a
-- dictionary-derived ordinary word: JSON [{g, d?}].
ALTER TABLE words ADD COLUMN base TEXT;
ALTER TABLE words ADD COLUMN sense TEXT;
ALTER TABLE words ADD COLUMN sense_gloss TEXT;
ALTER TABLE words ADD COLUMN sense_detail TEXT;
ALTER TABLE words ADD COLUMN senses TEXT;

-- The gloss of the sense a sentence uses (NULL for single-sense words and old sentences).
ALTER TABLE sentences ADD COLUMN sense TEXT;

-- The last variant list fetched from the vocab API (GET /variants). vocab_cache also holds one row per
-- variant key (via = 'variant') so every status lookup by key works.
CREATE TABLE variant_cache (
  key TEXT PRIMARY KEY,
  base TEXT NOT NULL,
  sense TEXT NOT NULL,
  gloss TEXT NOT NULL,
  detail TEXT,
  pos TEXT,
  custom INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  updated_at INTEGER
);
