// Known/learning decision with hysteresis, so a word does not flap between the two.

/** cards: { spelling: {introduced, stability}, listening: {...} } (introduced = has a live review).
 *  vocabStatus: known | learning | ignored | unknown | null (what the vocab API holds now).
 *  Returns 'known', 'learning' or null (leave it alone). */
export function decide(cards, vocabStatus, settings) {
  const s = cards.spelling, l = cards.listening;
  if (vocabStatus === "ignored") return null; // never touch ignored
  if (!s?.introduced && !l?.introduced) return null;
  const both = s?.introduced && l?.introduced;
  if (vocabStatus === "known") {
    // Demote only once both cards exist, and only if EITHER has fallen below the revert level.
    if (both && (s.stability < settings.revert_threshold || l.stability < settings.revert_threshold)) return "learning";
    return null;
  }
  if (both && s.stability >= settings.known_threshold && l.stability >= settings.known_threshold) return "known";
  // Introduced but not known yet: make sure the vocab API calls it learning (only when it has no opinion).
  if (vocabStatus === "learning") return null;
  return "learning";
}
