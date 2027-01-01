// Database logic: submitting review events, serving the study batch, stats, word actions.

import { HttpError } from "./http.js";
import { replay, preview } from "./fsrs.js";
import { confusable, hashString, seededRng } from "./hints.js";
import { spellingPrompt } from "./spellprompt.js";
import { decide } from "./known.js";
import { shortGloss } from "./chat.js";
import { applyFixes, chunkAt, chunksOf, validateFix } from "./split.js";
import { pick, validateForServe } from "./sentences.js";
import { buildQueue, dayKey, dayStart, learnPriority, nextDayStart } from "./queue.js";
import { MIN_SHARE, baseOf, groupWords, isVariantKey, senseShares } from "./words.js";
export { baseOf };
import { loadGen, runSummary } from "./syncruns.js";
import { STATS_AGG_VERSION, buildAgg, cardSections, dailyOut, todayOut, trueRetention } from "./statsagg.js";
import { tombstones } from "./delete.js";
import { loadDeck, loadHistory, loadSentenceCounts, loadSentences } from "./reads.js";
import { enqueueStatus, enqueueStatuses, flushOutbox, getMeta, setMeta, knownSetFrom, loadStatuses, loadVocab, mirrorPriority, refreshCache, stateOf, statusesOf } from "./vocab.js";

const MAX_FUTURE_MS = 5 * 60 * 1000;
const MAX_EVENTS = 200;
const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/; // no '~'
const MAX_MS = 300_000; // answer time is clamped to 5 minutes

export const cardId = (lemma, kind) => `${lemma}:${kind}`;
const parseCardId = (id) => { const i = id.lastIndexOf(":"); return { lemma: id.slice(0, i), kind: id.slice(i + 1) }; };
const rowsOf = async (stmt) => (await stmt.all()).results;
const q = (db, sql, ...args) => db.prepare(sql).bind(...args);

// ---------- events ----------

export function cleanEvent(raw, now) {
  if (!raw || typeof raw !== "object") throw new HttpError(400, "each event must be an object");
  const kind = raw.kind ?? "review";
  if (kind !== "review" && kind !== "undo") throw new HttpError(400, "kind must be review or undo");
  if (typeof raw.id !== "string" || !ID_RE.test(raw.id)) throw new HttpError(400, "bad event id");
  if (typeof raw.cardId !== "string" || !raw.cardId || raw.cardId.length > 120) throw new HttpError(400, "bad cardId");
  if (!Number.isInteger(raw.at) || raw.at <= 0) throw new HttpError(400, "at must be a time in ms");
  const out = { id: raw.id, cardId: raw.cardId, kind, at: Math.min(raw.at, now + MAX_FUTURE_MS), rating: null, undoes: null, sentenceId: null, typed: null, ms: null };
  // Answer time is optional and never a reason to refuse an event: anything that is not a non-negative integer is ignored.
  if (kind === "review" && Number.isInteger(raw.ms) && raw.ms >= 0) out.ms = Math.min(raw.ms, MAX_MS);
  if (kind === "review") {
    if (raw.rating !== 1 && raw.rating !== 3) throw new HttpError(400, "rating must be 1 (again) or 3 (good)");
    out.rating = raw.rating;
  } else {
    if (typeof raw.undoes !== "string" || !ID_RE.test(raw.undoes)) throw new HttpError(400, "an undo needs the id it undoes");
    out.undoes = raw.undoes;
  }
  if (raw.sentenceId != null) {
    if (typeof raw.sentenceId !== "string" || raw.sentenceId.length > 80) throw new HttpError(400, "bad sentenceId");
    out.sentenceId = raw.sentenceId;
  }
  if (raw.typed != null) {
    if (typeof raw.typed !== "string" || raw.typed.length > 200) throw new HttpError(400, "bad typed");
    out.typed = raw.typed;
  }
  return out;
}

const IN_CHUNK = 200; // ids per json_each lookup: a bulk read costs one D1 query per chunk, not one per id

/** Runs `sql` (one `json_each(?1)` list) over `items` in chunks and joins the rows: a bulk read in a few queries. */
async function bulk(db, sql, items) {
  const out = [];
  for (let i = 0; i < items.length; i += IN_CHUNK) out.push(...await rowsOf(q(db, sql, JSON.stringify(items.slice(i, i + IN_CHUNK)))));
  return out;
}

async function eventsOfCards(db, ids) {
  const out = new Map(ids.map((i) => [i, []]));
  for (const r of await bulk(db, "SELECT id, card_id, kind, rating, at, undoes, received_at FROM reviews WHERE card_id IN (SELECT value FROM json_each(?1))", ids)) {
    out.get(r.card_id).push(r);
  }
  return out;
}

/** Rebuilds the cached state of cards from their logs (two queries for up to 200 cards, one of them a batch). */
export async function recomputeCards(db, ids, settings) {
  const logs = await eventsOfCards(db, ids);
  await db.batch(recomputeStatements(db, ids, logs, settings));
}

function recomputeStatements(db, ids, logs, settings) {
  const stmts = [];
  for (const id of ids) {
    const r = replay(logs.get(id), settings);
    stmts.push(q(db, `UPDATE cards SET fsrs_json = ?2, due = ?3, stability = ?4, state = ?5, reps = ?6, lapses = ?7,
      last_review = ?8, first_review_at = ?9 WHERE id = ?1`,
    id, r.fsrs_json, r.due, r.stability, r.state, r.reps, r.lapses, r.last_review, r.first_review_at));
  }
  return stmts;
}

const cardRows = (db, ids) => bulk(db, "SELECT * FROM cards WHERE id IN (SELECT value FROM json_each(?1))", ids);

export function cardView(row, now, settings) {
  return {
    id: row.id, lemma: row.lemma, kind: row.kind, state: row.state, due: row.due, stability: row.stability,
    reps: row.reps, lapses: row.lapses, preview: preview(row, now, settings),
  };
}

/** Applies a batch of review/undo events (idempotent by event id) and everything that follows from them.
 *  The cost in D1 queries does not depend on the number of events (the free plan allows 1,000 per Worker invocation):
 *  every read is one json_each lookup and every write goes in a db.batch, which counts as one query. An event that
 *  is not acceptable is returned in `rejected` ({ id, reason }) and does not fail the others. Every card named by an
 *  accepted or duplicate event is rebuilt from its log, so a sync that failed part-way repairs itself when it is sent again. */
