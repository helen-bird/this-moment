// VERSION and ASSETS are inserted by build-local.mjs. Install an entire
// revision atomically. Existing tabs keep their version until they close.
const scope = self.registration.scope;
const prefix = 'this-moment:local:' + encodeURIComponent(scope) + ':';
const cacheName = prefix + VERSION;
const urls = new Set(ASSETS.map(path => new URL(path, scope).href));

self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(cacheName);
  await cache.addAll([...urls].map(url => new Request(url, { cache: 'reload' })));
})()));

self.addEventListener('activate', event => event.waitUntil((async () => {
  const keys = await caches.keys();
  await Promise.all(keys.filter(key => key.startsWith(prefix) && key !== cacheName).map(key => caches.delete(key)));
  await self.clients.claim();
})()));

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  // Match only the fixed app files, ignoring version queries and launch tags.
  url.search = '';
  url.hash = '';
  const key = url.href === new URL('index.html', scope).href ? scope : url.href;
  if (!urls.has(key)) return;
  event.respondWith((async () => {
    const cached = await (await caches.open(cacheName)).match(key);
    return cached || fetch(event.request);
  })());
});
