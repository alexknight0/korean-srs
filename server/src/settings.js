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
  partial_hints: true,       // experiment: a spelling hint may show just a syllable's first consonant (ㄱ_) instead of the whole syllable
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
  partial_hints: (v) => typeof v === "boolean",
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
