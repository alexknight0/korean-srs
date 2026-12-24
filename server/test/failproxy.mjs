// A tiny proxy in front of a local Worker (fixture.mjs started with FIXTURE_D1_FAIL=1) for looking at how the apps show Cloudflare's
// daily database limit: while the switch is on, every request carries x-d1-fail: limit and the Worker answers as D1 does when the
// allowance is used up (503, code d1_limit). Nothing real is touched.
//   node test/failproxy.mjs <workerPort> <proxyPort>      then GET /_fail/on | /_fail/off on the proxy (the apps use the proxy port)
import { createServer, request } from "node:http";

const [workerPort, proxyPort] = process.argv.slice(2).map(Number);
let fail = false;
createServer((req, res) => {
  if (req.url === "/_fail/on" || req.url === "/_fail/off") { fail = req.url.endsWith("on"); res.end(JSON.stringify({ fail })); return; }
  const headers = { ...req.headers, host: `127.0.0.1:${workerPort}`, ...(fail ? { "x-d1-fail": "limit" } : {}) };
  const up = request({ host: "127.0.0.1", port: workerPort, path: req.url, method: req.method, headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on("error", () => { res.statusCode = 502; res.end(); });
  req.pipe(up);
}).listen(proxyPort, "127.0.0.1", () => console.log(`proxy on ${proxyPort} -> ${workerPort}`));
