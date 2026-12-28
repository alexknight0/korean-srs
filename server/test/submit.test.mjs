// submitEvents against a real SQLite database with every migration, with the Cloudflare free-plan limit of 1,000 D1 queries per
// Worker invocation emulated (the local wrangler does not enforce it). A db.batch counts as ONE query, as in D1
// (https://developers.cloudflare.com/d1/platform/limits/).
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { submitEvents } from "../src/store.js";
import { getSettings } from "../src/settings.js";
import { dropCopies } from "../src/cache.js";

const migrations = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const LIMIT = 1000;

function makeDb(words) {
  const sq = new DatabaseSync(":memory:");
  for (const f of readdirSync(migrations).filter((x) => x.endsWith(".sql")).sort()) sq.exec(readFileSync(join(migrations, f), "utf8"));
  const tally = { queries: 0 };
  const count = () => { if (++tally.queries > LIMIT) throw new Error("Too many API requests by single Worker invocation."); };
  const plain = (r) => (r ? { ...r } : null);
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => { count(); return { results: sq.prepare(sql).all(...args).map(plain), meta: {} }; },
    first: async () => { count(); return plain(sq.prepare(sql).get(...args)); },
    run: async () => { count(); return { meta: { changes: Number(sq.prepare(sql).run(...args).changes) } }; },
    exec: () => sq.prepare(sql).run(...args),
  });
  const db = {
    prepare: (sql) => stmt(sql),
    batch: async (stmts) => { count(); sq.exec("BEGIN"); try { for (const s of stmts) s.exec(); sq.exec("COMMIT"); } catch (e) { sq.exec("ROLLBACK"); throw e; } },
  };
  const now = Date.now();
  const lines = [];
  for (let i = 0; i < words; i++) {
    lines.push(`INSERT INTO words (lemma, english, state, created_at) VALUES ('w${i}', 'e', 'new', ${now});`);
    for (const k of ["spelling", "listening"]) lines.push(`INSERT INTO cards (id, lemma, kind) VALUES ('w${i}:${k}', 'w${i}', '${k}');`);
  }
  lines.push(`INSERT INTO meta (key, value) VALUES ('vocab_fetched_at', '${now}'), ('vocab_cursor','x'), ('vocab_rules','1');`);
  sq.exec(lines.join("\n"));
  return { db, sq, tally, now, env: { DB: db, VOCAB_WRITE: "off" } };
}
const listening = (n, now) => Array.from({ length: n }, (_, i) => ({ id: `e${i}`, cardId: `w${i}:listening`, at: now - (n - i) * 1000, rating: 3, sentenceId: "s1" }));
const updated = (t) => t.sq.prepare("SELECT COUNT(*) n FROM cards WHERE kind = 'listening' AND state != 0").get().n;

test("200 listening answers in one request stay far under 1,000 D1 queries and update every card", async () => {
  dropCopies();
  const t = makeDb(200);
  const r = await submitEvents(t.env, listening(200, t.now), "android", await getSettings(t.db));
  assert.equal(r.applied.length, 200);
  assert.equal(r.cards.length, 200);
  assert.equal(updated(t), 200);
  assert.equal(t.sq.prepare("SELECT COUNT(*) n FROM sentence_seen").get().n, 200);
  assert.equal(t.sq.prepare("SELECT COUNT(*) n FROM status_outbox").get().n, 200);
  assert.ok(t.tally.queries < 40, `${t.tally.queries} queries`); // fewer than a dozen in practice; not one per event
  // the number of queries does not grow with the number of events
  dropCopies();
  const small = makeDb(5);
  await submitEvents(small.env, listening(5, small.now), "android", await getSettings(small.db));
  assert.equal(small.tally.queries, t.tally.queries);
});

test("a sync that failed part-way repairs itself: duplicates still recompute their cards", async () => {
  dropCopies();
  const t = makeDb(50);
  // the state the old code left behind: the answers are stored, no card was updated
  for (const e of listening(50, t.now)) t.sq.prepare("INSERT INTO reviews (id, card_id, kind, rating, at, received_at) VALUES (?, ?, 'review', 3, ?, ?)").run(e.id, e.cardId, e.at, t.now);
  assert.equal(updated(t), 0);
  const r = await submitEvents(t.env, listening(50, t.now), "android", await getSettings(t.db));
  assert.equal(r.duplicate.length, 50);
  assert.equal(r.applied.length, 0);
  assert.equal(updated(t), 50);
});

test("an invalid event is returned in `rejected`, and the others are applied", async () => {
  dropCopies();
  const t = makeDb(3);
  const evs = listening(3, t.now);
  evs.splice(1, 0, { ...evs[0], id: "long", typed: "x".repeat(201) }, { id: "r2", cardId: "w1:listening", at: t.now, rating: 2 }, null, { id: "undo-bad", cardId: "w0:listening", kind: "undo", at: t.now });
  const r = await submitEvents(t.env, evs, "android", await getSettings(t.db));
  assert.deepEqual(r.applied, ["e0", "e1", "e2"]);
  assert.deepEqual(r.rejected.map((x) => x.id), ["long", "r2", null, "undo-bad"]);
  assert.ok(r.rejected.every((x) => typeof x.reason === "string" && x.reason));
  assert.equal(updated(t), 3);
});

test("listening sentence cycles and undo checks behave as before within one request", async () => {
  dropCopies();
  const t = makeDb(1);
  const at = t.now - 10_000;
  const r = await submitEvents(t.env, [
    { id: "a", cardId: "w0:listening", at, rating: 3, sentenceId: "s1" },
    { id: "b", cardId: "w0:listening", at: at + 1, rating: 3, sentenceId: "s2" },
    { id: "c", cardId: "w0:listening", at: at + 2, rating: 3, sentenceId: "s1" },
    { id: "u", cardId: "w0:listening", kind: "undo", at: at + 3, undoes: "c" },
    { id: "uu", cardId: "w0:listening", kind: "undo", at: at + 4, undoes: "u" },
    { id: "a", cardId: "w0:listening", at, rating: 3, sentenceId: "s1" },
  ], "android", await getSettings(t.db));
  assert.deepEqual(r.applied, ["a", "b", "c", "u"]);
  assert.deepEqual(r.duplicate, ["a"]);
  assert.deepEqual(r.rejected.map((x) => x.id), ["uu"]);
  assert.deepEqual(t.sq.prepare("SELECT sentence_id, cycle FROM sentence_seen ORDER BY rowid").all().map((x) => [x.sentence_id, x.cycle]), [["s1", 1], ["s2", 1], ["s1", 2]]);
});
