// Pure logic of the condensed Words page: segments (the donut slices and filter chips), search and the one flat list.
// The same rules are in android/.../ui/WordsMath.kt; both are tested against shared/words-segments.json.

/** Segments in display order. `next` = New (cards created); `creating` = New (cards under creation): the running sync run is working on the word;
 *  `waiting` = New (cards not created): learning in the vocab API but no cards yet or waiting for sentences. */
export const SEGMENTS = [
  { id: "learning", label: "Learning" },
  { id: "review", label: "Review" },
  { id: "next", label: "New (cards created)" },
  { id: "creating", label: "New (cards under creation)" },
  { id: "waiting", label: "New (cards not created)" },
  { id: "problems", label: "Problems" },
  { id: "suspended", label: "Suspended" },
];
export const GROUPS = ["studying", "next", "waiting", "problems"];

/** The segment of a row of GET /words that sits in `group` (the array it came in). The Worker sends it as `row.segment`; an older Worker does not. */
export function segmentOf(row, group) {
  if (row.segment) return row.segment;
  if (group === "studying") return row.cards.some((c) => c.state === 1 || c.state === 3) ? "learning" : "review";
  if (group === "problems") return row.issue === "suspended" ? "suspended" : "problems";
  return group; // next, waiting
}

/** { learning, review, next, creating, waiting, problems, suspended, total } over a GET /words answer. */
export function segmentCounts(d) {
  const out = { learning: 0, review: 0, next: 0, creating: 0, waiting: 0, problems: 0, suspended: 0, total: 0 };
  for (const g of GROUPS) for (const r of d[g] ?? []) { out[segmentOf(r, g)]++; out.total++; }
  return out;
}

/** NFC, lower case, no whitespace: "자체 휴강" and "자체휴강" are the same. */
export const normalize = (s) => String(s ?? "").normalize("NFC").toLowerCase().replace(/\s+/g, "");

/** The Korean word of a row (a variant's key is '<base>#<sense>'). */
export const wordOf = (row) => row.base ?? row.lemma;

/** The sense glosses a row can be found by: its own gloss, its english and the senses its sentences spread over. */
function texts(row) {
  return [row.english, row.sense_gloss, ...(row.senses?.items ?? []).map((i) => i.gloss)].filter(Boolean);
}

/** Does the row match the query (lemma, variant gloss, english, sense glosses)? An empty query matches everything. */
export function matchWord(row, q) {
  const n = normalize(q);
  if (!n) return true;
  return normalize(wordOf(row)).includes(n) || texts(row).some((t) => normalize(t).includes(n));
}

/** 0 exact word, 1 word starts with it, 2 word contains it, 3 an English word equals it, 4 other english match; 5 no match. */
export function searchRank(row, q) {
  const n = normalize(q);
  const w = normalize(wordOf(row));
  if (!n) return 5;
  if (w === n) return 0;
  if (w.startsWith(n)) return 1;
  if (w.includes(n)) return 2;
  const lower = String(q).normalize("NFC").trim().toLowerCase();
  if (texts(row).some((t) => String(t).toLowerCase().split(/[^\p{L}\p{N}]+/u).includes(lower))) return 3;
  return texts(row).some((t) => normalize(t).includes(n)) ? 4 : 5;
}

/** Every word once, as { row, group, segment }: studying (server order, by due), up next and waiting (by queue position), problems, then suspended. */
export function flatList(d) {
  const all = [];
  for (const g of GROUPS) for (const row of d[g] ?? []) all.push({ row, group: g, segment: segmentOf(row, g) });
  return [...all.filter((e) => e.segment !== "suspended"), ...all.filter((e) => e.segment === "suspended")];
}

/** Learning-priority bands for the filter chips (1..10, 10 = studied first). */
export const PRIORITY_BANDS = [
  { id: "high", label: "High 8–10", min: 8, max: 10 },
  { id: "mid", label: "Mid 4–7", min: 4, max: 7 },
  { id: "low", label: "Low 1–3", min: 1, max: 3 },
];

/** The learning priority (1..10) of a GET /words row, or null when the vocab API sent none (an old API: the control is then hidden). */
export const priorityOf = (row) => (Number.isInteger(row.learn_priority) ? row.learn_priority : null);

/** Does the answer carry priorities at all? When no row has one the vocab API has no priority feature and the UI hides every control. */
export function hasPriorities(d) {
  return GROUPS.some((g) => (d[g] ?? []).some((r) => priorityOf(r) !== null));
}

