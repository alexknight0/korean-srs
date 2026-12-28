// Known/learning decision with hysteresis, so a word does not flap between the two.

/** cards: { spelling: {introduced, stability}, listening: {...} } (introduced = has a live review). A kind that is switched off
 *  for the word (cards.suspended, "spelling off") is left out, and the card that remains decides alone.
 *  vocabStatus: known | learning | ignored | unknown | null (what the vocab API holds now).
 *  Returns 'known', 'learning' or null (leave it alone). */
export function decide(cards, vocabStatus, settings) {
  const s = cards.spelling, l = cards.listening;
  if (vocabStatus === "ignored") return null; // never touch ignored
  if (!s?.introduced && !l?.introduced) return null;
  const cs = [s, l].filter(Boolean);
  const both = cs.every((c) => c.introduced); // (every card that takes part; at least one is introduced here)
  if (vocabStatus === "known") {
    // Demote only once both cards exist, and only if EITHER has fallen below the revert level.
    if (both && cs.some((c) => c.stability < settings.revert_threshold)) return "learning";
    return null;
  }
  if (both && cs.every((c) => c.stability >= settings.known_threshold)) return "known";
  // Introduced but not known yet: make sure the vocab API calls it learning (only when it has no opinion).
  if (vocabStatus === "learning") return null;
  return "learning";
}
