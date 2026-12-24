// Deleting a word (and, for a base word, its variants): what the confirm step shows, the vocab API call,
// and the local purge. The review log is the source of truth, so the word's events go too and every stat
// replays without it. Hard delete everywhere in D1 and R2; D1 Time Travel (30 days) is the only safety net.
// A small tombstone (deleted_words, migration 0007) stays 30 days so a sync run that read the vocab API
// before the delete cannot add the word back (see upsertWords, addSentences, putWords and /state).

import { HttpError } from "./http.js";
import { SOURCE, authHeaders, vocabFetch } from "./vocab.js";
import { baseOf, isVariantKey, senseIdOf } from "./words.js";

export const TOMBSTONE_KEEP_MS = 30 * 86_400_000;
const R2_CHUNK = 1000;

const rows = async (stmt) => (await stmt.all()).results;

/** Every key a delete of `lemma` removes: the word itself and, for a base word, each variant of it known to
 *  Malmun (words rows with base = lemma, variant_cache, vocab_cache). A variant key removes only itself. */
export async function targetsOf(db, lemma) {
  const keys = new Set([lemma]);
  if (isVariantKey(lemma)) return [...keys];
  for (const r of await rows(db.prepare("SELECT lemma AS k FROM words WHERE base = ?1 UNION SELECT key AS k FROM variant_cache WHERE base = ?1").bind(lemma))) keys.add(r.k);
  // (a vocab_cache row of a variant whose base row was never made: its key starts with '<lemma>#')
  for (const r of await rows(db.prepare("SELECT lemma AS k FROM vocab_cache WHERE via = 'variant' AND substr(lemma, 1, length(?1) + 1) = ?1 || '#'").bind(lemma))) keys.add(r.k);
  return [...keys];
}

/** Does Malmun hold anything for this key (a word, a cached vocab row or a cached variant)? */
async function known(db, lemma) {
  const r = await db.prepare(`SELECT (SELECT COUNT(*) FROM words WHERE lemma = ?1) + (SELECT COUNT(*) FROM vocab_cache WHERE lemma = ?1)
    + (SELECT COUNT(*) FROM variant_cache WHERE key = ?1) AS n`).bind(lemma).first();
  return r.n > 0;
}

/** GET /words/:lemma/delete-info: what a delete would remove, for the confirm step. 404 when Malmun has nothing under that name. */
export async function deleteInfo(env, lemma) {
  const db = env.DB;
  if (!(await known(db, lemma))) throw new HttpError(404, "no such word");
  const targets = await targetsOf(db, lemma);
  const list = JSON.stringify(targets);
  const [counts, variants, word, cached] = await Promise.all([
    db.prepare(`SELECT
      (SELECT COUNT(*) FROM cards WHERE lemma IN (SELECT value FROM json_each(?1))) AS cards,
      (SELECT COUNT(*) FROM reviews WHERE kind = 'review' AND card_id IN (SELECT value || ':spelling' FROM json_each(?1) UNION SELECT value || ':listening' FROM json_each(?1))) AS reviews,
      (SELECT COUNT(*) FROM sentences WHERE lemma IN (SELECT value FROM json_each(?1))) AS sentences,
      (SELECT COUNT(*) FROM sentences WHERE audio_key IS NOT NULL AND lemma IN (SELECT value FROM json_each(?1))) AS audio`).bind(list).first(),
    isVariantKey(lemma) ? [] : rows(db.prepare(`SELECT k AS key, g AS gloss FROM (
        SELECT lemma AS k, sense_gloss AS g FROM words WHERE base = ?1
        UNION SELECT key AS k, gloss AS g FROM variant_cache WHERE base = ?1) ORDER BY k`).bind(lemma)),
    db.prepare("SELECT lemma, english, base, sense_gloss FROM words WHERE lemma = ?1").bind(lemma).first(),
    db.prepare("SELECT status FROM vocab_cache WHERE lemma = ?1 UNION ALL SELECT status FROM variant_cache WHERE key = ?1").bind(lemma).first(),
  ]);
  return {
    lemma, english: word?.english ?? null, base: word?.base ?? (isVariantKey(lemma) ? baseOf(lemma) : null), sense_gloss: word?.sense_gloss ?? null,
    in_malmun: !!word, in_vocab: !!cached,
    cards: counts.cards, reviews: counts.reviews, sentences: counts.sentences, audio: counts.audio,
    variants: variants.map((v) => ({ key: v.key, gloss: v.gloss })),
  };
}

/** Removes everything Malmun holds for `lemma` and its variants: words, cards, review events, sentences (and their audio in R2), seen
 *  records, generation progress, pending status writes, cached vocab rows and the cached stats. Leaves a tombstone. Local only: never
 *  calls the vocab API. Returns the same counts as deleteInfo. Throws on a D1 failure; an R2 failure is logged (orphans are harmless). */
