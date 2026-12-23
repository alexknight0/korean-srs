// Pure helpers for the Stats screen (no DOM). The Worker sends every section per kind (spelling / listening);
// the filter "both" is added up here, so changing the filter never refetches.
export const KINDS = ["spelling", "listening"];
export const TYPES = ["learning", "young", "mature", "relearning"];
export const RANGE_DAYS = { "1m": 30, "3m": 90, "1y": 365 };

export const kindsFor = (filter) => (filter === "spelling" || filter === "listening" ? [filter] : KINDS);

/** Element-wise sum of number arrays (ragged / missing ones count as zeros). */
export function addArrays(arrays) {
  const out = [];
  for (const a of arrays) (a ?? []).forEach((v, i) => { out[i] = (out[i] ?? 0) + v; });
  return out;
}

/** One list for the filter: kind `key` of an object shaped { spelling: [...], listening: [...] }. */
export const sumKinds = (obj, filter) => addArrays(kindsFor(filter).map((k) => obj?.[k]));

/** Card counts { new, learning, ... } added over the filter's kinds. */
export function addCounts(counts, filter) {
  const out = {};
  for (const k of kindsFor(filter)) for (const [name, n] of Object.entries(counts?.[k] ?? {})) out[name] = (out[name] ?? 0) + n;
  return out;
}

/** One day of /stats.daily added over the filter's kinds: per-type [good, again] plus totals. */
export function dayTotals(day, filter) {
  const out = { day: day.day, types: {}, reviews: 0, again: 0, ms: 0, timed: 0, added: 0 };
  for (const t of TYPES) out.types[t] = [0, 0];
  for (const k of kindsFor(filter)) {
    const d = day[k];
    if (!d) continue;
    for (const t of TYPES) {
      const [g, a] = d[t] ?? [0, 0];
      out.types[t][0] += g; out.types[t][1] += a;
      out.reviews += g + a; out.again += a;
    }
    out.ms += d.ms ?? 0; out.timed += d.timed ?? 0; out.added += d.added ?? 0;
  }
  return out;
}

/** Day string "YYYY-MM-DD" plus n days (calendar arithmetic, no time zones involved). */
export function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The last `n` days ending at `end`, oldest first, gaps filled with zero days. */
export function lastDays(daily, end, n, filter) {
  const by = new Map(daily.map((d) => [d.day, d]));
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const day = addDays(end, -i);
    out.push(dayTotals(by.get(day) ?? { day }, filter));
  }
  return out;
}

/** Future due counts for a range: days 0..n-1 (index 0 = overdue + today). */
export function futureRange(future, range, filter) {
  const all = sumKinds(future, filter);
  const n = RANGE_DAYS[range] ?? 30;
  return Array.from({ length: n }, (_, i) => all[i] ?? 0);
}

/** Heatmap level 0..4 from a day's count and the busiest day's count. */
export function heatLevel(count, max) {
  if (!count || max <= 0) return 0;
  return Math.min(4, 1 + Math.floor((count / max) * 3.999));
}

/** A round axis maximum and tick values for bars up to `max`. */
export function barScale(max) {
  if (!(max > 0)) return { max: 1, ticks: [0, 1] };
  const mag = 10 ** Math.floor(Math.log10(max));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => max / s <= 4) ?? 10 * mag;
  const top = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = 0; v <= top + 1e-9; v += step) ticks.push(v);
  return { max: top, ticks };
}

/** "1h 5m", "4m 20s", "35s", "0s". */
export function fmtDuration(ms) {
  const s = Math.round((ms ?? 0) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 && m < 10 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

export const fmtPct = (num, den) => (den > 0 ? `${Math.round((num / den) * 100)}%` : "–");

/** Label of a histogram bin from its edges: "1", "2-3 d"... last bin is "N+". */
export function binLabels(edges, unit = "") {
  return edges.map((e, i) => {
    if (i === edges.length - 1) return `${e}+${unit}`;
    const hi = edges[i + 1] - 1;
    return hi > e ? `${e}-${hi}${unit}` : `${e}${unit}`;
  });
}

/** Bins of a section ({ edges, spelling, listening }) added over the filter. */
export const binsFor = (section, filter) => sumKinds(section ?? {}, filter);

/** Weighted average memory numbers over the filter's kinds. */
export function avgMemory(avg, filter) {
  let n = 0, d = 0, s = 0, r = 0;
  for (const k of kindsFor(filter)) {
    const a = avg?.[k];
    if (!a || !a.n) continue;
    n += a.n; d += a.difficulty * a.n; s += a.stability * a.n; r += a.retrievability * a.n;
  }
  return n ? { n, difficulty: d / n, stability: s / n, retrievability: r / n } : null;
}

/** True retention window for the filter: { young: [good, again], mature: [...], all: [...] }. */
export function trueRetention(tr, win, filter) {
  const out = { young: [0, 0], mature: [0, 0], all: [0, 0] };
  for (const k of kindsFor(filter)) {
    const w = tr?.[k]?.[win];
    if (!w) continue;
    for (const t of ["young", "mature"]) { out[t][0] += w[t][0]; out[t][1] += w[t][1]; }
  }
  out.all = [out.young[0] + out.mature[0], out.young[1] + out.mature[1]];
  return out;
}

/** Why the time view is empty or partial: null when every review in the shown days was timed. */
export function timeNote(since, tz) {
  if (since === null || since === undefined) return "Not recorded yet";
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: tz || undefined, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(since));
  return `Not recorded before ${day}`;
}

/** Days-since-recording check for the time toggle: shown days entirely before `since` have no time. */
export const timeAvailable = (since) => since !== null && since !== undefined;

/** Answer button shares for the filter's kinds: totals of good / again over all types. */
export function answerButtons(daily, filter) {
  const out = { again: 0, good: 0 };
  for (const d of daily) {
    const t = dayTotals(d, filter);
    for (const type of TYPES) { out.good += t.types[type][0]; out.again += t.types[type][1]; }
  }
  return out;
}

/** Hourly lists added over the filter: { reviews[24], good[24] }. */
export function hourlyFor(hourly, filter) {
  return {
    reviews: addArrays(kindsFor(filter).map((k) => hourly?.[k]?.reviews)),
    good: addArrays(kindsFor(filter).map((k) => hourly?.[k]?.good)),
  };
}
