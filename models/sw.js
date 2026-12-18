// 模型比較頁專用 Service Worker：
// 1) 幫同源回應加上 COOP/COEP，讓頁面進入 crossOriginIsolated，WASM 才能用多執行緒。
// 2) vendor/ 與 weights/ 下的大型檔案（框架與模型）快取一次，重測時不用再下載。
const CACHE = 'model-bench-v1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('model-bench-') && k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));
self.addEventListener('message', e => { if (e.data === 'clear-cache') e.waitUntil(caches.delete(CACHE)); });
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith((async () => {
    let res;
    if (/\/(vendor|weights)\//.test(new URL(req.url).pathname) && !req.headers.has('range')) {
      const c = await caches.open(CACHE);
      res = await c.match(req, { ignoreSearch: true });
      if (!res) { res = await fetch(req); if (res.status === 200) await c.put(req, res.clone()); }
    } else {
      res = await fetch(req);
    }
    if (res.status === 0) return res;
    const h = new Headers(res.headers);
    h.set('Cross-Origin-Opener-Policy', 'same-origin');
    h.set('Cross-Origin-Embedder-Policy', 'require-corp');
    h.set('Cross-Origin-Resource-Policy', 'same-origin');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  })());
});
