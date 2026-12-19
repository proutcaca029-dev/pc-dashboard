/* PC Dashboard — service worker.
   Stratégie : réseau d'abord pour la page et les scripts (garanti à jour après
   une correction), cache uniquement en secours hors-ligne. Les API et le
   WebSocket ne sont jamais mis en cache. */
const CACHE = 'pc-dashboard-v10';
const SHELL = ['/', '/index.html', '/style.css', '/app.js', '/theme-init.js', '/vendor/chart.umd.min.js', '/manifest.json', '/icon-192.png', '/icon-512.png', '/logo.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;
  // API authentifiée, WebSocket, jetons et réponses non cachables : jamais de cache.
  if (url.pathname.startsWith('/api') || url.pathname === '/ws') return;
  if (event.request.headers.has('x-session-token') || event.request.headers.has('authorization')) return;
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok && url.origin === self.location.origin) {
          const cc = response.headers.get('cache-control') || '';
          if (/no-store|no-cache/i.test(cc) || response.headers.has('set-cookie')) return response;
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request).then((cached) => cached || caches.match('/index.html')))
  );
});
