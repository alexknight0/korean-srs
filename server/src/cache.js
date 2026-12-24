// Per-isolate copies of the big, slowly changing reads (the vocab cache, the sentences, the words and cards, the review log),
// kept up to date from change logs so a request reads a row or two instead of thousands (D1's free plan: 5M rows read a day).
//
// Triggers (migration 0009) append the key of every changed row to a log table (seq 1, 2, 3, ... with no gaps), whichever code
// or script wrote it. A copy remembers the seq it is up to date with. On each use it reads the log rows from that seq on: the
// row AT its seq must still be there (else the log was pruned past it, and the copy loads in full), and the rows after it name
// the keys to read again (by primary key). Reading the log before the rows makes this safe: a row read is at least as new as the
// log, and anything written later is in the log after the seq kept.
// A new isolate starts from the stored snapshot (table `snapshots`, a few rows) and catches up the same way; a full load writes
// the snapshot, and so does a copy that has caught up SNAP_AFTER log rows since.
// Callers get a shared value and must not change it.

const copies = new Map(); // name -> { pos, state, value, since }
const MAX_DELTA = 1000; // more changed rows than this: load in full
const SNAP_AFTER = 300;
const PART = 300_000; // characters per snapshot row (Korean text is 3 bytes a character; a D1 row holds 2 MB)

const rowsOf = async (stmt) => (await stmt.all()).results;

/** The log rows of `log` from `seq` on (at most MAX_DELTA + 2), or null when the row at `seq` is gone. */
async function logFrom(db, log, seq) {
  const rows = await rowsOf(db.prepare(`SELECT * FROM ${log} WHERE seq >= ?1 ORDER BY seq LIMIT ?2`).bind(seq, MAX_DELTA + 2));
  return rows.length && rows[0].seq === seq ? rows : null;
}

async function readSnapshot(db, name) {
  const rows = await rowsOf(db.prepare("SELECT part, pos, data FROM snapshots WHERE name = ?1 ORDER BY part").bind(name));
  if (!rows.length) return null;
  const pos = JSON.parse(rows[0].pos);
  if (rows.length !== pos.parts || rows.some((r, i) => r.part !== i || r.pos !== rows[0].pos)) return null;
  return { pos: pos.at, data: JSON.parse(rows.map((r) => r.data).join("")) };
}

async function writeSnapshot(db, name, pos, data) {
  try {
    const text = JSON.stringify(data);
    const parts = Math.max(1, Math.ceil(text.length / PART));
    const p = JSON.stringify({ at: pos, parts });
    const stmts = [db.prepare("DELETE FROM snapshots WHERE name = ?1").bind(name)];
    for (let i = 0; i < parts; i++) {
      stmts.push(db.prepare("INSERT INTO snapshots (name, part, pos, data) VALUES (?1, ?2, ?3, ?4)").bind(name, i, p, text.slice(i * PART, (i + 1) * PART)));
    }
    await db.batch(stmts);
  } catch (err) { console.error(`snapshot ${name} not written`, err); }
}

/**
 * A copy kept in step with change logs. spec:
 *  name, logs: [log table, ...];
 *  start(db) -> { [log]: seq } (read BEFORE full: the newest seq of each log);
 *  full(db) -> state; apply(db, state, changes: { [log]: [log rows] }) -> new state (a new object; never change `state`);
 *  derive(state) -> the value callers get; dump(state) / restore(data): state <-> JSON for the snapshot.
 * Optional tail(db, state, pos) -> { state, pos, n } | null: rows appended since `pos` (append-only tables), null = load in full.
 * With db.fresh (tests, D1_STATS only) every call loads in full and keeps nothing.
 */
export function syncedCopy(spec) {
  const snapName = `${spec.name}:${spec.version ?? 1}`;
  const fullLoad = async (db) => {
    const pos = await spec.start(db);
    const state = await spec.full(db);
    return { pos, state };
  };
  return async function get(db) {
    if (db.fresh) return spec.derive((await fullLoad(db)).state);
    if (db.cold) copies.delete(spec.name);
    let have = copies.get(spec.name);
    let since = have?.since ?? 0;
    if (!have) {
      let snap = null;
      try { snap = await readSnapshot(db, snapName); } catch (err) { console.error(`snapshot ${snapName} unreadable`, err); }
      if (snap) have = { pos: snap.pos, state: spec.restore(snap.data), value: undefined };
    }
    if (have) {
      const pos = { ...have.pos };
      let state = have.state, n = 0, ok = true;
      const changes = {};
      for (const log of spec.logs) {
        const rows = await logFrom(db, log, have.pos[log]);
        if (!rows || rows.length > MAX_DELTA + 1) { ok = false; break; }
        changes[log] = rows.slice(1);
        pos[log] = rows[rows.length - 1].seq;
        n += rows.length - 1;
      }
      if (ok && spec.reloadOnLog && n) ok = false;
      if (ok && n) state = await spec.apply(db, state, changes);
      if (ok && spec.tail) {
        const t = await spec.tail(db, state, pos);
        if (!t) ok = false;
        else if (t.n) { state = t.state; Object.assign(pos, t.pos); n += t.n; }
      }
      if (ok) {
        const value = n || have.value === undefined ? spec.derive(state) : have.value;
        since += n;
        if (since >= SNAP_AFTER) { await writeSnapshot(db, snapName, pos, spec.dump(state)); since = 0; }
        copies.set(spec.name, { pos, state, value, since });
        return value;
      }
    }
    const { pos, state } = await fullLoad(db);
    const value = spec.derive(state);
    copies.set(spec.name, { pos, state, value, since: 0 });
    await writeSnapshot(db, snapName, pos, spec.dump(state));
    return value;
  };
}

/** The newest seq of each log in `logs`. */
export async function newestSeqs(db, logs) {
  const r = await db.prepare(`SELECT ${logs.map((l, i) => `(SELECT MAX(seq) FROM ${l}) AS s${i}`).join(", ")}`).first();
  return Object.fromEntries(logs.map((l, i) => [l, r[`s${i}`] ?? 0]));
}

/** The rows `sql` (with ?1 = a JSON list of keys) gives for `keys`, in chunks of 500. */
export async function rowsByKey(db, sql, keys) {
  const out = [];
  const list = [...new Set(keys)];
  for (let i = 0; i < list.length; i += 500) out.push(...await rowsOf(db.prepare(sql).bind(JSON.stringify(list.slice(i, i + 500)))));
  return out;
}

export const LOGS = ["log_vocab", "log_sentences", "log_deck", "log_history"];
const KEEP_LOG = 20000;
/** Keeps the newest KEEP_LOG rows of each change log (the cron). A copy behind that loads in full. */
export async function pruneLogs(db) {
  await db.batch(LOGS.map((l) => db.prepare(`DELETE FROM ${l} WHERE seq < (SELECT MAX(seq) FROM ${l}) - ?1`).bind(KEEP_LOG)));
}

/** For tests of the cache itself. */
export const dropCopies = () => copies.clear();
