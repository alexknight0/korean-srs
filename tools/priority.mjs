// Learning-word priority (1..10, 10 = first) in the generation tools: words are processed highest priority first.
// A capped run (--max-words / --max) takes words from the front of that order, so a word of priority 8-10 is never left behind
// to make room for a lower one. The vocab API owns the number; Malmun hands it on (/admin/pool `learn_priority`, /admin/vocab-snapshot `priorities`).

export const NEUTRAL = 5; // a word with no priority (an API without priorities) counts as 5

export const priorityOf = (n) => (Number.isInteger(n) && n >= 1 && n <= 10 ? n : NEUTRAL);

/** A copy of `list` ordered by priority, highest first; equal priorities keep their order. `get(item)` gives the raw priority. */
export const byPriority = (list, get) => list
  .map((item, i) => ({ item, i, p: priorityOf(get(item)) }))
  .sort((a, b) => b.p - a.p || a.i - b.i)
  .map((x) => x.item);
