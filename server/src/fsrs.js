// FSRS scheduling by replaying a card's review log with ts-fsrs. The log (reviews table) is the
// truth; a card's cached state is always `replay(events)`. The pressed rating is Again (1) or Good (3); `eff` (blame, src/blame.js)
// can make an Again a Hard (2), and replay follows `eff ?? rating`.

import { createEmptyCard, fsrs, generatorParameters } from "ts-fsrs";

export const AGAIN = 1;
export const HARD = 2;
export const GOOD = 3;
const valid = (r) => r === AGAIN || r === HARD || r === GOOD;
/** The rating the scheduler uses for an event row. */
export const effRating = (e) => e.eff ?? e.rating;

export function scheduler(settings) {
  return fsrs(generatorParameters({
    enable_short_term: true,
    enable_fuzz: false, // no randomness: every device and every replay must agree
    learning_steps: settings.learning_steps,
    request_retention: settings.desired_retention,
  }));
}

/** Order used everywhere: time of the review, then arrival, then id. */
export function sortEvents(events) {
  return [...events].sort((a, b) =>
    (a.at - b.at) || ((a.received_at ?? 0) - (b.received_at ?? 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Ids of events that no longer count: the target of an undo. An undo of an undo is rejected
 *  (it cancels nothing), and an undo whose target is missing yet (arrives later) cancels nothing yet. */
export function cancelledIds(events) {
  const byId = new Map(events.map((e) => [e.id, e]));
  const out = new Set();
  for (const e of events) {
    if (e.kind !== "undo" || !e.undoes) continue;
    const target = byId.get(e.undoes);
    if (target && target.kind !== "undo") out.add(target.id);
  }
  return out;
}

export function cardToJson(card) {
  return JSON.stringify({ ...card, due: card.due.toISOString(), last_review: card.last_review ? card.last_review.toISOString() : null });
}

export function cardFromJson(text) {
  const c = JSON.parse(text);
  return { ...c, due: new Date(c.due), last_review: c.last_review ? new Date(c.last_review) : undefined };
}

/** Replays one card's events (any order, duplicates must already be removed).
 *  Returns the cache columns plus `live`, the non-cancelled review/passive events in order. */
export function replay(events, settings, cardEpoch = 0) {
  const f = scheduler(settings);
  const sorted = sortEvents(events);
  const cancelled = cancelledIds(sorted);
  let card = createEmptyCard(new Date(cardEpoch));
  let first = null;
  const live = [];
  for (const e of sorted) {
    if (e.kind === "undo" || cancelled.has(e.id)) continue;
    const rating = effRating(e);
    if (!valid(rating)) continue;
    card = f.repeat(card, new Date(e.at))[rating].card;
    if (first === null && e.kind === "review") first = e.at;
    live.push(e);
  }
  const introduced = live.length > 0;
  return {
    card,
    introduced,
    fsrs_json: introduced ? cardToJson(card) : null,
    due: introduced ? card.due.getTime() : null,
    stability: introduced ? card.stability : 0,
    state: introduced ? card.state : 0,
    reps: card.reps,
    lapses: card.lapses,
    last_review: introduced && card.last_review ? card.last_review.getTime() : null,
    // 'passive' rows are legacy (shared credit was removed); none are written any more. They never introduce a card.
    first_review_at: first,
    live,
  };
}

/** What the card would become after Good, Hard and Again, for the client's buttons and offline play. */
export function preview(cardRow, now, settings) {
  const f = scheduler(settings);
  const card = cardRow.fsrs_json ? cardFromJson(cardRow.fsrs_json) : createEmptyCard(new Date(now));
  const r = f.repeat(card, new Date(now));
  // `in` is the wait in ms from `now`: clients label buttons with it, so "10m" does not drift to "9m" while the card is on screen.
  const one = (g) => ({ due: r[g].card.due.getTime(), state: r[g].card.state, stability: r[g].card.stability, in: r[g].card.due.getTime() - now });
  return { good: one(GOOD), hard: one(HARD), again: one(AGAIN) };
}

export const YOUNG_DAYS = 21;

/** Replays one card's events (as `replay`) and returns each live answer with the card type it had BEFORE the answer:
 *  learning (new or in learning steps), relearning, young (review card scheduled < 21 d) or mature (>= 21 d).
 *  Returns [{ id, card_id, kind, rating, at, ms, type }] in replay order. Undone events and undos are left out. */
export function replayTimeline(events, settings) {
  const f = scheduler(settings);
  const sorted = sortEvents(events);
  const cancelled = cancelledIds(sorted);
  let card = createEmptyCard(new Date(sorted.length ? sorted[0].at : 0));
  const out = [];
  for (const e of sorted) {
    if (e.kind === "undo" || cancelled.has(e.id)) continue;
    const rating = effRating(e);
    if (!valid(rating)) continue;
    const type = card.state === 3 ? "relearning" : card.state === 2 ? (card.scheduled_days < YOUNG_DAYS ? "young" : "mature") : "learning";
    out.push({ id: e.id, card_id: e.card_id, kind: e.kind, rating: e.rating, at: e.at, ms: e.ms ?? null, type });
    card = f.next(card, new Date(e.at), rating).card;
  }
  return out;
}
