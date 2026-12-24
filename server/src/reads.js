// The big reads (sentences, the words/cards deck, per-word sentence counts), each kept in the isolate and checked against a
// version row (src/cache.js, migration 0008) so a request costs a 1-row read instead of thousands of rows. Callers must not
// change what they get back.

import { cached } from "./cache.js";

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

/** lemma -> the servable sentences ({id, lemma, lemmas, extras, sense}: active, with audio) of every word, for the given lemmas. */
export async function loadSentences(db, lemmas) {
  if (!lemmas.length) return new Map();
  const all = await cached(db, "sentences", "ver_sentences", async () => {
    const rows = await rowsOf(db.prepare("SELECT id, lemma, lemmas, extras, sense FROM sentences WHERE status = 'active' AND audio_key IS NOT NULL"));
    const out = new Map();
    for (const r of rows) {
      const s = { id: r.id, lemma: r.lemma, lemmas: JSON.parse(r.lemmas), extras: JSON.parse(r.extras), sense: r.sense };
      (out.get(r.lemma) ?? out.set(r.lemma, []).get(r.lemma)).push(s);
    }
    return out;
  });
  const out = new Map();
  for (const l of new Set(lemmas)) { const list = all.get(l); if (list) out.set(l, list); }
  return out;
}

/** Rows {lemma, status, sense, has_audio, n}: how many sentences each word has per status, sense and audio (every word). */
export async function loadSentenceCounts(db) {
  return await cached(db, "sentence_counts", "ver_sentences", () => rowsOf(db.prepare(
    `SELECT lemma, status, sense, (audio_key IS NOT NULL) AS has_audio, COUNT(*) AS n FROM sentences GROUP BY lemma, status, sense, has_audio`)));
}

/** The words and cards, as the routes need them:
 *  words: every word row, in table order; cards: every card row, in table order;
 *  queueRows: the cards of words that are not suspended, each with word_state, english, origin, word_created, in study order
 *    (priority, creation time, lemma; a word's cards in table order);
 *  joined: every card of a word with `wstate` (the word's state); poolOrder: lemma -> position by (creation time, lemma), as SQLite orders text. */
export async function loadDeck(db) {
  return await cached(db, "deck", "ver_deck", async () => {
    const [words, cards] = await Promise.all([
      rowsOf(db.prepare("SELECT lemma, english, origin, deck, state, reason, priority, created_at, base, sense, sense_gloss, sense_detail, senses FROM words")),
      rowsOf(db.prepare("SELECT * FROM cards")),
    ]);
    const wordBy = new Map(words.map((w) => [w.lemma, w]));
    const byPool = [...words].sort((a, b) => a.created_at - b.created_at || cmpText(a.lemma, b.lemma));
    const byQueue = [...words].sort((a, b) => b.priority - a.priority || a.created_at - b.created_at || cmpText(a.lemma, b.lemma));
    const rank = new Map(byQueue.map((w, i) => [w.lemma, i]));
    const joined = [];
    for (const c of cards) { const w = wordBy.get(c.lemma); if (w) joined.push({ ...c, wstate: w.state }); }
    const queueRows = cards.filter((c) => wordBy.get(c.lemma) && wordBy.get(c.lemma).state !== "suspended")
      .map((c, i) => ({ c, i })).sort((a, b) => rank.get(a.c.lemma) - rank.get(b.c.lemma) || a.i - b.i)
      .map(({ c }) => { const w = wordBy.get(c.lemma); return { ...c, word_state: w.state, english: w.english, origin: w.origin, word_created: w.created_at }; });
    return { words, cards, queueRows, joined, poolOrder: new Map(byPool.map((w, i) => [w.lemma, i])) };
  });
}
