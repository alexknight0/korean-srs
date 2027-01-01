// The held copies (src/cache.js, src/reads.js, loadVocab) against a real SQLite database with every migration (node:sqlite,
// through a small D1-shaped adapter): after any change by plain SQL, as another isolate or a script would make it, a copy gives
// exactly what a fresh read of the tables gives, also when it starts from the stored snapshot or after the logs were pruned.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { dropCopies, pruneLogs } from "../src/cache.js";
import { loadDeck, loadHistory, loadSentenceCounts, loadSentences } from "../src/reads.js";
import { loadVocab } from "../src/vocab.js";

const migrations = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

function makeDb() {
  const sq = new DatabaseSync(":memory:");
  for (const f of readdirSync(migrations).filter((x) => x.endsWith(".sql")).sort()) sq.exec(readFileSync(join(migrations, f), "utf8"));
  const tally = { queries: 0, rows: 0 };
  const plain = (r) => (r ? { ...r } : null);
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => { tally.queries++; const results = sq.prepare(sql).all(...args).map(plain); tally.rows += results.length; return { results, meta: {} }; },
    first: async () => { tally.queries++; return plain(sq.prepare(sql).get(...args)); },
    run: async () => { tally.queries++; return { meta: { changes: Number(sq.prepare(sql).run(...args).changes) } }; },
    exec: () => sq.prepare(sql).run(...args),
  });
  const db = {
    prepare: (sql) => stmt(sql),
    batch: async (stmts) => { sq.exec("BEGIN"); try { for (const s of stmts) s.exec(); sq.exec("COMMIT"); } catch (e) { sq.exec("ROLLBACK"); throw e; } },
  };
  return { db, sql: (s) => sq.exec(s), all: (s) => sq.prepare(s).all().map(plain), tally, fresh: { ...db, fresh: true }, cold: () => ({ ...db, cold: true }) };
}

const now = 1_800_000_000_000;
function seed(t) {
  const lines = [];
  for (let i = 0; i < 30; i++) {
    lines.push(`INSERT INTO words (lemma, english, state, created_at, priority) VALUES ('w${i}', 'e${i}', '${i < 5 ? "new" : "active"}', ${now - (i % 7) * 1000}, ${i % 3});`);
    for (const k of ["spelling", "listening"]) lines.push(`INSERT INTO cards (id, lemma, kind, state, due) VALUES ('w${i}:${k}', 'w${i}', '${k}', ${i % 3}, ${now + i});`);
    for (let n = 0; n < 4; n++) {
      lines.push(`INSERT INTO sentences (id, lemma, ko, en, lemmas, extras, audio_key, status, created_at, sense) VALUES ('s${i}-${n}', 'w${i}', 'ko', 'en', '["w${i}","x"]', '[]', ${n < 3 ? `'a${i}${n}'` : "NULL"}, '${n === 2 ? "bad" : "active"}', ${now}, ${n % 2 ? "'two'" : "NULL"});`);
    }
    lines.push(`INSERT INTO vocab_cache (lemma, status, via, updated_at) VALUES ('w${i}', '${i % 4 ? "learning" : "known"}', 'explicit', ${now});`);
  }
  for (let i = 0; i < 20; i++) {
    lines.push(`INSERT INTO reviews (id, card_id, kind, rating, at, received_at) VALUES ('r${i}', 'w${i % 6 + 5}:spelling', 'review', ${i % 3 ? 3 : 1}, ${now - (20 - i) * 3_600_000}, ${now});`);
    lines.push(`INSERT INTO sentence_seen (lemma, sentence_id, cycle, at) VALUES ('w${i % 5}', 's${i % 5}-${i % 3}', 1, ${now - (i % 4) * 1000});`);
  }
  lines.push(`INSERT INTO reviews (id, card_id, kind, at, undoes, received_at) VALUES ('u1', 'w5:spelling', 'undo', ${now}, 'r0', ${now});`);
  t.sql(lines.join("\n"));
}

const lemmas = Array.from({ length: 30 }, (_, i) => `w${i}`);
async function views(db) {
  const h = await loadHistory(db);
  return JSON.stringify({
    vocab: [...await loadVocab(db)],
    sentences: [...await loadSentences(db, lemmas)], counts: await loadSentenceCounts(db),
    deck: { ...(await loadDeck(db)), poolOrder: [...(await loadDeck(db)).poolOrder] },
    history: { reviews: h.reviews, max: h.maxRowid, live: h.live(now - 10 * 3_600_000).map((r) => [r.id, h.prev(r)]), seen: [...h.seenOf(lemmas)].map(([l, rows]) => [l, rows.map((r) => r.sentence_id)]) },
  });
}
async function same(t, label) {
  const want = await views(t.fresh);
  assert.equal(await views(t.db), want, `${label}: held copy`);
  assert.equal(await views(t.cold()), want, `${label}: a new isolate (from the snapshot)`);
  assert.equal(await views(t.db), want, `${label}: again`);
}