/** The list to show: a non-empty search ignores the chip, band and sort and ranks the matches; otherwise the segment (null = all),
 *  the priority band (null = any; rows with no priority are in none) and `sort: "priority"` (highest first, none last, ties keep the list order). */
export function filterRows(d, { segment = null, q = "", band = null, sort = null } = {}) {
  const all = flatList(d);
  if (normalize(q)) {
    return all.map((e, i) => ({ e, i, rank: searchRank(e.row, q) })).filter((x) => x.rank < 5 && matchWord(x.e.row, q))
      .sort((a, b) => a.rank - b.rank || a.i - b.i).map((x) => x.e);
  }
  let out = segment ? all.filter((e) => e.segment === segment) : all;
  const b = PRIORITY_BANDS.find((x) => x.id === band);
  if (b) out = out.filter((e) => { const p = priorityOf(e.row); return p !== null && p >= b.min && p <= b.max; });
  if (sort === "priority") {
    out = out.map((e, i) => ({ e, i })).sort((x, y) => (priorityOf(y.e.row) ?? 0) - (priorityOf(x.e.row) ?? 0) || x.i - y.i).map((x) => x.e);
  }
  return out;
}

/** Donut arcs: angles in radians clockwise from 12 o'clock for the non-empty parts [{ seg, n }]; `frac` is the share. */
export function donutArcs(parts) {
  const total = parts.reduce((s, p) => s + p.n, 0);
  let at = 0;
  const out = [];
  if (!total) return out;
  for (const p of parts) {
    if (p.n <= 0) continue;
    const frac = p.n / total;
    out.push({ seg: p.seg, n: p.n, frac, start: at * 2 * Math.PI, end: (at + frac) * 2 * Math.PI });
    at += frac;
  }
  return out;
}

/** The slice under an angle (radians clockwise from 12 o'clock) or null. */
export function arcAt(arcs, angle) {
  const a = ((angle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  return arcs.find((x) => a >= x.start && a < x.end)?.seg ?? null;
}

/** "Where it is" for a search result: segment label, card states, next due, queue position and generation stage. */
export function whereText(entry, now, { cardStates, dueText, genText }) {
  const { row, segment } = entry;
  const seg = SEGMENTS.find((s) => s.id === segment).label;
  const parts = [seg];
  if (row.cards.length) parts.push(row.cards.map((c) => `${c.kind === "spelling" ? "S" : "L"} ${cardStates[c.state]}`).join(", "));
  else parts.push("no cards yet");
  const due = row.cards.filter((c) => c.state !== 0 && c.due != null).map((c) => c.due);
  if (due.length) parts.push(dueText(Math.min(...due), now));
  if (row.queue_position) parts.push(`queue position ${row.queue_position}`);
  if (row.gen) parts.push(genText(row.gen));
  return parts.join(" · ");
}

/** "10:00 am" (today), "10:00 am tomorrow" or "10:00 am Tue, 29 Dec": when Cloudflare's daily limit lifts, in the viewer's time zone. */
export function resetText(resetsAt, now = Date.now()) {
  const d = new Date(resetsAt);
  const clock = d.toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" }).toLowerCase().replace(/\u202f/g, " ");
  const day = (t) => { const x = new Date(t); return x.getFullYear() * 400 + x.getMonth() * 31 + x.getDate(); };
  const diff = day(resetsAt) - day(now);
  return diff <= 0 ? clock : diff === 1 ? `${clock} tomorrow` : `${clock} ${d.toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" })}`;
}

/** What the Words page says when GET /words failed (it keeps the last copy when it has one): the cause in plain words, not a generic error. */
export function wordsFailureNote(e, hasCopy, now = Date.now()) {
  if (e.code === "d1_limit") {
    const when = e.resetsAt ? ` after ${resetText(e.resetsAt, now)}` : " tomorrow";
    return `Cloudflare's daily database limit is reached; Malmun works again${when}.${hasCopy ? " This is the last copy." : ""}`;
  }
  if (e.kind === "network") return hasCopy ? "Can't reach the server. This is the last copy." : "Can't reach the server. The word list needs a connection.";
  const msg = String(e.message || "Something went wrong").replace(/\.?$/, ".");
  return hasCopy ? `${msg} This is the last copy.` : msg;
}
