// Per-word evidence and blame for listening answers.
//
// A listening answer is evidence about every counted word of its sentence (the sentence's `lemmas`; grammar is outside them).
// Noisy-AND: the answer is understood only if every counted word is known. P(known now) of a word:
//   - it has an introduced card: FSRS retrievability of its listening card (else spelling) at the answer time;
//   - the target without any introduced card: `blame_target_new_prior`;
//   - otherwise (no cards): (prior * k + a) / (k + a + b), prior by where "known" came from, k = `blame_prior_strength`,
//     a / b = the evidence stored in word_evidence (understood in sentences / blame taken).
// Good: every counted word a += 1 (other words' cards are never touched by a Good). Again: Bayes' rule gives each word's share of the
// blame q_i = (1 - p_i) / (1 - prod p); an untapped Again keeps the target's Again when q_target >= blame_again_share, otherwise the
// target is rated Hard and the other words take b += q_i. A tap ("What tripped you up?") and words the user re-marked while the card was
// on screen are exact information and override the shares. Effects: demotion of a known word without cards (outbox, source korean-srs),
// a word with cards has its card brought forward (no lapse). Everything is reversible by undo (reverseAnswer).

import { cardFromJson, scheduler, AGAIN, HARD, GOOD } from "./fsrs.js";
import { baseOf } from "./words.js";
import { loadDeck, loadSentences } from "./reads.js";
import { HttpError } from "./http.js";
import { WORD_STATUSES, enqueueStatus, loadVocab, setWordState } from "./vocab.js";

/** Shares at or below this are noise: no evidence row. */
export const SHARE_FLOOR = 0.05;
/** A share of at least this counts as "missed in a sentence" (n_blamed) for the demotion rule. */
export const MISS_SHARE = 0.2;

const q = (db, sql, ...args) => db.prepare(sql).bind(...args);
const rowsOf = async (stmt) => (await stmt.all()).results;

// ---------- pure parts ----------

/** Prior P(known) of a word that has no cards, from the vocab row {status, via}. */
export function priorFor(row, s) {
  if (row?.status === "known") return row.via === "explicit" || row.via === "variant" ? s.blame_prior_explicit : s.blame_prior_guess;
  return s.blame_prior_learning;
}

/** The estimate of a word without cards: its prior worth k observations plus the evidence. */
export function estimateOf(prior, a, b, s) {
  const k = s.blame_prior_strength;
  return (prior * k + a) / (k + a + b);
}

/** Each word's share of the blame given that the answer failed: (1 - p_i) / (1 - prod p), at most 1. */
export function blameShares(ps) {
  const all = ps.reduce((m, p) => m * p, 1);
  const den = Math.max(1 - all, 1e-6);
  return ps.map((p) => Math.min(1, (1 - p) / den));
}

/** What an Again (or Good) becomes. `ps` are the P(known) of the counted `lemmas`; `tap` is the user's tap ({kind:"target"|"speed"|"word", lemma});
 *  `marked` are the lemmas the user set to learning/unknown while the card was on screen. Returns
 *  { eff: 1|2|3, blame: [{lemma, share, outcome}], tapKind } (blame outcomes: blamed | tapped | marked). */
export function decideAnswer({ rating, tap, marked = [], lemmas, ps, target, settings }) {
  if (rating === GOOD) return { eff: GOOD, blame: [], tapKind: null };
  const ti = lemmas.indexOf(target);
  const shares = blameShares(ps);
  const blame = new Map();
  const add = (lemma, share, outcome) => { const cur = blame.get(lemma); if (!cur || share > cur.share) blame.set(lemma, { lemma, share, outcome }); };
  const culprits = marked.filter((l) => lemmas.includes(l));
  for (const l of culprits) add(l, 1, "marked");
  let tapKind = null, tapLemma = null;
  if (tap?.kind === "target" || tap?.kind === "speed") tapKind = tap.kind;
  else if (tap?.kind === "word" && lemmas.includes(tap.lemma)) { tapKind = tap.lemma === target ? "target" : "word"; tapLemma = tap.lemma; }
  const blamesTarget = tapKind === "target" || culprits.includes(target);
  let eff;
  if (tapKind === "target") { eff = AGAIN; add(target, 1, "tapped"); }
  else if (tapKind === "word") { eff = blamesTarget ? AGAIN : HARD; add(tapLemma, 1, "tapped"); }
  else if (tapKind === "speed") eff = blamesTarget ? AGAIN : HARD;
  else if (culprits.length) eff = blamesTarget ? AGAIN : HARD;
  else {
    eff = shares[ti] >= settings.blame_again_share ? AGAIN : HARD;
    lemmas.forEach((l, i) => { if (shares[i] > SHARE_FLOOR) add(l, shares[i], "blamed"); });
  }
  return { eff, blame: [...blame.values()], tapKind };
}

