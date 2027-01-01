// Which meanings a spelling prompt shows. A word's English is a list of terms ("interpretation; analysis", "interpretation, translation");
// the prompt shows at most MAX_SHOWN of them (a third only when nothing shorter can be told apart, see spellprompt.js). Pure: no imports.
// The full English stays on the card (answer page, popup, Words page); this is chosen when a batch is served, never stored.

export const MAX_SHOWN = 2, MAX_SHOWN_HARD = 3;
const MIN_SHARE = 10; // (same as words.js MIN_SHARE and tools/senses.mjs: a sense under this is rarely played and comes last)

/** Splits an English gloss into its terms: at top level (outside parentheses) on ; , / , trimmed, duplicates (ignoring case) dropped. */
export function splitMeanings(english) {
  const out = [], seen = new Set();
  let depth = 0, cur = "";
  const flush = () => {
    const t = cur.trim().replace(/\s+/g, " ");
    cur = "";
    if (t && !seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); out.push(t); }
  };
  for (const ch of String(english ?? "")) {
    if (ch === "(" || ch === "[") depth++;
    else if ((ch === ")" || ch === "]") && depth > 0) depth--;
    if (depth === 0 && (ch === ";" || ch === "," || ch === "/")) flush(); else cur += ch;
  }
  flush();
  return out;
}

function parseSenses(senses) {
  let list = senses;
  if (typeof senses === "string") { try { list = JSON.parse(senses); } catch { return null; } }
  return Array.isArray(list) && list.length && list.every((x) => x && typeof x.g === "string") ? list : null;
}

/** The ordered, distinct terms of a word. A variant (`variant` true) is its own gloss verbatim. A word that spreads over senses takes
 *  the senses by share (all senses need an integer share, else dictionary order; senses under MIN_SHARE last), the first new term of
 *  each sense first and the remaining terms after; any other word keeps its stored order. */
export function meaningTerms(english, senses, { variant = false } = {}) {
  if (variant) return [String(english)];
  const list = parseSenses(senses);
  if (list) {
    const idx = list.map((_, i) => i);
    if (list.every((x) => Number.isInteger(x.share))) {
      const rare = (i) => list[i].share < MIN_SHARE;
      idx.sort((a, b) => Number(rare(a)) - Number(rare(b)) || (rare(a) ? 0 : list[b].share - list[a].share) || a - b);
    }
    const per = idx.map((i) => splitMeanings(list[i].g));
    const terms = [], seen = new Set();
    const add = (t) => { if (!seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); terms.push(t); } };
    for (const ts of per) { const first = ts.find((t) => !seen.has(t.toLowerCase())); if (first) add(first); }
    for (const ts of per) ts.forEach(add);
    if (terms.length) return terms;
  }
  return splitMeanings(english);
}

/** The text a prompt shows for the first `n` terms; the original English unchanged when there are no more terms than that
 *  (short prompts such as "Shovel (tool)" are never rewritten). */
export function shownText(terms, n, english) {
  return terms.length <= n ? String(english) : terms.slice(0, n).join("; ");
}