test("copies give what the SQL they replaced gives (rows, order, groups)", async () => {
  dropCopies();
  const t = makeDb(); seed(t);
  const sqlCounts = t.all("SELECT lemma, status, sense, (audio_key IS NOT NULL) AS has_audio, COUNT(*) AS n FROM sentences GROUP BY lemma, status, sense, has_audio");
  assert.deepEqual(await loadSentenceCounts(t.db), sqlCounts);
  const sqlServable = t.all("SELECT id, lemma, lemmas, extras, sense FROM sentences WHERE status = 'active' AND audio_key IS NOT NULL");
  assert.deepEqual([...(await loadSentences(t.db, lemmas)).values()].flat().map((s) => s.id).sort(), sqlServable.map((s) => s.id).sort());
  assert.deepEqual([...await loadVocab(t.db)].map(([l]) => l), t.all("SELECT lemma, status, via FROM vocab_cache").map((r) => r.lemma));
  assert.deepEqual((await loadDeck(t.db)).cards, t.all("SELECT * FROM cards"));
  t.sql("UPDATE cards SET suspended = 1 WHERE id = 'w3:spelling'");
  const off = (await loadDeck(t.db)).joined.filter((c) => c.wstate === "suspended").map((c) => c.id);
  assert.deepEqual(off, ["w3:spelling"], "a card switched off counts like a suspended word's card");
  assert.deepEqual((await loadDeck(t.db)).cards, t.all("SELECT * FROM cards"));
  t.sql("UPDATE cards SET suspended = 0 WHERE id = 'w3:spelling'");
  const h = await loadHistory(t.db);
  const sqlLive = t.all(`SELECT id, (SELECT MAX(p.at) FROM reviews p WHERE p.card_id = r.card_id AND p.kind = 'review' AND p.at < r.at) AS prev FROM reviews r
    WHERE kind = 'review' AND at >= ${now - 10 * 3_600_000} AND NOT EXISTS (SELECT 1 FROM reviews u WHERE u.kind = 'undo' AND u.undoes = r.id) ORDER BY rowid`);
  assert.deepEqual(h.live(now - 10 * 3_600_000).map((r) => ({ id: r.id, prev: h.prev(r) })), sqlLive);
  assert.equal(h.maxRowid, t.all("SELECT MAX(rowid) AS m FROM reviews")[0].m);
  assert.deepEqual(h.seenOf(["w1"]).get("w1"), t.all("SELECT rowid AS _r, lemma, sentence_id, cycle, at FROM sentence_seen WHERE lemma = 'w1' ORDER BY at, rowid"));
});

