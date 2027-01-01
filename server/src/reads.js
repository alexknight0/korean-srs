// The big reads (sentences, the words/cards deck, the review and seen logs), each kept in the isolate and brought up to date
// from the change logs of migration 0009 (src/cache.js), so a request reads a row or two instead of thousands. Every value
// is what the SQL it replaced gave (same rows, same order). Callers must not change what they get back.

import { newestSeqs, rowsByKey, syncedCopy } from "./cache.js";
import { learnPriority } from "./queue.js";

const rowsOf = async (stmt) => (await stmt.all()).results;

/** SQLite's default text order (BINARY: UTF-8 bytes, which is code point order), not JS's UTF-16 order. */
export function cmpText(a, b) {
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    const x = a.codePointAt(i), y = b.codePointAt(j);
    if (x !== y) return x < y ? -1 : 1;
    i += x > 0xffff ? 2 : 1; j += y > 0xffff ? 2 : 1;
  }
  return a.length - b.length === 0 ? 0 : a.length < b.length ? -1 : 1;
}
/** SQLite's order of two values of one column (NULL first, numbers by value, text by cmpText). */
const cmpSql = (a, b) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : typeof a === "number" && typeof b === "number" ? (a < b ? -1 : 1) : cmpText(String(a), String(b)));

/** A Map key -> { r: rowid, v: row } from rows that carry `_r` (the rowid). */
function keyed(rows, keyOf, map = new Map()) {
  for (const { _r, ...v } of rows) map.set(keyOf(v), { r: _r, v });
  return map;
}
/** `map` with the rows of `keys` replaced by `fresh` (rows with `_r`) and the keys missing from it removed. */
function patched(map, keys, fresh, keyOf) {
  const out = new Map(map);
  for (const k of keys) out.delete(k);
  return keyed(fresh, keyOf, out);
}
const byRowid = (map) => [...map.values()].sort((a, b) => a.r - b.r).map((x) => x.v);
const dumpMap = (map) => [...map.values()].map((x) => [x.r, x.v]);
const restoreMap = (list, keyOf) => new Map(list.map(([r, v]) => [keyOf(v), { r, v }]));

// ---------- sentences ----------

const SENT_COLS = "rowid AS _r, id, lemma, lemmas, extras, sense, status, (audio_key IS NOT NULL) AS has_audio";
/** lemmas/extras parsed only for servable rows (active, with audio): bad rows are only counted. */
const sentRows = (rows) => rows.map((r) => (r.status === "active" && r.has_audio ? { ...r, lemmas: JSON.parse(r.lemmas), extras: JSON.parse(r.extras) } : { ...r, lemmas: null, extras: null }));
const sentKey = (v) => v.id;

const sentenceCopy = syncedCopy({
  name: "sentences", logs: ["log_sentences"],
  start: (db) => newestSeqs(db, ["log_sentences"]),
  full: async (db) => keyed(sentRows(await rowsOf(db.prepare(`SELECT ${SENT_COLS} FROM sentences`))), sentKey),
  apply: async (db, state, ch) => {
    const keys = ch.log_sentences.map((x) => x.key);
    return patched(state, keys, sentRows(await rowsByKey(db, `SELECT ${SENT_COLS} FROM sentences WHERE id IN (SELECT value FROM json_each(?1))`, keys)), sentKey);
  },
  derive: (state) => {
    const rows = byRowid(state);
    // lemma -> servable sentences {id, lemma, lemmas, extras, sense}, in table order
    const servable = new Map();
    for (const r of rows) {
      if (r.status !== "active" || !r.has_audio) continue;
      const s = { id: r.id, lemma: r.lemma, lemmas: r.lemmas, extras: r.extras, sense: r.sense };
      (servable.get(r.lemma) ?? servable.set(r.lemma, []).get(r.lemma)).push(s);
    }
    // the rows of `SELECT lemma, status, sense, has_audio, COUNT(*) AS n ... GROUP BY lemma, status, sense, has_audio`, in its order
    const groups = new Map();
    for (const r of rows) {
      const k = JSON.stringify([r.lemma, r.status, r.sense, r.has_audio]);
      const g = groups.get(k);
      if (g) g.n++; else groups.set(k, { lemma: r.lemma, status: r.status, sense: r.sense, has_audio: r.has_audio, n: 1 });
    }
    const counts = [...groups.values()].sort((a, b) => cmpSql(a.lemma, b.lemma) || cmpSql(a.status, b.status) || cmpSql(a.sense, b.sense) || cmpSql(a.has_audio, b.has_audio));
    return { servable, counts };
  },
  dump: dumpMap, restore: (d) => restoreMap(d, sentKey),
});

