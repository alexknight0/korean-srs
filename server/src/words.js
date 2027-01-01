// The Words page: which learning words are being studied, queued, waiting for sentences or have problems.
// Pure logic (no D1), so it can be unit tested.

import { dayKey, learnPriority } from "./queue.js";

/** A variant (one sense of a word) has the key '<base lemma>#<sense>'; the base lemma never contains '#'. */
export const isVariantKey = (key) => String(key).includes("#");
export const baseOf = (key) => { const i = String(key).indexOf("#"); return i < 0 ? key : key.slice(0, i); };
export const senseIdOf = (key) => { const i = String(key).indexOf("#"); return i < 0 ? null : key.slice(i + 1); };

/** A word with fewer servable sentences than this is flagged. */
export const FEW_SENTENCES = 3;
const DAY = 86_400_000;
const NO_SENTENCES = { servable: 0, with_audio: 0, without_audio: 0, bad: 0 };
/** Generation stages of a word a running run is still working on. */
export const CREATING_STAGES = ["queued", "sentences", "audio", "uploading"];
const ISSUE_ORDER = ["suspended", "sentences_failed", "few_sentences", "no_sentences", "no_cards"];

/** learning: Set of lemmas the vocab API has as learning; words: rows of `words` (lemma, english, base, sense_gloss, state, reason,
 *  priority, created_at); cards: rows of `cards` (lemma, kind, state, due, reps, lapses); sentences: Map lemma ->
 *  {servable, with_audio, without_audio, bad}; newLeft: new cards still allowed today; gen: Map lemma -> {stage, n, total, reason}
 *  of the newest generation run (see syncruns.js); priorities: Map lemma -> {priority, priority_source} from the vocab cache; perSense: Map lemma -> Map(sense gloss | null -> {n, audio}) of active sentences.
 *  Returns { counts, studying, next, waiting, problems }. */
/** A sense with less than this percent of a word's everyday use gets no sentences written and is rarely played (same number as
 *  tools/senses.mjs MIN_SHARE). */
export const MIN_SHARE = 10;

/** Map sense gloss -> share (percent) of a word's `senses` JSON (a string or the parsed list), or null when the word has no list
 *  or any sense lacks a share (then senses are treated as equal, as before shares existed). */
export function senseShares(senses) {
  let list = senses;
  if (typeof senses === "string") { try { list = JSON.parse(senses); } catch { return null; } }
  if (!Array.isArray(list) || list.length < 2 || !list.every((x) => x && Number.isInteger(x.share))) return null;
  return new Map(list.map((x) => [x.g, x.share]));
}

/** An ordinary word that spreads over senses: { items: [{ gloss, n, audio, share }], unassigned: { n, audio } } (active sentences per sense gloss; share = percent of everyday use or null before it was estimated;
 *  `unassigned` = sentences written with no sense). null for a variant, a word without a senses list and a word not in Malmun. */
export function senseStats(w, counts) {
  if (!w || w.base || !w.senses) return null;
  let list;
  try { list = JSON.parse(w.senses); } catch { return null; }
  if (!Array.isArray(list) || !list.length) return null;
  const c = counts ?? new Map();
  const glosses = list.map((x) => x.g);
  for (const g of c.keys()) if (g !== null && !glosses.includes(g)) glosses.push(g);
  return {
    items: glosses.map((gloss) => ({ gloss, n: c.get(gloss)?.n ?? 0, audio: c.get(gloss)?.audio ?? 0, share: list.find((x) => x.g === gloss)?.share ?? null })),
    unassigned: { n: c.get(null)?.n ?? 0, audio: c.get(null)?.audio ?? 0 },
  };
}

