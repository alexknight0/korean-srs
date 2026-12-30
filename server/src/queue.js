// The study queue: app days, due cards, new-card limit, sibling burying.

/** The learning priority a word has when the vocab API sent none (an API without priorities, or a word it has not rated). */
export const NEUTRAL_PRIORITY = 5;
/** A word row's (or card's) vocab API priority, 1..10, higher is studied first. */
export const learnPriority = (x) => x.vocab_priority ?? x.learn_priority ?? NEUTRAL_PRIORITY;

const fmtCache = new Map();
function fmt(tz) {
  if (!fmtCache.has(tz)) {
    fmtCache.set(tz, new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }));
  }
  return fmtCache.get(tz);
}

/** App day as YYYY-MM-DD: the local date after shifting back by day_start_hour (day starts at 04:00). */
export function dayKey(ms, settings) {
  return fmt(settings.timezone).format(new Date(ms - settings.day_start_hour * 3600_000));
}

/** First instant after `now` that belongs to the next app day. */
export function nextDayStart(now, settings) {
  const key = dayKey(now, settings);
  let lo = now, hi = now + 26 * 3600_000; // a day is never longer than this
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (dayKey(mid, settings) === key) lo = mid; else hi = mid;
  }
  return hi;
}

/** First instant of the app day containing `now`. */
export function dayStart(now, settings) {
  const key = dayKey(now, settings);
  let lo = now - 26 * 3600_000, hi = now;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (dayKey(mid, settings) === key) hi = mid; else lo = mid;
  }
  return hi;
}

/** Builds the study queue from plain data.
 *  cards: [{ id, lemma, kind, state, due, first_review_at, word_state, order, front, learn_priority }]  (front = the move-to-front rank, learn_priority = the vocab API's 1..10 or null)
 *  reviewedToday: Map lemma -> Set(kinds with a live non-passive review today)
 *  introducedToday: cards whose first live review was today (against the limit)
 *  hasSentence(lemma): a servable sentence exists
 *  kind: 'spelling' | 'listening' to study only that kind (siblings are then not buried, since the other kind
 *        is not being studied in this session); omitted = both kinds with sibling burying.
 *  Returns { learning, review, fresh, needsSentences:[lemma], newLimit, newLeft }. */
export function buildQueue({ cards, now, settings, extraNew = 0, reviewedToday, introducedToday, hasSentence, kind = null }) {
  const endOfDay = nextDayStart(now, settings);
  const learning = [], review = [], fresh = [];
  const needs = new Set();
  const byLemma = new Map(); // the cards that take part (a card switched off with cards.suspended counts as absent for its sibling)
  const switchedOff = new Set(); // ids of the cards that are off
  for (const c of cards) {
    if (c.suspended) { switchedOff.add(c.id); continue; }
    (byLemma.get(c.lemma) ?? byLemma.set(c.lemma, []).get(c.lemma)).push(c);
  }

  const reviewedKinds = (lemma) => reviewedToday.get(lemma) ?? new Set();
  for (const c of cards) {
    if (c.word_state === "suspended" || c.suspended) continue;
    if (kind && c.kind !== kind) continue;
    const sibKind = c.kind === "spelling" ? "listening" : "spelling";
    const kinds = reviewedKinds(c.lemma);
    // Bury: the other card of this word was reviewed today and this one was not.
    if (!kind && kinds.has(sibKind) && !kinds.has(c.kind) && !switchedOff.has(`${c.lemma}:${sibKind}`)) continue;
    const usable = c.kind !== "listening" || hasSentence(c.lemma);
    if (c.state === 0) {
      // A new word starts with its spelling card; listening opens once spelling has been introduced. Studying
      // listening only (on a walk), a new word can start with its listening card.
      if (c.kind === "listening" && kind !== "listening") {
        const sib = (byLemma.get(c.lemma) ?? []).find((x) => x.kind === "spelling");
        if (!sib ? !switchedOff.has(`${c.lemma}:spelling`) : sib.state === 0) continue; // (spelling off: listening may open first)
      }
      if (!usable) { needs.add(c.lemma); continue; }
      fresh.push(c);
    } else if (c.state === 1 || c.state === 3) {
      // learn-ahead: steps due within 20 minutes are offered now (the client waits for the due time)
      if (c.due <= now + 20 * 60_000) { if (usable) learning.push(c); else needs.add(c.lemma); }
    } else if (c.due <= endOfDay) {
      if (usable) review.push(c); else needs.add(c.lemma);
    }
  }
  learning.sort((a, b) => a.due - b.due);
  review.sort((a, b) => a.due - b.due);
  // Finish words already started (spelling introduced) before starting new ones.
  const started = (c) => { const sib = (byLemma.get(c.lemma) ?? []).find((x) => x.id !== c.id); return sib && sib.state !== 0 ? 0 : 1; };
  // New cards: words already started, then a word moved to the front, then higher learning priority; ties keep the given order.
  fresh.sort((a, b) => started(a) - started(b) || (b.front ?? 0) - (a.front ?? 0) || learnPriority(b) - learnPriority(a) || a.order - b.order || (a.kind === "spelling" ? -1 : 1));
  const newLimit = settings.new_per_day + extraNew;
  const newLeft = Math.max(0, newLimit - introducedToday);
  return { learning, review, fresh: fresh.slice(0, newLeft), freshAvailable: fresh.length, needsSentences: [...needs], newLimit, newLeft };
}
