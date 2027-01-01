// Link to Alex's vocab API: a local copy of the effective known/learning/ignored status (vocab_cache),
// and the status writes (through status_outbox). Writes are real only when VOCAB_WRITE is 'on'.

import { baseOf, customSense, glossMatches, isVariantKey, senseIdOf } from "./words.js";
import { purgeLocal } from "./delete.js";
import { newestSeqs, rowsByKey, syncedCopy } from "./cache.js";

const CACHE_TTL_MS = 2 * 60 * 1000;
const CHUNK = 500;
const MAX_CONFIRMS = 10; // vocab API confirm calls per refresh (subrequest limit)
export const SOURCE = "korean-srs";

/** The ON CONFLICT part for a status write into vocab_cache: the priority follows the write when it carries one, stays while the
 *  word is still learning, and is gone for any other status. (`excluded` holds the new row.) */
const KEEP_PRIORITY = `priority = CASE WHEN excluded.status = 'learning' THEN COALESCE(excluded.priority, vocab_cache.priority) END,
  priority_source = CASE WHEN excluded.status = 'learning' THEN (CASE WHEN excluded.priority IS NOT NULL THEN excluded.priority_source ELSE vocab_cache.priority_source END) END`;

// Rows the API sends again unchanged (many share one timestamp, so every incremental read repeats them)
// are not rewritten: D1's free tier allows 100,000 row writes a day.
// A Worker cannot fetch another Worker on the same workers.dev account over the public URL (it answers
// 404), so production reaches vocab-api through a service binding (VOCAB_VIA=service). Tests and
// local runs use plain fetch against VOCAB_API (a fake).
export const vocabFetch = (env, url, init) => (env.VOCAB_VIA === "service" && env.VOCAB_SVC ? env.VOCAB_SVC.fetch(url, init) : fetch(url, init));

export const authHeaders = (env) => ({ Authorization: `Bearer ${env.VOCAB_API_TOKEN ?? ""}`, Accept: "application/json" });

export async function getMeta(db, key) {
  return (await db.prepare("SELECT value FROM meta WHERE key = ?1").bind(key).first())?.value ?? null;
}
export const setMeta = (db, key, value) => db.prepare(
  "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(key, String(value));

/** The vocab API's priority of a row: an integer 1..10 for a learning word, else null (an old API sends none). */
const priorityOf = (r) => (r.status === "learning" && Number.isInteger(r.priority) && r.priority >= 1 && r.priority <= 10 ? r.priority : null);
const sourceOf = (r) => (priorityOf(r) !== null && (r.priority_source === "auto" || r.priority_source === "user") ? r.priority_source : null);

function upsertRows(db, rows) {
  const out = [];
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK).map((r) => ({ lemma: r.lemma, status: r.status, via: r.via, priority: priorityOf(r), priority_source: sourceOf(r) }));
    out.push(db.prepare(`INSERT INTO vocab_cache (lemma, status, via, updated_at, priority, priority_source)
      SELECT json_extract(value, '$.lemma'), json_extract(value, '$.status'), json_extract(value, '$.via'), ?2,
        json_extract(value, '$.priority'), json_extract(value, '$.priority_source') FROM json_each(?1)
      WHERE 1 ON CONFLICT (lemma) DO UPDATE SET status = excluded.status, via = excluded.via, updated_at = excluded.updated_at,
        priority = excluded.priority, priority_source = excluded.priority_source
      WHERE vocab_cache.status IS NOT excluded.status OR vocab_cache.via IS NOT excluded.via
        OR vocab_cache.priority IS NOT excluded.priority OR vocab_cache.priority_source IS NOT excluded.priority_source`)
      .bind(JSON.stringify(chunk), Date.now()));
  }
  return out;
}

/** Copies vocab_cache's priority onto Malmun's word rows (words.vocab_priority, what the new-card queue sorts by) for `lemmas`
 *  (null = every word). Only rows that differ are written. A word with no cache row, or not learning, gets NULL. */
export function mirrorPriority(db, lemmas = null) {
  const pr = "(SELECT c.priority FROM vocab_cache c WHERE c.lemma = words.lemma)";
  const src = "(SELECT c.priority_source FROM vocab_cache c WHERE c.lemma = words.lemma)";
  const stmts = [];
  const lists = lemmas === null ? [null] : Array.from({ length: Math.ceil(lemmas.length / CHUNK) }, (_, i) => lemmas.slice(i * CHUNK, (i + 1) * CHUNK));
  for (const list of lists) {
    const st = db.prepare(`UPDATE words SET vocab_priority = ${pr}, priority_source = ${src}
      WHERE ${list === null ? "1" : "lemma IN (SELECT value FROM json_each(?1))"} AND (vocab_priority IS NOT ${pr} OR priority_source IS NOT ${src})`);
    stmts.push(list === null ? st : st.bind(JSON.stringify(list)));
  }
  return stmts;
}
function deleteRows(db, lemmas) {
  const out = [];
  for (let i = 0; i < lemmas.length; i += CHUNK) {
    out.push(db.prepare("DELETE FROM vocab_cache WHERE lemma IN (SELECT value FROM json_each(?1))")
      .bind(JSON.stringify(lemmas.slice(i, i + CHUNK))));
  }
  return out;
}

