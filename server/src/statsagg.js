// Anki-style statistics. buildAgg turns the review log into per-day buckets (cached in D1 meta, independent of "now");
// the other functions cut windows from it or read the cards' current state.

import { fsrs, generatorParameters } from "ts-fsrs";
import { cardFromJson, replayTimeline, YOUNG_DAYS } from "./fsrs.js";
import { dayKey, nextDayStart } from "./queue.js";

export const STATS_AGG_VERSION = 1;
export const KINDS = ["spelling", "listening"];
export const TYPES = ["learning", "young", "mature", "relearning"];
export const INTERVAL_EDGES = [1, 2, 3, 4, 5, 6, 7, 8, 11, 15, 22, 31, 61, 91, 181, 366];
const DAY = 86400_000;
const FUTURE_DAYS = 366;

const hourFmt = new Map();
function hourOf(ms, tz) {
  if (!hourFmt.has(tz)) hourFmt.set(tz, new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "numeric", hourCycle: "h23" }));
  return Number(hourFmt.get(tz).format(new Date(ms))) % 24;
}

const kindOfCard = (id) => id.slice(id.lastIndexOf(":") + 1);
const emptyKind = () => ({ learning: [0, 0], young: [0, 0], mature: [0, 0], relearning: [0, 0], ms: 0, timed: 0, added: 0 });

/** events: every row of `reviews` (id, card_id, kind, rating, at, undoes, received_at, ms).
 *  Returns { daily: [{ day, spelling: {learning:[good,again],..., ms, timed, added, cards}, listening }] sorted by day,
 *            hourly: { spelling: {reviews[24], good[24]}, ... }, since: earliest live answer with ms | null }. */
export function buildAgg(events, settings) {
  const byCard = new Map();
  for (const e of events) {
    if (!KINDS.includes(kindOfCard(e.card_id))) continue;
    (byCard.get(e.card_id) ?? byCard.set(e.card_id, []).get(e.card_id)).push(e);
  }
  const days = new Map();
  const hourly = Object.fromEntries(KINDS.map((k) => [k, { reviews: new Array(24).fill(0), good: new Array(24).fill(0) }]));
  let since = null;
  for (const [cardId, evs] of byCard) {
    const kind = kindOfCard(cardId);
    for (const t of replayTimeline(evs, settings)) {
      if (t.kind !== "review") continue;
      const d = dayKey(t.at, settings);
      const day = days.get(d) ?? days.set(d, { day: d, cardSets: { spelling: new Set(), listening: new Set() }, spelling: emptyKind(), listening: emptyKind() }).get(d);
      const k = day[kind];
      k[t.type][t.rating === 3 ? 0 : 1]++;
      day.cardSets[kind].add(cardId);
      if (t.ms !== null) { k.ms += t.ms; k.timed++; if (since === null || t.at < since) since = t.at; }
      const h = hourOf(t.at, settings.timezone);
      hourly[kind].reviews[h]++;
      if (t.rating === 3) hourly[kind].good[h]++;
    }
  }
  const daily = [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1)).map((d) => {
    for (const k of KINDS) d[k].cards = d.cardSets[k].size;
    delete d.cardSets;
    return d;
  });
  return { daily, hourly, since };
}

const sumTypes = (k) => TYPES.reduce((n, t) => n + k[t][0] + k[t][1], 0);

/** Daily list for the response: cached buckets plus "new cards started" per day (from the cards' first_review_at), without the internal `cards`. */
export function dailyOut(agg, cards, settings) {
  const map = new Map(agg.daily.map((d) => [d.day, { day: d.day, spelling: { ...d.spelling }, listening: { ...d.listening } }]));
  for (const c of cards) {
    if (c.first_review_at === null || !KINDS.includes(c.kind)) continue;
    const d = dayKey(c.first_review_at, settings);
    const day = map.get(d) ?? map.set(d, { day: d, spelling: emptyKind(), listening: emptyKind() }).get(d);
    day[c.kind].added++;
  }
  return [...map.values()].sort((a, b) => (a.day < b.day ? -1 : 1)).map((d) => {
    for (const k of KINDS) delete d[k].cards;
    return d;
  });
}

export function todayOut(agg, now, settings) {
  const day = dayKey(now, settings);
  const d = agg.daily.find((x) => x.day === day);
  const out = { day };
  for (const kind of KINDS) {
    const k = d?.[kind] ?? emptyKind();
    const o = { cards: k.cards ?? 0, reviews: sumTypes(k), again: TYPES.reduce((n, t) => n + k[t][1], 0), ms: k.ms, timed: k.timed };
    for (const t of TYPES) o[t] = k[t][0] + k[t][1];
    out[kind] = o;
  }
  return out;
}

