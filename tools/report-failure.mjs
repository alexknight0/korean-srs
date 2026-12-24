#!/usr/bin/env node
// The workflow's failure step: tells the Worker that the GitHub run failed (or was cancelled) and why, so the Words page shows
// the reason and a Log link, and prints the reason for the issue step (`reason=` in $GITHUB_OUTPUT).
//   node report-failure.mjs
// The reason comes from the failure file (MALMUN_FAILURE_FILE, written by sync-learning.mjs / generate.mjs, see failures.mjs);
// without one a step outside the tools failed (checkout, install, sign-in) or the job was cancelled or timed out. It never fails:
// when the Worker cannot take it (Cloudflare's database limit is reached, the server is unreachable) it says so and the GitHub
// issue is the record. Only fixed sentences are sent or printed (the logs are public).
import fs from 'node:fs';
import { workerToken } from './env.mjs';
import { info, httpError } from './quiet.mjs';
import { REASONS, classify, readFailure, tagSource } from './failures.mjs';

const BASE_DEFAULT = 'https://korean-srs.alexknight0.workers.dev';

/** -> { reason, reported: boolean, why?: text }. Everything is injectable for tests. */
export async function reportFailure({ file, runUrl, base = BASE_DEFAULT, token, fetchFn = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 3 } = {}) {
  const f = readFailure(file) ?? {};
  const reason = typeof f.text === 'string' && f.text ? f.text : REASONS.github;
  const post = async (route, body) => {
    let last;
    for (let attempt = 0; attempt < tries; attempt++) {
      try {
        const res = await fetchFn(base + route, { method: 'POST', headers: { Authorization: `Bearer ${token ?? workerToken()}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
        if (res.ok) return await res.json();
        last = tagSource(httpError(`POST ${route.split('?')[0]}`, res.status, await res.text()), 'worker');
        if (res.status < 500) break; // (a refusal such as 404 or 401 will not change; 5xx and network errors are tried again)
        if (last.code === 'd1_limit') break; // (the limit does not lift within minutes)
      } catch (err) { last = tagSource(err, 'worker'); }
      if (attempt < tries - 1) await sleep(5000 * (attempt + 1));
    }
    throw last;
  };
  try {
    let id = f.runId ?? null;
    if (!id) id = (await post('/admin/sync/runs', { source: 'cloud', ...(runUrl ? { run_url: runUrl } : {}) })).id;
    // With the tools' own reason this replaces whatever the run says; without one it only closes a run that is still "running"
    // (a finished run already has its better reason, e.g. when only the issue step failed).
    await post(`/admin/sync/runs/${encodeURIComponent(id)}`, { state: 'failed', error: reason, ...(f.text ? {} : { if_running: true }) });
    return { reason, reported: true };
  } catch (err) {
    return { reason, reported: false, why: classify(err).text };
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const runUrl = process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : undefined;
  const r = await reportFailure({ file: process.env.MALMUN_FAILURE_FILE, runUrl, base: process.env.KOREAN_SRS_URL || BASE_DEFAULT });
  info(r.reported ? `failure reported to the Words page: ${r.reason}` : `could not report to the Words page (${r.why}); the issue has it: ${r.reason}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `reason=${r.reason}\n`);
}
