import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { initialState, applyAction } from '../src/core.js';

// Run the actual handler with a minimal Durable Object host. External Web Push
// encryption/transport is deliberately simulated; this is not a delivery test.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = specifier === 'cloudflare:workers'
      ? 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }'
      : specifier === '@block65/webcrypto-web-push'
        ? 'export async function buildPushPayload(message) { return { method: "POST", body: JSON.stringify(message) }; }'
        : null;
    if (source) return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    return nextResolve(specifier, context);
  }
});
const { TimeJournal } = await import('../src/worker.js');
hooks.deregister();
const NOW = Date.parse('2032-10-29T12:00:00+08:00');

function fixture(count = 1) {
  const now = Date.now();
  const state = initialState();
  applyAction(state, 'tasks', { title: '阅读', quotaSeconds: 3600, requestId: 'task-0001' }, now, 'reading');
  applyAction(state, 'start', { taskId: 'reading', expectedRevision: state.revision, requestId: 'start-0001' }, now, 'session-1');
  state.subscriptions = Array.from({ length: count }, (_, index) => ({ endpoint: `https://web.push.apple.com/${index}`, keys: { p256dh: 'a'.repeat(87), auth: 'b'.repeat(22) } }));
  state.reminders.push({ id: 'reminder-1', kind: 'test', dueAt: now - 1000, status: 'scheduled' });
  state.projectBudgetMigration = { at: 0, priorProjects: {} };
  const persisted = new Map([['journal', structuredClone(state)]]);
  let tail = Promise.resolve();
  const ctx = {
    locked: false,
    storage: {
      get: async key => structuredClone(persisted.get(key)),
      put: async (key, value) => { persisted.set(key, structuredClone(value)); },
      setAlarm: async when => { ctx.nextAlarm = when; },
      deleteAlarm: async () => { ctx.nextAlarm = null; },
      transaction: async callback => {
        const before = structuredClone(persisted), alarm = ctx.nextAlarm;
        try { return await callback(ctx.storage); }
        catch (error) {
          persisted.clear(); for (const [key, value] of before) persisted.set(key, value);
          ctx.nextAlarm = alarm; throw error;
        }
      }
    },
    blockConcurrencyWhile(callback) {
      const run = tail.then(async () => {
        ctx.locked = true;
        try { return await callback(); } finally { ctx.locked = false; }
      });
      tail = run.catch(() => {});
      return run;
    }
  };
  const journal = new TimeJournal(ctx, { VAPID_PUBLIC_KEY: 'test-public', VAPID_PRIVATE_KEY: 'test-private', VAPID_SUBJECT: 'https://example.test/' });
  const read = () => structuredClone(persisted.get('journal'));
  const post = (path, data) => journal.fetch(new Request(`https://example.test${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }));
  return { ctx, journal, read, post, persisted };
}

test('parallel push releases the state lock and preserves concurrent stop, receipt, and confirmation', async t => {
  t.mock.method(Date, 'now', () => NOW);
  const { ctx, journal, read, post } = fixture(5);
  const waiting = [];
  let allStarted;
  const started = new Promise(resolve => { allStarted = resolve; });
  t.mock.method(globalThis, 'fetch', async () => {
    assert.equal(ctx.locked, false, 'network must run outside the state lock');
    const claimed = read().reminders[0];
    assert.equal(claimed.status, 'uncertain');
    assert.equal(claimed.deliveries.length, 5, 'recipient identities are durable before delivery');
    return new Promise(resolve => {
      waiting.push(resolve);
      if (waiting.length === 5) allStarted();
    });
  });
  const pendingAlarm = journal.alarm();
  await started;
  assert.equal((await post('/api/stop', { requestId: 'stop-0001', expectedRevision: read().revision })).status, 200);
  assert.equal((await post('/api/push/receipt', { id: 'reminder-1' })).status, 200);
  assert.equal((await post('/api/reminders/reminder-1/confirm', { requestId: 'confirm-01' })).status, 200);
  const endedAt = read().sessions[0].end;
  waiting.forEach(resolve => resolve(new Response(null, { status: 201 })));
  await pendingAlarm;
  const result = read();
  assert.equal(result.activeSessionId, null);
  assert.equal(result.sessions[0].end, endedAt);
  assert.equal(result.reminders[0].status, 'displayed');
  assert.ok(result.reminders[0].displayedAt);
  assert.ok(result.reminders[0].confirmedAt);
  assert.equal(result.reminders[0].deliveries.filter(d => d.accepted).length, 5);
});

test('an uncertain result is not blindly retried and each alarm claims only one reminder', async t => {
  // Only the two explicitly due reminders participate; wall-clock 20:00 must
  // not add an unrelated shortfall notification to the transport assertions.
  t.mock.method(Date, 'now', () => NOW);
  const { journal, read, persisted } = fixture();
  const state = read();
  state.reminders.push({ id: 'reminder-2', kind: 'test', dueAt: Date.now() - 500, status: 'scheduled' });
  persisted.set('journal', state);
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => { attempts++; throw new Error('network outcome unknown'); });
  await journal.alarm();
  assert.equal(attempts, 1);
  assert.equal(read().reminders[0].status, 'uncertain');
  assert.equal(read().reminders[1].status, 'scheduled');
  await journal.alarm();
  assert.equal(attempts, 2);
  await journal.alarm();
  assert.equal(attempts, 2);
  assert.equal(read().reminders[1].status, 'uncertain');
});

test('an expired old subscription does not delete a replacement saved while sending', async t => {
  t.mock.method(Date, 'now', () => NOW);
  const { journal, read, post } = fixture();
  let release, markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  t.mock.method(globalThis, 'fetch', async () => {
    markStarted();
    return new Promise(resolve => { release = resolve; });
  });
  const pendingAlarm = journal.alarm();
  await started;
  const original = read().subscriptions[0];
  const replacement = { ...original, keys: { p256dh: 'c'.repeat(87), auth: 'd'.repeat(22) } };
  assert.equal((await post('/api/push/subscribe', replacement)).status, 200);
  release(new Response(null, { status: 410 }));
  await pendingAlarm;
  assert.equal(read().subscriptions.length, 1);
  assert.deepEqual(read().subscriptions[0].keys, replacement.keys);
});