export async function submitEvents(env, rawEvents, device, settings) {
  const db = env.DB;
  const now = Date.now();
  if (!Array.isArray(rawEvents) || !rawEvents.length || rawEvents.length > MAX_EVENTS) {
    throw new HttpError(400, `events must be a list of 1-${MAX_EVENTS}`);
  }
  const applied = [], duplicate = [], rejected = [];
  const events = [];
  for (const raw of rawEvents) {
    try { events.push(cleanEvent(raw, now)); } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      rejected.push({ id: typeof raw?.id === "string" ? raw.id.slice(0, 80) : null, reason: err.message });
    }
  }
  await refreshCache(env);
  const statuses = await loadStatuses(db);

  const cards = new Map((await bulk(db, "SELECT id, lemma, kind FROM cards WHERE id IN (SELECT value FROM json_each(?1))", [...new Set(events.map((e) => e.cardId))])).map((c) => [c.id, c]));
  // the stored events these ones may repeat (same id) or undo
  const known = new Map((await bulk(db, "SELECT id, kind, card_id FROM reviews WHERE id IN (SELECT value FROM json_each(?1))",
    [...new Set(events.flatMap((e) => (e.undoes ? [e.id, e.undoes] : [e.id])))])).map((r) => [r.id, r]));
  // the newest cycle of each listening lemma's seen log (the one a new answer is checked against)
  const lemmasSeen = [...new Set(events.filter((e) => e.kind === "review" && e.sentenceId && cards.get(e.cardId)?.kind === "listening").map((e) => cards.get(e.cardId).lemma))];
  const cycles = new Map();
  for (const r of await bulk(db, `SELECT s.lemma, s.cycle, s.sentence_id FROM sentence_seen s JOIN
    (SELECT lemma, MAX(cycle) AS c FROM sentence_seen WHERE lemma IN (SELECT value FROM json_each(?1)) GROUP BY lemma) m ON m.lemma = s.lemma AND m.c = s.cycle`, lemmasSeen)) {
    (cycles.get(r.lemma) ?? cycles.set(r.lemma, { cycle: r.cycle, ids: new Set() }).get(r.lemma)).ids.add(r.sentence_id);
  }

  const writes = [];
  const affected = new Set();
  for (const e of events) {
    const card = cards.get(e.cardId);
    if (!card) { rejected.push({ id: e.id, reason: "unknown card" }); continue; }
    if (e.kind === "undo") {
      const target = known.get(e.undoes);
      if (target?.kind === "undo") { rejected.push({ id: e.id, reason: "cannot undo an undo" }); continue; }
      if (target && target.card_id !== e.cardId) { rejected.push({ id: e.id, reason: "undo names another card's event" }); continue; }
    }
    affected.add(e.cardId);
    if (known.has(e.id)) { duplicate.push(e.id); continue; }
    known.set(e.id, { id: e.id, kind: e.kind, card_id: e.cardId }); // later events of this request see it
    writes.push(q(db, `INSERT OR IGNORE INTO reviews (id, card_id, kind, rating, at, undoes, device, sentence_id, typed, received_at, ms)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
    e.id, e.cardId, e.kind, e.rating, e.at, e.undoes, device ?? null, e.sentenceId, e.typed, now, e.ms));
    applied.push(e.id);

    if (e.kind === "undo") continue;

    if (card.kind === "listening" && e.sentenceId) {
      // First use of a sentence in the current cycle, or the start of a new cycle when it was already used.
      const cur = cycles.get(card.lemma) ?? cycles.set(card.lemma, { cycle: 1, ids: new Set() }).get(card.lemma);
      if (cur.ids.has(e.sentenceId)) { cur.cycle++; cur.ids = new Set(); }
      cur.ids.add(e.sentenceId);
      writes.push(q(db, "INSERT INTO sentence_seen (lemma, sentence_id, cycle, at) VALUES (?1, ?2, ?3, ?4)", card.lemma, e.sentenceId, cur.cycle, e.at));
    }
  }
  if (writes.length) await db.batch(writes);

  const ids = [...affected];
  if (ids.length) await recomputeCards(db, ids, settings);
  const changes = await evaluateWords(env, [...new Set(ids.map((i) => parseCardId(i).lemma))], settings, statuses);
  try { await flushOutbox(env); } catch (err) { console.error("outbox flush failed", err); }
  return { applied, duplicate, rejected, cards: (await cardRows(db, ids)).map((r) => cardView(r, now, settings)), statusChanges: changes, now };
}

/** Marks words active, runs the known/learning decision for each, queues status writes (a few queries for any number of words). */
async function evaluateWords(env, lemmas, settings, statuses) {
  const db = env.DB;
  if (!lemmas.length) return [];
  const words = new Map((await bulk(db, "SELECT lemma, state FROM words WHERE lemma IN (SELECT value FROM json_each(?1))", lemmas)).map((w) => [w.lemma, w]));
  const cardsOf = new Map();
  for (const c of await bulk(db, "SELECT lemma, kind, stability, fsrs_json, first_review_at, suspended FROM cards WHERE lemma IN (SELECT value FROM json_each(?1))", lemmas)) {
    (cardsOf.get(c.lemma) ?? cardsOf.set(c.lemma, []).get(c.lemma)).push(c);
  }
  const activate = [], decisions = [];
  for (const lemma of lemmas) {
    const w = words.get(lemma);
    if (!w || w.state === "suspended") continue;
    const cs = cardsOf.get(lemma) ?? [];
    const by = Object.fromEntries(cs.filter((c) => !c.suspended).map((c) => [c.kind, { introduced: c.fsrs_json !== null, stability: c.stability }]));
    if (cs.some((c) => c.first_review_at !== null) && w.state === "new") {
      activate.push(q(db, "UPDATE words SET state = 'active', introduced_at = COALESCE(introduced_at, ?2) WHERE lemma = ?1", lemma, Date.now()));
    }
    const d = decide(by, statuses.get(lemma) ?? "unknown", settings);
    if (d) decisions.push({ lemma, status: d });
  }
  if (activate.length) await db.batch(activate);
  return await enqueueStatuses(env, decisions, "review");
}

// ---------- study batch ----------

function seenOf(rows) {
  const cycle = rows.reduce((m, r) => Math.max(m, r.cycle), 1);
  return { seen: new Set(rows.filter((r) => r.cycle === cycle).map((r) => r.sentence_id)), lastId: rows.length ? rows[rows.length - 1].sentence_id : null };
}

async function seenFor(db, lemma) {
  return seenOf(await rowsOf(q(db, "SELECT sentence_id, cycle, at FROM sentence_seen WHERE lemma = ?1 ORDER BY at, rowid", lemma)));
}

/** seenFor for many lemmas, from the held copy of the seen log (src/reads.js). */
async function seenForMany(db, lemmas) {
  if (!lemmas.length) return new Map();
  const by = (await loadHistory(db)).seenOf(lemmas);
  return new Map([...by].map(([l, rows]) => [l, seenOf(rows)]));
}

async function todayState(db, settings, now) {
  const start = dayStart(now, settings);
  const day = dayKey(now, settings);
  // the live answers since the day began (no undo names them)
  const rows = (await loadHistory(db)).live(start);
  const reviewedToday = new Map();
  for (const r of rows) {
    const { lemma, kind } = parseCardId(r.card_id);
    (reviewedToday.get(lemma) ?? reviewedToday.set(lemma, new Set()).get(lemma)).add(kind);
  }
  const extra = (await q(db, "SELECT n FROM extra_new WHERE day = ?1", day).first())?.n ?? 0;
  return { reviewedToday, extra, day, start, answers: rows.length };
}

/** segs + per-word gloss/hanja/state for a listening prompt; nothing for sentences without `words`. State
 *  comes from the vocab cache at serve time, it is never stored with the sentence. */
export function wordsPrompt(raw, vocab, fixes = null, ko = null) {
  if (!raw) return {};
  let w;
  try { w = JSON.parse(raw); } catch { return {}; }
  if (!w || !Array.isArray(w.segs)) return {};
  const segs = fixes && ko ? applyFixes(ko, w.segs, fixes.segs) : w.segs; // split fixes (POST /split-fixes) are applied at serve time
  const words = {};
  for (const lemma of new Set(segs.map((g) => g[2]))) {
    const g = w.glosses?.[lemma] ?? fixes?.glosses[lemma] ?? {};
    const base = g.base ?? (isVariantKey(lemma) ? baseOf(lemma) : null); // a variant's key: clients show the base word with the gloss
    words[lemma] = { en: g.en ?? "", hanja: g.hanja ?? [], ...(base ? { base } : {}), ...(g.meanings?.length ? { meanings: g.meanings } : {}), state: stateOf(vocab.get(lemma)) };
  }
  return { segs, words };
}

/** The split fixes as wordsPrompt takes them: { segs: Map(chunk core -> relative segs), glosses: { lemma: {en, hanja?} } }.
 *  One read of a small table (expected to stay under a few hundred rows; if it grows, hold it in a syncedCopy). */
export async function loadFixes(db) {
  const out = { segs: new Map(), glosses: {} };
  for (const r of await rowsOf(q(db, "SELECT chunk, segs, glosses FROM split_fixes ORDER BY created_at"))) {
    try { out.segs.set(r.chunk, JSON.parse(r.segs)); Object.assign(out.glosses, JSON.parse(r.glosses)); } catch { /* a damaged row is ignored */ }
  }
  return out;
}

/** Everything the study queue is built from (one read of the cards, sentences and today's reviews). */
async function queueContext(env, settings, now) {
  const db = env.DB;
  await refreshCache(env);
  try { await flushOutbox(env); } catch (err) { console.error("outbox flush failed", err); }
  // Independent reads run together (each is a round trip to D1).
  const [vocab, deck, today] = await Promise.all([loadVocab(db), loadDeck(db), todayState(db, settings, now)]);
  const rows = deck.queueRows;
  const statuses = statusesOf(vocab);
  const known = knownSetFrom(statuses);
  const introducedToday = rows.filter((r) => r.first_review_at !== null && dayKey(r.first_review_at, settings) === today.day).length;
  const sentencesBy = await loadSentences(db, [...new Set(rows.filter((r) => r.kind === "listening").map((r) => r.lemma))]);
  const hasSentence = (lemma) => (sentencesBy.get(lemma) ?? []).some((s) => validateForServe(s, known));
  const cards = rows.map((r, i) => ({ ...r, order: i }));
  const queue = (kind) => buildQueue({ cards, now, settings, extraNew: today.extra, reviewedToday: today.reviewedToday, introducedToday, hasSentence, kind });
  return { vocab, statuses, known, rows, today, introducedToday, sentencesBy, queue };
}

/** Seconds per card when there are too few recent answers to measure the pace (the log has no answer durations). */
const FIXED_SECONDS_PER_CARD = 20;
/** A gap between two answers longer than this is a break, not time spent on a card. */
const PACE_MAX_GAP_MS = 120_000;
const PACE_MIN_GAPS = 20;

/** Streak, pace and 30-day retention for the home screen, from the held copy of the review log (src/reads.js). */
async function homeStats(db, settings, now) {
  const h = await loadHistory(db);
  // 15-minute buckets that hold a live review (a bucket is mapped to its app day; time zones can be off by 30/45 min).
  const buckets = new Set(h.live(now - 400 * 86400_000).map((r) => Math.floor(r.at / 900_000)));
  // the live answers of the last 30 days by time, each with the card's previous answer time
  const ret = h.live(now - 30 * 86400_000).map((r) => ({ rating: r.rating, at: r.at, prev: h.prev(r) })).sort((a, b) => a.at - b.at);
  // Streak: consecutive app days with a review, ending today, or yesterday while today has none yet.
  const days = new Set([...buckets].map((b) => dayKey(b * 900_000, settings)));
  // One date format per day: step back 24 h from the middle of today (a DST change moves that by at most an hour).
  let streak = 0, t = dayStart(now, settings) + 12 * 3600_000;
  if (!days.has(dayKey(now, settings))) t -= 86400_000; // nothing yet today: count back from yesterday
  for (let i = 0; i < 400 && days.has(dayKey(t, settings)); i++) { streak++; t -= 86400_000; }
  // Pace: average gap between consecutive answers that are less than 2 minutes apart (time per card within a session).
  // (from the same 30-day rows as the retention, last 14 days only)
  const recent = ret.filter((e) => e.at >= now - 14 * 86400_000), gaps = [];
  for (let i = 1; i < recent.length; i++) { const g = recent[i].at - recent[i - 1].at; if (g > 0 && g <= PACE_MAX_GAP_MS) gaps.push(g); }
  const measured = gaps.length >= PACE_MIN_GAPS;
  const seconds = measured ? Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length / 1000) : FIXED_SECONDS_PER_CARD;
  const rev = ret.filter((e) => e.prev !== null && e.at - e.prev >= 86400_000);
  const good = rev.filter((e) => e.rating === 3).length;
  return { streak, seconds, measured, retention: { reviews: rev.length, good, rate: rev.length ? good / rev.length : null } };
}

/** The home screen: what each way of studying (all / spelling / listening) has for now, like Anki's deck list. */
export async function overview(env, settings) {
  const now = Date.now();
  const [ctx, home] = await Promise.all([queueContext(env, settings, now), homeStats(env.DB, settings, now)]);
  const count = (kind) => { const qd = ctx.queue(kind); return { new: qd.fresh.length, learning: qd.learning.length, review: qd.review.length }; };
  const all = ctx.queue(null);
  const reviewsToday = [...ctx.today.reviewedToday.values()].reduce((n, kinds) => n + kinds.size, 0);
  const remaining = all.learning.length + all.review.length + all.fresh.length;
  return {
    now, day: ctx.today.day,
    modes: { all: count(null), spelling: count("spelling"), listening: count("listening") },
    new_limit: all.newLimit, new_left: all.newLeft, new_available: all.freshAvailable, extra_new_today: ctx.today.extra,
    introduced_today: ctx.introducedToday, words_reviewed_today: reviewsToday,
    known: [...new Set(ctx.rows.map((r) => r.lemma))].filter((l) => ctx.statuses.get(l) === "known").length, needs_sentences: all.needsSentences.length,
    reviews_done_today: ctx.today.answers, remaining_today: remaining,
    seconds_per_card: home.seconds, pace_measured: home.measured, minutes_left: Math.ceil(remaining * home.seconds / 60),
    streak_days: home.streak, retention_30d: home.retention,
  };
}

/** How many other sentences a listening card carries (the generator keeps up to 20 per word). */
const MAX_ALTS = 20;

/** The base strings a spelling card's hint must tell apart from: pool words (rows with lemma and english) whose
 *  English is confusable with the card's (`shown`, default the card's whole English: the prompt passes the meanings it shows). Words of the same base (the word and its variants) are never rivals:
 *  they share one spelling and the English prompt tells them apart. */
export function spellingRivals(card, pool, shown = card.english) {
  const ko = baseOf(card.lemma);
  return pool.filter((p) => baseOf(p.lemma) !== ko && confusable(shown, p.english)).map((p) => baseOf(p.lemma));
}

/** Round-robin over the senses (first appearance order), keeping each sense's own order: a card that comes back
 *  in the same session plays a different meaning each time. Sentences without a sense count as one group. */
export function interleaveSenses(list, shares = null) {
  const groups = new Map();
  for (const x of list) (groups.get(x.sense ?? "") ?? groups.set(x.sense ?? "", []).get(x.sense ?? "")).push(x);
  const out = [];
  if (!shares) {
    for (let i = 0; out.length < list.length; i++) for (const g of groups.values()) if (i < g.length) out.push(g[i]);
    return out;
  }
  // With usage shares: a weighted round-robin (a sense with twice the share comes up twice as often); senses under MIN_SHARE come last.
  const mean = [...shares.values()].reduce((a, b) => a + b, 0) / shares.size;
  const weight = (k) => shares.get(k) ?? mean;
  const rare = (k) => shares.has(k) && shares.get(k) < MIN_SHARE;
  const keys = [...groups.keys()].filter((k) => !rare(k)), tail = [...groups.keys()].filter(rare);
  const credit = new Map(keys.map((k) => [k, 0]));
  while (keys.some((k) => groups.get(k).length)) {
    const live = keys.filter((k) => groups.get(k).length);
    let total = 0;
    for (const k of live) { credit.set(k, credit.get(k) + weight(k)); total += weight(k); }
    const best = live.reduce((a, b) => (credit.get(b) > credit.get(a) ? b : a));
    credit.set(best, credit.get(best) - total);
    out.push(groups.get(best).shift());
  }
  for (const k of tail) out.push(...groups.get(k));
  return out;
}

export async function buildBatch(env, settings, limit = 30, kind = null) {
  const db = env.DB;
  const now = Date.now();
  const { vocab, statuses, known, rows, today, introducedToday, sentencesBy, queue } = await queueContext(env, settings, now);
  const qd = queue(kind);

  const wanted = [...qd.learning, ...qd.review, ...qd.fresh].slice(0, limit);
  // Pool the hints are compared within: other words that are learning/known or already introduced.
  const pool = rows.filter((r) => r.kind === "spelling" && (r.state !== 0 || ["learning", "known"].includes(statuses.get(r.lemma))));
  // Which sentence each listening card gets: the "seen" lists in one query, the texts of the picked ones in another
  // (was two queries per card: about a second for a full batch).
  const listening = wanted.filter((c) => c.kind === "listening");
  const seenBy = await seenForMany(db, [...new Set(listening.map((c) => c.lemma))]);
  // Each listening card also carries the word's other valid sentences (`prompt.alts`, unseen ones first), so a card
  // that comes back in the same session (Again, a learning step) plays a different sentence each time.
  const pickedFor = new Map();
  const altsFor = new Map();
  for (const c of listening) {
    const { seen, lastId } = seenBy.get(c.lemma);
    const rng = seededRng(hashString(`${c.id}#${c.reps}#${seen.size}`));
    const lastSense = (sentencesBy.get(c.lemma) ?? []).find((x) => x.id === lastId)?.sense ?? null;
    const shares = senseShares(c.senses);
    const picked = pick(sentencesBy.get(c.lemma) ?? [], known, seen, lastId, rng, lastSense, shares);
    if (!picked) continue;
    pickedFor.set(c.id, picked.sentence.id);
    const others = (sentencesBy.get(c.lemma) ?? []).filter((x) => x.id !== picked.sentence.id && validateForServe(x, known))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    for (let i = others.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [others[i], others[j]] = [others[j], others[i]]; }
    others.sort((a, b) => Number(seen.has(a.id)) - Number(seen.has(b.id))); // (stable: the shuffle stays within each group)
    const ordered = others.some((x) => x.sense) || picked.sentence.sense
      ? [...interleaveSenses(others.filter((x) => !seen.has(x.id)), shares), ...interleaveSenses(others.filter((x) => seen.has(x.id)), shares)] : others;
    altsFor.set(c.id, ordered.slice(0, MAX_ALTS).map((x) => x.id));
  }
  const texts = new Map();
  const fixes = await loadFixes(db);
  const needed = new Set([...pickedFor.values(), ...[...altsFor.values()].flat()]);
  if (needed.size) {
    const rs = await rowsOf(q(db, "SELECT id, ko, en, words, sense FROM sentences WHERE id IN (SELECT value FROM json_each(?1))", JSON.stringify([...needed])));
    for (const r of rs) texts.set(r.id, r);
  }
  const out = [];
  for (const c of wanted) {
    const base = { ...cardView(c, now, settings), isNew: c.state === 0, english: c.english, origin: c.origin };
    if (c.kind === "spelling") {
      // The answer to type is the base lemma. A word and its variants share one spelling, so they are never each
      // other's rivals (the English prompt tells them apart); rivals and the hint work on base strings.
      const ko = baseOf(c.lemma);
      // The prompt shows a shortlist of the word's meanings (src/meanings.js); the card's own `english` stays the full list.
      const sp = spellingPrompt(c, pool, hashString(`${c.id}#${c.reps}`), { partial: settings.partial_hints });
      out.push({ ...base, prompt: { english: sp.english, ko, origin: c.origin, hint: sp.hint } });
    } else {
      const full = texts.get(pickedFor.get(c.id));
      if (!full) continue;
      const sentence = (t, withWords) => ({ sentenceId: t.id, audioUrl: `/audio/${encodeURIComponent(t.id)}`, ko: t.ko, en: t.en, lemma: c.lemma, word: c.english, origin: c.origin, ...(t.sense ? { sense: t.sense } : {}), ...(withWords ? wordsPrompt(t.words, vocab, fixes, t.ko) : {}) });
      // The alts come without segs/words (they made the batch 3x slower); clients fetch those with POST /sentences/words.
      const alts = (altsFor.get(c.id) ?? []).map((id) => texts.get(id)).filter(Boolean).map((t) => sentence(t, false));
      out.push({ ...base, prompt: { ...sentence(full, true), alts } });
    }
  }
  return {
    now, day: today.day, cards: out, settings,
    counts: {
      learning: qd.learning.length, review: qd.review.length, new_available: qd.freshAvailable,
      new_left: qd.newLeft, new_limit: qd.newLimit, introduced_today: introducedToday, extra_new_today: today.extra,
      needs_sentences: qd.needsSentences.length,
    },
  };
}

/** `{ [sentenceId]: { segs, words } }` for the given sentences (word data as in a batch prompt; sentences with none are left out). */
export async function sentenceWords(env, ids) {
  await refreshCache(env);
  const [vocab, rs, fixes] = await Promise.all([
    loadVocab(env.DB),
    rowsOf(q(env.DB, "SELECT id, ko, words FROM sentences WHERE id IN (SELECT value FROM json_each(?1))", JSON.stringify(ids))),
    loadFixes(env.DB),
  ]);
  const out = {};
  for (const r of rs) { const w = wordsPrompt(r.words, vocab, fixes, r.ko); if (w.segs) out[r.id] = w; }
  return out;
}

export async function addExtraNew(db, n, settings, now = Date.now()) {
  const day = dayKey(now, settings);
  await q(db, "INSERT INTO extra_new (day, n) VALUES (?1, ?2) ON CONFLICT (day) DO UPDATE SET n = n + excluded.n", day, n).run();
  return { day, extra: (await q(db, "SELECT n FROM extra_new WHERE day = ?1", day).first()).n };
}

// ---------- word / sentence actions ----------

export async function markBad(db, id) {
  const r = await q(db, "UPDATE sentences SET status = 'bad' WHERE id = ?1", id).run();
  if (!r.meta.changes) throw new HttpError(404, "no such sentence");
  return { id, status: "bad" };
}

async function wordOr404(db, lemma) {
  const w = await q(db, "SELECT * FROM words WHERE lemma = ?1", lemma).first();
  if (!w) throw new HttpError(404, "no such word");
  return w;
}

/** suspend: stop studying and tell the vocab API 'ignored'. known: 'I know this word'. */
export async function suspendWord(env, lemma, how) {
  const db = env.DB;
  await wordOr404(db, lemma);
  await q(db, "UPDATE words SET state = 'suspended', reason = ?2 WHERE lemma = ?1", lemma, how === "known" ? "known" : "ignored").run();
  const status = how === "known" ? "known" : "ignored";
  await enqueueStatus(env, lemma, status, how, { force: true });
  try { await flushOutbox(env); } catch (err) { console.error("outbox flush failed", err); }
  return { lemma, state: "suspended", reason: how === "known" ? "known" : "ignored", status };
}

export async function unsuspendWord(env, lemma) {
  const db = env.DB;
  const w = await wordOr404(db, lemma);
  const started = await q(db, "SELECT 1 AS x FROM cards WHERE lemma = ?1 AND first_review_at IS NOT NULL", lemma).first();
  await q(db, "UPDATE words SET state = ?2, reason = NULL WHERE lemma = ?1", lemma, started ? "active" : "new").run();
  // The explicit way back: this may replace 'ignored'.
  await enqueueStatus(env, lemma, "learning", "unsuspend", { force: true });
  try { await flushOutbox(env); } catch (err) { console.error("outbox flush failed", err); }
  return { lemma, state: started ? "active" : "new", status: "learning", was: w.state };
}

/** Switch the spelling card of a word off (practised elsewhere: only listening is studied here) or on again. Idempotent; the
 *  vocab API is not involved. */
export async function setSpellingOff(env, lemma, off) {
  const db = env.DB;
  await wordOr404(db, lemma);
  const r = await q(db, "UPDATE cards SET suspended = ?2 WHERE id = ?1", cardId(lemma, "spelling"), off ? 1 : 0).run();
  if (!r.meta.changes) throw new HttpError(404, "no such card");
  return { lemma, spelling_off: off };
}

// ---------- split fixes ----------

const GLOSS_JOIN = " + ";

/** POST /split-fixes: stores (segs = [[a, b, lemma], ...], offsets into the sentence's ko) or removes (segs null or empty) the
 *  corrected split of one chunk of a sentence. A removal names the chunk with `at` ([a, b] inside it) or `chunk` (its text);
 *  with neither, every fix whose chunk occurs in the sentence is removed. Returns { chunk, chunks, sentences: { [id]: { segs, words } } }
 *  for the given sentence (other sentences containing the chunk are refreshed by clients with POST /sentences/words). */
export async function saveSplitFix(env, { sentenceId, segs, at = null, chunk = null }) {
  const db = env.DB;
  if (typeof sentenceId !== "string" || !sentenceId || sentenceId.length > 100) throw new HttpError(400, "sentenceId must be a sentence id");
  const sentence = await q(db, "SELECT ko, words FROM sentences WHERE id = ?1", sentenceId).first();
  if (!sentence) throw new HttpError(404, "no such sentence");
  const ko = sentence.ko;
  let cores;
  if (segs === null || (Array.isArray(segs) && !segs.length)) {
    if (at !== null) {
      const c = Array.isArray(at) && at.length === 2 ? chunkAt(ko, at[0], at[1]) : null;
      if (!c) throw new HttpError(400, "at must be [start, end] inside one chunk of the sentence");
      cores = [c.core];
    } else if (chunk !== null) {
      if (typeof chunk !== "string" || !chunk || chunk.length > 200) throw new HttpError(400, "chunk must be a string");
      cores = [chunk];
    } else cores = [...new Set(chunksOf(ko).map((c) => c.core))];
    for (let i = 0; i < cores.length; i += 50) await q(db, "DELETE FROM split_fixes WHERE chunk IN (SELECT value FROM json_each(?1))", JSON.stringify(cores.slice(i, i + 50))).run();
  } else {
    const v = validateFix(ko, segs);
    cores = [v.core];
    // glosses: the sentence's own for a lemma it has, else (a merged word such as 발밑) one short Gemini gloss, else the glosses of the replaced parts joined
    let own = {};
    try { own = JSON.parse(sentence.words ?? "{}")?.glosses ?? {}; } catch { /* no word data */ }
    let raw = [];
    try { raw = JSON.parse(sentence.words ?? "{}")?.segs ?? []; } catch { /* no word data */ }
    const replaced = raw.filter((g) => g[1] > v.start && g[0] < v.end);
    const kept = new Set(v.rel.map((g) => g[2])); // (parts that stay as they are in the fix, such as the particle, are not part of the new word's gloss)
    const parts = [...new Set(replaced.filter((g) => !kept.has(g[2])).map((g) => own[g[2]]?.en).filter(Boolean))];
    const glosses = {};
    for (const lemma of new Set(v.rel.map((g) => g[2]))) {
      if (own[lemma]) { glosses[lemma] = { en: own[lemma].en ?? "", hanja: own[lemma].hanja ?? [] }; continue; }
      const en = (await shortGloss(env, ko, lemma).catch(() => null)) ?? parts.join(GLOSS_JOIN);
      glosses[lemma] = { en, hanja: [] };
    }
    await q(db, `INSERT INTO split_fixes (chunk, segs, glosses, created_at) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT (chunk) DO UPDATE SET segs = excluded.segs, glosses = excluded.glosses`, v.core, JSON.stringify(v.rel), JSON.stringify(glosses), Date.now()).run();
  }
  await refreshCache(env);
  const [vocab, fixes] = await Promise.all([loadVocab(db), loadFixes(db)]);
  const words = wordsPrompt(sentence.words, vocab, fixes, ko);
  return { chunk: cores.length === 1 ? cores[0] : null, chunks: cores, sentences: { [sentenceId]: words.segs ? words : { segs: [], words: {} } } };
}

/** Move a word to the front of the new-card queue: a priority above every other word's. */
export async function moveToFront(db, lemma) {
  const r = await q(db, "UPDATE words SET priority = (SELECT COALESCE(MAX(priority), 0) + 1 FROM words) WHERE lemma = ?1", lemma).run();
  if (!r.meta.changes) throw new HttpError(404, "no such word");
  const w = await q(db, "SELECT priority FROM words WHERE lemma = ?1", lemma).first();
  return { lemma, priority: w.priority };
}

// ---------- words page ----------

/** GET /words: every learning word grouped by where it is (studying, up next, waiting for sentences, problems). Read only. */
export async function wordsPage(env, settings) {
  const db = env.DB;
  const now = Date.now();
  await refreshCache(env);
  const [vocab, deck, today, gen, sync] = await Promise.all([
    loadVocab(db),
    loadDeck(db),
    todayState(db, settings, now),
    loadGen(db),
    runSummary(db, now),
  ]);
  const { words, cards } = deck;
  const learning = new Set([...vocab].filter(([, r]) => r.status === "learning").map(([l]) => l));
  const listed = [...new Set([...learning, ...words.filter((w) => w.state === "suspended").map((w) => w.lemma)])];
  const known = knownSetFrom(statusesOf(vocab));
  const [sentencesBy, counts] = await Promise.all([
    loadSentences(db, listed),
    // (one grouped read, kept per sentences version: the per-sense numbers of a word's detail come from the same rows, sense = the gloss a sentence was written for)
    listed.length ? loadSentenceCounts(db).then((all) => { const want = new Set(listed); return all.filter((r) => want.has(r.lemma)); }) : [],
  ]);
  const sentences = new Map();
  const get = (l) => sentences.get(l) ?? sentences.set(l, { servable: 0, with_audio: 0, without_audio: 0, bad: 0 }).get(l);
  const perSense = new Map(); // lemma -> Map(sense gloss or null -> { n, audio }) over active sentences
  for (const r of counts) {
    if (r.status === "bad") get(r.lemma).bad += r.n;
    else if (r.has_audio) get(r.lemma).with_audio += r.n;
    else get(r.lemma).without_audio += r.n;
    if (r.status === "active") {
      const m = perSense.get(r.lemma) ?? perSense.set(r.lemma, new Map()).get(r.lemma);
      const e = m.get(r.sense) ?? m.set(r.sense, { n: 0, audio: 0 }).get(r.sense);
      e.n += r.n; if (r.has_audio) e.audio += r.n;
    }
  }
  for (const [l, list] of sentencesBy) get(l).servable = list.filter((s) => validateForServe(s, known)).length;
  const limit = settings.new_per_day + today.extra;
  const suspended = new Set(words.filter((w) => w.state === "suspended").map((w) => w.lemma));
  const used = cards.filter((c) => !suspended.has(c.lemma) && c.first_review_at !== null && dayKey(c.first_review_at, settings) === today.day).length;
  const newLeft = Math.max(0, limit - used);
  const priorities = new Map([...vocab].filter(([, r]) => r.status === "learning" && r.priority !== null).map(([l, r]) => [l, r]));
  const g = groupWords({ learning, words, cards, sentences, now, settings, newLeft, gen, perSense, running: sync.running, priorities });
  return { now, day: today.day, new_per_day: settings.new_per_day, new_limit: limit, new_left: newLeft, sync: { ...sync, can_dispatch: !!env.GITHUB_DISPATCH_TOKEN }, ...g };
}

// ---------- stats ----------

export async function stats(env, settings) {
  const db = env.DB;
  const now = Date.now();
  const since = now - 31 * 86400_000;
  // Independent reads run together (each is a round trip to D1).
  const [statuses, history, deck, cachedRaw] = await Promise.all([loadStatuses(db), loadHistory(db), loadDeck(db), getMeta(db, "stats_agg")]);
  // prev = this card's previous answer; a gap of a day or more means the card was a review card (learning steps are minutes).
  const evs = history.live(since).map((r) => ({ card_id: r.card_id, rating: r.rating, at: r.at, prev: history.prev(r) }));
  const maxRow = { m: history.maxRowid || null };
  const allCards = deck.joined;
  const words = deck.words.filter((w) => w.state !== "suspended");
  const cards = allCards.filter((c) => c.wstate !== "suspended");
  const known = knownSetFrom(statuses);
  const perDay = {}, againDay = {};
  const retention = { spelling: { reviews: 0, good: 0 }, listening: { reviews: 0, good: 0 } };
  const againBy = new Map();
  for (const e of evs) {
    const d = dayKey(e.at, settings);
    perDay[d] = (perDay[d] ?? 0) + 1;
    const cut = e.card_id.lastIndexOf(":");
    const lemma = e.card_id.slice(0, cut), kind = e.card_id.slice(cut + 1);
    if (e.rating === 1) {
      againDay[d] = (againDay[d] ?? 0) + 1;
      const a = againBy.get(lemma) ?? { lemma, again: 0, spelling: 0, listening: 0 };
      a.again++; if (kind in a) a[kind]++;
      againBy.set(lemma, a);
    }
    if (e.prev !== null && e.at - e.prev >= 86400_000 && retention[kind]) {
      retention[kind].reviews++;
      if (e.rating === 3) retention[kind].good++;
    }
  }
  for (const r of Object.values(retention)) r.rate = r.reviews ? r.good / r.reviews : null;
  const english = new Map(words.map((w) => [w.lemma, w.english]));
  const mostAgain = [...againBy.values()].sort((a, b) => b.again - a.again || (a.lemma < b.lemma ? -1 : 1)).slice(0, 10)
    .map((a) => ({ ...a, english: english.get(a.lemma) ?? "" }));
  const days = [];
  for (let i = 29; i >= 0; i--) { const d = dayKey(now - i * 86400_000, settings); days.push({ day: d, reviews: perDay[d] ?? 0, again: againDay[d] ?? 0 }); }

  const end = nextDayStart(now, settings);
  const dueNow = cards.filter((c) => c.state !== 0 && c.due <= now).length;
  const dueToday = cards.filter((c) => c.state !== 0 && c.due <= end).length;

  const sentences = await loadSentences(db, words.map((w) => w.lemma));
  const pool = [];
  let needs = 0;
  for (const w of words) {
    const st = statuses.get(w.lemma) ?? "unknown";
    const n = (sentences.get(w.lemma) ?? []).filter((s) => validateForServe(s, known)).length;
    if (st === "learning") pool.push({ lemma: w.lemma, sentences: n });
    if (n === 0 && (w.state === "active" || st === "learning")) needs++;
  }

  // Log-derived aggregate: cached in meta, keyed by the newest review row (reviews is append-only, an undo is a row too) and the settings it depends on.
  const sig = [settings.timezone, settings.day_start_hour, JSON.stringify(settings.learning_steps), settings.desired_retention].join(",");
  const aggKey = `${STATS_AGG_VERSION}:${maxRow?.m ?? 0}:${sig}`;
  let agg = null, cached = false;
  try { const c = cachedRaw ? JSON.parse(cachedRaw) : null; if (c && c.key === aggKey) { agg = c.agg; cached = true; } } catch { /* rebuild */ }
  if (!agg) {
    agg = buildAgg(history.reviews, settings);
    try { await setMeta(db, "stats_agg", JSON.stringify({ key: aggKey, agg })).run(); } catch (err) { console.error("stats_agg write failed", err); }
  }
  return {
    now, reviews_per_day: days, retention, most_again: mostAgain, due: { now: dueNow, today: dueToday },
    known: words.filter((w) => statuses.get(w.lemma) === "known").length,
    learning: pool.length, sentence_pool: pool, needs_sentences: needs,
    totals: { words: words.length, vocab_cache: statuses.size },
    tz: settings.timezone, day_start_hour: settings.day_start_hour, time_recorded_since: agg.since,
    today: todayOut(agg, now, settings), daily: dailyOut(agg, allCards, settings), true_retention: trueRetention(agg, now, settings),
    ...cardSections(allCards, now, settings), hourly: agg.hourly, agg: { cached },
  };
}

// ---------- admin ----------

const SENSE_ID = /^[a-z0-9._-]{1,40}$/;

/** Checks `senses` of an ordinary word: null or [{g, d?, share?}] (at most 8; share = whole percent 0-100 of the word's everyday
 *  use that the sense accounts for). Returns the JSON to store. */
function cleanSenses(list, lemma) {
  if (list === null) return null;
  if (!Array.isArray(list) || list.length > 8 || !list.every((x) => x && typeof x.g === "string" && x.g.trim() && x.g.length <= 120
    && (x.d === undefined || x.d === null || (typeof x.d === "string" && x.d.length <= 300))
    && (x.share === undefined || x.share === null || (Number.isInteger(x.share) && x.share >= 0 && x.share <= 100)))) throw new HttpError(400, `bad senses for ${lemma}`);
  return JSON.stringify(list.map((x) => ({ g: x.g.trim(), ...(x.d ? { d: x.d } : {}), ...(Number.isInteger(x.share) ? { share: x.share } : {}) })));
}

/** Checks `rivals` of a word: null or {for, r:[{k, t:[0..15]}]} (at most 16 rivals, each t at most 8 term indexes). Returns the JSON to store. */
function cleanRivals(v, lemma) {
  if (v === null) return null;
  const okT = (t) => Array.isArray(t) && t.length <= 8 && t.every((i) => Number.isInteger(i) && i >= 0 && i <= 15);
  if (!v || typeof v !== "object" || typeof v.for !== "string" || v.for.length > 400 || !Array.isArray(v.r) || v.r.length > 16
    || !v.r.every((x) => x && typeof x.k === "string" && x.k.trim() && x.k.length <= 100 && !/[#:]/.test(x.k) && okT(x.t))) throw new HttpError(400, `bad rivals for ${lemma}`);
  return JSON.stringify({ for: v.for, r: v.r.map((x) => ({ k: x.k.normalize("NFC").trim(), t: x.t })) });
}

/** Words to study. An ordinary word has a plain lemma (no ':' or '#'); `senses` [{g, d?}] lists the senses a
 *  dictionary-derived word spreads over (omitted = unchanged, null = none). A variant has base, sense, sense_gloss
 *  (and optionally sense_detail), and its lemma must be '<base>#<sense>'. */
export async function upsertWords(db, words, snapshotAt = null) {
  if (!Array.isArray(words) || !words.length || words.length > 500) throw new HttpError(400, "words must be a list of 1-500");
  if (snapshotAt !== null && (!Number.isInteger(snapshotAt) || snapshotAt <= 0)) throw new HttpError(400, "snapshot_at must be a time in ms");
  const now = Date.now();
  const stmts = [];
  // A word deleted after the caller read the vocab API (its snapshot_at is not newer than the delete) is skipped, not added
  // back (decision: the vocab API's own tombstone also refuses older learning rows). Without snapshot_at any tombstone skips.
  const deleted = await tombstones(db, words.map((w) => (typeof w?.lemma === "string" ? w.lemma.normalize("NFC").trim() : "")).filter(Boolean));
  let skipped = 0;
  for (const w of words) {
    if (!w || typeof w.lemma !== "string" || !w.lemma.trim() || typeof w.english !== "string" || !w.english.trim()) {
      throw new HttpError(400, "each word needs lemma and english");
    }
    const lemma = w.lemma.normalize("NFC").trim();
    if (lemma.length > 100 || lemma.includes(":")) throw new HttpError(400, `bad lemma ${lemma}`);
    let base = null, sense = null, gloss = null, detail = null;
    if (w.base != null) {
      base = String(w.base).normalize("NFC").trim(); sense = w.sense;
      if (!base || base.includes("#") || base.includes(":") || typeof sense !== "string" || !SENSE_ID.test(sense) || lemma !== `${base}#${sense}`) throw new HttpError(400, `bad variant ${lemma}`);
      gloss = w.sense_gloss;
      if (typeof gloss !== "string" || !gloss.trim() || gloss.length > 120) throw new HttpError(400, `variant ${lemma} needs sense_gloss`);
      gloss = gloss.trim();
      if (w.sense_detail != null) {
        if (typeof w.sense_detail !== "string" || w.sense_detail.length > 300) throw new HttpError(400, `bad sense_detail for ${lemma}`);
        detail = w.sense_detail;
      }
      if (w.senses != null) throw new HttpError(400, `a variant has no senses list (${lemma})`);
    } else if (lemma.includes("#")) throw new HttpError(400, `bad lemma ${lemma}`);
    const sensesSet = w.senses !== undefined ? 1 : 0;
    const senses = sensesSet ? cleanSenses(w.senses, lemma) : null;
    const rivalsSet = w.rivals !== undefined ? 1 : 0;
    const rivals = rivalsSet ? cleanRivals(w.rivals, lemma) : null;
    const goneAt = deleted.get(lemma);
    if (goneAt !== undefined && (snapshotAt === null || snapshotAt <= goneAt)) { skipped++; continue; }
    if (goneAt !== undefined) stmts.push(q(db, "DELETE FROM deleted_words WHERE lemma = ?1", lemma)); // a real re-add
    stmts.push(q(db, `INSERT INTO words (lemma, english, origin, deck, state, created_at, base, sense, sense_gloss, sense_detail, senses, rivals) VALUES (?1, ?2, ?3, ?4, 'new', ?5, ?6, ?7, ?8, ?9, ?10, ?12)
      ON CONFLICT (lemma) DO UPDATE SET english = excluded.english, origin = COALESCE(excluded.origin, origin), deck = COALESCE(excluded.deck, deck),
        base = COALESCE(excluded.base, base), sense = COALESCE(excluded.sense, sense), sense_gloss = COALESCE(excluded.sense_gloss, sense_gloss),
        sense_detail = COALESCE(excluded.sense_detail, sense_detail), senses = CASE WHEN ?11 = 1 THEN excluded.senses ELSE senses END,
        rivals = CASE WHEN ?13 = 1 THEN excluded.rivals ELSE rivals END`,
    lemma, w.english.trim(), w.origin ?? null, w.deck ?? null, now, base, sense, gloss, detail, senses, sensesSet, rivals, rivalsSet));
    for (const kind of ["spelling", "listening"]) {
      stmts.push(q(db, "INSERT OR IGNORE INTO cards (id, lemma, kind) VALUES (?1, ?2, ?3)", cardId(lemma, kind), lemma, kind));
    }
  }
  // (a word added now gets the vocab API's priority already in vocab_cache)
  if (stmts.length) await db.batch([...stmts, ...mirrorPriority(db, words.filter((w) => typeof w?.lemma === "string").map((w) => w.lemma.normalize("NFC").trim()))]);
  return { words: words.length - skipped, skipped };
}

export async function poolForGenerator(env, settings) {
  const db = env.DB;
  const statuses = await loadStatuses(db);
  const known = knownSetFrom(statuses);
  const deckRows = await loadDeck(db);
  const words = deckRows.words.filter((w) => w.state !== "suspended").sort((a, b) => deckRows.poolOrder.get(a.lemma) - deckRows.poolOrder.get(b.lemma));
  const sentences = await loadSentences(db, words.map((w) => w.lemma));
  const gen = await loadGen(db); // (newest run only: `failed` lets the cloud run back off words that just failed)
  // Active sentences per sense (the gloss each sentence was written for): the generator spreads new ones over the least covered.
  const senseCounts = new Map();
  for (const r of await loadSentenceCounts(db)) {
    if (r.status !== "active" || r.sense === null) continue;
    const m = senseCounts.get(r.lemma) ?? senseCounts.set(r.lemma, {}).get(r.lemma);
    m[r.sense] = (m[r.sense] ?? 0) + r.n;
  }
  const seenBy = await seenForMany(db, words.map((w) => w.lemma)); // (one query, not one per word)
  const out = [];
  for (const w of words) {
    const valid = (sentences.get(w.lemma) ?? []).filter((s) => validateForServe(s, known));
    const { seen } = seenBy.get(w.lemma);
    out.push({ lemma: w.lemma, english: w.english, deck: w.deck, state: w.state, learn_priority: learnPriority(w),  status: statuses.get(w.lemma) ?? "unknown", valid: valid.length, unseen: valid.filter((s) => !seen.has(s.id)).length, failed: gen.get(w.lemma)?.stage === "failed",
      base: w.base, sense: w.sense, sense_gloss: w.sense_gloss, sense_detail: w.sense_detail, senses: w.senses ? JSON.parse(w.senses) : null, rivals: w.rivals ? JSON.parse(w.rivals) : null, sense_counts: senseCounts.get(w.lemma) ?? {} });
  }
  return { words: out };
}