test("copies follow every kind of change made by SQL, from memory and from the snapshot", async () => {
  dropCopies();
  const t = makeDb(); seed(t);
  await same(t, "start");
  const changes = [
    ["vocab update", "UPDATE vocab_cache SET status = 'known' WHERE lemma = 'w1'"],
    ["vocab delete + insert (new rowid, moves to the end)", "DELETE FROM vocab_cache WHERE lemma = 'w2'; INSERT INTO vocab_cache (lemma, status, via) VALUES ('w2', 'learning', 'explicit')"],
    ["vocab INSERT OR REPLACE", "INSERT OR REPLACE INTO vocab_cache (lemma, status, via) VALUES ('w3', 'ignored', 'explicit')"],
    ["vocab upsert of a new and an unchanged row", "INSERT INTO vocab_cache (lemma, status, via) VALUES ('zz', 'known', 'variant') ON CONFLICT (lemma) DO UPDATE SET status = excluded.status"],
    ["vocab bulk delete", "DELETE FROM vocab_cache WHERE via IS NOT 'variant' AND lemma > 'w5'"],
    ["sentence audio", "UPDATE sentences SET audio_key = 'new' WHERE id = 's1-3'"],
    ["sentence bad", "UPDATE sentences SET status = 'bad' WHERE id = 's1-0'"],
    ["sentence sense", "UPDATE sentences SET sense = 'three' WHERE id = 's4-1'"],
    ["sentence word data only (not held)", "UPDATE sentences SET words = '{}' WHERE id = 's4-1'"],
    ["sentence insert and delete", "INSERT INTO sentences (id, lemma, ko, en, lemmas, extras, audio_key, status, created_at) VALUES ('n1', 'w9', 'k', 'e', '[\"w9\"]', '[]', 'a', 'active', 1); DELETE FROM sentences WHERE id = 's0-0'"],
    ["card review", "UPDATE cards SET state = 2, reps = reps + 1, first_review_at = 5 WHERE id = 'w7:listening'"],
    ["spelling off (cards.suspended)", "UPDATE cards SET suspended = 1 WHERE id = 'w10:spelling'"],
    ["spelling on again", "UPDATE cards SET suspended = 0 WHERE id = 'w10:spelling'; UPDATE cards SET suspended = 1 WHERE id = 'w11:spelling'"],
    ["word suspend and priority", "UPDATE words SET state = 'suspended' WHERE lemma = 'w8'; UPDATE words SET priority = 9 WHERE lemma = 'w20'"],
    ["word rivals", "UPDATE words SET rivals = '{\"for\":\"e3\",\"r\":[{\"k\":\"가\",\"t\":[0]}]}' WHERE lemma = 'w3'"],
    ["word and cards added", "INSERT INTO words (lemma, english, created_at) VALUES ('nw', 'n', 1); INSERT INTO cards (id, lemma, kind) VALUES ('nw:spelling', 'nw', 'spelling')"],
    ["word and cards deleted", "DELETE FROM cards WHERE lemma = 'w9'; DELETE FROM words WHERE lemma = 'w9'"],
    ["review added (out of time order)", `INSERT INTO reviews (id, card_id, kind, rating, at, received_at) VALUES ('r99', 'w6:spelling', 'review', 3, ${now - 5 * 3_600_000 - 1}, ${now})`],
    ["undo added", `INSERT INTO reviews (id, card_id, kind, at, undoes, received_at) VALUES ('u2', 'w6:spelling', 'undo', ${now}, 'r99', ${now})`],
    ["seen added", `INSERT INTO sentence_seen (lemma, sentence_id, cycle, at) VALUES ('w1', 's1-1', 2, ${now - 5000})`],
    ["reviews deleted (a purge)", "DELETE FROM reviews WHERE card_id = 'w6:spelling'"],
    ["seen deleted", "DELETE FROM sentence_seen WHERE lemma = 'w1'"],
    ["reviews deleted, then one added under a reused rowid", `DELETE FROM reviews WHERE rowid = (SELECT MAX(rowid) FROM reviews); INSERT INTO reviews (id, card_id, kind, rating, at, received_at) VALUES ('r100', 'w7:spelling', 'review', 1, ${now - 1}, ${now})`],
  ];
  for (const [label, sql] of changes) { t.sql(sql); await same(t, label); }
});

test("a copy behind the pruned log, or far behind, loads in full; a stale snapshot is caught up", async () => {
  dropCopies();
  const t = makeDb(); seed(t);
  await views(t.db);
  for (let i = 0; i < 1200; i++) t.sql(`UPDATE vocab_cache SET updated_at = ${i}, status = '${i % 2 ? "known" : "learning"}' WHERE lemma = 'w${i % 30}'`);
  await same(t, "1200 changes (more than one delta)");
  t.sql("INSERT INTO log_vocab (key) SELECT 'w1' FROM json_each(json_array(" + Array(30).fill(1).join(",") + "))");
  t.sql("UPDATE vocab_cache SET status = 'ignored' WHERE lemma = 'w4'");
  await pruneLogs(t.db); // (keeps 20000: nothing goes here)
  t.sql("DELETE FROM log_vocab WHERE seq < (SELECT MAX(seq) FROM log_vocab) - 2");
  t.sql("UPDATE vocab_cache SET status = 'known' WHERE lemma = 'w5'");
  await same(t, "after the log was pruned past every copy and the snapshot");
  // a copy reads only the log rows after it and the rows they name (rows returned here; the full tables are 300+ rows)
  await views(t.db);
  let before = t.tally.rows;
  await views(t.db);
  assert.ok(t.tally.rows - before <= 12, `rows for unchanged copies: ${t.tally.rows - before}`);
  t.sql("UPDATE vocab_cache SET status = 'known' WHERE lemma = 'w6'; UPDATE cards SET reps = 7 WHERE id = 'w6:spelling'; UPDATE sentences SET status = 'bad' WHERE id = 's6-0'");
  t.sql(`INSERT INTO reviews (id, card_id, kind, rating, at, received_at) VALUES ('r200', 'w6:spelling', 'review', 3, ${now}, ${now})`);
  before = t.tally.rows;
  await views(t.db);
  assert.ok(t.tally.rows - before <= 20, `rows after one change of each: ${t.tally.rows - before}`);
  before = t.tally.rows;
  await views(t.cold());
  assert.ok(t.tally.rows - before <= 40, `rows for a new isolate: ${t.tally.rows - before}`);
});
