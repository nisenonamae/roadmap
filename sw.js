// 行軍表のサービスワーカー(r139 の作り)
// 開くとき:ネットの最新を待つのは1秒まで(画面のほかのファイルは0.4秒まで)。間に合えば最新、間に合わなければ前に開いたときの画面をすぐ出し、最新は裏で取って次に開いたときに使う。
// 「アプリを最新の版に」(URL に v= が付く)のときと、手元に何も無いときは、ネットを待つ。
// 同じ nisenonamae.github.io のほかのアプリの保存には手を出さない(自分の場所の古い保存だけを消す)
const CACHE = "roadmap-shell-v2";
self.addEventListener("install", e => { self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil((async () => {
    const scope = self.registration.scope;
    for (const k of await caches.keys()) {
      if (k === CACHE) continue;
      const c = await caches.open(k), reqs = await c.keys();
      if (reqs.length && reqs.every(r => r.url.startsWith(scope))) await caches.delete(k);   // 自分の場所だけの保存なら消す
    }
    await self.clients.claim();
  })());
});
self.addEventListener("fetch", e => {
  const req = e.request; if (req.method !== "GET") return;
  const url = new URL(req.url); if (url.origin !== location.origin || !req.url.startsWith(self.registration.scope)) return;
  const nav = req.mode === "navigate", key = nav ? new Request(url.origin + url.pathname) : req;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const net = fetch(req, { cache: "no-store" }).then(res => { if (res && res.ok) cache.put(key, res.clone()).catch(() => {}); return res; });
    const hit = await cache.match(key);
    if (!hit || url.searchParams.has("v")) { try { return await net; } catch (err) { if (hit) return hit; throw err; } }
    e.waitUntil(net.catch(() => {}));                    // 間に合わなくても最新は取っておく
    const first = await Promise.race([net.catch(() => null), new Promise(r => setTimeout(() => r(null), nav ? 1000 : 400))]);
    return first && first.ok ? first : hit;
  })());
});
