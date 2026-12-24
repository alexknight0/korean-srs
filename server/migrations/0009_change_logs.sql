-- D1 read budget, part 2: change logs instead of version rows.
-- 0008's triggers replaced a version value on every change, so any change made every isolate read the whole table again
-- (a review reloaded the deck, a sentence upload reloaded every sentence). Now triggers append the KEY of each changed row to a
-- log (seq = rowid, so 1, 2, 3, ... with no gaps), and a copy in a Worker isolate (src/cache.js) reads only the log rows after its
-- own seq and then only those rows of the table. The newest copies are also stored in `snapshots`, so a fresh isolate reads a few
-- rows instead of the tables. The cron keeps the newest 20000 rows of each log (a copy older than that loads in full).
DROP TRIGGER vocab_cache_ver_i;
DROP TRIGGER vocab_cache_ver_u;
DROP TRIGGER vocab_cache_ver_d;
DROP TRIGGER sentences_ver_i;
DROP TRIGGER sentences_ver_u;
DROP TRIGGER sentences_ver_d;
DROP TRIGGER cards_ver_i;
DROP TRIGGER cards_ver_u;
DROP TRIGGER cards_ver_d;
DROP TRIGGER words_ver_i;
DROP TRIGGER words_ver_u;
DROP TRIGGER words_ver_d;
DELETE FROM meta WHERE key IN ('ver_vocab', 'ver_sentences', 'ver_deck');

CREATE TABLE log_vocab (seq INTEGER PRIMARY KEY, key TEXT NOT NULL);
CREATE TABLE log_sentences (seq INTEGER PRIMARY KEY, key TEXT NOT NULL);
CREATE TABLE log_deck (seq INTEGER PRIMARY KEY, tbl TEXT NOT NULL, key TEXT NOT NULL); -- tbl 'w' (words, key lemma) or 'c' (cards, key id)
-- reviews and sentence_seen only grow (a copy reads the rows after its newest rowid); a delete or update of either is logged here
-- and makes every copy load them again.
CREATE TABLE log_history (seq INTEGER PRIMARY KEY, key TEXT NOT NULL);
INSERT INTO log_vocab (seq, key) VALUES (1, '');
INSERT INTO log_sentences (seq, key) VALUES (1, '');
INSERT INTO log_deck (seq, tbl, key) VALUES (1, '', '');
INSERT INTO log_history (seq, key) VALUES (1, '');

-- A stored copy, split into parts (a D1 row holds at most 2 MB). pos = where in the logs the copy is (JSON).
CREATE TABLE snapshots (name TEXT NOT NULL, part INTEGER NOT NULL, pos TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (name, part));

CREATE TRIGGER vocab_cache_log_i AFTER INSERT ON vocab_cache BEGIN INSERT INTO log_vocab (key) VALUES (new.lemma); END;
CREATE TRIGGER vocab_cache_log_u AFTER UPDATE ON vocab_cache BEGIN
  INSERT INTO log_vocab (key) SELECT old.lemma UNION SELECT new.lemma; END;
CREATE TRIGGER vocab_cache_log_d AFTER DELETE ON vocab_cache BEGIN INSERT INTO log_vocab (key) VALUES (old.lemma); END;

-- sentences: only the columns the copy holds (the word data `words` the generator sets afterwards is read by id when served).
CREATE TRIGGER sentences_log_i AFTER INSERT ON sentences BEGIN INSERT INTO log_sentences (key) VALUES (new.id); END;
CREATE TRIGGER sentences_log_u AFTER UPDATE OF id, lemma, lemmas, extras, sense, status, audio_key ON sentences BEGIN
  INSERT INTO log_sentences (key) SELECT old.id UNION SELECT new.id; END;
CREATE TRIGGER sentences_log_d AFTER DELETE ON sentences BEGIN INSERT INTO log_sentences (key) VALUES (old.id); END;

CREATE TRIGGER cards_log_i AFTER INSERT ON cards BEGIN INSERT INTO log_deck (tbl, key) VALUES ('c', new.id); END;
CREATE TRIGGER cards_log_u AFTER UPDATE ON cards BEGIN INSERT INTO log_deck (tbl, key) SELECT 'c', old.id UNION SELECT 'c', new.id; END;
CREATE TRIGGER cards_log_d AFTER DELETE ON cards BEGIN INSERT INTO log_deck (tbl, key) VALUES ('c', old.id); END;
CREATE TRIGGER words_log_i AFTER INSERT ON words BEGIN INSERT INTO log_deck (tbl, key) VALUES ('w', new.lemma); END;
CREATE TRIGGER words_log_u AFTER UPDATE ON words BEGIN INSERT INTO log_deck (tbl, key) SELECT 'w', old.lemma UNION SELECT 'w', new.lemma; END;
CREATE TRIGGER words_log_d AFTER DELETE ON words BEGIN INSERT INTO log_deck (tbl, key) VALUES ('w', old.lemma); END;

CREATE TRIGGER reviews_log_u AFTER UPDATE ON reviews BEGIN INSERT INTO log_history (key) VALUES ('reviews'); END;
CREATE TRIGGER reviews_log_d AFTER DELETE ON reviews BEGIN INSERT INTO log_history (key) VALUES ('reviews'); END;
CREATE TRIGGER sentence_seen_log_u AFTER UPDATE ON sentence_seen BEGIN INSERT INTO log_history (key) VALUES ('seen'); END;
CREATE TRIGGER sentence_seen_log_d AFTER DELETE ON sentence_seen BEGIN INSERT INTO log_history (key) VALUES ('seen'); END;
