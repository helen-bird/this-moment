import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const worker = readFileSync(new URL('../scripts/local-sw.js', import.meta.url), 'utf8');

for (const path of ['/', '/this-moment/']) {
  test('offline navigation uses the installed shell and never intercepts unrelated URLs at ' + path, async () => {
    const scope = 'https://example.invalid' + path;
    const listeners = {};
    const cache = new Map();
    vm.runInNewContext(worker, {
      URL, Request, VERSION: 'test', ASSETS: ['./', 'app.js', 'manifest.en.webmanifest'],
      self: { registration: { scope }, addEventListener: (name, fn) => { listeners[name] = fn; } },
      caches: { open: async () => ({
        addAll: async requests => { for (const req of requests) cache.set(req.url, req.url); },
        match: async key => cache.get(key)
      }) },
      fetch: () => { throw new Error('Cannot use the network offline'); }
    });
    let install;
    listeners.install({ waitUntil: pending => { install = pending; } });
    await install;
    function offline(url, method = 'GET') {
      let response;
      listeners.fetch({ request: { url, method }, respondWith: pending => { response = pending; } });
      return response;
    }
    for (const suffix of ['#today', 'index.html#settings', '?source=icon#review', '#library'])
      assert.equal(await offline(scope + suffix), scope);
    assert.equal(await offline(scope + 'app.js?v=1'), scope + 'app.js');
    assert.equal(await offline(scope + 'manifest.en.webmanifest'), scope + 'manifest.en.webmanifest');
    for (const other of [scope + 'api/state', scope + 'elsewhere/', 'https://elsewhere.invalid/app.js'])
      assert.equal(offline(other), undefined);
    assert.equal(offline(scope, 'POST'), undefined);
  });
}
