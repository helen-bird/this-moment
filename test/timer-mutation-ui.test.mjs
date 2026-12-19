import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { browserHelpers, browserContext } from './browser-helpers.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { initialState, normalizeState, applyAction, publicState } from '../src/core.js';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const NOW = Date.parse('2026-11-06T11:00:00+08:00');
const plain = value => JSON.parse(JSON.stringify(value));
const day = stamp => new Date(stamp + 8 * 3600_000).toISOString().slice(0, 10);
function section(from, until) {
  const start = source.indexOf(from), end = source.indexOf(until, start);
  assert.ok(start >= 0 && end > start, `shipping section: ${from}`);
  return source.slice(start, end);
}
function fixture(running = false) {
  return normalizeState({ ...initialState(), revision: 7,
    tasks: ['reading', 'other'].map(id => ({ id, title: id, source: 'manual', createdAt: NOW - 86400_000,
      scheduleMode: 'date', plannedDate: day(NOW), quotaSeconds: 0, categoryId: null, archived: false })),
    sessions: running ? [{ id: 'original-session', taskId: 'reading', categoryId: null, start: NOW - 60_000, end: null }] : [],
    activeSessionId: running ? 'original-session' : null }, NOW);
}

// Real browser request/acknowledgement controllers execute against the real
// core with synthetic in-memory transport. The HTTP error envelope has its own
// actual workerd/SQLite check below; no production data or services are used.
function harness({ server = fixture(), pending = null, clock = NOW } = {}) {
  let authoritative = plain(server), requestNumber = 0, calls = 0, commits = 0;
  let beforePost = null, afterCommit = null;
  const attempts = [], stored = [], messages = [], receipts = [];
  const context = browserContext({ ...browserHelpers,  state: plain(publicState(authoritative, clock)), clock,
    navigator: { onLine: true }, busy: false, connected: true, pendingMutation: pending && plain(pending),
    PENDING_KEY: 'synthetic-timer-pending', AbortController, setTimeout, clearTimeout,
    localDate: () => day(context.clock),
    crypto: { randomUUID: () => `synthetic-timer-${++requestNumber}` },
    writeStorage: (key, value) => stored.push({ key, value: value === null ? null : plain(value) }),
    renderControls() {}, renderConnection() {}, showLogin() {},
    adoptState: result => { context.state = plain(result); },
    feedback: (message, error = false) => messages.push({ message, error }),
    showEffortReceipt: id => { receipts.push(id); return true; },
    fetch: async (path, options) => {
      if (options.method === 'GET') return Response.json(publicState(authoritative, context.clock));
      const body = JSON.parse(options.body); attempts.push({ path, body: plain(body) }); calls++;
      if (beforePost) await beforePost({ path, body, number: calls, state: authoritative, context });
      try {
        const changed = applyAction(authoritative, path.slice('/api/'.length), body, context.clock, `created-${body.requestId}`);
        if (changed) { commits++; if (afterCommit) await afterCommit({ path, body, number: calls, state: authoritative }); }
        return Response.json(publicState(authoritative, context.clock));
      } catch (error) {
        if (!Number.isInteger(error.status)) throw error;
        return Response.json({ error: error.message,
          ...(error.code === 'timer-revision-conflict' ? { code: error.code, definitive: true } : {}),
          state: publicState(authoritative, context.clock) }, { status: error.status });
      }
    },
  });
  context.loadState = async () => { context.adoptState(await context.api('/api/state')); return true; };
  vm.runInContext(section('  function connectionError(', '  function connectionFailureMessage(')
    + section('  async function api(', '  function adoptState(')
    + section('  async function mutate(', '  function renderConnection('), context);
  return { context, attempts, stored, messages, receipts, server: () => authoritative, commits: () => commits,
    before: hook => { beforePost = hook; }, after: hook => { afterCommit = hook; },
    start: () => context.mutate('/api/start', { taskId: 'reading', expectedRevision: context.state.revision }, '开始'),
    stop: () => context.mutate('/api/stop', { expectedRevision: context.state.revision }, '结束') };
}

for (const action of ['start', 'stop']) test(`one ${action} gesture recovers an unrelated revision without duplicating the operation`, async () => {
  const h = harness({ server: fixture(action === 'stop') });
  h.server().revision++;
  assert.equal(await h[action](), true);
  assert.equal(h.attempts.length, 2); assert.equal(h.commits(), 1);
  assert.equal(h.attempts[0].body.requestId, h.attempts[1].body.requestId);
  assert.equal(h.attempts[1].body.expectedRevision, h.attempts[0].body.expectedRevision + 1);
  assert.equal(h.context.pendingMutation, null);
  const retry = h.stored.find(row => row.value?.body.expectedRevision === h.attempts[1].body.expectedRevision);
  assert.deepEqual(retry.value.body, h.attempts[1].body, 'rebased payload is durable before its POST');
  if (action === 'start') assert.equal(h.server().sessions.length, 1);
  else { assert.equal(h.server().activeSessionId, null); assert.deepEqual(h.receipts, ['original-session']); }
});

