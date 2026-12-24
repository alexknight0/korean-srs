// Progress reporter: tells the Worker (admin routes /admin/sync/*) which run is going and which stage each word is
// in, so the Words page can show it. Never throws and never changes an exit code: a failed report is logged once as
// `progress: <status>` and the run carries on. Stage updates are buffered and sent as ONE batch at most every 3 s
// (plus at once when a word ends as done/failed, and at the end), to stay far below D1's free write limit.
import { workerToken } from './env.mjs';

const BASE_DEFAULT = 'https://korean-srs.alexknight0.workers.dev';
export const FLUSH_MS = 3000;
const RETRIES = 2; // (so 3 tries in all)
const trim = (s) => String(s ?? '').slice(0, 120);

/** createReporter({ base, token, env, fetchFn, now }) -> { startRun, stage, finishRun, runId }. Everything is injectable for tests. */
export function createReporter({ base, token, env = process.env, fetchFn = fetch, retryMs = 1000 } = {}) {
  const off = env.MALMUN_PROGRESS === 'off';
  let runId = env.MALMUN_RUN_ID || null;
  let ownsRun = false;
  let disabled = off;
  let warned = false;
  let lastFlush = 0;
  let timer = null;
  let inflight = Promise.resolve();
  const pending = new Map();
  const warn = (what) => { if (!warned) { warned = true; console.error(`progress: ${what}`); } };

  // A dropped connection (EPIPE, ECONNRESET: a kept-alive socket the far end closed during a long quiet stretch) is
  // tried again: on 2026-12-24 the run's last report failed that way, so the Worker never heard it finished and marked
  // a successful run failed 20 minutes later. HTTP errors are not retried.
  async function post(route, body) {
    if (disabled) return null;
    for (let attempt = 0; ; attempt++) {
      try {
        const tok = token ?? workerToken(env);
        const res = await fetchFn((base ?? env.KOREAN_SRS_URL ?? BASE_DEFAULT) + route, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(5000),
        });
        if (res.status === 404) { disabled = true; warn('404 (Worker has no sync routes)'); return null; }
        if (!res.ok) { // (a short code from the Worker such as d1_limit says why: "progress: 503 d1_limit")
          let code = '';
          try { const c = (await res.json())?.code; if (typeof c === 'string' && /^[a-z0-9_]{1,30}$/.test(c)) code = ` ${c}`; } catch { /* no body */ }
          warn(`${res.status}${code}`); return null;
        }
        return await res.json();
      } catch (err) {
        if (attempt < RETRIES) { await new Promise((r) => setTimeout(r, retryMs * (attempt + 1))); continue; }
        warn(err?.name === 'TimeoutError' ? 'timeout' : (err?.cause?.code || err?.code || err?.name || 'error'));
        return null;
      }
    }
  }

  function flush() {
    clearTimeout(timer); timer = null;
    if (!runId || !pending.size || disabled) return inflight;
    const words = [...pending.values()].slice(0, 100);
    for (const w of words) pending.delete(w.lemma);
    lastFlush = Date.now();
    inflight = inflight.then(() => post('/admin/sync/words', { run_id: runId, words })).catch(() => {});
    if (pending.size) schedule();
    return inflight;
  }
  function schedule() {
    if (timer) return;
    timer = setTimeout(flush, Math.max(0, FLUSH_MS - (Date.now() - lastFlush)));
    timer.unref?.();
  }

  return {
    runId: () => runId,
    /** Creates a run record, unless MALMUN_RUN_ID says a parent process already did. Returns the id or null. */
    async startRun({ source, runUrl, planned } = {}) {
      if (disabled || runId) return runId;
      const inActions = !!env.GITHUB_ACTIONS;
      const url = runUrl ?? (inActions && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : undefined);
      const r = await post('/admin/sync/runs', { source: source ?? (inActions ? 'cloud' : 'mac'), ...(url ? { run_url: url } : {}), ...(planned !== undefined ? { planned } : {}) });
      runId = r?.id ?? null;
      ownsRun = !!runId;
      return runId;
    },
    stage(lemma, stage, n, total, reason) {
      try {
        if (!runId || disabled) return;
        const w = { lemma, stage };
        if (n !== undefined && n !== null) w.n = n;
        if (total !== undefined && total !== null) w.total = total;
        if (reason) w.reason = trim(reason);
        pending.set(lemma, w);
        if (stage === 'done' || stage === 'failed' || Date.now() - lastFlush >= FLUSH_MS) flush(); else schedule();
      } catch { /* never throws */ }
    },
    /** Sets the number of words the run will work on, once it is known (a child process that sees the --max-words
     *  limit knows it better than the parent that made the run). */
    async setPlanned(planned) {
      try { if (runId && !disabled && Number.isInteger(planned)) await post(`/admin/sync/runs/${encodeURIComponent(runId)}`, { planned }); } catch { /* never throws */ }
    },
    /** Sends what is buffered and, for the process that created the run, closes it. */
    async finishRun(state, { done, error } = {}) {
      try {
        await flush();
        await inflight;
        if (runId && ownsRun) await post(`/admin/sync/runs/${encodeURIComponent(runId)}`, { state, ...(done !== undefined ? { done } : {}), ...(error ? { error: trim(error) } : {}) });
      } catch { /* never throws */ }
    },
  };
}

const def = createReporter();
export const startRun = (o) => def.startRun(o);
export const stage = (...a) => def.stage(...a);
export const finishRun = (...a) => def.finishRun(...a);
export const setPlanned = (n) => def.setPlanned(n);
export const currentRunId = () => def.runId();
