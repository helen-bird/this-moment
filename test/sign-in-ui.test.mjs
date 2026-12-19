import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { browserHelpers } from './browser-helpers.mjs';

const hooks = registerHooks({ resolve(specifier, context, next) {
  return specifier === 'cloudflare:workers' ? { url: 'data:text/javascript,export class DurableObject {}', shortCircuit: true } : next(specifier, context);
} });
const { default: worker } = await import('../src/worker.js');
hooks.deregister();
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

// Exercise the app’s startup and sign-in handlers against the Worker. The
// simulated browser deliberately does not retain any Set-Cookie responses.
function browser(code, unavailable = false) {
  const page = {}, calls = [], origin = 'https://planner.example.invalid';
  const $ = id => page[id] ??= { textContent: '', innerHTML: '', hidden: true };
  $('login-form').addEventListener = (name, fn) => { $('login-form')[name] = fn; };
  $('login-form').querySelector = () => $('submit');
  const env = { THIS_MOMENT_ACCESS_CODE: code,
    JOURNAL: { idFromName: name => name, get: () => ({ loginAttempt: async () => true }) } };
  const context = vm.createContext({ ...browserHelpers, $, state: null, fetching: false, lastConnectionInfo: null,
    APP_VERSION: 'test', location: new URL(origin), AbortController, clearTimeout, renderConnection() {},
    setTimeout(fn, ms) { if (ms === 700) queueMicrotask(fn); },
    async fetch(path, options) {
      calls.push(path);
      if (unavailable) return Response.json({ error: 'unavailable' }, { status: 503 });
      const request = new Request(origin + path, options);
      request.headers.set('Origin', origin);
      return worker.fetch(request, env);
    }
  });
  vm.runInContext(section('  const escape = ', '\n') +
    section('  function showLogin(', '  function adoptState(') +
    section('  async function loadState(', '  async function mutate(') +
    section('  $("login-form").addEventListener', '  function leaveWorkspace('), context);
  return { $, calls, env, load: context.loadState, async login(value) {
    $('access-code').value = value;
    await $('login-form').submit({ currentTarget: $('login-form'), preventDefault() {} });
    return $('login-error').textContent;
  } };
}

test('missing or invalid deployment secrets show setup instructions without disclosing values or retrying', async () => {
  for (const code of [undefined, 'synthetic-short', ' ' + crypto.randomUUID(), 'x'.repeat(129)]) {
    const { $, calls, env, load } = browser(code);
    await load();
    assert.deepEqual(calls, ['/api/state']);
    const guide = $('initial-connection-message').innerHTML;
    assert.match(guide, /THIS_MOMENT_ACCESS_CODE/);
    assert.match(guide, /Variables and Secrets/);
    assert.doesNotMatch(guide, /\.dev\.vars/);
    if (code) assert.ok(!guide.includes(code));
    assert.equal($('initial-connection-actions').hidden, false);
    env.THIS_MOMENT_ACCESS_CODE = crypto.randomUUID();
    await load({ manual: true });
    assert.equal($('login-view').hidden, false);
    assert.equal($('loading-view').hidden, true);
  }
});

test('unrelated 503 responses retain the normal connection retry and do not suggest changing credentials', async () => {
  const { $, calls, load } = browser(undefined, true);
  await load();
  assert.deepEqual(calls, ['/api/state', '/api/state']);
  assert.match($('initial-connection-message').textContent, /HTTP 503/);
  assert.doesNotMatch($('initial-connection-message').innerHTML, /THIS_MOMENT_ACCESS_CODE/);
});

test('sign-in distinguishes missing session cookies from first visit, rejected code and lost configuration', async () => {
  const code = crypto.randomUUID();
  const { $, env, load, login } = browser(code);
  await load();
  assert.equal($('login-error').textContent, '');
  assert.match(await login('invalid'), /访问码不正确/);
  assert.match(await login(code), /Cookie/);
  assert.equal($('access-code').value, '');
  assert.equal($('login-view').hidden, false);
  assert.equal($('submit').disabled, false);
  delete env.THIS_MOMENT_ACCESS_CODE;
  await login(code);
  assert.equal($('access-code').value, '');
  assert.equal($('login-view').hidden, true);
  assert.match($('initial-connection-message').innerHTML, /THIS_MOMENT_ACCESS_CODE/);
});
