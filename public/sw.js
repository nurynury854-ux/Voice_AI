/**
 * Caches the app shell so the button appears instantly and survives a flaky
 * connection. The pipeline itself needs the network, so /api/ is never cached —
 * a stale answer would be worse than an honest failure.
 */

const CACHE = 'voice-ai-v2';

const SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './recorder.js',
  './pcm-worklet.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Never cache the pipeline or the auth state, and never serve them from
  // cache — a cached "unlocked" answer would defeat the gate entirely.
  if (url.pathname.includes('/api/')) return;
  // The manifest is generated per language by the server.
  if (url.pathname.endsWith('/manifest.webmanifest')) return;
  if (event.request.method !== 'GET') return;

  // Stale-while-revalidate: answer instantly from cache, refresh in the
  // background. Without the revalidate step, edits to the app would never
  // reach an installed phone without manually bumping CACHE.
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(event.request);
      const network = fetch(event.request)
        .then((res) => {
          if (res && res.ok) cache.put(event.request, res.clone());
          return res;
        })
        .catch(() => null);
      return cached || (await network) || Response.error();
    })
  );
});
