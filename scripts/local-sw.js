// VERSION and ASSETS are inserted by build-local.mjs. Install an entire
// revision atomically. Existing tabs keep their version until they close.
const scope = self.registration.scope;
const prefix = 'this-moment:local:' + encodeURIComponent(scope) + ':';
const cacheName = prefix + VERSION;
const assets = new Map(Object.entries(ASSETS).map(([path, integrity]) => [new URL(path, scope).href, integrity]));
const urls = [...assets.keys()];

function download(url) {
  return new Request(url, { cache: 'reload', integrity: assets.get(url) });
}

async function missingFiles(cache) {
  const entries = await Promise.all(urls.map(url => cache.match(url)));
  return urls.filter((_, i) => !entries[i]?.ok);
}

async function ensureOffline(repair) {
  const cache = await caches.open(cacheName);
  const missing = await missingFiles(cache);
  if (!missing.length) return true;
  if (!repair) return false;
  // addAll is atomic. If the server now has a newer release, integrity
  // checks prevent filling holes in the active cache with those files.
  await cache.addAll(missing.map(download));
  return !(await missingFiles(await caches.open(cacheName))).length;
}

self.addEventListener('message', event => {
  if (event.data?.type !== 'check-local-files' || !event.ports[0]) return;
  event.waitUntil((async () => {
    const ready = event.data.revision === VERSION &&
      await ensureOffline(event.data.repair === true).catch(() => false);
    event.ports[0].postMessage(ready);
  })());
});

self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(cacheName);
  await cache.addAll(urls.map(download));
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
  if (!assets.has(key)) return;
  event.respondWith((async () => {
    const cached = await (await caches.open(cacheName)).match(key);
    return cached || fetch(event.request);
  })());
});
