import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import vm from 'node:vm';

const worker = readFileSync(new URL('../scripts/local-sw.js', import.meta.url), 'utf8');

async function installAt(path) {
  const scope = 'https://example.invalid' + path;
  const listeners = {};
  const cache = new Map();
  const network = new Map();
  const requested = [];
  const assets = {};
  for (const file of ['./', 'app.js', 'manifest.en.webmanifest']) {
    const url = new URL(file, scope).href;
    network.set(url, url);
    assets[file] = 'sha256-' + createHash('sha256').update(url).digest('base64');
  }
  vm.runInNewContext(worker, {
    URL, Request, VERSION: 'test', ASSETS: assets,
    self: { registration: { scope }, addEventListener: (name, fn) => { listeners[name] = fn; } },
    caches: { open: async () => ({
      addAll: async requests => {
        // Check each Request's integrity through Fetch before committing the batch.
        const staged = await Promise.all(requests.map(async req => {
          requested.push(req.url);
          const response = await fetch('data:,' + encodeURIComponent(network.get(req.url)), { integrity: req.integrity });
          return [req.url, response];
        }));
        for (const [url, response] of staged) cache.set(url, response);
      },
      match: async key => cache.get(key)?.clone()
    }) },
    fetch: () => { throw new Error('Cannot use the network offline'); }
  });
  let install;
  listeners.install({ waitUntil: pending => { install = pending; } });
  await install;
  requested.length = 0;
  function offline(url, method = 'GET') {
    let response;
    listeners.fetch({ request: { url, method }, respondWith: pending => { response = pending; } });
    return response?.then(res => res.text());
  }
  async function check(repair, revision = 'test') {
    let answer, work;
    listeners.message({
      data: { type: 'check-local-files', repair, revision },
      ports: [{ postMessage: value => { answer = value; } }],
      waitUntil: pending => { work = pending; }
    });
    await work;
    return answer;
  }
  return { scope, cache, network, requested, offline, check };
}

for (const path of ['/', '/this-moment/']) {
  test('offline navigation uses the installed shell and never intercepts unrelated URLs at ' + path, async () => {
    const { offline, scope } = await installAt(path);
    for (const suffix of ['#today', 'index.html#settings', '?source=icon#review', '#library'])
      assert.equal(await offline(scope + suffix), scope);
    assert.equal(await offline(scope + 'app.js?v=1'), scope + 'app.js');
    assert.equal(await offline(scope + 'manifest.en.webmanifest'), scope + 'manifest.en.webmanifest');
    for (const other of [scope + 'api/state', scope + 'elsewhere/', 'https://elsewhere.invalid/app.js'])
      assert.equal(offline(other), undefined);
    assert.equal(offline(scope, 'POST'), undefined);
  });

  test('detects missing offline files and repairs only the gaps at ' + path, async () => {
    const { scope, cache, network, requested, offline, check } = await installAt(path);
    assert.equal(await check(false), true);
    cache.delete(scope + 'app.js');
    assert.equal(await check(false), false);
    assert.deepEqual(requested, []);
    assert.equal(await check(true), true);
    assert.deepEqual(requested, [scope + 'app.js']);
    assert.equal(await offline(scope + 'app.js'), scope + 'app.js');

    cache.clear();
    assert.equal(await check(false), false);
    assert.equal(await check(true), true);
    assert.deepEqual([...cache.keys()], [...network.keys()]);
    assert.equal(await check(false), true);
    assert.equal(await offline(scope + 'index.html#settings'), scope);
  });
}

test('never repairs with a different revision or marks the incomplete cache ready', async () => {
  const { scope, cache, network, check, requested } = await installAt('/this-moment/');
  assert.equal(await check(true, 'other'), false);
  assert.deepEqual(requested, []);
  cache.delete(scope + 'app.js');
  cache.delete(scope + 'manifest.en.webmanifest');
  network.set(scope + 'app.js', 'new release');
  assert.equal(await check(true), false);
  assert.deepEqual([...cache.keys()], [scope]);
  assert.equal(await check(false), false);
});
