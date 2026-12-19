const CACHE = 'time-shell-v0128-single';
const FILES = ['/', '/styles.css?v=0.12.8', '/app.js?v=0.12.8', '/manifest.webmanifest', '/manifest.en.webmanifest',
  '/i18n.js', '/calendar.js'];
self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  await cache.addAll(FILES.map(path => new Request(new URL(path, self.location.origin), { cache: 'reload' })));
  await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil(Promise.all([
  caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('time-shell-') && k !== CACHE).map(k => caches.delete(k)))), self.clients.claim()
])));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/') || event.request.method !== 'GET') return;
  const shell = event.request.mode === 'navigate' || ['/', '/index.html', '/app.js', '/styles.css', '/manifest.webmanifest', '/manifest.en.webmanifest', '/i18n.js', '/calendar.js'].includes(url.pathname);
  event.respondWith(fetch(shell ? new Request(event.request, { cache: 'no-store' }) : event.request).then(response => {
    if (response.ok && FILES.includes(url.pathname + url.search)) {
      const copy = response.clone();
      event.waitUntil(caches.open(CACHE).then(cache => cache.put(event.request, copy)));
    }
    return response;
  }).catch(async () => {
    const cache = await caches.open(CACHE);
    return await cache.match(event.request) || (event.request.mode === 'navigate' && await cache.match('/')) || Response.error();
  }));
});
self.addEventListener('push', event => event.waitUntil((async () => {
  let data;
  try { data = event.data.json(); } catch { data = { title: '时间提醒', body: '打开应用查看提醒。' }; }
  // Always show a visible notification, including while a window is open.
  await self.registration.showNotification(data.title || '时间提醒', {
    body: data.body || '', tag: data.id || 'time-reminder', data: { id: data.id, url: '/' }
  });
  if (data.id) {
    try { await fetch('/api/push/receipt', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: data.id }) }); } catch { /* receipt is best effort; user confirmation remains authoritative */ }
  }
})()));
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = windows.find(client => new URL(client.url).origin === self.location.origin);
    if (app) return app.focus();
    return self.clients.openWindow('/');
  })());
});