const unsafeChanges = [
  ['task title changed', state => { state.tasks[0].title = 'Changed elsewhere'; }],
  ['task moved to another day', state => { state.tasks[0].plannedDate = '2026-11-07'; }],
  ['task completed elsewhere', state => { state.tasks[0].completedAt = NOW; }],
  ['task checked in elsewhere', state => { state.checkins.push({ id: 'elsewhere-checkin', taskId: 'reading', day: day(NOW), completedAt: NOW }); }],
  ['another task is timing', state => { state.sessions.push({ id: 'new-session', taskId: 'other', start: NOW, end: null, categoryId: null }); state.activeSessionId = 'new-session'; }],
  ['another timer finished before refresh', state => { state.sessions.push({ id: 'finished-elsewhere', taskId: 'other', start: NOW - 10_000, end: NOW, categoryId: null }); }],
];
for (const [label, change] of unsafeChanges) test(`start does not rebase when ${label}`, async () => {
  const h = harness(); change(h.server()); h.server().revision++;
  assert.equal(await h.start(), false);
  assert.equal(h.attempts.length, 1); assert.equal(h.commits(), 0); assert.equal(h.context.pendingMutation, null);
});

test('crossing midnight does not automatically start yesterday’s intent', async () => {
  const h = harness();
  h.before(({ state, context }) => { state.revision++; context.clock += 86400_000; });
  assert.equal(await h.start(), false); assert.equal(h.attempts.length, 1); assert.equal(h.commits(), 0);
});

for (const [label, change] of [
  ['original session corrected', state => { state.sessions[0].start -= 20_000; }],
  ['original session stopped', state => { state.sessions[0].end = NOW; state.activeSessionId = null; }],
  ['different session now running', state => { state.sessions[0].end = NOW; state.sessions.push({ id: 'replacement-session', taskId: 'reading', categoryId: null, start: NOW, end: null }); state.activeSessionId = 'replacement-session'; }],
]) test(`stop does not rebase when ${label}`, async () => {
  const h = harness({ server: fixture(true) }); change(h.server()); h.server().revision++;
  assert.equal(await h.stop(), false); assert.equal(h.attempts.length, 1); assert.equal(h.commits(), 0);
});

test('an unrelated revision changing twice permits only one automatic retry', async () => {
  const h = harness({ server: fixture(true) }); h.before(({ state }) => { state.revision++; });
  assert.equal(await h.stop(), false); assert.equal(h.attempts.length, 2); assert.equal(h.commits(), 0);
  assert.equal(h.context.pendingMutation, null);
});

test('a business 409 without the pre-write marker is never retried', async () => {
  const h = harness();
  // Race after the local view was rendered, but use its current revision so the
  // core reaches the business guard rather than its concurrency guard.
  h.server().tasks[0].archived = true;
  assert.equal(await h.start(), false); assert.equal(h.attempts.length, 1); assert.equal(h.commits(), 0);
  assert.match(h.messages.at(-1).message, /归档/);
});

test('a response lost after commit retains the exact original UUID and payload', async () => {
  const h = harness({ server: fixture(true) });
  h.after(() => { throw new TypeError('Synthetic response dropped after commit'); });
  assert.equal(await h.stop(), false); assert.equal(h.commits(), 1); assert.equal(h.attempts.length, 1);
  assert.deepEqual(plain(h.context.pendingMutation.body), h.attempts[0].body);
  const original = plain(h.context.pendingMutation.body);
  h.after(null);
  assert.equal(await h.context.sendPendingMutation(), true);
  assert.deepEqual(h.attempts[1].body, original); assert.equal(h.commits(), 1);
});

