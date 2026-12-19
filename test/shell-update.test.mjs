import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { APP_RELEASE } from '../src/app-shell.js';

const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const currentCache = `time-shell-v${APP_RELEASE.replaceAll('.', '')}-single`;
const obsoleteCaches = ['time-shell-v1', 'time-shell-v2'];
function fixture({ online = true, precacheFails = false } = {}) {
  const events = {}, calls = [], deletes = [], keys = [], hits = [];
  const cache = { addAll: async requests => { calls.push(...requests); if (precacheFails) throw new Error('offline'); },
    match: async request => { hits.push(request); return request === '/' ? new Response('current shell') : undefined; }, put: async () => {} };
  let skipped = false;
  const context = vm.createContext({ URL, Request: function(input, options) {
    return new Request(input instanceof Request ? input : input.url || input, options);
  }, Response, Promise,
    self: { location: { origin: 'https://app.invalid' }, addEventListener: (name, fn) => events[name] = fn,
      skipWaiting: async () => { skipped = true; }, clients: { claim: async () => {} } },
    caches: { open: async name => { keys.push(name); return cache; }, keys: async () => [...obsoleteCaches, currentCache, 'unrelated-cache'], delete: async key => deletes.push(key) },
    fetch: async request => { calls.push(request); if (!online) throw new Error('offline'); return new Response('fresh shell'); },
  });
  vm.runInContext(source, context);
  return { events, calls, deletes, keys, hits, skipped: () => skipped };
}
async function lifecycle(fixture, name) {
  let work;
  fixture.events[name]({ waitUntil: pending => work = pending });
  await work;
}

test('install revalidates versioned resources before activation; failed install preserves previous worker', async () => {
  const ok = fixture(); await lifecycle(ok, 'install');
  assert.ok(ok.calls.some(request => request.url.endsWith(`/app.js?v=${APP_RELEASE}`)));
  assert.ok(ok.calls.every(request => request.cache === 'reload'));
  assert.equal(ok.skipped(), true);
  const failed = fixture({ precacheFails: true });
  await assert.rejects(lifecycle(failed, 'install'));
  assert.equal(failed.skipped(), false);
});

test('activation only removes obsolete app shell caches', async () => {
  const f = fixture(); await lifecycle(f, 'activate');
  assert.deepEqual(f.deletes, obsoleteCaches);
});

test('record API and recovery assets bypass worker caching', () => {
  const f = fixture();
  for (const path of ['/api/state', '/api/app-shell', ...['app.js', 'styles.css'].map(file => `/api/app-assets/${APP_RELEASE}/${file}`)]) {
    f.events.fetch({ request: new Request('https://app.invalid' + path), respondWith() { assert.fail('API must not be intercepted'); } });
  }
  assert.equal(f.calls.length, 0);
});

test('shell requests bypass HTTP cache and offline navigation falls back only to current shell', async () => {
  let work;
  const live = fixture();
  live.events.fetch({ request: new Request(`https://app.invalid/app.js?v=${APP_RELEASE}`), respondWith: p => work = p, waitUntil() {} });
  assert.equal(await (await work).text(), 'fresh shell');
  assert.equal(live.calls[0].cache, 'no-store');
  const offline = fixture({ online: false });
  // Node disallows constructing navigation requests; workerd/browser supplies it.
  offline.events.fetch({ request: { url: 'https://app.invalid/?v=anything', method: 'GET', mode: 'navigate' }, respondWith: p => work = p, waitUntil() {} });
  assert.equal(await (await work).text(), 'current shell');
  assert.deepEqual(offline.keys, [currentCache]);
  assert.equal(offline.hits.at(-1), '/');
});

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const setup = app.slice(app.indexOf('  function setupServiceWorker()'), app.indexOf('  async function enablePush()'));
const boot = app.slice(app.indexOf('  async function boot()'), app.indexOf('\n  document.addEventListener("this-moment-language"'));

test('initial state failure does not gate worker registration or wait for worker readiness', async () => {
  const calls = [];
  const context = vm.createContext({ serviceWorker: null, serviceWorkerSetup: null, state: null, authenticationReady: false, loadLegacyStorage() {}, STATE_KEY: 'state',
    navigator: { serviceWorker: { register: async (...args) => calls.push(args), ready: new Promise(() => {}) } },
    renderPush() {}, refreshOwnSubscription() {}, feedback() {}, readStorage: () => null,
    location: { hash: '#today' }, showPanel() {}, loadState: async () => { calls.push('state'); return false; },
  });
  vm.runInContext(setup + boot, context);
  await context.boot();
  assert.equal(calls[0][0], '/sw.js');
  assert.equal(calls[0][1].scope, '/');
  assert.equal(calls[0][1].updateViaCache, 'none');
  assert.equal(calls[1], 'state');
  context.setupServiceWorker();
  assert.equal(calls.length, 2, 'deduplicates a pending registration');
});

test('reload keeps pending day-plan and notification writes but drops unrecognized or credential-bearing requests', () => {
  const stateCode = app.slice(app.indexOf('  function loadLegacyStorage()'), app.indexOf('  function clearPrivateCache()'));
  function restore(saved) {
    const tab = new Map([['pending', JSON.stringify(saved)]]);
    const context = vm.createContext({
      authenticationReady: true, INSIGHT_KEY: 'analysis', LEGACY_REVIEW_KEY: 'reviews',
      COMPLETION_KEY: 'completions', PENDING_KEY: 'pending', pendingMutation: null,
      sessionStorage: { getItem: key => tab.get(key), removeItem: key => tab.delete(key) },
    });
    vm.runInContext(stateCode, context);
    context.loadLegacyStorage();
    return { pending: JSON.parse(JSON.stringify(context.pendingMutation)), stored: tab.has('pending') };
  }
  const draft = { path: '/api/day-plan', body: { requestId: 'plan-1', blocks: { 14: { taskIds: ['read'], note: 'Chapter 3' } } } };
  const subscription = { path: '/api/push/subscribe', body: { requestId: 'subscribe-1', endpoint: 'https://example.invalid/push' } };
  for (const saved of [draft, subscription]) assert.deepEqual(restore(saved), { pending: saved, stored: true });
  for (const saved of [{ path: '/api/login', body: { requestId: 'private', accessCode: 'test' } },
    { path: '/api/not-a-journal-write', body: draft.body }, { ...draft, body: { ...draft.body, token: 'test' } }])
    assert.deepEqual(restore(saved), { pending: null, stored: false });
});
