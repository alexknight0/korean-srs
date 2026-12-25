// Service worker for Malmun (scope ./ only). Caches the app shell so the site opens offline, and the pinned
// Firebase/update-light modules it imports. Network first, so a deploy shows up at once; the cache is the
// offline fallback. Review data and audio are not handled here (the app keeps those itself in localStorage
// and the Cache API 'korean-srs-audio-2'). It never touches caches that are not named korean-srs-shell-*.
const CACHE = "korean-srs-shell-v1";
const CROSS = [/^https:\/\/www\.gstatic\.com\/firebasejs\//, /^https:\/\/cdn\.jsdelivr\.net\/gh\/alexknight0\/pages-common@/];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(["./", "index.html", "style.css", "app.js", "api.js", "auth.js", "chat.js", "offline.js", "typein.js", "hint-glyph.js", "stats.js", "words-view.js", "manifest.webmanifest", "icons/icon-192.png"])));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith("korean-srs-shell-") && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const sameScope = url.origin === location.origin && url.pathname.startsWith(new URL("./", location.href).pathname);
  const cross = CROSS.some((re) => re.test(req.url));
  if (!sameScope && !cross) return; // the API, other sites' paths, anything else: untouched
  if (sameScope && url.pathname.endsWith("/version.js")) return; // must fail offline, or the update light would lie
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    } catch (err) {
      const hit = await cache.match(req, { ignoreSearch: sameScope });
      if (hit) return hit;
      throw err;
    }
  })());
});