const clip = (t, n = 40) => (t.length > n ? `${t.slice(0, n)}…` : t);
const pct = (x) => `${Math.round(x * 100)}%`;
/** Plain words for a blame demotion: "Missed in 3 sentences: “…”, “…” (now 58% sure you know it)". */
export function demotionWhy(misses, kos, estimate) {
  return `Missed in ${misses} sentence${misses === 1 ? "" : "s"}${kos.length ? `: ${kos.map((k) => `“${clip(k)}”`).join(", ")}` : ""} (now ${pct(estimate)} sure you know it)`;
}

// ---------- the answer ----------

const deckMaps = new WeakMap();
async function cardMap(db) {
  const deck = await loadDeck(db);
  let m = deckMaps.get(deck);
  if (!m) { m = new Map(deck.cards.map((c) => [c.id, c])); deckMaps.set(deck, m); }
  return m;
}

/** The card whose retrievability stands for a word: listening, else spelling (only introduced cards). */
function cardOf(cards, key) {
  for (const kind of ["listening", "spelling"]) {
    const c = cards.get(`${key}:${kind}`);
    if (c?.fsrs_json) return c;
  }
  return null;
}

/** The vocab state of a word at answer time: the user's marks (queued or made while the card was on screen) override the cache. */
function stateAt(vocab, marks, lemma) {
  const m = marks.get(lemma);
  if (m) return m.status === "known" ? { status: "known", via: "explicit" } : m.status === "learning" ? { status: "learning", via: "explicit" } : undefined;
  return vocab.get(lemma);
}

/** Reads what an answer needs and plans it. Returns null when the sentence is not held (deleted): the answer then counts as before.
 *  { eff, result, culprits:[{lemma, share}], demoted:[lemma], brought:[cardId], stmts, after() } where `stmts` are the D1 statements
 *  to run in the same batch as the review row and `after()` does the status writes that follow. `card` = {id, lemma, kind}, `e` = cleaned event. */
