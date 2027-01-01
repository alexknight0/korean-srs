-- 0013: dictionary rivals of a word, for the spelling hint.
-- JSON {for, r:[{k, t:[term indexes]}]}: `for` = the word's meaning terms joined with '|' (the served prompt ignores rivals whose `for`
-- differs from its own current terms), k = a Korean word that shares one of the terms, t = which of the word's own terms it overlaps.
-- NULL until malmun-sync computes it; the served prompt never depends on it being present.
ALTER TABLE words ADD COLUMN rivals TEXT;