/** lemma -> the servable sentences ({id, lemma, lemmas, extras, sense}: active, with audio) of every word, for the given lemmas. */
export async function loadSentences(db, lemmas) {
  if (!lemmas.length) return new Map();
  const all = (await sentenceCopy(db)).servable;
  const out = new Map();
  for (const l of new Set(lemmas)) { const list = all.get(l); if (list) out.set(l, list); }
  return out;
}

/** Rows {lemma, status, sense, has_audio, n}: how many sentences each word has per status, sense and audio (every word). */
export async function loadSentenceCounts(db) {
  return (await sentenceCopy(db)).counts;
}

// ---------- words and cards ----------

const WORD_COLS = "rowid AS _r, lemma, english, origin, deck, state, reason, priority, vocab_priority, priority_source, created_at, base, sense, sense_gloss, sense_detail, senses, rivals";
const wordKey = (v) => v.lemma, cardKey = (v) => v.id;

const deckCopy = syncedCopy({
  name: "deck", logs: ["log_deck"],
  start: (db) => newestSeqs(db, ["log_deck"]),
  full: async (db) => {
    const [words, cards] = await Promise.all([
      rowsOf(db.prepare(`SELECT ${WORD_COLS} FROM words`)),
      rowsOf(db.prepare("SELECT rowid AS _r, * FROM cards")),
    ]);
    return { words: keyed(words, wordKey), cards: keyed(cards, cardKey) };
  },
  apply: async (db, state, ch) => {
    const w = ch.log_deck.filter((x) => x.tbl === "w").map((x) => x.key), c = ch.log_deck.filter((x) => x.tbl === "c").map((x) => x.key);
    const [fw, fc] = await Promise.all([
      w.length ? rowsByKey(db, `SELECT ${WORD_COLS} FROM words WHERE lemma IN (SELECT value FROM json_each(?1))`, w) : [],
      c.length ? rowsByKey(db, "SELECT rowid AS _r, * FROM cards WHERE id IN (SELECT value FROM json_each(?1))", c) : [],
    ]);
    return { words: w.length ? patched(state.words, w, fw, wordKey) : state.words, cards: c.length ? patched(state.cards, c, fc, cardKey) : state.cards };
  },
  derive: (state) => {
    const words = byRowid(state.words), cards = byRowid(state.cards);
    const wordBy = new Map(words.map((w) => [w.lemma, w]));
    const byPool = [...words].sort((a, b) => a.created_at - b.created_at || cmpText(a.lemma, b.lemma));
    const byQueue = [...words].sort((a, b) => b.priority - a.priority || learnPriority(b) - learnPriority(a) || a.created_at - b.created_at || cmpText(a.lemma, b.lemma));
    const rank = new Map(byQueue.map((w, i) => [w.lemma, i]));
    const joined = [];
    // (a card switched off counts like a suspended word's card)
    for (const c of cards) { const w = wordBy.get(c.lemma); if (w) joined.push({ ...c, wstate: c.suspended ? "suspended" : w.state }); }
    const queueRows = cards.filter((c) => wordBy.get(c.lemma) && wordBy.get(c.lemma).state !== "suspended")
      .map((c, i) => ({ c, i })).sort((a, b) => rank.get(a.c.lemma) - rank.get(b.c.lemma) || a.i - b.i)
      .map(({ c }) => { const w = wordBy.get(c.lemma); return { ...c, word_state: w.state, english: w.english, origin: w.origin, word_created: w.created_at, senses: w.senses, base: w.base, rivals: w.rivals, front: w.priority, learn_priority: w.vocab_priority }; });
    return { words, cards, queueRows, joined, poolOrder: new Map(byPool.map((w, i) => [w.lemma, i])) };
  },
  dump: (s) => ({ words: dumpMap(s.words), cards: dumpMap(s.cards) }),
  restore: (d) => ({ words: restoreMap(d.words, wordKey), cards: restoreMap(d.cards, cardKey) }),
});

/** The words and cards, as the routes need them:
 *  words: every word row, in table order; cards: every card row, in table order;
 *  queueRows: the cards of words that are not suspended, each with word_state, english, origin, word_created, in study order
 *    (move-to-front rank, learning priority, creation time, lemma; a word's cards in table order);
 *  joined: every card of a word with `wstate` (the word's state); poolOrder: lemma -> position by (creation time, lemma), as SQLite orders text. */
export const loadDeck = (db) => deckCopy(db);

// ---------- the review log and the seen log ----------