async function fetchRows(env, query) {
  const res = await vocabFetch(env, `${env.VOCAB_API}/effective?lang=ko&format=rows&probably_known=1${query}`, { headers: authHeaders(env) });
  if (!res.ok) throw new Error(`vocab API answered ${res.status}`);
  return await res.json();
}

/** The vocab API's variants (GET /variants?lang=ko, the full list) go to variant_cache and, as one row per key
 *  '<base>#<sense>' with via 'variant', to vocab_cache. Unchanged rows are not rewritten. A variant deleted in the
 *  API (korean-dict's Remove) is purged from Malmun (cards, sentences, reviews) once GET /variants?lemma=<base> confirms the
 *  sense is gone; nothing is written back. Old rows suspended as 'variant removed' (before purging existed) come back if the key
 *  returns. An old API (404) or any error leaves everything as it was. Never throws. */
async function refreshVariants(env) {
  const db = env.DB;
  try {
    const res = await vocabFetch(env, `${env.VOCAB_API}/variants?lang=ko`, { headers: authHeaders(env) });
    if (!res.ok) return { skipped: res.status };
    const list = (await res.json()).variants;
    if (!Array.isArray(list)) return { skipped: "bad answer" };
    const rows = list.map((v) => ({ key: `${v.lemma}#${v.sense}`, base: v.lemma, sense: v.sense, gloss: v.gloss, detail: v.detail ?? null,
      pos: v.pos ?? null, custom: v.custom ? 1 : 0, status: v.status, updated_at: v.updated_at ?? null,
      priority: v.priority, priority_source: v.priority_source }));
    const keys = rows.map((r) => r.key);
    const live = rows.filter((r) => r.status !== "unknown");
    const stmts = [];
    for (let i = 0; i < rows.length; i += CHUNK) {
      stmts.push(db.prepare(`INSERT INTO variant_cache (key, base, sense, gloss, detail, pos, custom, status, updated_at)
        SELECT json_extract(value, '$.key'), json_extract(value, '$.base'), json_extract(value, '$.sense'), json_extract(value, '$.gloss'),
          json_extract(value, '$.detail'), json_extract(value, '$.pos'), json_extract(value, '$.custom'), json_extract(value, '$.status'),
          json_extract(value, '$.updated_at') FROM json_each(?1) WHERE 1
        ON CONFLICT (key) DO UPDATE SET base = excluded.base, sense = excluded.sense, gloss = excluded.gloss, detail = excluded.detail,
          pos = excluded.pos, custom = excluded.custom, status = excluded.status, updated_at = excluded.updated_at
        WHERE variant_cache.gloss IS NOT excluded.gloss OR variant_cache.detail IS NOT excluded.detail OR variant_cache.pos IS NOT excluded.pos
          OR variant_cache.custom IS NOT excluded.custom OR variant_cache.status IS NOT excluded.status OR variant_cache.base IS NOT excluded.base`)
        .bind(JSON.stringify(rows.slice(i, i + CHUNK))));
    }
    const allKeys = JSON.stringify(keys);
    stmts.push(db.prepare("DELETE FROM variant_cache WHERE key NOT IN (SELECT value FROM json_each(?1))").bind(allKeys));
    // vocab_cache: a variant with status unknown is not cached (like an unknown word).
    stmts.push(db.prepare("DELETE FROM vocab_cache WHERE via = 'variant' AND lemma NOT IN (SELECT value FROM json_each(?1))")
      .bind(JSON.stringify(live.map((r) => r.key))));
    // (a variant keeps a priority of its own in the vocab API: the new-card queue sorts by it, like a word's)
    stmts.push(...upsertRows(db, live.map((r) => ({ lemma: r.key, status: r.status, via: "variant", priority: r.priority, priority_source: r.priority_source }))));
    stmts.push(...mirrorPriority(db, live.map((r) => r.key)));
    stmts.push(db.prepare(`UPDATE words SET reason = NULL, state = CASE WHEN EXISTS (SELECT 1 FROM cards c WHERE c.lemma = words.lemma AND c.first_review_at IS NOT NULL)
      THEN 'active' ELSE 'new' END WHERE reason = 'variant removed' AND lemma IN (SELECT value FROM json_each(?1))`).bind(allKeys));
    // Variant words Malmun has that the list no longer shows.
    const missing = (await db.prepare("SELECT lemma, base FROM words WHERE base IS NOT NULL AND lemma NOT IN (SELECT value FROM json_each(?1))").bind(allKeys).all()).results;
    await db.batch(stmts);
    const purged = await purgeConfirmedVariants(env, missing);
    return { variants: rows.length, ...(purged ? { purged } : {}) };
  } catch (err) {
    console.error("variant refresh failed", err);
    return { skipped: String(err?.message ?? err) };
  }
}

