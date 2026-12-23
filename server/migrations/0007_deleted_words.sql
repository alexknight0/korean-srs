-- Words deleted in Malmun (DELETE /words/:lemma) or removed in the vocab API (mirrored). Kept 30 days so that a
-- generation run that read the vocab API before the delete cannot add the word, its sentences or its progress
-- back (see src/delete.js). Upserting the word again clears its row.
CREATE TABLE deleted_words (
  lemma TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);