test('lost response after a safe rebase survives reload and cannot stop a newer session', async () => {
  const first = harness({ server: fixture(true) }); first.server().revision++;
  first.after(() => { throw new TypeError('Synthetic response dropped after rebased commit'); });
  assert.equal(await first.stop(), false); assert.equal(first.attempts.length, 2); assert.equal(first.commits(), 1);
  const pending = plain(first.context.pendingMutation), committedBody = plain(first.attempts[1].body);
  assert.deepEqual(pending.body, committedBody);
  const server = first.server();
  applyAction(server, 'start', { taskId: 'other', requestId: 'new-session-elsewhere', expectedRevision: server.revision }, NOW + 1000, 'new-live-session');
  const restored = harness({ server, pending, clock: NOW + 2000 });
  assert.equal(await restored.context.sendPendingMutation(), true);
  assert.equal(restored.commits(), 0); assert.equal(restored.server().activeSessionId, 'new-live-session');
  assert.equal(restored.server().sessions.find(row => row.id === 'new-live-session').end, null);
  assert.deepEqual(restored.attempts[0].body, committedBody);
  assert.deepEqual(restored.receipts, ['original-session']);
});

test('legacy pending requests without an intent snapshot cannot rebase', async () => {
  const state = fixture(true), pending = { path: '/api/stop', body: { expectedRevision: state.revision - 1,
    requestId: 'legacy-pending-timer' }, successMessage: '结束' };
  const h = harness({ server: state, pending });
  assert.equal(await h.context.sendPendingMutation(), false);
  assert.equal(h.attempts.length, 1); assert.equal(h.commits(), 0); assert.equal(h.server().activeSessionId, 'original-session');
});

test('actual Worker marks only its uncommitted timer revision rejection', async t => {
  const bundled = await build({ stdin: { contents: String.raw`
import app, { TimeJournal } from './src/worker.js';
import { initialState, normalizeState, dayBounds } from './src/core.js';
export class TimerJournal extends TimeJournal {
  async seed() { return this.ctx.blockConcurrencyWhile(async () => {
    await this.ctx.storage.deleteAll(); const now=Date.now();
    const state=normalizeState({...initialState(), projectBudgetMigration:{at:0,priorProjects:{}}, revision:7, tasks:[{id:'reading',source:'manual',title:'Reading',createdAt:now,
      plannedDate:dayBounds(now).day,scheduleMode:'date',archived:false,quotaSeconds:0}]},now);
    await this.save(state,now); return state;
  }); }
}
export default app;`, resolveDir: fileURLToPath(new URL('../', import.meta.url)) },
    external: ['cloudflare:workers'], bundle: true, format: 'esm', platform: 'browser', write: false });
  const access = 'synthetic-timer-access-only', origin = 'https://timer.invalid';
  const runtime = new Miniflare(convertV4MiniflareOptions({ name: 'timer-runtime', modules: true,
    script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-25',
    bindings: { THIS_MOMENT_ACCESS_CODE: access },
    durableObjects: { JOURNAL: { className: 'TimerJournal', useSQLite: true } },
    outboundService: () => { throw new Error('This timer test must never use external services'); } }));
  t.after(() => runtime.dispose());
  const namespace = await runtime.getDurableObjectNamespace('JOURNAL');
  const journal = namespace.get(namespace.idFromName('owner-v1'));
  await journal.seed();
  const login = await runtime.dispatchFetch(`${origin}/api/login`, { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ accessCode: access }) });
  assert.equal(login.status, 200); const cookie = login.headers.get('set-cookie').split(';')[0];
  const call = async (path, body) => {
    const response = await runtime.dispatchFetch(`${origin}${path}`, { method: 'POST',
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, value: await response.json() };
  };
  const stale = await call('/api/start', { taskId: 'reading', expectedRevision: 6, requestId: 'actual-stale-start' });
  assert.equal(stale.status, 409); assert.equal(stale.value.code, 'timer-revision-conflict'); assert.equal(stale.value.definitive, true);
  assert.equal(stale.value.state.sessions.length, 0);
  const payload = { taskId: 'reading', expectedRevision: stale.value.state.revision, requestId: 'actual-start-success' };
  const started = await call('/api/start', payload); assert.equal(started.status, 200);
  const duplicate = await call('/api/start', payload); assert.equal(duplicate.status, 200);
  assert.equal(duplicate.value.sessions.length, 1);
  const signatureConflict = await call('/api/start', { ...payload, expectedRevision: started.value.revision });
  assert.equal(signatureConflict.status, 409); assert.equal(signatureConflict.value.code, undefined);
  const business = await call('/api/start', { ...payload, requestId: 'actual-business-conflict', expectedRevision: started.value.revision });
  assert.equal(business.status, 409); assert.equal(business.value.code, undefined);
  const unrelated = await call('/api/tasks/update', { taskId: 'reading', title: 'Changed', requestId: 'actual-unrelated-stale', expectedRevision: 0 });
  assert.equal(unrelated.status, 409); assert.equal(unrelated.value.code, undefined);
});