/** Of variant words missing from the API's list, purges those whose base word's own variant list (GET /variants?lemma=<base>)
 *  confirms the sense is gone. At most MAX_CONFIRMS bases per call (Worker subrequest limit); the rest wait for the next refresh.
 *  Any failure leaves the word as it is. Never throws. */
async function purgeConfirmedVariants(env, missing) {
  let purged = 0;
  const bases = [...new Set(missing.map((m) => m.base))].slice(0, MAX_CONFIRMS);
  for (const base of bases) {
    try {
      const res = await vocabFetch(env, `${env.VOCAB_API}/variants?lang=ko&lemma=${encodeURIComponent(base)}`, { headers: authHeaders(env) });
      if (!res.ok) continue;
      const list = (await res.json()).variants;
      if (!Array.isArray(list)) continue;
      const alive = new Set(list.map((v) => `${v.lemma}#${v.sense}`));
      for (const m of missing.filter((x) => x.base === base && !alive.has(x.lemma))) { await purgeLocal(env, m.lemma); purged++; }
    } catch (err) { console.error(`variant confirm failed for ${base}`, err); }
  }
  return purged;
}

/** Brings vocab_cache (and the variants) up to date. `force` ignores the 2 minute freshness. Never throws: on
 *  failure the old cache stays and the error is returned. */
export async function refreshCache(env, opts = {}) {
  const r = await refreshRows(env, opts);
  if (r.refreshed) r.variants = await refreshVariants(env);
  return r;
}