/** Young/mature [good, again] over windows ending today (Anki's "true retention": only review cards). */
export function trueRetention(agg, now, settings) {
  const from = (n) => dayKey(now - n * DAY, settings);
  const today = dayKey(now, settings), yesterday = from(1);
  const wins = {
    today: (d) => d === today, yesterday: (d) => d === yesterday,
    week: (d) => d >= from(6), month: (d) => d >= from(29), year: (d) => d >= from(364), all: () => true,
  };
  const out = {};
  for (const kind of KINDS) {
    out[kind] = {};
    for (const [name, inWin] of Object.entries(wins)) {
      const r = { young: [0, 0], mature: [0, 0] };
      for (const d of agg.daily) {
        if (!inWin(d.day)) continue;
        for (const t of ["young", "mature"]) { r[t][0] += d[kind][t][0]; r[t][1] += d[kind][t][1]; }
      }
      out[kind][name] = r;
    }
  }
  return out;
}

const binOf = (v, edges) => { let i = 0; while (i + 1 < edges.length && v >= edges[i + 1]) i++; return i; };
const sched = (c) => { try { return JSON.parse(c.fsrs_json).scheduled_days ?? 0; } catch { return 0; } };

/** Sections that read the cards' current state. cards: [{ kind, state, due, fsrs_json, wstate }] (suspended included). */
export function cardSections(cards, now, settings) {
  const f = fsrs(generatorParameters({ enable_fuzz: false, request_retention: settings.desired_retention }));
  const end = nextDayStart(now, settings);
  const zero = () => ({ new: 0, learning: 0, relearning: 0, young: 0, mature: 0, suspended: 0 });
  const counts = {}, future = {}, intervals = {}, mem = {}, avg = {};
  const dEdges = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const rEdges = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  for (const k of KINDS) {
    counts[k] = zero(); future[k] = new Array(FUTURE_DAYS).fill(0); intervals[k] = new Array(INTERVAL_EDGES.length).fill(0);
    mem[k] = { difficulty: new Array(10).fill(0), stability: new Array(INTERVAL_EDGES.length).fill(0), retrievability: new Array(10).fill(0) };
    avg[k] = { n: 0, difficulty: 0, stability: 0, retrievability: 0 };
  }
  for (const c of cards) {
    if (!KINDS.includes(c.kind)) continue;
    const k = c.kind;
    if (c.wstate === "suspended") { counts[k].suspended++; continue; }
    if (c.state === 0) { counts[k].new++; continue; }
    if (c.state === 1) counts[k].learning++;
    else if (c.state === 3) counts[k].relearning++;
    else if (sched(c) < YOUNG_DAYS) counts[k].young++;
    else counts[k].mature++;
    const idx = c.due < end ? 0 : 1 + Math.floor((c.due - end) / DAY);
    if (idx < FUTURE_DAYS) future[k][idx]++;
    if (c.state === 2) intervals[k][binOf(Math.max(1, sched(c)), INTERVAL_EDGES)]++;
    if (!c.fsrs_json) continue;
    let card;
    try { card = cardFromJson(c.fsrs_json); } catch { continue; }
    const r = card.last_review ? f.retrievability(card, new Date(now)) * 100 : 100;
    mem[k].difficulty[Math.min(9, Math.max(0, Math.floor(card.difficulty) - 1))]++;
    mem[k].stability[binOf(Math.max(1, card.stability), INTERVAL_EDGES)]++;
    mem[k].retrievability[Math.min(9, Math.max(0, Math.floor(r / 10)))]++;
    const a = avg[k];
    a.n++; a.difficulty += card.difficulty; a.stability += card.stability; a.retrievability += r;
  }
  for (const k of KINDS) {
    const a = avg[k];
    if (a.n) { a.difficulty /= a.n; a.stability /= a.n; a.retrievability /= a.n; }
  }
  return {
    card_counts: counts,
    future_due: { days: FUTURE_DAYS, ...future },
    intervals: { edges: INTERVAL_EDGES, ...intervals },
    memory: {
      difficulty: { edges: dEdges, ...Object.fromEntries(KINDS.map((k) => [k, mem[k].difficulty])) },
      stability: { edges: INTERVAL_EDGES, ...Object.fromEntries(KINDS.map((k) => [k, mem[k].stability])) },
      retrievability: { edges: rEdges, ...Object.fromEntries(KINDS.map((k) => [k, mem[k].retrievability])) },
      avg,
    },
  };
}
