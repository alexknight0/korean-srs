// Link to Alex's vocab API: a local copy of the effective known/learning/ignored status (vocab_cache),
// and the status writes (through status_outbox). Writes are real only when VOCAB_WRITE is 'on'.

const CACHE_TTL_MS = 2 * 60 * 1000;
const CHUNK = 500;
const SOURCE = "korean-srs";

// Rows the API sends again unchanged (many share one timestamp, so every incremental read repeats them)
// are not rewritten: D1's free tier allows 100,000 row writes a day.
// A Worker cannot fetch another Worker on the same workers.dev account over the public URL (it answers
// 404), so production reaches vocab-api through a service binding (VOCAB_VIA=service). Tests and
// local runs use plain fetch against VOCAB_API (a fake).
const vocabFetch = (env, url, init) => (env.VOCAB_VIA === "service" && env.VOCAB_SVC ? env.VOCAB_SVC.fetch(url, init) : fetch(url, init));

const authHeaders = (env) => ({ Authorization: `Bearer ${env.VOCAB_API_TOKEN ?? ""}`, Accept: "application/json" });

async function getMeta(db, key) {
  return (await db.prepare("SELECT value FROM meta WHERE key = ?1").bind(key).first())?.value ?? null;
}
const setMeta = (db, key, value) => db.prepare(
  "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(key, String(value));

function upsertRows(db, rows) {
  const out = [];
  for (let i = 0; i < rows.length; i += CHUNK) {
    out.push(db.prepare(`INSERT INTO vocab_cache (lemma, status, via, updated_at)
      SELECT json_extract(value, '$.lemma'), json_extract(value, '$.status'), json_extract(value, '$.via'), ?2 FROM json_each(?1)
      WHERE 1 ON CONFLICT (lemma) DO UPDATE SET status = excluded.status, via = excluded.via, updated_at = excluded.updated_at
      WHERE vocab_cache.status IS NOT excluded.status OR vocab_cache.via IS NOT excluded.via`)
      .bind(JSON.stringify(rows.slice(i, i + CHUNK)), Date.now()));
  }
  return out;
}
function deleteRows(db, lemmas) {
  const out = [];
  for (let i = 0; i < lemmas.length; i += CHUNK) {
    out.push(db.prepare("DELETE FROM vocab_cache WHERE lemma IN (SELECT value FROM json_each(?1))")
      .bind(JSON.stringify(lemmas.slice(i, i + CHUNK))));
  }
  return out;
}

async function fetchRows(env, query) {
  const res = await vocabFetch(env, `${env.VOCAB_API}/effective?lang=ko&format=rows&probably_known=1${query}`, { headers: authHeaders(env) });
  if (!res.ok) throw new Error(`vocab API answered ${res.status}`);
  return await res.json();
}

/** Brings vocab_cache up to date. `force` ignores the 2 minute freshness. Never throws: on failure the old
 *  cache stays and the error is returned. */
export async function refreshCache(env, { force = false } = {}) {
  const db = env.DB;
  try {
    const fetchedAt = Number(await getMeta(db, "vocab_fetched_at") ?? 0);
    if (!force && Date.now() - fetchedAt < CACHE_TTL_MS) return { refreshed: false };
    let cursor = await getMeta(db, "vocab_cursor");
    const rules = await getMeta(db, "vocab_rules");
    let body;
    if (cursor === null) {
      body = await fetchRows(env, "");
      const rows = body.words.filter((w) => w.status !== "unknown" && w.via !== "none");
      await db.batch([db.prepare("DELETE FROM vocab_cache"), ...upsertRows(db, rows),
        setMeta(db, "vocab_cursor", body.cursor), setMeta(db, "vocab_rules", body.rules),
        setMeta(db, "vocab_fetched_at", Date.now())]);
      return { refreshed: true, full: true, rows: rows.length };
    }
    // Incremental: follow `more`/`after` pages; a changed rules counter means everything is stale.
    let since = cursor, after = null, n = 0, last;
    for (let page = 0; page < 20; page++) {
      body = await fetchRows(env, `&since=${since}${after ? `&after=${encodeURIComponent(after)}` : ""}`);
      if (rules !== null && String(body.rules) !== rules) {
        await db.prepare("DELETE FROM meta WHERE key IN ('vocab_cursor','vocab_rules')").run();
        return await refreshCache(env, { force: true });
      }
      const gone = body.words.filter((w) => w.status === "unknown" || w.via === "none").map((w) => w.lemma);
      const keep = body.words.filter((w) => !(w.status === "unknown" || w.via === "none"));
      await db.batch([...deleteRows(db, gone), ...upsertRows(db, keep)]);
      n += body.words.length;
      last = body;
      if (!body.more) break;
      since = body.cursor; after = body.after;
    }
    await db.batch([setMeta(db, "vocab_cursor", last.cursor), setMeta(db, "vocab_rules", last.rules), setMeta(db, "vocab_fetched_at", Date.now())]);
    return { refreshed: true, full: false, rows: n };
  } catch (err) {
    console.error("vocab refresh failed", err);
    return { refreshed: false, error: String(err?.message ?? err) };
  }
}

export async function loadStatuses(db) {
  const { results } = await db.prepare("SELECT lemma, status FROM vocab_cache").all();
  return new Map(results.map((r) => [r.lemma, r.status]));
}

/** known + ignored lemmas: what a served sentence may be made of. */
export function knownSetFrom(statuses) {
  const s = new Set();
  for (const [lemma, st] of statuses) if (st === "known" || st === "ignored") s.add(lemma);
  return s;
}

/** Queues a status write (one pending row per lemma). `force` = explicit user action that may replace ignored. */
export async function enqueueStatus(env, lemma, status, reason, { force = false } = {}) {
  const db = env.DB;
  const dry = env.VOCAB_WRITE === "on" ? 0 : 1;
  if (!force) {
    // Do not queue the same decision again while it is pending (or was only recorded as a dry run).
    const last = await db.prepare("SELECT status, sent_at, dry FROM status_outbox WHERE lemma = ?1 ORDER BY id DESC LIMIT 1").bind(lemma).first();
    if (last && last.status === status && (last.sent_at === null || last.dry === 1)) return false;
  }
  await db.batch([
    db.prepare("DELETE FROM status_outbox WHERE lemma = ?1 AND sent_at IS NULL").bind(lemma),
    db.prepare("INSERT INTO status_outbox (lemma, status, reason, force, created_at, dry) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(lemma, status, reason, force ? 1 : 0, Date.now(), dry),
  ]);
  return true;
}

/** Sends pending outbox rows. Dry rows are only marked. A failed send stays pending for the next call. */
export async function flushOutbox(env) {
  const db = env.DB;
  const { results } = await db.prepare("SELECT * FROM status_outbox WHERE sent_at IS NULL ORDER BY id LIMIT 25").all();
  const sent = [];
  for (const row of results) {
    if (env.VOCAB_WRITE !== "on") {
      await db.prepare("UPDATE status_outbox SET dry = 1, sent_at = ?2 WHERE id = ?1").bind(row.id, Date.now()).run();
      continue;
    }
    try {
      if (!row.force) {
        // Last look before writing: a word the API holds as ignored is never overwritten.
        const cur = await db.prepare("SELECT status FROM vocab_cache WHERE lemma = ?1").bind(row.lemma).first();
        if (cur?.status === "ignored") {
          await db.prepare("UPDATE status_outbox SET sent_at = ?2, error = 'skipped: ignored' WHERE id = ?1").bind(row.id, Date.now()).run();
          continue;
        }
      }
      const res = await vocabFetch(env, `${env.VOCAB_API}/words/${encodeURIComponent(row.lemma)}?lang=ko`, {
        method: "PUT",
        headers: { ...authHeaders(env), "Content-Type": "application/json" },
        body: JSON.stringify({ status: row.status, source: SOURCE }),
      });
      if (!res.ok) throw new Error(`vocab API answered ${res.status}`);
      await db.batch([
        db.prepare("UPDATE status_outbox SET sent_at = ?2, error = NULL WHERE id = ?1").bind(row.id, Date.now()),
        db.prepare("INSERT INTO vocab_cache (lemma, status, via, updated_at) VALUES (?1, ?2, 'explicit', ?3) ON CONFLICT (lemma) DO UPDATE SET status = excluded.status, via = excluded.via, updated_at = excluded.updated_at")
          .bind(row.lemma, row.status, Date.now()),
      ]);
      sent.push(row.lemma);
    } catch (err) {
      await db.prepare("UPDATE status_outbox SET error = ?2 WHERE id = ?1").bind(row.id, String(err?.message ?? err)).run();
      break; // keep order; try again on the next request or cron
    }
  }
  return sent;
}