const REVIEW_COLS = "id, card_id, kind, rating, at, undoes, received_at, ms";
const SEEN_COLS = "lemma, sentence_id, cycle, at";
const split = (rows) => ({ rows: rows.map(({ _r, ...v }) => v), max: rows.length ? rows[rows.length - 1]._r : null });

const historyCopy = syncedCopy({
  name: "history", logs: ["log_history"], reloadOnLog: true,
  start: (db) => newestSeqs(db, ["log_history"]),
  full: async (db) => {
    const [rv, sn] = await Promise.all([
      rowsOf(db.prepare(`SELECT rowid AS _r, ${REVIEW_COLS} FROM reviews ORDER BY rowid`)),
      rowsOf(db.prepare(`SELECT rowid AS _r, ${SEEN_COLS} FROM sentence_seen ORDER BY rowid`)),
    ]);
    const r = split(rv), s = split(sn);
    return { reviews: r.rows, rmax: r.max ?? 0, seen: sn.map(({ _r, ...v }) => ({ ...v, _r })), smax: s.max ?? 0 };
  },
  apply: async (_db, state) => state, // (never called: any log row reloads)
  // reviews and sentence_seen only grow: read the rows after the newest rowid held
  tail: async (db, state) => {
    const [rv, sn] = await Promise.all([
      rowsOf(db.prepare(`SELECT rowid AS _r, ${REVIEW_COLS} FROM reviews WHERE rowid > ?1 ORDER BY rowid`).bind(state.rmax)),
      rowsOf(db.prepare(`SELECT rowid AS _r, ${SEEN_COLS} FROM sentence_seen WHERE rowid > ?1 ORDER BY rowid`).bind(state.smax)),
    ]);
    if (!rv.length && !sn.length) return { n: 0 };
    const r = split(rv);
    return {
      n: rv.length + sn.length, pos: {},
      state: { reviews: rv.length ? [...state.reviews, ...r.rows] : state.reviews, rmax: r.max ?? state.rmax,
        seen: sn.length ? [...state.seen, ...sn.map(({ _r, ...v }) => ({ ...v, _r }))] : state.seen, smax: sn.length ? sn[sn.length - 1]._r : state.smax },
    };
  },
  derive: (state) => historyView(state),
  dump: (s) => s, restore: (d) => d,
});

/** What the routes read from the logs. reviews: every row of `reviews` in rowid order (columns REVIEW_COLS);
 *  maxRowid: MAX(rowid) of reviews (0 when empty); seen: every row of sentence_seen with `_r` (its rowid), in rowid order.
 *  live(since): the review answers (kind 'review') at or after `since` that no undo names, in rowid order;
 *  prev(row): the newest earlier answer time of that card (an undone one counts), or null, as
 *    `(SELECT MAX(p.at) FROM reviews p WHERE p.card_id = r.card_id AND p.kind = 'review' AND p.at < r.at)`;
 *  seenOf(lemmas): lemma -> its seen rows ORDER BY at, rowid. */
function historyView(state) {
  const { reviews, seen } = state;
  let undone = null, ats = null, seenBy = null;
  const undoneIds = () => undone ?? (undone = new Set(reviews.filter((r) => r.kind === "undo").map((r) => r.undoes)));
  const atsOf = () => {
    if (ats) return ats;
    ats = new Map();
    for (const r of reviews) if (r.kind === "review") (ats.get(r.card_id) ?? ats.set(r.card_id, []).get(r.card_id)).push(r.at);
    for (const list of ats.values()) list.sort((a, b) => a - b);
    return ats;
  };
  return {
    reviews, seen, maxRowid: state.rmax,
    live(since) { const u = undoneIds(); return reviews.filter((r) => r.kind === "review" && r.at >= since && !u.has(r.id)); },
    prev(row) {
      const list = atsOf().get(row.card_id) ?? [];
      let lo = 0, hi = list.length; // first index with at >= row.at
      while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] < row.at) lo = mid + 1; else hi = mid; }
      return lo ? list[lo - 1] : null;
    },
    seenOf(lemmas) {
      if (!seenBy) {
        seenBy = new Map();
        for (const r of seen) (seenBy.get(r.lemma) ?? seenBy.set(r.lemma, []).get(r.lemma)).push(r);
        for (const list of seenBy.values()) list.sort((a, b) => a.at - b.at || a._r - b._r);
      }
      return new Map(lemmas.map((l) => [l, seenBy.get(l) ?? []]));
    },
  };
}

/** The review log and the seen log (see historyView). */
export const loadHistory = (db) => historyCopy(db);
