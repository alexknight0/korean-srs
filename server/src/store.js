// Database logic: submitting review events, serving the study batch, stats, word actions.

import { HttpError } from "./http.js";
import { replay, preview } from "./fsrs.js";
import { confusable, hashString, hintFor, seededRng } from "./hints.js";
import { decide } from "./known.js";
import { passiveCredits } from "./credit.js";
import { pick, validateForServe } from "./sentences.js";
import { buildQueue, dayKey, dayStart, nextDayStart } from "./queue.js";
import { enqueueStatus, flushOutbox, knownSetFrom, loadStatuses, refreshCache } from "./vocab.js";

const MAX_FUTURE_MS = 5 * 60 * 1000;
const MAX_EVENTS = 200;
const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/; // no '~': server-made passive/undo ids contain it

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
  const out = { id: raw.id, cardId: raw.cardId, kind, at: Math.min(raw.at, now + MAX_FUTURE_MS), rating: null, undoes: null, sentenceId: null, typed: null };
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

async function eventsOfCards(db, ids) {
  const out = new Map(ids.map((i) => [i, []]));
  for (const id of ids) {
    out.set(id, await rowsOf(q(db, "SELECT id, card_id, kind, rating, at, undoes, received_at FROM reviews WHERE card_id = ?1", id)));
  }
  return out;
}

/** Rebuilds the cached state of cards from their logs. */
export async function recomputeCards(db, ids, settings) {
  const logs = await eventsOfCards(db, ids);
  const stmts = [];
  for (const id of ids) {
    const r = replay(logs.get(id), settings);
    stmts.push(q(db, `UPDATE cards SET fsrs_json = ?2, due = ?3, stability = ?4, state = ?5, reps = ?6, lapses = ?7,
      last_review = ?8, first_review_at = ?9 WHERE id = ?1`,
    id, r.fsrs_json, r.due, r.stability, r.state, r.reps, r.lapses, r.last_review, r.first_review_at));
  }
  if (stmts.length) await db.batch(stmts);
}

async function cardRows(db, ids) {
  const out = [];
  for (const id of ids) {
    const r = await q(db, "SELECT * FROM cards WHERE id = ?1", id).first();
    if (r) out.push(r);
  }
  return out;
}

export function cardView(row, now, settings) {
  return {
    id: row.id, lemma: row.lemma, kind: row.kind, state: row.state, due: row.due, stability: row.stability,
    reps: row.reps, lapses: row.lapses, preview: preview(row, now, settings),
  };
}

