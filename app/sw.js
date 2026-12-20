// 離線快取：App 本體用 cache-first（版本號變更時整批更新），測速點資料用 network-first（失敗就用快取）。
const VERSION = '2026-12-21.1';
const AI_CACHE = 'dashcam-ai-v1'; // 辨識模型與執行檔（第一次使用時快取，與 App 版本無關）
const APP_CACHE = `dashcam-app-${VERSION}`;
const DATA_CACHE = 'dashcam-data';
const DATA_URL = 'data/speedcams.json';
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
  'js/main.js', 'js/recorder.js', 'js/storage.js', 'js/opfs-writer.js', 'js/speedcam.js', 'js/alerts.js', 'js/detect.js', 'js/detect-worker.js', 'js/fusion.js', 'js/collect.js', 'js/serial-gps.js', 'js/phone-link.js', 'js/zip.js', 'js/sensor-log.js', 'js/traffic-light.js', 'js/vendor/mp4-muxer.mjs',
];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(APP_CACHE);
    await c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })));
    try {
      const r = await fetch(DATA_URL, { cache: 'reload' });
      if (r.ok) await (await caches.open(DATA_CACHE)).put(DATA_URL, r);
    } catch { /* 離線安裝時略過 */ }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('dashcam-app-') && k !== APP_CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

const scopePath = new URL(self.registration.scope).pathname;

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || !url.pathname.startsWith(scopePath)) return;
  const rel = url.pathname.slice(scopePath.length);
  if (rel === DATA_URL) { e.respondWith(dataFirst(e.request).then(isolate)); return; }
  if (rel.startsWith('ai/')) { e.respondWith(aiFirst(e.request).then(isolate)); return; }
  e.respondWith((async () => {
    const c = await caches.open(APP_CACHE);
    const hit = await c.match(e.request, { ignoreSearch: true }) || (e.request.mode === 'navigate' ? await c.match('index.html') : null);
    return isolate(hit || await fetch(e.request));
  })());
});

// 加上 COOP/COEP，讓頁面與 Worker 進入跨來源隔離（WASM 多執行緒需要）。App 只用同源資源。
function isolate(res) {
  if (!res || res.status === 0 || res.type === 'opaque') return res;
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

async function aiFirst(req) {
  const c = await caches.open(AI_CACHE);
  const hit = await c.match(req, { ignoreSearch: true });
  if (hit) return hit;
  const r = await fetch(req);
  if (r.status === 200 && !req.headers.has('range')) await c.put(req, r.clone());
  return r;
}

async function dataFirst(req) {
  const c = await caches.open(DATA_CACHE);
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 6000);
    const r = await fetch(DATA_URL, { cache: 'no-cache', signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) throw new Error(r.status);
    await c.put(DATA_URL, r.clone());
    return r;
  } catch {
    const hit = await c.match(DATA_URL);
    if (!hit) return new Response(JSON.stringify({ updated: null, cams: [] }), { headers: { 'content-type': 'application/json', 'x-dashcam-cache': '1' } });
    const h = new Headers(hit.headers); h.set('x-dashcam-cache', '1');
    return new Response(await hit.blob(), { headers: h });
  }
}
