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

export async function getMeta(db, key) {
  return (await db.prepare("SELECT value FROM meta WHERE key = ?1").bind(key).first())?.value ?? null;
}
export const setMeta = (db, key, value) => db.prepare(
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

/** lemma -> {status, via} for every cached word (one D1 read). */
export async function loadVocab(db) {
  const { results } = await db.prepare("SELECT lemma, status, via FROM vocab_cache").all();
  return new Map(results.map((r) => [r.lemma, { status: r.status, via: r.via }]));
}

export function statusesOf(vocab) {
  return new Map([...vocab].map(([lemma, r]) => [lemma, r.status]));
}

export async function loadStatuses(db) {
  return statusesOf(await loadVocab(db));
}

/** What the reader sees for a word: ignored | known | probable (known only because reviews say so) |
 *  learning | unknown (no cache row). `row` is a vocab_cache row {status, via} or undefined. */
export function stateOf(row) {
  if (!row) return "unknown";
  if (row.status === "ignored") return "ignored";
  if (row.status === "known") return row.via === "reviews" ? "probable" : "known";
  if (row.status === "learning") return "learning";
  return "unknown";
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

export const WORD_STATUSES = ["known", "learning", "unknown"];

/** The user changes a word from the popup. The vocab API is written synchronously (unknown is a PUT status
 *  there, not a delete). Setting a word to learning always asks the API to push it back (a no-op unless it is
 *  probably known) so a probably-known word stops counting as known; the cache is re-read for that word so the Worker agrees with the API. Throws HttpError
 *  502 (nothing changed here) when the vocab API fails. With VOCAB_WRITE off nothing is sent or changed. */
export async function setWordState(env, lemma, status, HttpError) {
  const db = env.DB;
  const cached = await db.prepare("SELECT status, via FROM vocab_cache WHERE lemma = ?1").bind(lemma).first() ?? undefined;
  if (env.VOCAB_WRITE !== "on") return { lemma, status, applied: false, dry: true, state: stateOf(cached), delay: null };
  const path = encodeURIComponent(lemma);
  const fail = (what, err) => { console.error(`${what} failed for ${lemma}`, err); return new HttpError(502, `vocab API: ${what} failed`); };
  let res;
  try {
    res = await vocabFetch(env, `${env.VOCAB_API}/words/${path}?lang=ko`, {
      method: "PUT", headers: { ...authHeaders(env), "Content-Type": "application/json" }, body: JSON.stringify({ status, source: SOURCE }),
    });
  } catch (err) { throw fail("write", err); }
  if (!res.ok) throw fail(`write (${res.status})`, null);

  let delay = null;
  let row = status === "unknown" ? undefined : { status, via: "explicit" };
  if (status === "learning") {
    // Always ask for the push-back: the vocab API does nothing (delayed: false) unless the word is probably known
    // RIGHT NOW, so this does not depend on the Worker's cached copy of the statuses, which can be a few minutes old.
    try {
      const d = await vocabFetch(env, `${env.VOCAB_API}/words/${path}/delay?lang=ko`, { method: "POST", headers: authHeaders(env) });
      if (!d.ok) throw new Error(`answered ${d.status}`);
      const body = await d.json();
      if (body.delayed) {
        delay = { required_days: body.required_days, previous: body.previous, delayed: true };
        // The word may still look probably-known to the API: ask what it is now.
        const e = await vocabFetch(env, `${env.VOCAB_API}/words/${path}?lang=ko&effective=1&probably_known=1`, { headers: authHeaders(env) });
        if (e.ok) {
          const eb = await e.json();
          row = eb.status === "unknown" || eb.via === "none" ? undefined : { status: eb.status, via: eb.via };
        }
      }
    } catch (err) { console.error(`delay for ${lemma} failed`, err); }
  }
  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM status_outbox WHERE lemma = ?1 AND sent_at IS NULL").bind(lemma),
    row
      ? db.prepare("INSERT INTO vocab_cache (lemma, status, via, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (lemma) DO UPDATE SET status = excluded.status, via = excluded.via, updated_at = excluded.updated_at")
        .bind(lemma, row.status, row.via, now)
      : db.prepare("DELETE FROM vocab_cache WHERE lemma = ?1").bind(lemma),
  ]);
  return { lemma, status, applied: true, state: stateOf(row), delay };
}
