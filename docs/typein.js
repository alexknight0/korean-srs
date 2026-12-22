// Type-in grading and the syllable diff. The same algorithm (and the same cases in
// shared/typein-cases.json) is implemented again in the Android app, so keep them identical.

/** NFC, trim, collapse runs of whitespace to one space. */
export function normalize(s) {
  return String(s ?? "").normalize("NFC").trim().replace(/\s+/g, " ");
}

/** Exact match of the whole typed word after normalising both sides. Spaces do not count, so a phrase
 *  (자체 휴강) is right typed with or without its space. */
export function grade(typed, answer) {
  return normalize(typed).replace(/ /g, "") === normalize(answer).replace(/ /g, "");
}

/**
 * Syllable-level diff of the typed text against the answer (both normalised, one character per
 * Hangul syllable; a space is a character too). Returns ops in answer order as [op, typed, answer]:
 *   ok       typed and answer syllable are the same
 *   wrong    a typed syllable stands where a different answer syllable belongs
 *   missing  an answer syllable that was not typed (typed is "")
 *   extra    a typed syllable that has no place in the answer (answer is "")
 * Alignment: longest common subsequence; backtracking from the end prefers to skip an answer
 * syllable over a typed one when the table is tied. Between two matched syllables, the unmatched
 * typed and answer syllables are paired by position as `wrong`; the leftover ones are `extra`
 * (typed longer) or `missing` (answer longer).
 */
export function diff(typed, answer) {
  const t = [...normalize(typed)];
  const a = [...normalize(answer)];
  const dp = Array.from({ length: a.length + 1 }, () => new Array(t.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= t.length; j++) {
      dp[i][j] = a[i - 1] === t[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  const pairs = []; // matched [answerIndex, typedIndex], built backwards
  for (let i = a.length, j = t.length; i > 0 && j > 0;) {
    if (a[i - 1] === t[j - 1]) { pairs.push([i - 1, j - 1]); i--; j--; }
    else if (dp[i - 1][j] >= dp[i][j - 1]) i--;
    else j--;
  }
  pairs.reverse();
  pairs.push([a.length, t.length]); // sentinel closes the last gap
  const ops = [];
  let ai = 0, ti = 0;
  for (const [ma, mt] of pairs) {
    const ga = a.slice(ai, ma), gt = t.slice(ti, mt);
    for (let k = 0; k < Math.max(ga.length, gt.length); k++) {
      if (k < ga.length && k < gt.length) ops.push(["wrong", gt[k], ga[k]]);
      else if (k < gt.length) ops.push(["extra", gt[k], ""]);
      else ops.push(["missing", "", ga[k]]);
    }
    if (ma < a.length) ops.push(["ok", a[ma], a[ma]]);
    ai = ma + 1; ti = mt + 1;
  }
  return ops;
}

/** Renders ops as DOM nodes: the typed answer with wrong/extra marked, and the correct answer with missing marked. */
export function renderDiff(ops) {
  const typed = document.createElement("div");
  const answer = document.createElement("div");
  typed.className = "diff typed";
  answer.className = "diff answer";
  for (const [op, t, a] of ops) {
    if (t) typed.append(span(t, op === "ok" ? "ok" : op));
    if (a) answer.append(span(a, op === "ok" ? "ok" : op));
  }
  return { typed, answer };
}

function span(text, cls) {
  const s = document.createElement("span");
  s.className = "d-" + cls;
  s.textContent = text;
  return s;
}
