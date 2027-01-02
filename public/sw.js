// 通信できる時は最新を取り、できない時だけ控えを使う
const CACHE = "nekonote-v1";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(
    fetch(req).then(res => {
      if (res.ok) {
        const copy = res.clone();
        e.waitUntil(caches.open(CACHE).then(c => c.put(req, copy)));
      }
      return res;
    }).catch(async () => {
      const hit = await caches.match(req) || (req.mode === "navigate" ? await caches.match("/") : null);
      return hit || Response.error();
    })
  );
});
