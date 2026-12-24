-- D1 read budget (free plan: 5M rows read a day for the whole account).
-- Version rows in meta: a trigger replaces the value with a random one on every change of the data a cache copy was made from,
-- so a Worker isolate can keep its parsed copy in memory and check it with a 1-row read (src/cache.js). Nothing in the app has
-- to remember to bump them: every write path (refresh, state change, delete, purge, generator) goes through these triggers.
INSERT OR IGNORE INTO meta (key, value) VALUES ('ver_vocab', 'init'), ('ver_sentences', 'init'), ('ver_deck', 'init');

-- vocab_cache: the refresh's `DELETE ... WHERE via = 'variant' AND lemma NOT IN (...)` no longer scans every row.
CREATE INDEX vocab_cache_via ON vocab_cache (via);

CREATE TRIGGER vocab_cache_ver_i AFTER INSERT ON vocab_cache BEGIN UPDATE meta SET value = hex(randomblob(8)) WHERE key = 'ver_vocab'; END;
CREATE TRIGGER vocab_cache_ver_u AFTER UPDATE ON vocab_cache BEGIN UPDATE meta SET value = hex(randomblob(8)) WHERE key = 'ver_vocab'; END;
CREATE TRIGGER vocab_cache_ver_d AFTER DELETE ON vocab_cache BEGIN UPDATE meta SET value = hex(randomblob(8)) WHERE key = 'ver_vocab'; END;

-- sentences: only what the cached reads use (id, lemma, lemmas, extras, sense, status, audio_key) bumps the version;
-- the word data (`words`) the generator sets afterwards does not.
CREATE TRIGGER sentences_ver_i AFTER INSERT ON sentences BEGIN UPDATE meta SET value = hex(randomblob(8)) WHERE key = 'ver_sentences'; END;
CREATE TRIGGER sentences_ver_u AFTER UPDATE OF id, lemma, lemmas, extras, sense, status, audio_key ON sentences
  BEGIN UPDATE meta SET value = hex(randomblob(8)) WHERE key = 'ver_sentences'; END;
CREATE TRIGGER sentences_ver_d AFTER DELETE ON sentences BEGIN UPDATE meta SET value = hex(randomblob(8)) WHERE key = 'ver_sentences'; END;

-- the deck: words and cards
CREATE TRIGGER cards_ver_i AFTER INSERT ON cards BEGIN UPDATE meta SET value = hex(randomblob(8)) WHERE key = 'ver_deck'; END;
CREATE TRIGGER cards_ver_u AFTER UPDATE ON cards BEGIN UPDATE meta SET value = hex(randomblob(8)) WHERE key = 'ver_deck'; END;
CREATE TRIGGER cards_ver_d AFTER DELETE ON cards BEGIN UPDATE meta SET value = hex(randomblob(8)) WHERE key = 'ver_deck'; END;
CREATE TRIGGER words_ver_i AFTER INSERT ON words BEGIN UPDATE meta SET value = hex(randomblob(8)) WHERE key = 'ver_deck'; END;
CREATE TRIGGER words_ver_u AFTER UPDATE ON words BEGIN UPDATE meta SET value = hex(randomblob(8)) WHERE key = 'ver_deck'; END;
CREATE TRIGGER words_ver_d AFTER DELETE ON words BEGIN UPDATE meta SET value = hex(randomblob(8)) WHERE key = 'ver_deck'; END;

-- The refresh looks at the variant words (base IS NOT NULL) and at words suspended as 'variant removed' on every run:
-- partial indexes make those reads touch only those rows, not every word.
CREATE INDEX words_variants ON words (lemma) WHERE base IS NOT NULL;
CREATE INDEX words_variant_removed ON words (lemma) WHERE reason = 'variant removed';
