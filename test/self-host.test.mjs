import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFile } from 'node:fs/promises';

const origin = 'https://planner.example.invalid';
const bundle = await build({ entryPoints: ['src/worker.js'], bundle: true, format: 'esm',
  external: ['cloudflare:workers'], platform: 'browser', write: false });
const config = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url)));
function settings(code) {
  return convertV4MiniflareOptions({ name: 'owner-tests', modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: config.compatibility_date, bindings: code ? { THIS_MOMENT_ACCESS_CODE: code } : {},
    durableObjects: { JOURNAL: { className: 'TimeJournal', useSQLite: true } },
    outboundService: () => { throw new Error('Unexpected outbound call'); } });
}

test('private journal refuses unconfigured, cross-site and stale access, preserving data across code rotation', async (t) => {
  const runtime = new Miniflare(settings());
  t.after(() => runtime.dispose());
  const call = (path, cookie = '', body, site = origin) => runtime.dispatchFetch(origin + '/api/' + path, {
    headers: { Cookie: cookie, Origin: site, 'Content-Type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  const code = crypto.randomUUID();
  assert.equal((await call('login', '', { accessCode: code })).status, 503);
  await runtime.setOptions(settings(code));
  assert.equal((await call('export')).status, 401);
  assert.equal((await call('login', '', { accessCode: code }, 'https://another.invalid')).status, 403);
  assert.equal((await call('login', '', { accessCode: 'incorrect' })).status, 401);
  async function login(accessCode) {
    const result = await call('login', '', { accessCode });
    assert.equal(result.status, 200);
    const header = result.headers.get('set-cookie');
    for (const property of ['Secure', 'HttpOnly', 'SameSite=Strict']) assert.ok(header.includes(property));
    assert.ok(!header.includes(accessCode));
    return header.split(';')[0];
  }
  const cookie = await login(code);
  const initial = await (await call('state', cookie)).json();
  assert.equal(initial.tasks.length, 0);
  assert.ok(initial.push.publicKey.length > 80);
  const project = { requestId: crypto.randomUUID(), name: 'Writing', quotaMinutes: 60, expectedRevision: initial.revision };
  assert.equal((await call('projects', cookie, project, 'https://another.invalid')).status, 403);
  assert.equal((await call('projects', cookie, project)).status, 200);
  const next = crypto.randomUUID();
  await runtime.setOptions(settings(next));
  assert.equal((await call('state', cookie)).status, 401);
  assert.equal((await call('login', '', { accessCode: code })).status, 401);
  const renewed = await login(next);
  const state = await (await call('state', renewed)).json();
  assert.equal(state.push.publicKey, initial.push.publicKey);
  assert.equal(state.projects[0].name, 'Writing');
  const file = await (await call('export', renewed)).text();
  assert.equal(JSON.parse(file).projects[0].quotaMinutes, 60);
  for (const key of [code, next, 'VAPID_PRIVATE_KEY', 'subscriptions', 'loginAttempts', initial.push.publicKey])
    assert.equal(file.includes(key), false);
  for (let n = 0; n < 10; n++) assert.equal((await call('login', '', { accessCode: 'incorrect' })).status, 401);
  assert.equal((await call('login', '', { accessCode: next })).status, 429);
});