export async function purgeLocal(env, lemma, now = Date.now()) {
  const db = env.DB;
  const targets = await targetsOf(db, lemma);
  const list = JSON.stringify(targets);
  const audio = (await rows(db.prepare("SELECT audio_key FROM sentences WHERE audio_key IS NOT NULL AND lemma IN (SELECT value FROM json_each(?1))").bind(list))).map((r) => r.audio_key);
  const inList = "IN (SELECT value FROM json_each(?1))";
  // (counted first: `meta.changes` of a delete also counts the rows the change-log triggers of migration 0009 write)
  const had = await db.prepare(`SELECT (SELECT COUNT(*) FROM cards WHERE lemma ${inList}) AS cards, (SELECT COUNT(*) FROM sentences WHERE lemma ${inList}) AS sentences,
    (SELECT COUNT(*) FROM words WHERE lemma ${inList}) AS words,
    (SELECT COUNT(*) FROM reviews WHERE card_id IN (SELECT value || ':spelling' FROM json_each(?1) UNION SELECT value || ':listening' FROM json_each(?1))) AS reviews`).bind(list).first();
  await db.batch([
    db.prepare(`DELETE FROM reviews WHERE card_id IN (SELECT value || ':spelling' FROM json_each(?1) UNION SELECT value || ':listening' FROM json_each(?1))`).bind(list),
    db.prepare(`DELETE FROM cards WHERE lemma ${inList}`).bind(list),
    db.prepare(`DELETE FROM sentence_seen WHERE lemma ${inList}`).bind(list),
    db.prepare(`DELETE FROM sentences WHERE lemma ${inList}`).bind(list),
    db.prepare(`DELETE FROM sync_words WHERE lemma ${inList}`).bind(list),
    db.prepare(`DELETE FROM word_evidence WHERE lemma ${inList}`).bind(list),
    db.prepare(`DELETE FROM evidence WHERE lemma ${inList}`).bind(list),
    db.prepare(`DELETE FROM status_outbox WHERE lemma ${inList}`).bind(list),
    db.prepare(`DELETE FROM words WHERE lemma ${inList}`).bind(list),
    db.prepare(`DELETE FROM vocab_cache WHERE lemma ${inList}`).bind(list),
    db.prepare(`DELETE FROM variant_cache WHERE key ${inList}`).bind(list),
    // the cached stats are keyed on the newest review rowid, which does not change when older rows go
    db.prepare("DELETE FROM meta WHERE key = 'stats_agg'"),
    db.prepare("INSERT OR REPLACE INTO deleted_words (lemma, deleted_at) SELECT value, ?2 FROM json_each(?1)").bind(list, now),
  ]);
  for (let i = 0; i < audio.length; i += R2_CHUNK) {
    try { await env.AUDIO.delete(audio.slice(i, i + R2_CHUNK)); } catch (err) { console.error("audio delete failed", err); }
  }
  return { targets, reviews: had.reviews, cards: had.cards, sentences: had.sentences, audio: audio.length, words: had.words };
}

/** The vocab API call of a delete: DELETE /words/<lemma> (which also deletes the word's variants there) or, for a variant key,
 *  DELETE /variants/<base>/<sense>. 404 = already gone. Anything else is a 502 and nothing changes here. */
async function deleteInVocab(env, lemma, now) {
  const variant = isVariantKey(lemma);
  const url = variant
    ? `${env.VOCAB_API}/variants/${encodeURIComponent(baseOf(lemma))}/${encodeURIComponent(senseIdOf(lemma))}?lang=ko`
    : `${env.VOCAB_API}/words/${encodeURIComponent(lemma)}?lang=ko`;
  let res;
  try {
    res = await vocabFetch(env, url, {
      method: "DELETE",
      headers: { ...authHeaders(env), ...(variant ? {} : { "Content-Type": "application/json" }) },
      ...(variant ? {} : { body: JSON.stringify({ source: SOURCE, at: now }) }),
    });
  } catch (err) {
    console.error(`vocab delete failed for ${lemma}`, err);
    throw new HttpError(502, "vocab API: delete failed");
  }
  if (!res.ok && res.status !== 404) {
    console.error(`vocab delete failed for ${lemma}: ${res.status}`);
    throw new HttpError(502, "vocab API: delete failed");
  }
}

/** DELETE /words/:lemma. The vocab API goes first (a local-only delete would leave a `learning` row that sync-learning adds again),
 *  so a vocab failure is a 502 with nothing changed. With VOCAB_WRITE off nothing is sent or changed (`dry`). */
export async function deleteWord(env, lemma) {
  const db = env.DB;
  if (!(await known(db, lemma))) throw new HttpError(404, "no such word");
  if (env.VOCAB_WRITE !== "on") return { lemma, deleted: false, dry: true };
  const now = Date.now();
  await deleteInVocab(env, lemma, now);
  const gone = await purgeLocal(env, lemma, now);
  return { lemma, deleted: true, removed: { words: gone.targets.length, cards: gone.cards, reviews: gone.reviews, sentences: gone.sentences, audio: gone.audio } };
}

/** The tombstones among `lemmas`: Map lemma -> deleted_at. */
export async function tombstones(db, lemmas) {
  if (!lemmas.length) return new Map();
  const r = await rows(db.prepare("SELECT lemma, deleted_at FROM deleted_words WHERE lemma IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(lemmas)));
  return new Map(r.map((x) => [x.lemma, x.deleted_at]));
}

/** Of `lemmas`, those that have a tombstone and no `words` row (their sentences and progress must not come back). */
export async function tombstonedWithoutWord(db, lemmas) {
  const unique = [...new Set(lemmas)];
  if (!unique.length) return new Set();
  const r = await rows(db.prepare(`SELECT lemma FROM deleted_words WHERE lemma IN (SELECT value FROM json_each(?1))
    AND lemma NOT IN (SELECT lemma FROM words)`).bind(JSON.stringify(unique)));
  return new Set(r.map((x) => x.lemma));
}