/** Applies a batch of review/undo events (idempotent by event id) and everything that follows from them. */
export async function submitEvents(env, rawEvents, device, settings) {
  const db = env.DB;
  const now = Date.now();
  if (!Array.isArray(rawEvents) || !rawEvents.length || rawEvents.length > MAX_EVENTS) {
    throw new HttpError(400, `events must be a list of 1-${MAX_EVENTS}`);
  }
  const events = rawEvents.map((e) => cleanEvent(e, now));
  await refreshCache(env);
  const statuses = await loadStatuses(db);

  const applied = [], duplicate = [], rejected = [];
  const affected = new Set();
  for (const e of events) {
    const card = await q(db, "SELECT id, lemma, kind FROM cards WHERE id = ?1", e.cardId).first();
    if (!card) { rejected.push({ id: e.id, reason: "unknown card" }); continue; }
    if (e.kind === "undo") {
      const target = await q(db, "SELECT kind, card_id FROM reviews WHERE id = ?1", e.undoes).first();
      if (target?.kind === "undo") { rejected.push({ id: e.id, reason: "cannot undo an undo" }); continue; }
      if (target && target.card_id !== e.cardId) { rejected.push({ id: e.id, reason: "undo names another card's event" }); continue; }
    }
    const res = await q(db, `INSERT OR IGNORE INTO reviews (id, card_id, kind, rating, at, undoes, device, sentence_id, typed, received_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
    e.id, e.cardId, e.kind, e.rating, e.at, e.undoes, device ?? null, e.sentenceId, e.typed, now).run();
    if (!res.meta.changes) { duplicate.push(e.id); continue; }
    applied.push(e.id);
    affected.add(e.cardId);

    if (e.kind === "undo") {
      // Undoing a review also takes back the passive credit it handed out.
      const target = await q(db, "SELECT kind FROM reviews WHERE id = ?1", e.undoes).first();
      if (target?.kind === "review") {
        const prefix = `${e.undoes}~p~`;
        const passives = await rowsOf(q(db, `SELECT id, card_id FROM reviews WHERE kind = 'passive' AND substr(id, 1, length(?1)) = ?1
          AND NOT EXISTS (SELECT 1 FROM reviews u WHERE u.kind = 'undo' AND u.undoes = reviews.id)`, prefix));
        for (const p of passives) {
          await q(db, `INSERT OR IGNORE INTO reviews (id, card_id, kind, rating, at, undoes, device, received_at)
            VALUES (?1, ?2, 'undo', NULL, ?3, ?4, ?5, ?6)`, `${e.id}~u~${p.id}`, p.card_id, e.at, p.id, device ?? null, now).run();
          affected.add(p.card_id);
        }
      }
      continue;
    }

    if (card.kind === "listening" && e.sentenceId) {
      await recordSeen(db, card.lemma, e.sentenceId, e.at);
      // A review whose undo already arrived (offline, out of order) hands out no credit.
      const undone = await q(db, "SELECT 1 AS x FROM reviews WHERE kind = 'undo' AND undoes = ?1", e.id).first();
      if (!undone) {
        for (const c of await creditEvents(db, e, card, statuses, settings)) {
          const pid = `${e.id}~p~${c.lemma}`;
          await q(db, `INSERT OR IGNORE INTO reviews (id, card_id, kind, rating, at, device, sentence_id, received_at)
            VALUES (?1, ?2, 'passive', ?3, ?4, ?5, ?6, ?7)`, pid, cardId(c.lemma, "listening"), c.rating, e.at, device ?? null, e.sentenceId, now).run();
          affected.add(cardId(c.lemma, "listening"));
        }
      }
    }
  }

  const ids = [...affected];
  await recomputeCards(db, ids, settings);
  const changes = await evaluateWords(env, [...new Set(ids.map((i) => parseCardId(i).lemma))], settings, statuses);
  try { await flushOutbox(env); } catch (err) { console.error("outbox flush failed", err); }
  const cards = (await cardRows(db, ids)).map((r) => cardView(r, now, settings));
  return { applied, duplicate, rejected, cards, statusChanges: changes, now };
}

/** First use of a sentence in the current cycle, or the start of a new cycle when it was already used. */
async function recordSeen(db, lemma, sentenceId, at) {
  const cur = (await q(db, "SELECT MAX(cycle) AS c FROM sentence_seen WHERE lemma = ?1", lemma).first())?.c ?? 1;
  const dup = await q(db, "SELECT 1 AS x FROM sentence_seen WHERE lemma = ?1 AND cycle = ?2 AND sentence_id = ?3", lemma, cur, sentenceId).first();
  await q(db, "INSERT INTO sentence_seen (lemma, sentence_id, cycle, at) VALUES (?1, ?2, ?3, ?4)", lemma, sentenceId, dup ? cur + 1 : cur, at).run();
}

async function creditEvents(db, e, card, statuses, settings) {
  const s = await q(db, "SELECT lemmas FROM sentences WHERE id = ?1", e.sentenceId).first();
  if (!s) return [];
  const lemmas = JSON.parse(s.lemmas);
  const others = new Map();
  const day = dayKey(e.at, settings);
  for (const lemma of new Set(lemmas)) {
    if (lemma === card.lemma) continue;
    const lc = await q(db, "SELECT state FROM cards WHERE id = ?1", cardId(lemma, "listening")).first();
    if (!lc) continue;
    const passives = await rowsOf(q(db, `SELECT at FROM reviews r WHERE card_id = ?1 AND kind = 'passive'
      AND NOT EXISTS (SELECT 1 FROM reviews u WHERE u.kind = 'undo' AND u.undoes = r.id)`, cardId(lemma, "listening")));
    others.set(lemma, {
      introduced: lc.state !== 0,
      known: statuses.get(lemma) === "known",
      passiveToday: passives.some((p) => dayKey(p.at, settings) === day),
    });
  }
  return passiveCredits({ rating: e.rating, targetLemma: card.lemma, sentenceLemmas: lemmas, others, settings });
}

/** Marks words active, runs the known/learning decision for each, queues status writes. */
async function evaluateWords(env, lemmas, settings, statuses) {
  const db = env.DB;
  const changes = [];
  for (const lemma of lemmas) {
    const w = await q(db, "SELECT state FROM words WHERE lemma = ?1", lemma).first();
    if (!w || w.state === "suspended") continue;
    const cs = await rowsOf(q(db, "SELECT kind, stability, fsrs_json, first_review_at FROM cards WHERE lemma = ?1", lemma));
    const by = Object.fromEntries(cs.map((c) => [c.kind, { introduced: c.fsrs_json !== null, stability: c.stability }]));
    if (cs.some((c) => c.first_review_at !== null) && w.state === "new") {
      await q(db, "UPDATE words SET state = 'active', introduced_at = COALESCE(introduced_at, ?2) WHERE lemma = ?1", lemma, Date.now()).run();
    }
    const status = statuses.get(lemma) ?? "unknown";
    const d = decide(by, status, settings);
    if (d && (await enqueueStatus(env, lemma, d, "review"))) changes.push({ lemma, status: d });
  }
  return changes;
}

// ---------- study batch ----------

async function loadSentences(db, lemmas) {
  if (!lemmas.length) return new Map();
  const rows = await rowsOf(q(db, `SELECT id, lemma, lemmas, extras FROM sentences WHERE status = 'active' AND audio_key IS NOT NULL
    AND lemma IN (SELECT value FROM json_each(?1))`, JSON.stringify(lemmas)));
  const out = new Map();
  for (const r of rows) {
    const s = { id: r.id, lemma: r.lemma, lemmas: JSON.parse(r.lemmas), extras: JSON.parse(r.extras) };
    (out.get(r.lemma) ?? out.set(r.lemma, []).get(r.lemma)).push(s);
  }
  return out;
}

async function seenFor(db, lemma) {
  const rows = await rowsOf(q(db, "SELECT sentence_id, cycle, at FROM sentence_seen WHERE lemma = ?1 ORDER BY at, rowid", lemma));
  const cycle = rows.reduce((m, r) => Math.max(m, r.cycle), 1);
  return { seen: new Set(rows.filter((r) => r.cycle === cycle).map((r) => r.sentence_id)), lastId: rows.length ? rows[rows.length - 1].sentence_id : null };
}

async function todayState(db, settings, now) {
  const start = dayStart(now, settings);
  const day = dayKey(now, settings);
  const rows = await rowsOf(q(db, `SELECT card_id, id FROM reviews r WHERE kind = 'review' AND at >= ?1
    AND NOT EXISTS (SELECT 1 FROM reviews u WHERE u.kind = 'undo' AND u.undoes = r.id)`, start));
  const reviewedToday = new Map();
  for (const r of rows) {
    const { lemma, kind } = parseCardId(r.card_id);
    (reviewedToday.get(lemma) ?? reviewedToday.set(lemma, new Set()).get(lemma)).add(kind);
  }
  const extra = (await q(db, "SELECT n FROM extra_new WHERE day = ?1", day).first())?.n ?? 0;
  return { reviewedToday, extra, day, start };
}

export async function buildBatch(env, settings, limit = 30, kind = null) {
  const db = env.DB;
  const now = Date.now();
  await refreshCache(env);
  try { await flushOutbox(env); } catch (err) { console.error("outbox flush failed", err); }
  const statuses = await loadStatuses(db);
  const known = knownSetFrom(statuses);
  const rows = await rowsOf(db.prepare(`SELECT c.*, w.state AS word_state, w.english, w.origin, w.created_at AS word_created
    FROM cards c JOIN words w ON w.lemma = c.lemma WHERE w.state != 'suspended' ORDER BY w.created_at, w.lemma`));
  const today = await todayState(db, settings, now);
  const introducedToday = rows.filter((r) => r.first_review_at !== null && dayKey(r.first_review_at, settings) === today.day).length;

  const sentencesBy = await loadSentences(db, [...new Set(rows.filter((r) => r.kind === "listening").map((r) => r.lemma))]);
  const hasSentence = (lemma) => (sentencesBy.get(lemma) ?? []).some((s) => validateForServe(s, known));
  const cards = rows.map((r, i) => ({ ...r, order: i }));
  const qd = buildQueue({ cards, now, settings, extraNew: today.extra, reviewedToday: today.reviewedToday, introducedToday, hasSentence, kind });

  const wanted = [...qd.learning, ...qd.review, ...qd.fresh].slice(0, limit);
  // Pool the hints are compared within: other words that are learning/known or already introduced.
  const pool = rows.filter((r) => r.kind === "spelling" && (r.state !== 0 || ["learning", "known"].includes(statuses.get(r.lemma))));
  const out = [];
  for (const c of wanted) {
    const base = { ...cardView(c, now, settings), isNew: c.state === 0, english: c.english, origin: c.origin };
    if (c.kind === "spelling") {
      const rivals = pool.filter((p) => p.lemma !== c.lemma && confusable(c.english, p.english)).map((p) => p.lemma);
      const hint = hintFor(c.lemma, rivals, seededRng(hashString(`${c.id}#${c.reps}`)));
      out.push({ ...base, prompt: { english: c.english, ko: c.lemma, origin: c.origin, hint } });
    } else {
      const { seen, lastId } = await seenFor(db, c.lemma);
      const picked = pick(sentencesBy.get(c.lemma) ?? [], known, seen, lastId, seededRng(hashString(`${c.id}#${c.reps}#${seen.size}`)));
      if (!picked) continue;
      const full = await q(db, "SELECT id, ko, en FROM sentences WHERE id = ?1", picked.sentence.id).first();
      out.push({ ...base, prompt: { sentenceId: full.id, audioUrl: `/audio/${encodeURIComponent(full.id)}`, ko: full.ko, en: full.en, lemma: c.lemma, word: c.english, origin: c.origin } });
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

// ---------- stats ----------

export async function stats(env, settings) {
  const db = env.DB;
  const now = Date.now();
  const statuses = await loadStatuses(db);
  const known = knownSetFrom(statuses);
  const since = now - 31 * 86400_000;
  const evs = await rowsOf(q(db, `SELECT at FROM reviews r WHERE kind = 'review' AND at >= ?1
    AND NOT EXISTS (SELECT 1 FROM reviews u WHERE u.kind = 'undo' AND u.undoes = r.id)`, since));
  const perDay = {};
  for (const e of evs) { const d = dayKey(e.at, settings); perDay[d] = (perDay[d] ?? 0) + 1; }
  const days = [];
  for (let i = 29; i >= 0; i--) { const d = dayKey(now - i * 86400_000, settings); days.push({ day: d, reviews: perDay[d] ?? 0 }); }

  const end = nextDayStart(now, settings);
  const cards = await rowsOf(db.prepare(`SELECT c.state, c.due, c.lemma, c.kind FROM cards c JOIN words w ON w.lemma = c.lemma WHERE w.state != 'suspended'`));
  const dueNow = cards.filter((c) => c.state !== 0 && c.due <= now).length;
  const dueToday = cards.filter((c) => c.state !== 0 && c.due <= end).length;

  const words = await rowsOf(db.prepare("SELECT lemma, state FROM words WHERE state != 'suspended'"));
  const sentences = await loadSentences(db, words.map((w) => w.lemma));
  const pool = [];
  let needs = 0;
  for (const w of words) {
    const st = statuses.get(w.lemma) ?? "unknown";
    const n = (sentences.get(w.lemma) ?? []).filter((s) => validateForServe(s, known)).length;
    if (st === "learning") pool.push({ lemma: w.lemma, sentences: n });
    if (n === 0 && (w.state === "active" || st === "learning")) needs++;
  }
  return {
    now, reviews_per_day: days, due: { now: dueNow, today: dueToday },
    known: words.filter((w) => statuses.get(w.lemma) === "known").length,
    learning: pool.length, sentence_pool: pool, needs_sentences: needs,
    totals: { words: words.length, vocab_cache: statuses.size },
  };
}

// ---------- admin ----------

export async function upsertWords(db, words) {
  if (!Array.isArray(words) || !words.length || words.length > 500) throw new HttpError(400, "words must be a list of 1-500");
  const now = Date.now();
  const stmts = [];
  for (const w of words) {
    if (!w || typeof w.lemma !== "string" || !w.lemma.trim() || typeof w.english !== "string" || !w.english.trim()) {
      throw new HttpError(400, "each word needs lemma and english");
    }
    const lemma = w.lemma.normalize("NFC").trim();
    if (lemma.length > 100 || lemma.includes(":")) throw new HttpError(400, `bad lemma ${lemma}`);
    stmts.push(q(db, `INSERT INTO words (lemma, english, origin, deck, state, created_at) VALUES (?1, ?2, ?3, ?4, 'new', ?5)
      ON CONFLICT (lemma) DO UPDATE SET english = excluded.english, origin = COALESCE(excluded.origin, origin), deck = COALESCE(excluded.deck, deck)`,
    lemma, w.english.trim(), w.origin ?? null, w.deck ?? null, now));
    for (const kind of ["spelling", "listening"]) {
      stmts.push(q(db, "INSERT OR IGNORE INTO cards (id, lemma, kind) VALUES (?1, ?2, ?3)", cardId(lemma, kind), lemma, kind));
    }
  }
  await db.batch(stmts);
  return { words: words.length };
}

export async function poolForGenerator(env, settings) {
  const db = env.DB;
  const statuses = await loadStatuses(db);
  const known = knownSetFrom(statuses);
  const words = await rowsOf(db.prepare("SELECT lemma, english, state FROM words WHERE state != 'suspended' ORDER BY created_at, lemma"));
  const sentences = await loadSentences(db, words.map((w) => w.lemma));
  const out = [];
  for (const w of words) {
    const valid = (sentences.get(w.lemma) ?? []).filter((s) => validateForServe(s, known));
    const { seen } = await seenFor(db, w.lemma);
    out.push({ lemma: w.lemma, english: w.english, state: w.state, status: statuses.get(w.lemma) ?? "unknown", valid: valid.length, unseen: valid.filter((s) => !seen.has(s.id)).length });
  }
  return { words: out };
}
