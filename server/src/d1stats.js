// Measuring helper: with the var D1_STATS=1 (tests and local benchmarks only, never set in production) every D1 call of a
// request is counted, and the answer carries `x-d1-rows-read`, `x-d1-rows-written` and `x-d1-queries`.
// D1 reports rows read/written in `meta` of each result; `first()` hides it, so it is answered from `all()` here.

class Stmt {
  constructor(inner, tally) { this.inner = inner; this.tally = tally; }
  bind(...args) { return new Stmt(this.inner.bind(...args), this.tally); }
  note(r) {
    this.tally.queries++;
    this.tally.read += r?.meta?.rows_read ?? 0;
    this.tally.written += r?.meta?.rows_written ?? 0;
    return r;
  }
  async all() { return this.note(await this.inner.all()); }
  async run() { return this.note(await this.inner.run()); }
  async raw(opts) { this.tally.queries++; return await this.inner.raw(opts); }
  async first(col) {
    const r = this.note(await this.inner.all());
    const row = r.results[0] ?? null;
    return col ? (row ? row[col] ?? null : null) : row;
  }
}

export function countingDb(db, tally) {
  return {
    prepare: (sql) => new Stmt(db.prepare(sql), tally),
    batch: async (stmts) => {
      const out = await db.batch(stmts.map((s) => s.inner));
      tally.queries += out.length;
      for (const r of out) { tally.read += r?.meta?.rows_read ?? 0; tally.written += r?.meta?.rows_written ?? 0; }
      return out;
    },
  };
}

/** `env` with a counting DB when D1_STATS is on, else the same env; `done(response)` adds the headers. */
export function withStats(env, request) {
  if (env.D1_STATS !== "1") return { env, done: (res) => res };
  const tally = { queries: 0, read: 0, written: 0 };
  const DB = countingDb(env.DB, tally);
  // Test-only switches of the held copies (src/cache.js): x-d1-fresh: 1 reads everything from the tables and keeps nothing (to
  // compare answers); x-d1-cold: 1 drops this isolate's copies first (as a new isolate: starts from the stored snapshots).
  if (request?.headers.get("x-d1-fresh") === "1") DB.fresh = true;
  if (request?.headers.get("x-d1-cold") === "1") DB.cold = true;
  // Test-only: x-d1-fail makes every D1 call of this request throw, as D1 does when the plan's daily allowance is used up
  // ("limit": the error text of a used-up allowance; "other": an ordinary D1 error), to check what the clients are told.
  const fail = request?.headers.get("x-d1-fail");
  if (fail) {
    const boom = () => { throw new Error(fail === "limit" ? "D1_ERROR: Exceeded free tier daily row limit, retry after 00:00 UTC" : "D1_ERROR: no such table: nothing"); };
    const dead = { prepare: () => ({ bind() { return this; }, all: boom, run: boom, first: boom, raw: boom }), batch: boom };
    return { env: { ...env, DB: dead }, done: (res) => res };
  }
  return {
    env: { ...env, DB },
    done(res) {
      const out = new Response(res.body, res);
      out.headers.set("x-d1-rows-read", String(tally.read));
      out.headers.set("x-d1-rows-written", String(tally.written));
      out.headers.set("x-d1-queries", String(tally.queries));
      return out;
    },
  };
}