export async function planAnswer(env, { e, card, settings, now }) {
  const db = env.DB;
  const sentence = (await loadSentences(db, [card.lemma])).get(card.lemma)?.find((s) => s.id === e.sentenceId);
  if (!sentence) return null;
  const marks = new Map((e.marks ?? []).map((m) => [m.lemma, m]));
  const vocab = await loadVocab(db);
  const cards = await cardMap(db);
  const target = baseOf(card.lemma);
  const lemmas = [...new Set(sentence.lemmas)].filter((l) => stateAt(vocab, marks, l)?.status !== "ignored" || l === target);
  if (!lemmas.includes(target)) return null;
  const keyOf = (l) => (l === target ? card.lemma : l);
  const cardRows = lemmas.map((l) => cardOf(cards, keyOf(l)));
  // evidence rows only for the words whose estimate comes from evidence (no cards, not the target)
  const needEv = lemmas.filter((l, i) => !cardRows[i] && l !== target);
  const ev = new Map();
  if (needEv.length) {
    for (const r of await rowsOf(q(db, "SELECT lemma, a, b, n_blamed FROM word_evidence WHERE lemma IN (SELECT value FROM json_each(?1))", JSON.stringify(needEv)))) ev.set(r.lemma, r);
  }
  const f = scheduler(settings);
  const prior = (l) => priorFor(stateAt(vocab, marks, keyOf(l)) ?? stateAt(vocab, marks, l), settings);
  const ps = lemmas.map((l, i) => {
    if (cardRows[i]) return Math.min(1, Math.max(0, f.retrievability(cardFromJson(cardRows[i].fsrs_json), new Date(e.at), false)));
    if (l === target) return settings.blame_target_new_prior;
    const x = ev.get(l);
    return estimateOf(prior(l), x?.a ?? 0, x?.b ?? 0, settings);
  });
  // words the user set to learning/unknown while this card was on screen count as tapped culprits
  const marked = [...marks.values()].filter((m) => m.during && (m.status === "learning" || m.status === "unknown")).map((m) => m.lemma);
  const d = decideAnswer({ rating: e.rating, tap: e.blame, marked, lemmas, ps, target, settings });
  const result = d.eff === GOOD ? "good" : d.eff === HARD ? "hard" : "again";

  const stmts = [], demote = [], brought = [];
  const evRow = (lemma, outcome, share, da, db_) => {
    stmts.push(q(db, "INSERT INTO evidence (event_id, lemma, sentence_id, at, outcome, share, da, db) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
      e.id, lemma, e.sentenceId, e.at, outcome, share, da, db_));
    stmts.push(q(db, `INSERT INTO word_evidence (lemma, a, b, n_good, n_blamed, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      ON CONFLICT (lemma) DO UPDATE SET a = a + excluded.a, b = b + excluded.b, n_good = n_good + excluded.n_good, n_blamed = n_blamed + excluded.n_blamed, updated_at = excluded.updated_at`,
    lemma, da, db_, outcome === "good" ? 1 : 0, outcome !== "good" && share >= MISS_SHARE ? 1 : 0, now));
  };
  if (d.eff === GOOD) for (const l of lemmas) evRow(l, "good", null, 1, 0);
  for (const b of d.blame) evRow(b.lemma, b.outcome, b.share, 0, b.share);

  for (const b of d.blame) {
    if (b.lemma === target) continue;
    const i = lemmas.indexOf(b.lemma);
    const row = cardRows[i];
    if (row) {
      if (b.share >= settings.blame_bring_share) {
        const at = now + settings.blame_bring_hours * 3600_000;
        if (row.due !== null && row.due > at) {
          brought.push(row.id);
          stmts.push(q(db, "UPDATE cards SET due = ?2, bring_due = ?2, bring_event = ?3, bring_at = ?4 WHERE id = ?1 AND fsrs_json IS NOT NULL", row.id, at, e.id, e.at));
        }
      }
      continue;
    }
    // no cards: a known word whose estimate fell below the threshold becomes learning, unless the user already did it
    const st = stateAt(vocab, marks, b.lemma);
    if (st?.status !== "known" || marks.has(b.lemma)) continue;
    const x = ev.get(b.lemma);
    const est = estimateOf(priorFor(st, settings), x?.a ?? 0, (x?.b ?? 0) + b.share, settings);
    const misses = (x?.n_blamed ?? 0) + (b.share >= MISS_SHARE ? 1 : 0);
    if (est < settings.blame_demote_below && misses >= settings.blame_min_misses) demote.push({ lemma: b.lemma, from: st.status, estimate: est, misses });
  }

  const culprits = d.blame.map((b) => ({ lemma: b.lemma, share: Math.round(b.share * 1000) / 1000 }));
  const tap = e.blame ? (e.blame.kind === "word" ? `word:${e.blame.lemma}` : e.blame.kind) : null;
  stmts.push(q(db, "INSERT OR REPLACE INTO answer_blame (event_id, card_id, at, result, tap, detail) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    e.id, card.id, e.at, result, tap, JSON.stringify({ shares: culprits, demoted: demote.map((x) => x.lemma), brought, marks: [...marks.values()] })));

  return {
    eff: d.eff, result, culprits, demoted: demote.map((x) => x.lemma), brought, stmts,
    async after() {
      for (const x of demote) {
        if (!(await enqueueStatus(env, x.lemma, "learning", "blame")) || env.VOCAB_WRITE !== "on") continue; // (a dry run changes nothing, so the Changes log has nothing to show)
        const prev = await rowsOf(q(db, `SELECT sentence_id FROM evidence WHERE lemma = ?1 AND undone = 0 AND db > 0 AND share >= ?2 ORDER BY id DESC LIMIT 3`, x.lemma, MISS_SHARE));
        const ids = prev.map((r) => r.sentence_id).filter(Boolean);
        const kos = ids.length ? await rowsOf(q(db, "SELECT id, ko FROM sentences WHERE id IN (SELECT value FROM json_each(?1))", JSON.stringify(ids))) : [];
        const koBy = new Map(kos.map((k) => [k.id, k.ko]));
        const list = ids.map((id) => ({ id, ko: koBy.get(id) ?? "" })).filter((k) => k.ko);
        await db.prepare(`INSERT INTO status_changes (at, lemma, from_status, to_status, kind, source, why, detail, event_id) VALUES (?1, ?2, ?3, 'learning', 'demotion', 'blame', ?4, ?5, ?6)`)
          .bind(now, x.lemma, x.from, demotionWhy(x.misses, list.map((k) => k.ko), x.estimate), JSON.stringify({ estimate: x.estimate, misses: x.misses, sentences: list }), e.id).run();
      }
    },
  };
}

/** Reverses what an answer did (undo of that review): evidence, brought-forward cards (the caller recomputes `cardIds`), and a
 *  demotion: still pending in the outbox -> deleted; already sent -> the old status written back while the word is still learning
 *  from that change. Returns the card ids to recompute. Never throws on a missing record (the answer had no blame). */
export async function reverseAnswer(env, eventId) {
  const db = env.DB;
  const [evs, ab, changes] = await Promise.all([
    rowsOf(q(db, "SELECT id, lemma, da, db, outcome, share FROM evidence WHERE event_id = ?1 AND undone = 0", eventId)),
    q(db, "SELECT detail FROM answer_blame WHERE event_id = ?1", eventId).first(),
    rowsOf(q(db, "SELECT id, lemma, from_status FROM status_changes WHERE event_id = ?1 AND source = 'blame' AND undone_at IS NULL", eventId)),
  ]);
  if (!ab) return [];
  const now = Date.now();
  const stmts = [];
  for (const r of evs) {
    stmts.push(q(db, "UPDATE word_evidence SET a = MAX(a - ?2, 0), b = MAX(b - ?3, 0), n_good = MAX(n_good - ?4, 0), n_blamed = MAX(n_blamed - ?5, 0) WHERE lemma = ?1",
      r.lemma, r.da, r.db, r.outcome === "good" ? 1 : 0, r.outcome !== "good" && r.share >= MISS_SHARE ? 1 : 0));
  }
  if (evs.length) stmts.push(q(db, "UPDATE evidence SET undone = 1 WHERE event_id = ?1", eventId));
  const brought = JSON.parse(ab.detail ?? "{}").brought ?? [];
  for (const id of brought) stmts.push(q(db, "UPDATE cards SET bring_due = NULL, bring_event = NULL, bring_at = NULL WHERE id = ?1 AND bring_event = ?2", id, eventId));
  for (const c of changes) stmts.push(q(db, "UPDATE status_changes SET undone_at = ?2 WHERE id = ?1", c.id, now));
  if (stmts.length) await db.batch(stmts);
  for (const c of changes) {
    const last = await q(db, "SELECT id, sent_at FROM status_outbox WHERE lemma = ?1 AND reason = 'blame' ORDER BY id DESC LIMIT 1", c.lemma).first();
    if (last && last.sent_at === null) { await q(db, "DELETE FROM status_outbox WHERE id = ?1", last.id).run(); continue; }
    const cur = (await loadVocab(db)).get(c.lemma);
    if (cur?.status === "learning" && c.from_status) { try { await enqueueStatus(env, c.lemma, c.from_status, "undo", { force: true }); } catch (err) { console.error("undo write-back failed", err); } }
  }
  return brought;
}

/** Cron: bounded history. Aggregates in word_evidence stay. */
export async function pruneBlame(db, keepDays = 365, now = Date.now()) {
  const d60 = now - 60 * 86400_000;
  await db.batch([
    q(db, "DELETE FROM evidence WHERE at < ?1", d60),
    q(db, "DELETE FROM evidence WHERE id <= (SELECT MAX(id) FROM evidence) - 20000"),
    q(db, "DELETE FROM answer_blame WHERE at < ?1", d60),
    q(db, "DELETE FROM status_changes WHERE at < ?1", now - keepDays * 86400_000),
    q(db, "DELETE FROM status_changes WHERE id <= (SELECT MAX(id) FROM status_changes) - 5000"),
  ]);
}

// ---------- routes: the Changes log and a word's evidence ----------

const changeOut = (r) => ({
  id: r.id, at: r.at, lemma: r.lemma, from: r.from_status, to: r.to_status, kind: r.kind, source: r.source, why: r.why,
  detail: r.detail ? JSON.parse(r.detail) : null, eventId: r.event_id, undoneAt: r.undone_at,
});

/** GET /changes: newest first, `kind` demotion|promotion|all, `before` = an id to page from. One index read of at most limit+1 rows. */
export async function listChanges(db, { kind = "all", limit = 50, before = null }) {
  if (!["all", "demotion", "promotion"].includes(kind)) throw new HttpError(400, "kind must be all, demotion or promotion");
  const where = [], args = [];
  if (kind !== "all") { args.push(kind); where.push(`kind = ?${args.length}`); }
  if (before !== null) { args.push(before); where.push(`id < ?${args.length}`); }
  args.push(limit + 1);
  const rows = await rowsOf(db.prepare(`SELECT * FROM status_changes ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?${args.length}`).bind(...args));
  return { changes: rows.slice(0, limit).map(changeOut), more: rows.length > limit };
}

/** POST /changes/:id/revert: writes the old status back (setWordState), marks the row undone, resets the word's evidence so its prior
 *  returns and logs a 'revert' row. 404 unknown id, 409 already reverted, 502 (nothing changed) when the vocab write fails. */
export async function revertChange(env, id) {
  const db = env.DB;
  const row = await q(db, "SELECT * FROM status_changes WHERE id = ?1", id).first();
  if (!row) throw new HttpError(404, "no such change");
  if (row.undone_at !== null) throw new HttpError(409, "already reverted");
  const to = row.from_status ?? "unknown";
  if (!WORD_STATUSES.includes(to)) throw new HttpError(400, `cannot restore ${to}`);
  const result = await setWordState(env, row.lemma, to, HttpError);
  const now = Date.now();
  await db.batch([
    q(db, "UPDATE status_changes SET undone_at = ?2 WHERE id = ?1", id, now),
    q(db, "DELETE FROM word_evidence WHERE lemma = ?1", row.lemma),
    q(db, "DELETE FROM status_outbox WHERE lemma = ?1 AND sent_at IS NULL", row.lemma),
    q(db, `INSERT INTO status_changes (at, lemma, from_status, to_status, kind, source, why, detail, event_id, undone_at)
      VALUES (?1, ?2, ?3, ?4, ?5, 'revert', ?6, ?7, NULL, ?1)`, now, row.lemma, row.to_status, to, to === "known" ? "promotion" : "demotion",
    `Reverted by you: ${row.lemma} back to ${to}`, JSON.stringify({ reverts: id })),
  ]);
  return { id, reverted: true, lemma: row.lemma, status: to, applied: result.applied, dry: !!result.dry };
}

/** GET /words/:lemma/evidence: the estimate with where it comes from, the stored evidence and the last 5 evidence events. */
export async function wordEvidence(env, lemma, settings) {
  const db = env.DB;
  const [vocab, cards, we, evs] = await Promise.all([
    loadVocab(db), cardMap(db),
    q(db, "SELECT a, b, n_good, n_blamed FROM word_evidence WHERE lemma = ?1", lemma).first(),
    rowsOf(q(db, "SELECT id, event_id, sentence_id, at, outcome, share, undone FROM evidence WHERE lemma = ?1 ORDER BY id DESC LIMIT 5", lemma)),
  ]);
  const row = vocab.get(lemma);
  const prior = priorFor(row, settings), a = we?.a ?? 0, b = we?.b ?? 0;
  const card = cardOf(cards, lemma);
  let estimate = estimateOf(prior, a, b, settings), source = we ? "evidence" : "prior";
  if (card) {
    estimate = Math.min(1, Math.max(0, scheduler(settings).retrievability(cardFromJson(card.fsrs_json), new Date(), false)));
    source = "card";
  }
  const ids = evs.map((r) => r.sentence_id).filter(Boolean);
  const kos = ids.length ? await rowsOf(q(db, "SELECT id, ko FROM sentences WHERE id IN (SELECT value FROM json_each(?1))", JSON.stringify(ids))) : [];
  const koBy = new Map(kos.map((k) => [k.id, k.ko]));
  return {
    lemma, estimate, source, card: card ? card.kind : null, prior, priorVia: row ? (row.status === "known" ? row.via : row.status) : "unknown",
    evidence: we ? { a, b, good: we.n_good, blamed: we.n_blamed } : { a: 0, b: 0, good: 0, blamed: 0 },
    events: evs.map((r) => ({ id: r.id, at: r.at, sentenceId: r.sentence_id, ko: koBy.get(r.sentence_id) ?? null, outcome: r.outcome, share: r.share, undone: !!r.undone })),
  };
}
