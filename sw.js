// Scope the cache to this project: other GitHub Pages apps share this origin.
const CACHE_PREFIX = `shadowing-studio-${encodeURIComponent(new URL(self.registration.scope).pathname)}-`;
const CACHE_NAME = `${CACHE_PREFIX}v1`;
const APP_FILES = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './core.js',
  './storage.js',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
];
const CACHE_URLS = APP_FILES.map(path => new URL(path, self.registration.scope).href);
const ALLOWED_URLS = new Set(CACHE_URLS);

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(CACHE_URLS)));
  // Keep an already-open practice session on its current worker. The new
  // worker activates naturally once old tabs close; assets are network-first.
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
      .map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  url.search = '';
  url.hash = '';
  const cacheKey = url.href;
  // No user audio, uploads, blob URLs, or unrelated pages enter this cache.
  if (!ALLOWED_URLS.has(cacheKey)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const response = await fetch(event.request);
      if (response.ok && response.type !== 'opaque') {
        // A cache quota error must not prevent an otherwise successful load.
        event.waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
        return response;
      }
      return (await cache.match(cacheKey)) || response;
    } catch {
      return (await cache.match(cacheKey)) || new Response(
        'オフラインで開く準備ができていません。一度インターネットに接続して、このページを開いてください。',
        { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
      );
    }
  })());
});
