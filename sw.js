// 最小 Service Worker：只用來確認註冊是否可行，不攔截任何請求、不做快取。
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
