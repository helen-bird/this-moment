import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { appShellResponse, APP_RELEASE } from '../src/app-shell.js';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const calls = [];
const assets = { fetch: async request => {
  calls.push(request);
  return new Response(new URL(request.url).pathname === '/' ? html : 'static asset', { headers: {
    'Content-Length': '10', 'Content-Encoding': 'gzip', ETag: 'old-etag', 'Set-Cookie': 'must-not-forward',
  } });
} };
const request = (path, method = 'GET') => new Request(`https://app.invalid${path}`, {
  method, headers: { Cookie: 'private', 'If-None-Match': 'old', Authorization: 'private' },
});

test('recovery is a direct uncached shell with fresh allowlisted resources and a static release marker', async () => {
  const response = await appShellResponse(request('/api/app-shell?next=https://other.invalid'), assets);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.ok(body.includes(`href="/api/app-assets/${APP_RELEASE}/styles.css"`));
  assert.ok(body.includes(`src="/api/app-assets/${APP_RELEASE}/app.js"`));
  assert.ok(body.includes(`更新入口 · ${APP_RELEASE}`));
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('Content-Type'), 'text/html; charset=utf-8');
  assert.match(response.headers.get('Content-Security-Policy'), /script-src 'self'/);
  for (const name of ['Content-Length', 'Content-Encoding', 'ETag', 'Set-Cookie', 'Location']) assert.equal(response.headers.get(name), null);
  assert.equal(calls.at(-1).url, 'https://app.invalid/');
  assert.deepEqual([...calls.at(-1).headers], []);
});

test('only fixed current-version shell assets are public; paths cannot proxy private data or arbitrary files', async () => {
  for (const path of ['/api/state', '/api/export', '/api/app-shell/extra', '/api/app-assets/0.3.1/app.js',
    `/api/app-assets/${APP_RELEASE}/sw.js`, `/api/app-assets/${APP_RELEASE}/../../state`, '/api/app-assets/0.3.2/%2e%2e%2fstate']) {
    assert.equal(await appShellResponse(request(path), assets), null, path);
  }
  for (const file of ['app.js', 'styles.css']) {
    const response = await appShellResponse(request(`/api/app-assets/${APP_RELEASE}/${file}`), assets);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'static asset');
    assert.equal(calls.at(-1).url, `https://app.invalid/${file}`);
  }
});

test('HEAD has no body and all other methods are rejected without upstream access', async () => {
  assert.equal(await (await appShellResponse(request('/api/app-shell', 'HEAD'), assets)).text(), '');
  for (const method of ['POST', 'DELETE', 'OPTIONS', 'PUT']) {
    const before = calls.length;
    const response = await appShellResponse(request('/api/app-shell', method), assets);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('Allow'), 'GET, HEAD');
    assert.equal(calls.length, before);
  }
});

test('asset redirects and unavailable resources fail closed without redirecting to the stale shell', async () => {
  for (const status of [301, 404, 503]) {
    const response = await appShellResponse(request('/api/app-shell'), { fetch: async () => new Response('private upstream detail', { status, headers: { Location: '/' } }) });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Location'), null);
    assert.ok(!(await response.text()).includes('private'));
  }
});

const hooks = registerHooks({ resolve(specifier, context, next) {
  return specifier === 'cloudflare:workers' ? { url: 'data:text/javascript,export class DurableObject {}', shortCircuit: true } : next(specifier, context);
} });
const { default: worker } = await import('../src/worker.js');
hooks.deregister();

test('real Worker dispatcher keeps every record route authenticated beside the public shell', async () => {
  const env = { ASSETS: assets, THIS_MOMENT_ACCESS_CODE: 'synthetic-app-shell-test-only',
    JOURNAL: { idFromName: name => name, get: () => ({ fetch() { throw new Error('Private handler must not run'); } }) } };
  assert.equal((await worker.fetch(request('/api/app-shell'), env)).status, 200);
  for (const path of ['/api/state', '/api/export', '/api/tasks/complete', '/api/app-assets/unknown/app.js']) {
    assert.equal((await worker.fetch(request(path), env)).status, 401, path);
  }
  assert.equal((await worker.fetch(request('/api/app-shell', 'POST'), env)).status, 405);
});