/** Of `lemmas`, the plain words (not variants) the cache still holds as learning and Malmun has a word row for. */
async function learningAmong(db, lemmas) {
  const out = [];
  for (let i = 0; i < lemmas.length; i += CHUNK) {
    const r = await db.prepare(`SELECT c.lemma FROM vocab_cache c JOIN words w ON w.lemma = c.lemma
      WHERE c.status = 'learning' AND c.via IS NOT 'variant' AND c.lemma IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(lemmas.slice(i, i + CHUNK))).all();
    out.push(...r.results.map((x) => x.lemma));
  }
  return out;
}

/** A word that was learning here and is not any more in the vocab API's rows may have been DELETED there (korean-dict's Remove).
 *  A status change, or a family word whose root changed, looks the same, so only a 404 from GET /words/<lemma> that carries
 *  `deleted_at` (the API's tombstone: it really was deleted) purges it from Malmun; any other answer, an old API without the field,
 *  or a failure leaves it. At most MAX_CONFIRMS per refresh. Never throws. */
async function mirrorDeletes(env, lemmas) {
  for (const lemma of lemmas.slice(0, MAX_CONFIRMS)) {
    try {
      const res = await vocabFetch(env, `${env.VOCAB_API}/words/${encodeURIComponent(lemma)}?lang=ko`, { headers: authHeaders(env) });
      if (res.status === 404 && Number.isInteger((await res.json().catch(() => ({}))).deleted_at)) await purgeLocal(env, lemma);
    } catch (err) { console.error(`delete confirm failed for ${lemma}`, err); }
  }
}

async function refreshRows(env, { force = false } = {}) {
  const db = env.DB;
  try {
    const fetchedAt = Number(await getMeta(db, "vocab_fetched_at") ?? 0);
    if (!force && Date.now() - fetchedAt < CACHE_TTL_MS) return { refreshed: false };
    let cursor = await getMeta(db, "vocab_cursor");
    const rules = await getMeta(db, "vocab_rules");
    let body;
    if (cursor === null) {
      body = await fetchRows(env, "");
      const rows = body.words.filter((w) => w.status !== "unknown" && w.via !== "none");
      await db.batch([db.prepare("DELETE FROM vocab_cache WHERE via IS NOT 'variant'"), ...upsertRows(db, rows),
        ...mirrorPriority(db), setMeta(db, "vocab_cursor", body.cursor), setMeta(db, "vocab_rules", body.rules),
        setMeta(db, "vocab_fetched_at", Date.now())]);
      return { refreshed: true, full: true, rows: rows.length };
    }
    // Incremental: follow `more`/`after` pages; a changed rules counter means everything is stale.
    let since = cursor, after = null, n = 0, last;
    for (let page = 0; page < 20; page++) {
      body = await fetchRows(env, `&since=${since}${after ? `&after=${encodeURIComponent(after)}` : ""}`);
      if (rules !== null && String(body.rules) !== rules) {
        await db.prepare("DELETE FROM meta WHERE key IN ('vocab_cursor','vocab_rules')").run();
        return await refreshRows(env, { force: true });
      }
      const gone = body.words.filter((w) => w.status === "unknown" || w.via === "none").map((w) => w.lemma);
      const keep = body.words.filter((w) => !(w.status === "unknown" || w.via === "none"));
      const wasLearning = await learningAmong(db, body.words.filter((w) => w.status !== "learning").map((w) => w.lemma));
      const stmts = [...deleteRows(db, gone), ...upsertRows(db, keep)];
      if (stmts.length) stmts.push(...mirrorPriority(db, body.words.map((w) => w.lemma)));
      if (stmts.length) await db.batch(stmts); // (an empty batch is an error: nothing changed since the last read)
      await mirrorDeletes(env, wasLearning);
      n += body.words.length;
      last = body;
      if (!body.more) break;
      since = body.cursor; after = body.after;
    }
    await db.batch([setMeta(db, "vocab_cursor", last.cursor), setMeta(db, "vocab_rules", last.rules), setMeta(db, "vocab_fetched_at", Date.now())]);
    return { refreshed: true, full: false, rows: n };
  } catch (err) {
    console.error("vocab refresh failed", err);
    return { refreshed: false, error: String(err?.message ?? err) };
  }
}

const VOCAB_SQL = "SELECT rowid AS _r, lemma, status, via, priority, priority_source FROM vocab_cache";
const keyedVocab = (rows, map = new Map()) => { for (const r of rows) map.set(r.lemma, { r: r._r, v: { status: r.status, via: r.via, priority: r.priority ?? null, priority_source: r.priority_source ?? null } }); return map; };
const vocabCopy = syncedCopy({
  name: "vocab", logs: ["log_vocab"],
  start: (db) => newestSeqs(db, ["log_vocab"]),
  full: async (db) => keyedVocab((await db.prepare(VOCAB_SQL).all()).results),
  apply: async (db, state, ch) => {
    const keys = ch.log_vocab.map((x) => x.key);
    const out = new Map(state);
    for (const k of keys) out.delete(k);
    return keyedVocab(await rowsByKey(db, `${VOCAB_SQL} WHERE lemma IN (SELECT value FROM json_each(?1))`, keys), out);
  },
  derive: (state) => new Map([...state].sort((a, b) => a[1].r - b[1].r).map(([l, x]) => [l, x.v])),
  dump: (state) => [...state].map(([l, x]) => [l, x.r, x.v.status, x.v.via, x.v.priority, x.v.priority_source]),
  restore: (d) => new Map(d.map(([l, r, status, via, priority = null, priority_source = null]) => [l, { r, v: { status, via, priority, priority_source } }])),
});

/** lemma -> {status, via, priority, priority_source} for every cached word, in table order. Kept in the isolate and brought up to date from log_vocab
 *  (src/cache.js): a request reads a row or two instead of the whole table. Do not change the Map. */
export const loadVocab = (db) => vocabCopy(db);

export function statusesOf(vocab) {
  return new Map([...vocab].map(([lemma, r]) => [lemma, r.status]));
}

export async function loadStatuses(db) {
  const vocab = await loadVocab(db);
  const have = statusMaps.get(vocab);
  if (have) return have;
  const out = statusesOf(vocab);
  statusMaps.set(vocab, out);
  return out;
}
const statusMaps = new WeakMap(); // (a vocab copy -> its lemma -> status Map, built once per copy)

/** What the reader sees for a word: ignored | known | probable (known only because reviews say so) |
 *  learning | unknown (no cache row). `row` is a vocab_cache row {status, via} or undefined. */
export function stateOf(row) {
  if (!row) return "unknown";
  if (row.status === "ignored") return "ignored";
  if (row.status === "known") return row.via === "reviews" ? "probable" : "known";
  if (row.status === "learning") return "learning";
  return "unknown";
}

/** known + ignored lemmas: what a served sentence may be made of. */
export function knownSetFrom(statuses) {
  const s = new Set();
  for (const [lemma, st] of statuses) if (st === "known" || st === "ignored") s.add(lemma);
  return s;
}

/** Queues a status write (one pending row per lemma). `force` = explicit user action that may replace ignored. */
export async function enqueueStatus(env, lemma, status, reason, { force = false } = {}) {
  const db = env.DB;
  const dry = env.VOCAB_WRITE === "on" ? 0 : 1;
  if (!force) {
    // Do not queue the same decision again while it is pending (or was only recorded as a dry run).
    const last = await db.prepare("SELECT status, sent_at, dry FROM status_outbox WHERE lemma = ?1 ORDER BY id DESC LIMIT 1").bind(lemma).first();
    if (last && last.status === status && (last.sent_at === null || last.dry === 1)) return false;
  }
  await db.batch([
    db.prepare("DELETE FROM status_outbox WHERE lemma = ?1 AND sent_at IS NULL").bind(lemma),
    db.prepare("INSERT INTO status_outbox (lemma, status, reason, force, created_at, dry) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(lemma, status, reason, force ? 1 : 0, Date.now(), dry),
  ]);
  return true;
}

/** enqueueStatus (not forced) for many { lemma, status } at once, in two D1 queries however many there are: one read of each
 *  lemma's newest outbox row, one batch. Returns the decisions that were queued. */
export async function enqueueStatuses(env, decisions, reason) {
  const db = env.DB;
  if (!decisions.length) return [];
  const dry = env.VOCAB_WRITE === "on" ? 0 : 1;
  const last = new Map();
  for (let i = 0; i < decisions.length; i += CHUNK) {
    const { results } = await db.prepare(`SELECT o.lemma, o.status, o.sent_at, o.dry FROM status_outbox o JOIN
      (SELECT MAX(id) AS id FROM status_outbox WHERE lemma IN (SELECT value FROM json_each(?1)) GROUP BY lemma) m ON m.id = o.id`)
      .bind(JSON.stringify(decisions.slice(i, i + CHUNK).map((d) => d.lemma))).all();
    for (const r of results) last.set(r.lemma, r);
  }
  const queued = [], stmts = [];
  for (const d of decisions) {
    const l = last.get(d.lemma);
    if (l && l.status === d.status && (l.sent_at === null || l.dry === 1)) continue;
    queued.push(d);
    stmts.push(db.prepare("DELETE FROM status_outbox WHERE lemma = ?1 AND sent_at IS NULL").bind(d.lemma),
      db.prepare("INSERT INTO status_outbox (lemma, status, reason, force, created_at, dry) VALUES (?1, ?2, ?3, 0, ?4, ?5)").bind(d.lemma, d.status, reason, Date.now(), dry));
  }
  if (stmts.length) await db.batch(stmts);
  return queued;
}

/** Where a status write for `lemma` goes: a word is PUT to /words/<lemma>, a variant key '<base>#<sense>' to
 *  /variants/<base>/<sense>, never to /words. */
const writeUrl = (env, lemma) => (isVariantKey(lemma)
  ? `${env.VOCAB_API}/variants/${encodeURIComponent(baseOf(lemma))}/${encodeURIComponent(senseIdOf(lemma))}?lang=ko`
  : `${env.VOCAB_API}/words/${encodeURIComponent(lemma)}?lang=ko`);
const viaOf = (lemma) => (isVariantKey(lemma) ? "variant" : "explicit");
const variantCacheStatus = (db, lemma, status) => (isVariantKey(lemma)
  ? [db.prepare("UPDATE variant_cache SET status = ?2, updated_at = ?3 WHERE key = ?1 AND status IS NOT ?2").bind(lemma, status, Date.now())] : []);

/** Sends pending outbox rows. Dry rows are only marked. A failed send stays pending for the next call. */
export async function flushOutbox(env) {
  const db = env.DB;
  const { results } = await db.prepare("SELECT * FROM status_outbox WHERE sent_at IS NULL ORDER BY id LIMIT 25").all();
  const sent = [];
  if (env.VOCAB_WRITE !== "on") {
    // dry run: only mark the rows (one batch, whatever their number)
    if (results.length) await db.batch(results.map((row) => db.prepare("UPDATE status_outbox SET dry = 1, sent_at = ?2 WHERE id = ?1").bind(row.id, Date.now())));
    return sent;
  }
  for (const row of results) {
    try {
      if (!row.force) {
        // Last look before writing: a word the API holds as ignored is never overwritten.
        const cur = await db.prepare("SELECT status FROM vocab_cache WHERE lemma = ?1").bind(row.lemma).first();
        if (cur?.status === "ignored") {
          await db.prepare("UPDATE status_outbox SET sent_at = ?2, error = 'skipped: ignored' WHERE id = ?1").bind(row.id, Date.now()).run();
          continue;
        }
      }
      const res = await vocabFetch(env, writeUrl(env, row.lemma), {
        method: "PUT",
        headers: { ...authHeaders(env), "Content-Type": "application/json" },
        body: JSON.stringify({ status: row.status, source: SOURCE }),
      });
      // A 400 never succeeds on a retry (e.g. a variant deleted in the API, whose PUT needs a gloss to recreate it), and
      // since the outbox goes in order it would block every later write: record it and move on.
      if (res.status === 400) {
        await db.prepare("UPDATE status_outbox SET sent_at = ?2, error = ?3 WHERE id = ?1")
          .bind(row.id, Date.now(), `refused: vocab API answered 400 ${(await res.text().catch(() => "")).slice(0, 200)}`).run();
        continue;
      }
      if (!res.ok) throw new Error(`vocab API answered ${res.status}`);
      await db.batch([
        db.prepare("UPDATE status_outbox SET sent_at = ?2, error = NULL WHERE id = ?1").bind(row.id, Date.now()),
        db.prepare(`INSERT INTO vocab_cache (lemma, status, via, updated_at) VALUES (?1, ?2, ?4, ?3) ON CONFLICT (lemma) DO UPDATE SET status = excluded.status, via = excluded.via, updated_at = excluded.updated_at, ${KEEP_PRIORITY}`)
          .bind(row.lemma, row.status, Date.now(), viaOf(row.lemma)),
        ...variantCacheStatus(db, row.lemma, row.status),
        ...mirrorPriority(db, [row.lemma]),
      ]);
      sent.push(row.lemma);
    } catch (err) {
      await db.prepare("UPDATE status_outbox SET error = ?2 WHERE id = ?1").bind(row.id, String(err?.message ?? err)).run();
      break; // keep order; try again on the next request or cron
    }
  }
  return sent;
}

export const WORD_STATUSES = ["known", "learning", "unknown"];

/** The user changes a word from the popup. The vocab API is written synchronously (unknown is a PUT status
 *  there, not a delete). Setting a word to learning always asks the API to push it back (a no-op unless it is
 *  probably known) so a probably-known word stops counting as known; the cache is re-read for that word so the Worker agrees with the API. Throws HttpError
 *  502 (nothing changed here) when the vocab API fails. With VOCAB_WRITE off nothing is sent or changed. */
export async function setWordState(env, lemma, status, HttpError, at = null, priority = null) {
  const db = env.DB;
  const cached = await db.prepare("SELECT status, via FROM vocab_cache WHERE lemma = ?1").bind(lemma).first() ?? undefined;
  if (env.VOCAB_WRITE !== "on") return { lemma, status, applied: false, dry: true, state: stateOf(cached), delay: null, priority: null, priority_source: null };
  const path = encodeURIComponent(lemma);
  const variant = isVariantKey(lemma);
  const fail = (what, err) => { console.error(`${what} failed for ${lemma}`, err); return new HttpError(502, `vocab API: ${what} failed`); };
  let res;
  try {
    res = await vocabFetch(env, writeUrl(env, lemma), {
      method: "PUT", headers: { ...authHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify({ status, source: SOURCE, ...(at === null ? {} : { at }), ...(priority === null || status !== "learning" ? {} : { priority }) }),
    });
  } catch (err) { throw fail("write", err); }
  if (!res.ok) throw fail(`write (${res.status})`, null);
  // The priority the API stored (an API with priorities answers it; one without sends none): the one the user chose, else its default.
  const answer = await res.json().catch(() => null);
  let pri = priority !== null && status === "learning" ? { priority, source: "user" } : null;
  if (status === "learning" && !pri && Number.isInteger(answer?.priority) && answer.priority >= 1 && answer.priority <= 10) {
    pri = { priority: answer.priority, source: answer.priority_source === "user" ? "user" : "auto" };
  }

  let delay = null;
  let row = status === "unknown" ? undefined : { status, via: viaOf(lemma) };
  if (status === "learning" && !variant) { // (a variant is never probably-known: no push-back)
    // Always ask for the push-back: the vocab API does nothing (delayed: false) unless the word is probably known
    // RIGHT NOW, so this does not depend on the Worker's cached copy of the statuses, which can be a few minutes old.
    try {
      const d = await vocabFetch(env, `${env.VOCAB_API}/words/${path}/delay?lang=ko`, { method: "POST", headers: authHeaders(env) });
      if (!d.ok) throw new Error(`answered ${d.status}`);
      const body = await d.json();
      if (body.delayed) {
        delay = { required_days: body.required_days, previous: body.previous, delayed: true };
        // The word may still look probably-known to the API: ask what it is now.
        const e = await vocabFetch(env, `${env.VOCAB_API}/words/${path}?lang=ko&effective=1&probably_known=1`, { headers: authHeaders(env) });
        if (e.ok) {
          const eb = await e.json();
          row = eb.status === "unknown" || eb.via === "none" ? undefined : { status: eb.status, via: eb.via };
        }
      }
    } catch (err) { console.error(`delay for ${lemma} failed`, err); }
  }
  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM status_outbox WHERE lemma = ?1 AND sent_at IS NULL").bind(lemma),
    row
      ? db.prepare(`INSERT INTO vocab_cache (lemma, status, via, updated_at, priority, priority_source) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
          ON CONFLICT (lemma) DO UPDATE SET status = excluded.status, via = excluded.via, updated_at = excluded.updated_at, ${KEEP_PRIORITY}`)
        .bind(lemma, row.status, row.via, now, pri?.priority ?? null, pri?.source ?? null)
      : db.prepare("DELETE FROM vocab_cache WHERE lemma = ?1").bind(lemma),
    ...variantCacheStatus(db, lemma, status),
    ...mirrorPriority(db, [lemma]),
  ]);
  const held = row?.status === "learning" ? await db.prepare("SELECT priority, priority_source FROM vocab_cache WHERE lemma = ?1").bind(lemma).first() : null;
  return { lemma, status, applied: true, state: stateOf(row), delay, priority: held?.priority ?? null, priority_source: held?.priority_source ?? null };
}

const PRIORITY_ERRORS = { 400: "priority must be a whole number from 1 to 10" };

/** The user sets (priority 1..10) or resets (priority null: back to the automatic default) a learning word's priority.
 *  The vocab API stays the source of truth: PUT / DELETE <API>/words/<lemma>/priority, then the cache row follows its answer
 *  {lemma, priority, priority_source}. 502 when the API fails or lacks the routes (nothing changed here); a variant key has no
 *  priority of its own. With VOCAB_WRITE off nothing is sent (dry). */
export async function setWordPriority(env, lemma, priority, HttpError, at = null) {
  const db = env.DB;
  const variant = isVariantKey(lemma);
  // A meaning (variant) keeps a priority of its own: PUT /variants/<base>/<sense> {priority}. It has no automatic reset route.
  if (variant && priority === null) throw new HttpError(400, "a meaning has no automatic reset");
  const cached = await db.prepare("SELECT priority, priority_source FROM vocab_cache WHERE lemma = ?1").bind(lemma).first();
  if (env.VOCAB_WRITE !== "on") return { lemma, priority: cached?.priority ?? null, priority_source: cached?.priority_source ?? null, applied: false, dry: true };
  const fail = (what) => new HttpError(502, `vocab API: ${what} failed`);
  let res;
  try {
    res = variant
      ? await vocabFetch(env, writeUrl(env, lemma), { method: "PUT", headers: { ...authHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify({ priority, source: SOURCE, ...(at === null ? {} : { at }) }) })
      : await vocabFetch(env, `${env.VOCAB_API}/words/${encodeURIComponent(lemma)}/priority?lang=ko`, priority === null
      ? { method: "DELETE", headers: { ...authHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify({ source: SOURCE, ...(at === null ? {} : { at }) }) }
      : { method: "PUT", headers: { ...authHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify({ priority, source: SOURCE, ...(at === null ? {} : { at }) }) });
  } catch (err) { console.error(`priority write failed for ${lemma}`, err); throw fail("write"); }
  if (res.status === 400) throw new HttpError(400, PRIORITY_ERRORS[400]);
  if (!res.ok) { console.error(`priority write for ${lemma}: vocab API answered ${res.status}`); throw fail(`write (${res.status})`); }
  const a0 = await res.json().catch(() => null);
  const a = variant ? a0?.variant : a0; // (a variant's answer is {applied, variant: {..., priority}})
  const stored = Number.isInteger(a?.priority) ? a.priority : priority; // (a reset needs the API's recomputed default)
  if (!Number.isInteger(stored)) throw fail("write (no priority in the answer)");
  const source = priority === null ? (a?.priority_source === "user" ? "user" : "auto") : "user";
  await db.batch([
    db.prepare("UPDATE vocab_cache SET priority = ?2, priority_source = ?3, updated_at = ?4 WHERE lemma = ?1 AND status = 'learning'").bind(lemma, stored, source, Date.now()),
    ...mirrorPriority(db, [lemma]),
  ]);
  return { lemma, priority: stored, priority_source: source, applied: true };
}

/** GET /priority-default?lemma= and POST /priority-defaults {lemmas}: the vocab API's default priorities, passed through so the
 *  clients can show the default before a word is set. `body` null = the GET form. 404 (an API without the routes) is passed on. */
export async function priorityDefaults(env, HttpError, { lemma = null, lemmas = null }) {
  let res;
  try {
    res = lemmas === null
      ? await vocabFetch(env, `${env.VOCAB_API}/priority-default?lang=ko&lemma=${encodeURIComponent(lemma)}`, { headers: authHeaders(env) })
      : await vocabFetch(env, `${env.VOCAB_API}/priority-defaults?lang=ko`, { method: "POST", headers: { ...authHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify({ lemmas }) });
  } catch (err) { console.error("priority default failed", err); throw new HttpError(502, "vocab API: priority default failed"); }
  if (res.status === 404 || res.status === 400) throw new HttpError(res.status, res.status === 404 ? "the vocab API has no priorities" : "bad lemmas");
  if (!res.ok) throw new HttpError(502, `vocab API: priority default failed (${res.status})`);
  return await res.json();
}

/** "I want to learn this meaning": makes (or brings back) the variant `<base>#<sense>` in the vocab API, the way korean-dict's
 *  addVariant does: PUT /variants/<base>/<sense>?lang=ko {status learning, gloss, custom 1, source, detail?, pos?, priority?, at}.
 *  The sense id is korean-dict's id of a meaning of your own (`customSense`), made here only; a meaning whose gloss matches a
 *  variant the base already has (also one made in korean-dict as kr<id>.<n>) reuses that variant and only sets it to learning.
 *  `body` is already checked by the route. The vocab API is written synchronously (like the popup's state change): a failure is a
 *  502 and nothing changes here; with VOCAB_WRITE off nothing is sent or changed (dry). Then the caches follow the answer and
 *  Malmun picks the variant up like any other (cards and sentences come from the normal sync). */
export async function learnVariant(env, base, body, HttpError, at = null) {
  const db = env.DB;
  const gloss = body.gloss;
  const existing = (await db.prepare("SELECT key, sense, gloss, status, custom FROM variant_cache WHERE base = ?1").bind(base).all()).results;
  const hits = existing.filter((v) => glossMatches(gloss, v.gloss));
  const found = hits.find((v) => v.status === "learning") ?? hits[0];
  const sense = found?.sense ?? customSense(gloss);
  const key = `${base}#${sense}`;
  if (env.VOCAB_WRITE !== "on") return { lemma: key, sense, status: "learning", applied: false, dry: true, priority: null, priority_source: null, variant: null };
  const fail = (what) => new HttpError(502, `vocab API: ${what} failed`);
  const put = { status: "learning", source: SOURCE, ...(at === null ? {} : { at }), ...(body.priority ? { priority: body.priority } : {}),
    ...(found ? {} : { gloss, custom: 1, ...(body.detail ? { detail: body.detail } : {}), ...(body.pos ? { pos: body.pos } : {}) }) };
  let res;
  try {
    res = await vocabFetch(env, writeUrl(env, key), { method: "PUT", headers: { ...authHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify(put) });
  } catch (err) { console.error(`learn meaning failed for ${key}`, err); throw fail("write"); }
  if (res.status === 400) throw new HttpError(400, `vocab API refused the meaning (${(await res.text().catch(() => "")).slice(0, 120)})`);
  if (!res.ok) { console.error(`learn meaning for ${key}: vocab API answered ${res.status}`); throw fail(`write (${res.status})`); }
  const a = (await res.json().catch(() => null))?.variant ?? {};
  const pri = Number.isInteger(a.priority) && a.priority >= 1 && a.priority <= 10 ? a.priority : body.priority ?? null;
  const source = pri === null ? null : a.priority_source === "user" || body.priority ? "user" : "auto";
  const now = Date.now();
  const row = { gloss: a.gloss ?? found?.gloss ?? gloss, detail: a.detail ?? body.detail ?? null, pos: a.pos ?? body.pos ?? null, custom: found ? found.custom : 1 };
  await db.batch([
    db.prepare("DELETE FROM status_outbox WHERE lemma = ?1 AND sent_at IS NULL").bind(key),
    db.prepare(`INSERT INTO variant_cache (key, base, sense, gloss, detail, pos, custom, status, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'learning', ?8)
      ON CONFLICT (key) DO UPDATE SET status = 'learning', updated_at = excluded.updated_at`).bind(key, base, sense, row.gloss, row.detail, row.pos, row.custom, now),
    db.prepare(`INSERT INTO vocab_cache (lemma, status, via, updated_at, priority, priority_source) VALUES (?1, 'learning', 'variant', ?2, ?3, ?4)
      ON CONFLICT (lemma) DO UPDATE SET status = 'learning', via = 'variant', updated_at = excluded.updated_at, ${KEEP_PRIORITY}`).bind(key, now, pri, source),
    ...mirrorPriority(db, [key]),
  ]);
  const held = await db.prepare("SELECT priority, priority_source FROM vocab_cache WHERE lemma = ?1").bind(key).first();
  return { lemma: key, sense, status: "learning", applied: true, priority: held?.priority ?? null, priority_source: held?.priority_source ?? null,
    variant: { key, sense, gloss: row.gloss, status: "learning", priority: held?.priority ?? null, priority_source: held?.priority_source ?? null, custom: row.custom === 1 } };
}
