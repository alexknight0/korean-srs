// Settings live in the settings table as JSON values; anything missing falls back to DEFAULTS.

export const DEFAULTS = {
  learning_steps: ["1m", "10m"],
  new_per_day: 10,
  extra_new_step: 10,
  desired_retention: 0.9,
  known_threshold: 21,       // days of stability BOTH cards need to count the word as known
  revert_threshold: 14,      // known drops back to learning when EITHER card falls below this
  day_start_hour: 4,
  timezone: "Australia/Brisbane",
  slow_replay_rate: 0.7,
  // Blame for listening answers (src/blame.js, README "Blame and evidence"). Tune with PUT /settings.
  blame_enabled: true,
  blame_again_share: 0.6,    // an untapped Again keeps the target's Again when the target's share of the blame is at least this
  blame_demote_below: 0.65,  // a known word without cards whose estimate falls below this is set to learning
  blame_min_misses: 2,       // ... after at least this many sentences blamed it (share >= 0.2)
  blame_bring_share: 0.5,    // a word with cards whose share is at least this has its card brought forward
  blame_bring_hours: 8,      // ... to be due within this many hours
  blame_prior_explicit: 0.97, // P(known) of a word marked known in the vocab API
  blame_prior_guess: 0.85,    // ... of a word known by the base list, loanword, family or probably-known rule
  blame_prior_learning: 0.5,  // ... of a learning / unknown word without cards
  blame_target_new_prior: 0.5, // ... of the target word of a card that has never been reviewed
  blame_prior_strength: 4,    // pseudo-observations the prior counts for against the evidence
  changes_keep_days: 365,     // the Changes log keeps this many days
};

const CHECKS = {
  learning_steps: (v) => Array.isArray(v) && v.length <= 6 && v.every((s) => typeof s === "string" && /^\d{1,4}[mhd]$/.test(s)),
  new_per_day: (v) => Number.isInteger(v) && v >= 0 && v <= 500,
  extra_new_step: (v) => Number.isInteger(v) && v >= 1 && v <= 200,
  desired_retention: (v) => typeof v === "number" && v >= 0.7 && v <= 0.99,
  known_threshold: (v) => typeof v === "number" && v > 0 && v <= 3650,
  revert_threshold: (v) => typeof v === "number" && v > 0 && v <= 3650,
  day_start_hour: (v) => Number.isInteger(v) && v >= 0 && v <= 12,
  timezone: (v) => { try { new Intl.DateTimeFormat("en", { timeZone: v }); return typeof v === "string"; } catch { return false; } },
  slow_replay_rate: (v) => typeof v === "number" && v >= 0.3 && v <= 1,
  blame_enabled: (v) => typeof v === "boolean",
  blame_again_share: (v) => typeof v === "number" && v >= 0.05 && v <= 0.95,
  blame_demote_below: (v) => typeof v === "number" && v >= 0.1 && v <= 0.95,
  blame_min_misses: (v) => Number.isInteger(v) && v >= 1 && v <= 10,
  blame_bring_share: (v) => typeof v === "number" && v >= 0.05 && v <= 1,
  blame_bring_hours: (v) => typeof v === "number" && v >= 1 && v <= 168,
  blame_prior_explicit: (v) => typeof v === "number" && v >= 0.5 && v <= 0.999,
  blame_prior_guess: (v) => typeof v === "number" && v >= 0.3 && v <= 0.999,
  blame_prior_learning: (v) => typeof v === "number" && v >= 0.05 && v <= 0.95,
  blame_target_new_prior: (v) => typeof v === "number" && v >= 0.05 && v <= 0.95,
  blame_prior_strength: (v) => typeof v === "number" && v >= 1 && v <= 50,
  changes_keep_days: (v) => Number.isInteger(v) && v >= 1 && v <= 3650,
};

export async function getSettings(db) {
  const { results } = await db.prepare("SELECT key, value FROM settings").all();
  const out = { ...DEFAULTS };
  for (const r of results) if (r.key in CHECKS) { try { out[r.key] = JSON.parse(r.value); } catch { /* keep default */ } }
  return out;
}

/** Validates a partial settings object and stores it. Returns the full settings. */
export async function putSettings(db, body, HttpError) {
  const entries = Object.entries(body);
  for (const [k, v] of entries) {
    if (!(k in CHECKS)) throw new HttpError(400, `unknown setting ${k}`);
    if (!CHECKS[k](v)) throw new HttpError(400, `bad value for ${k}`);
  }
  if (entries.length) {
    await db.batch(entries.map(([k, v]) => db.prepare(
      "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .bind(k, JSON.stringify(v))));
  }
  return await getSettings(db);
}
