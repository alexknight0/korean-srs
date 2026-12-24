// Progress of generation runs (the Words page shows it). Tables sync_runs and sync_words (migration 0004).
// Written by the tools through the admin routes; read by GET /words.

import { HttpError } from "./http.js";
import { tombstonedWithoutWord } from "./delete.js";

export const STAGES = ["queued", "sentences", "audio", "uploading", "done", "failed"];
export const KEEP_RUNS = 20;
/** A running run with no update for this long counts as not running (a crashed job must not block Run now). */
export const STALE_MS = 20 * 60_000;
/** What the Words page says about a run that stopped reporting (same sentence the tools use for it, tools/failures.mjs). */
export const STALE_REASON = "Run stopped reporting (no progress for 20 min)";
const STATES = ["running", "done", "failed"];
const SOURCES = ["cloud", "mac"];

const int = (v) => Number.isInteger(v) && v >= 0 && v <= 1_000_000;
const text = (v, max) => typeof v === "string" ? v.slice(0, max) : null;

/** Pure: a D1 row -> the JSON of GET /words `sync.run`. A running row that went quiet is reported as failed. */
export function runView(row, now) {
  if (!row) return null;
  const stale = row.state === "running" && now - row.updated_at > STALE_MS;
  return {
    id: row.id, source: row.source, state: stale ? "failed" : row.state,
    started_at: row.started_at, updated_at: row.updated_at, finished_at: stale ? row.updated_at : row.finished_at,
    planned: row.planned, done: row.done, run_url: row.run_url,
    error: stale ? STALE_REASON : row.error,
  };
}

export const isRunning = (row, now) => !!row && row.state === "running" && now - row.updated_at <= STALE_MS;

export async function latestRun(db) {
  return await db.prepare("SELECT * FROM sync_runs ORDER BY started_at DESC, rowid DESC LIMIT 1").first() ?? null;
}

/** { run, running } for the newest run. */
export async function runSummary(db, now = Date.now()) {
  const row = await latestRun(db);
  return { run: runView(row, now), running: isRunning(row, now) };
}

/** lemma -> { stage, n, total, reason } for the words of the newest run only. */
export async function loadGen(db) {
  const { results } = await db.prepare("SELECT lemma, stage, n, total, reason FROM sync_words WHERE run_id = (SELECT id FROM sync_runs ORDER BY started_at DESC, rowid DESC LIMIT 1)").all();
  return new Map(results.map((r) => [r.lemma, { stage: r.stage, n: r.n, total: r.total, reason: r.reason }]));
}

export async function createRun(db, body, now = Date.now()) {
  const source = body.source;
  if (!SOURCES.includes(source)) throw new HttpError(400, `source must be one of ${SOURCES.join(", ")}`);
  const url = body.run_url ?? null;
  if (url !== null && (typeof url !== "string" || url.length > 300 || !/^https:\/\//.test(url))) throw new HttpError(400, "run_url must be an https URL");
  const planned = body.planned ?? 0;
  if (!int(planned)) throw new HttpError(400, "planned must be a whole number");
  const id = crypto.randomUUID();
  await db.batch([
    db.prepare("INSERT INTO sync_runs (id, source, state, started_at, updated_at, planned, run_url) VALUES (?1, ?2, 'running', ?3, ?3, ?4, ?5)").bind(id, source, now, planned, url),
    db.prepare("DELETE FROM sync_runs WHERE id NOT IN (SELECT id FROM sync_runs ORDER BY started_at DESC, rowid DESC LIMIT ?1)").bind(KEEP_RUNS),
    db.prepare("DELETE FROM sync_words WHERE run_id NOT IN (SELECT id FROM sync_runs)"),
  ]);
  return { id };
}

export async function patchRun(db, id, body, now = Date.now()) {
  const row = await db.prepare("SELECT id FROM sync_runs WHERE id = ?1").bind(id).first();
  if (!row) throw new HttpError(404, "no such run");
  if (body.state !== undefined && !STATES.includes(body.state)) throw new HttpError(400, `state must be one of ${STATES.join(", ")}`);
  for (const k of ["planned", "done"]) if (body[k] !== undefined && !int(body[k])) throw new HttpError(400, `${k} must be a whole number`);
  if (body.error !== undefined && body.error !== null && typeof body.error !== "string") throw new HttpError(400, "error must be text");
  const finished = body.state === "done" || body.state === "failed";
  // `if_running`: only a run still "running" changes (the workflow's failure step must not replace the reason a finished run already has).
  await db.prepare(`UPDATE sync_runs SET updated_at = ?2, state = COALESCE(?3, state), planned = COALESCE(?4, planned), done = COALESCE(?5, done),
      error = COALESCE(?6, error), finished_at = CASE WHEN ?7 THEN ?2 ELSE finished_at END WHERE id = ?1 AND (?8 = 0 OR state = 'running')`)
    .bind(id, now, body.state ?? null, body.planned ?? null, body.done ?? null, text(body.error, 200), finished ? 1 : 0, body.if_running === true ? 1 : 0).run();
  return { id, ok: true };
}

/** Latest stage per word (upsert). The run's `done` follows the number of words in stage done. */
export async function putWords(db, body, now = Date.now()) {
  const { run_id: runId, words } = body;
  if (typeof runId !== "string") throw new HttpError(400, "run_id is required");
  if (!Array.isArray(words) || !words.length || words.length > 100) throw new HttpError(400, "words must be a list of 1-100");
  const run = await db.prepare("SELECT id FROM sync_runs WHERE id = ?1").bind(runId).first();
  if (!run) throw new HttpError(404, "no such run");
  const stmts = [];
  // A deleted word (tombstone, no words row) gets no progress record back.
  const gone = await tombstonedWithoutWord(db, words.map((w) => (typeof w?.lemma === "string" ? w.lemma.normalize("NFC") : "")).filter(Boolean));
  let skipped = 0;
  for (const w of words) {
    if (!w || typeof w.lemma !== "string" || !w.lemma || w.lemma.length > 100) throw new HttpError(400, "each word needs a lemma");
    if (!STAGES.includes(w.stage)) throw new HttpError(400, `stage must be one of ${STAGES.join(", ")}`);
    for (const k of ["n", "total"]) if (w[k] !== undefined && w[k] !== null && !int(w[k])) throw new HttpError(400, `${k} must be a whole number`);
    if (gone.has(w.lemma.normalize("NFC"))) { skipped++; continue; }
    stmts.push(db.prepare(`INSERT INTO sync_words (lemma, run_id, stage, n, total, reason, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
      ON CONFLICT (lemma) DO UPDATE SET run_id = excluded.run_id, stage = excluded.stage, n = excluded.n, total = excluded.total, reason = excluded.reason, updated_at = excluded.updated_at`)
      .bind(w.lemma.normalize("NFC"), runId, w.stage, w.n ?? null, w.total ?? null, text(w.reason, 120), now));
  }
  stmts.push(db.prepare("UPDATE sync_runs SET updated_at = ?2, done = (SELECT COUNT(*) FROM sync_words WHERE run_id = ?1 AND stage = 'done') WHERE id = ?1").bind(runId, now));
  await db.batch(stmts);
  return { run_id: runId, words: words.length - skipped, skipped };
}
