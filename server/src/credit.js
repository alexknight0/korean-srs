// Passive credit: a Good listening review of a sentence also credits the other words in it.

/** others: Map lemma -> { introduced (has an introduced listening card), known (vocab status known),
 *  passiveToday (already has a live passive event today) }.
 *  Returns [{ lemma, rating }] of passive events to add. */
export function passiveCredits({ rating, targetLemma, sentenceLemmas, others, settings }) {
  if (rating === 1 && !settings.lose_credit_for_all_words) return []; // Again only hits the target
  const out = [];
  const seen = new Set();
  for (const lemma of sentenceLemmas) {
    if (lemma === targetLemma || seen.has(lemma)) continue;
    seen.add(lemma);
    const o = others.get(lemma);
    // Passive credit never introduces a new card and only goes to known words.
    if (!o || !o.introduced || !o.known || o.passiveToday) continue;
    out.push({ lemma, rating });
  }
  return out;
}