export function groupWords({ learning, words, cards, sentences, now, settings, newLeft, gen = new Map(), perSense = new Map(), running = false, priorities = new Map() }) {
  const wordBy = new Map(words.map((w) => [w.lemma, w]));
  const cardsBy = new Map();
  for (const c of cards) (cardsBy.get(c.lemma) ?? cardsBy.set(c.lemma, []).get(c.lemma)).push(c);
  const sentOf = (lemma) => sentences.get(lemma) ?? NO_SENTENCES;
  // A card switched off (cards.suspended, "spelling off") is not part of the word's cards for the queue, the groups and the due time.
  const activeOf = (lemma) => (cardsBy.get(lemma) ?? []).filter((c) => !c.suspended);
  const introduced = (lemma) => activeOf(lemma).some((c) => c.state !== 0);
  const spellingOff = (lemma) => (cardsBy.get(lemma) ?? []).some((c) => c.kind === "spelling" && c.suspended);

  // Queue order of the words still to start (same order as the study queue: move-to-front rank, learning priority, creation time, lemma).
  const waitingToStart = words.filter((w) => w.state !== "suspended" && activeOf(w.lemma).length && !introduced(w.lemma))
    .sort((a, b) => b.priority - a.priority || learnPriority(b) - learnPriority(a) || a.created_at - b.created_at || (a.lemma < b.lemma ? -1 : 1));
  // Cards of words already half started are served before any new word.
  let cardsAhead = 0;
  for (const w of words) {
    if (w.state === "suspended" || !introduced(w.lemma)) continue;
    cardsAhead += activeOf(w.lemma).filter((c) => c.state === 0).length;
  }
  const place = new Map();
  waitingToStart.forEach((w, i) => {
    let eta_days = null;
    if (settings.new_per_day > 0) eta_days = cardsAhead < newLeft ? 0 : 1 + Math.floor((cardsAhead - newLeft) / settings.new_per_day);
    place.set(w.lemma, {
      queue_position: i + 1, eta_days,
      eta_day: eta_days === null ? null : dayKey(now + eta_days * DAY, settings),
    });
    // spelling now, listening opens after (needs a sentence); with spelling off only the listening card counts
    cardsAhead += spellingOff(w.lemma) ? (sentOf(w.lemma).servable > 0 ? 1 : 0) : sentOf(w.lemma).servable > 0 ? 2 : 1;
  });

  const listed = new Set(learning);
  for (const w of words) if (w.state === "suspended") listed.add(w.lemma);

  const out = { studying: [], next: [], waiting: [], problems: [] };
  for (const lemma of listed) {
    const w = wordBy.get(lemma);
    const cs = (cardsBy.get(lemma) ?? []).map((c) => ({
      kind: c.kind, state: c.state, due: c.state === 0 ? null : c.due, reps: c.reps, lapses: c.lapses, suspended: !!c.suspended,
    })).sort((a, b) => (a.kind < b.kind ? 1 : -1)); // spelling first
    const s = sentOf(lemma);
    const anyRows = s.with_audio + s.without_audio + s.bad > 0;
    const row = {
      lemma, base: w?.base ?? (isVariantKey(lemma) ? baseOf(lemma) : null), sense_gloss: w?.sense_gloss ?? null,
      english: w?.english ?? "", in_malmun: !!w, vocab_status: learning.has(lemma) ? "learning" : null,
      state: w?.state ?? null, reason: w?.reason ?? null, priority: w?.priority ?? 0,
      // the vocab API's learning priority (1..10, null = it sent none; the queue then counts 5) and whether it is the automatic default or chosen
      learn_priority: priorities.get(lemma)?.priority ?? null, priority_source: priorities.get(lemma)?.priority_source ?? null,
      cards: cs, spelling_off: spellingOff(lemma), sentences: { ...s }, issue: null, gen: gen.get(lemma) ?? null,
      queue_position: null, eta_day: null, eta_days: null, ...(place.get(lemma) ?? {}),
      senses: senseStats(w, perSense.get(lemma)),
    };
    let group;
    if (w?.state === "suspended") { group = "problems"; row.issue = "suspended"; }
    else if (!w) { group = "waiting"; row.issue = "no_cards"; }
    else if (introduced(lemma)) {
      group = "studying";
      if (s.servable === 0) row.issue = anyRows ? "sentences_failed" : "no_sentences";
      else if (s.servable < FEW_SENTENCES) row.issue = "few_sentences";
    } else if (s.servable === 0) {
      if (anyRows) { group = "problems"; row.issue = "sentences_failed"; } else { group = "waiting"; row.issue = "no_sentences"; }
    } else if (s.servable < FEW_SENTENCES) { group = "problems"; row.issue = "few_sentences"; }
    else group = "next";
    // Segment (what the Words page shows): a word not started yet that the running run is working on is "creating".
    if (group === "studying") row.segment = cs.some((c) => !c.suspended && (c.state === 1 || c.state === 3)) ? "learning" : "review";
    else if (group === "problems") row.segment = row.issue === "suspended" ? "suspended" : "problems";
    else row.segment = group;
    if (running && row.segment !== "suspended" && w?.state !== "suspended" && group !== "studying" && row.gen && CREATING_STAGES.includes(row.gen.stage)) row.segment = "creating";
    out[group].push(row);
  }

  const dueOf = (r) => Math.min(...r.cards.filter((c) => c.state !== 0 && !c.suspended).map((c) => c.due));
  const byLemma = (a, b) => (a.lemma < b.lemma ? -1 : a.lemma > b.lemma ? 1 : 0);
  const byPos = (a, b) => (a.queue_position ?? Infinity) - (b.queue_position ?? Infinity) || byLemma(a, b);
  out.studying.sort((a, b) => dueOf(a) - dueOf(b) || byLemma(a, b));
  out.next.sort(byPos);
  out.waiting.sort(byPos);
  out.problems.sort((a, b) => ISSUE_ORDER.indexOf(a.issue) - ISSUE_ORDER.indexOf(b.issue) || byLemma(a, b));
  return {
    counts: { studying: out.studying.length, next: out.next.length, waiting: out.waiting.length, problems: out.problems.length, creating: [...out.next, ...out.waiting, ...out.problems].filter((r) => r.segment === "creating").length, learning_in_vocab: learning.size },
    ...out,
  };
}

/** Id of a meaning of your own in the vocab API's variants: "c" + base 36 of the 32-bit FNV-1a (UTF-8 bytes) of the NFC, trimmed
 *  gloss. A copy of `customSense` in korean-dict's vocab.js, so a meaning made here is the same variant korean-dict makes
 *  ("Add my own meaning") and lists/removes. */
export function customSense(text) {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(String(text).normalize("NFC").trim())) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return "c" + h.toString(36);
}

const norm = (t) => String(t).normalize("NFC").trim().toLowerCase();
const parts = (t) => norm(t).split(/\s*;\s*/).filter(Boolean);
/** Is this variant (its gloss) the meaning `g` of a word? Equal ignoring case, or the variant's gloss is one of the meaning's
 *  `;`-separated parts (korean-dict's `kr<id>.<n>` variants carry one sense's English), or the other way round. */
export function glossMatches(meaningGloss, variantGloss) {
  const a = norm(meaningGloss), b = norm(variantGloss);
  if (!a || !b) return false;
  return a === b || parts(a).includes(b) || parts(b).includes(a);
}
