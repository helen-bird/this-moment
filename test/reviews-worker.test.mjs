import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { normalizeState } from '../src/core.js';
import { reviewSlot } from '../src/review-schedule.js';
import { claimScheduledReview, runScheduledReview } from '../src/reviews.js';
import { journalTransaction } from '../src/completion.js';

// This is the actual Worker state machine in a simulated Durable Object host.
// All model/transport responses, records and credentials are synthetic.
const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  const code = specifier === 'cloudflare:workers'
    ? 'export class DurableObject {constructor(ctx,env){this.ctx=ctx;this.env=env;}}'
    : specifier === '@block65/webcrypto-web-push'
      ? 'export async function buildPushPayload(message){return {method:"POST",body:JSON.stringify(message)}}' : null;
  return code ? { url: `data:text/javascript,${encodeURIComponent(code)}`, shortCircuit: true } : nextResolve(specifier, context);
} });
const { TimeJournal } = await import('../src/worker.js'); hooks.deregister();
const at = value => Date.parse(`${value}+08:00`);
const due = at('2026-10-30T22:00:00');
const report = { summary: '关键事项可以先获得一段安排。', observations: ['这只反映已记录的投入。'], adjustments: ['下一天先挑一个阅读步骤，再处理一般事务。'] };
const dailyReport = { ...report, opening: { strength: '你为阅读留出了一段实际投入。', adjustment: '下一天先挑一个阅读步骤，再处理一般事务。' } };
const modelReport = options => options.response_format.json_schema.properties.opening ? dailyReport : report;
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const modelInput = options => {
  const content = options.messages[1].content;
  return JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1));
};

async function fixture({ now = due, activatedAt = now - 3 * 3600000, records = true, active = false,
  ai = { run: async (_, options) => ({ response: structuredClone(modelReport(options)) }) } } = {}) {
  const date = new Date(now + 28800000).toISOString().slice(0, 10);
  const start = at(`${date}T21:30:00`);
  const state = normalizeState({ projectBudgetMigration: { at: 0, priorProjects: {} }, settings: {}, tasks: [{ id: 'reading', title: '原来的阅读', source: 'manual', scheduleMode: 'daily',
    quotaSeconds: 0, createdAt: now - 20 * 86400000 }], sessions: records ? [{ id: 'record-1', taskId: 'reading', categoryId: null,
    start, end: active ? null : start + 600000 }] : [], activeSessionId: active ? 'record-1' : null }, activatedAt);
  const persisted = new Map([['journal', structuredClone(state)]]);
  let tail = Promise.resolve(), failPut = null;
  const ctx = { locked: false, nextAlarm: null, storage: {
    get: async key => structuredClone(persisted.get(key)),
    put: async (key, value) => { if (failPut?.(key, value)) throw new Error('synthetic persistence failure'); persisted.set(key, structuredClone(value)); },
    delete: async key => persisted.delete(key),
    setAlarm: async value => { ctx.nextAlarm = value; }, deleteAlarm: async () => { ctx.nextAlarm = null; },
    transaction: async action => {
      const before = structuredClone(persisted), alarm = ctx.nextAlarm;
      try { return await action(ctx.storage); } catch (error) {
        persisted.clear(); for (const [key, value] of before) persisted.set(key, value); ctx.nextAlarm = alarm; throw error;
      }
    },
  }, blockConcurrencyWhile(action) {
    const pending = tail.then(async () => { ctx.locked = true; try { return await action(); } finally { ctx.locked = false; } });
    tail = pending.catch(() => {}); return pending;
  } };
  const journal = new TimeJournal(ctx, { VAPID_PUBLIC_KEY: 'synthetic-public', VAPID_PRIVATE_KEY: 'synthetic-private', VAPID_SUBJECT: 'https://example.test' });
  journal.env.AI = ai;
  const read = () => structuredClone(persisted.get('journal'));
  const get = path => journal.fetch(new Request(`https://example.test${path}`));
  const post = (path, data) => journal.fetch(new Request(`https://example.test${path}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }));
  await journal.save(state, activatedAt);
  return { ctx, journal, read, get, post, persisted, failWhen: fn => { failPut = fn; } };
}

test('duplicate concurrent alarms reserve and publish one daily package, and reads never request another model call', async t => {
  t.mock.method(Date, 'now', () => due);
  let calls = 0;
  const f = await fixture({ ai: { run: async () => {
    calls++;
    const stored = f.read().reviews[0];
    assert.equal(stored.status, 'running'); assert.ok(stored.prepared);
    assert.equal(stored.prepared.context.openingVersion, 2);
    assert.equal(f.persisted.get(`review-ledger:${stored.key}`).status, 'running');
    assert.equal(f.read().aiUsage.count, 1);
    return { response: dailyReport };
  } } });
  await Promise.all([f.journal.alarm(), f.journal.alarm()]);
  await f.journal.alarm();
  assert.equal(calls, 1);
  assert.equal(f.read().reviews.length, 1);
  const stored = f.read().reviews[0];
  assert.equal(stored.status, 'ready'); assert.equal(stored.prepared, undefined);
  assert.equal(stored.analytics.totalSeconds, 600);
  assert.equal(f.persisted.get(`review-ledger:${stored.key}`).status, 'ready');
  for (let i = 0; i < 3; i++) {
    const response = await f.get('/api/reviews?kind=day&date=2026-10-30');
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).report.output, dailyReport);
  }
  assert.equal(calls, 1);
  assert.ok(f.ctx.nextAlarm > due);
});

test('a running model releases the lock and publishes against its frozen cutoff after concurrent stop and record edits', async t => {
  let now = due;
  t.mock.method(Date, 'now', () => now);
  const waiting = deferred(), started = deferred();
  let calls = 0;
  const f = await fixture({ active: true, ai: { run: async () => {
    calls++; assert.equal(f.ctx.locked, false); started.resolve(); return waiting.promise;
  } } });
  const alarm = f.journal.alarm(); await started.promise;
  const initial = f.read().reviews[0].analytics;
  assert.equal(initial.totalSeconds, 1800); assert.equal(initial.asOf, due);
  const working = await (await f.get('/api/reviews?kind=day&date=2026-10-30')).json();
  assert.equal(working.status, 'running'); assert.deepEqual(working.analytics, initial);
  now += 30000;
  assert.equal((await f.post('/api/stop', { requestId: 'review-concurrent-stop', expectedRevision: f.read().revision })).status, 200);
  assert.equal((await f.post('/api/tasks/update', { taskId: 'reading', title: '后来改过的标题', expectedRevision: f.read().revision, requestId: 'review-concurrent-edit' })).status, 200);
  const altered = f.read();
  altered.sessions.push({ id: 'backfilled', taskId: 'reading', categoryId: null, start: due - 2 * 3600000, end: due - 3600000 });
  f.persisted.set('journal', altered);
  waiting.resolve({ response: dailyReport }); await alarm;
  const saved = await (await f.get('/api/reviews?kind=day&date=2026-10-30')).json();
  assert.equal(saved.status, 'ready'); assert.deepEqual(saved.analytics, initial);
  assert.equal(saved.analytics.tasks[0].title, '原来的阅读');
  assert.equal(f.read().activeSessionId, null); assert.equal(f.read().sessions[0].end, now);
  assert.equal(calls, 1);
  const live = await (await f.get('/api/analytics?kind=day&date=2026-10-30')).json();
  assert.notEqual(live.totalSeconds, initial.totalSeconds);
  const state = await (await f.get('/api/state')).json();
  assert.equal(state.reviews, undefined); assert.equal(state.reviewPlan, undefined);
  assert.doesNotMatch(JSON.stringify(state), /"prepared"|"analytics"|"statistics"/);
  const exported = await (await f.get('/api/export')).json();
  assert.deepEqual(exported.reviews[0].analytics, initial);
  assert.doesNotMatch(JSON.stringify(exported.reviews), /"prepared"|synthetic-private|SESSION_SECRET/);
});

test('preflight empty, missing-key and exhausted-budget packages settle once with frozen statistics and no inference', async t => {
  t.mock.method(Date, 'now', () => due);
  for (const mode of ['empty', 'missing-key', 'budget']) {
    let calls = 0;
    const f = await fixture({ records: mode !== 'empty', ai: mode === 'missing-key' ? null : { run() { calls++; throw new Error('must not run'); } } });
    const older = f.read();
    older.insights.push({ id: 'older-saved-review', kind: 'day', date: '2026-10-29', createdAt: due - 86400000, output: report });
    f.persisted.set('journal', older);
    if (mode === 'budget') { const state = f.read(); state.aiUsage = { day: new Date(due).toISOString().slice(0, 10), count: 20 }; f.persisted.set('journal', state); }
    const beforeUsage = f.read().aiUsage;
    await f.journal.alarm(); await f.journal.alarm();
    const job = f.read().reviews[0];
    assert.equal(job.status, mode === 'empty' ? 'empty' : mode === 'missing-key' ? 'statistics' : 'failed');
    assert.equal(job.analytics.totalSeconds, mode === 'empty' ? 0 : 600);
    assert.equal(job.report, null); assert.equal(job.prepared, undefined);
    assert.deepEqual(f.read().aiUsage, beforeUsage);
    assert.equal(calls, 0); assert.equal(f.read().reviews.length, 1);
    const visible = await (await f.get('/api/reviews?kind=day&date=2026-10-30')).json();
    assert.equal(visible.latestDate, '2026-10-30', 'a newer failure or empty result must not be hidden behind an older successful review');
  }
});

test('definitive model or schema failures retain the package, spend once and are not retried by later alarms', async t => {
  t.mock.method(Date, 'now', () => due);
  for (const fail of ['provider', 'schema']) {
    let calls = 0;
    const f = await fixture({ ai: { run: async () => { calls++; if (fail === 'provider') throw new Error('PRIVATE_PROVIDER_DETAILS');
      return { response: { ...dailyReport, observations: Array.from({ length: 6 }, () => '超出原约定') } }; } } });
    await f.journal.alarm(); await f.journal.alarm();
    const job = f.read().reviews[0];
    assert.equal(job.status, 'failed'); assert.equal(job.analytics.totalSeconds, 600);
    assert.equal(job.report, null); assert.equal(job.prepared, undefined);
    assert.equal(f.read().aiUsage.count, 1); assert.equal(calls, 1);
    assert.doesNotMatch(JSON.stringify(job), /PRIVATE_PROVIDER_DETAILS/);
  }
});

test('a sender crash leaves an uncertain terminal period and never starts another paid attempt', async t => {
  let now = due;
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  const f = await fixture({ ai: { run: async () => { calls++; return { response: dailyReport }; } } });
  const claimed = await journalTransaction(f.journal, async () => {
    const state = await f.journal.readState();
    const result = await claimScheduledReview(state, now, f.ctx.storage, true);
    await f.journal.save(state, now); return result;
  });
  assert.equal(claimed.skip, false); assert.equal(f.read().aiUsage.count, 1);
  now += 91000;
  await f.journal.alarm(); await f.journal.alarm();
  const job = f.read().reviews[0];
  assert.equal(job.status, 'uncertain'); assert.equal(job.prepared, undefined);
  assert.equal(f.persisted.get(`review-ledger:${job.key}`).status, 'uncertain');
  assert.equal(calls, 0); assert.equal(f.read().aiUsage.count, 1);
  assert.ok(f.ctx.nextAlarm > now);
});

test('a late original response cannot change a terminal uncertain package or start another request', async t => {
  let now = due;
  t.mock.method(Date, 'now', () => now);
  const waiting = deferred(), started = deferred(); let calls = 0;
  const f = await fixture({ ai: { run: async () => { calls++; started.resolve(); return waiting.promise; } } });
  const running = f.journal.alarm(); await started.promise;
  const frozen = f.read().reviews[0].analytics;
  now += 91000; await f.journal.alarm();
  assert.equal(f.read().reviews[0].status, 'uncertain');
  waiting.resolve({ response: dailyReport }); await running;
  assert.equal(f.read().reviews[0].status, 'uncertain');
  assert.equal(f.read().reviews[0].report, null);
  assert.deepEqual(f.read().reviews[0].analytics, frozen);
  assert.equal(calls, 1);
});

test('reservation storage failure rolls back ledger, budget and cursor before any external call', async t => {
  t.mock.method(Date, 'now', () => due);
  let calls = 0;
  const f = await fixture({ ai: { run: async () => { calls++; return { response: dailyReport }; } } });
  const before = f.read();
  f.failWhen((key, value) => key === 'journal' && value.reviews?.[0]?.status === 'running');
  await assert.rejects(f.journal.alarm(), /persistence failure/);
  assert.deepEqual(f.read(), before);
  assert.equal(f.persisted.has('review-ledger:review-day-2026-10-30'), false);
  assert.equal(calls, 0);
  f.failWhen(null); await f.journal.alarm();
  assert.equal(f.read().reviews[0].status, 'ready'); assert.equal(calls, 1);
});

test('publication storage failure cannot cause a duplicate provider call or partial ready package', async t => {
  let now = due;
  t.mock.method(Date, 'now', () => now); let calls = 0;
  const f = await fixture({ ai: { run: async () => { calls++; return { response: dailyReport }; } } });
  f.failWhen((key, value) => key === 'journal' && value.reviews?.[0]?.status === 'ready');
  await assert.rejects(f.journal.alarm(), /persistence failure/);
  assert.equal(f.read().reviews[0].status, 'running');
  assert.equal(f.read().reviews[0].report, null);
  assert.equal(f.persisted.get('review-ledger:review-day-2026-10-30').status, 'running');
  f.failWhen(null); now += 91000; await f.journal.alarm();
  assert.equal(f.read().reviews[0].status, 'uncertain');
  assert.equal(calls, 1); assert.equal(f.read().aiUsage.count, 1);
});

test('notifications keep priority over simultaneous daily and weekly reviews, and all work retains its next alarm', async t => {
  const sunday = at('2026-11-01T22:00:00');
  t.mock.method(Date, 'now', () => sunday); const effects = [];
  const f = await fixture({ now: sunday, ai: { run: async (_, options) => {
    assert.equal(f.ctx.locked, false); effects.push(`model-${modelInput(options).kind}`); return { response: modelReport(options) };
  } } });
  const state = f.read();
  state.subscriptions = [{ endpoint: 'https://web.push.apple.com/synthetic', keys: { p256dh: 'a'.repeat(87), auth: 'b'.repeat(22) } }];
  state.reminders.push({ id: 'push-before-review', kind: 'test', dueAt: sunday - 1, status: 'scheduled' });
  f.persisted.set('journal', state);
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(f.ctx.locked, false);
    if (new URL(url).hostname === 'web.push.apple.com') { effects.push('push'); return new Response(null, { status: 201 }); }
    assert.fail('Unexpected external request');
  });
  await f.journal.alarm(); assert.deepEqual(effects, ['push']);
  await f.journal.alarm(); assert.deepEqual(effects, ['push', 'model-day']);
  await f.journal.alarm(); assert.deepEqual(effects, ['push', 'model-day', 'model-week']);
  const weekly = f.read().reviews.find(job => job.kind === 'week');
  assert.equal(weekly.date, '2026-10-26'); assert.equal(weekly.analytics.days.length, 7);
  assert.equal(weekly.analytics.asOf, sunday);
  await f.journal.alarm();
  assert.deepEqual(effects, ['push', 'model-day', 'model-week']); assert.ok(f.ctx.nextAlarm > sunday);
  assert.equal(f.read().reviews.length, 2);
});

test('manual review creation is blocked while old request observation and recommendation feedback remain usable', async t => {
  t.mock.method(Date, 'now', () => due); const inputs = [];
  const f = await fixture({ ai: { run: async (_, options) => {
    const input = modelInput(options); inputs.push(input);
    return { response: input.kind === 'recommendation'
      ? { summary: '先读一段。', suggestions: [{ taskId: 'reading', minutes: 1, reason: '推进下一步。' }] } : modelReport(options) };
  } } });
  for (const kind of ['day', 'week']) {
    const response = await f.post('/api/insights', { kind, requestId: `blocked-manual-${kind}` });
    assert.equal(response.status, 405);
    assert.equal(f.persisted.has(`operation:blocked-manual-${kind}`), false);
  }
  assert.equal(inputs.length, 0);
  f.persisted.set('operation:legacy-status-only', { kind: 'insight', status: 'running', startedAt: due - 1000,
    prepared: { private: 'PRIVATE_PREPARED' } });
  const status = await (await f.get('/api/insights/status?requestId=legacy-status-only')).json();
  assert.equal(status.status, 'running'); assert.equal(status.definitive, false);
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE_PREPARED|"prepared"/);
  await f.journal.alarm();
  const oldPackage = structuredClone(f.read().reviews[0]);
  const available = f.read();
  available.sessions[0].start = due - 3 * 3600000;
  available.sessions[0].end = due - 2 * 3600000;
  f.persisted.set('journal', available);
  assert.equal((await f.post('/api/feedback', { insightId: oldPackage.report.id, text: '下一周期优先读书，晚上不方便。', requestId: 'scheduled-feedback-1' })).status, 200);
  assert.equal((await f.post('/api/insights', { kind: 'recommendation', requestId: 'manual-recommendation-valid', maxSuggestions: 1 })).status, 200);
  assert.match(JSON.stringify(inputs.at(-1).userFeedback), /下一周期优先读书/);
  assert.deepEqual(f.read().reviews[0], oldPackage, 'feedback changes future inputs, never the published package');
});

test('moving generation times later cannot publish an already-settled day or week again', async t => {
  let now = at('2026-11-01T22:00:00');
  t.mock.method(Date, 'now', () => now); let calls = 0;
  const f = await fixture({ now, ai: { run: async (_, options) => { calls++; return { response: modelReport(options) }; } } });
  await f.journal.alarm(); await f.journal.alarm();
  const packages = structuredClone(f.read().reviews);
  assert.equal(calls, 2);
  now += 5 * 60000;
  const changed = await f.post('/api/settings', { dailyReviewTime: '23:00', weeklyReviewTime: '23:00', requestId: 'later-review-times' });
  assert.equal(changed.status, 200);
  assert.equal(f.read().reviewPlan.cursors.day.scheduledAt, at('2026-11-02T23:00:00'));
  assert.equal(f.read().reviewPlan.cursors.week.scheduledAt, at('2026-11-08T23:00:00'));
  now = at('2026-11-01T23:00:00');
  await f.journal.alarm();
  assert.equal(calls, 2); assert.deepEqual(f.read().reviews, packages);
  const retry = await f.post('/api/settings', { dailyReviewTime: '21:30', requestId: 'twice-this-review-week' });
  assert.equal(retry.status, 409); assert.deepEqual(f.read().reviews, packages);
});

test('review lookup rejects invalid periods and dates without producing data or an external effect', async t => {
  t.mock.method(Date, 'now', () => due); let calls = 0;
  const f = await fixture({ ai: { run: async () => { calls++; return { response: dailyReport }; } } });
  for (const query of ['kind=recommendation&date=2026-10-30', 'kind=day&date=2026-02-30', 'kind=week&date=2026-11-10', 'kind=day&date=not-a-date'])
    assert.equal((await f.get(`/api/reviews?${query}`)).status, 400);
  assert.equal(calls, 0); assert.deepEqual(f.read().reviews, []);
});

test('late wake makes only latest due periods and ledger prevents regeneration after package eviction', async t => {
  const late = at('2026-11-10T12:00:00');
  t.mock.method(Date, 'now', () => late); let calls = 0;
  const f = await fixture({ now: late, activatedAt: at('2026-10-01T12:00:00'), records: false,
    ai: { run: async () => { calls++; return { response: dailyReport }; } } });
  await f.journal.alarm(); await f.journal.alarm(); await f.journal.alarm();
  assert.deepEqual(f.read().reviews.map(job => [job.kind, job.date]).sort(), [['day', '2026-11-09'], ['week', '2026-11-02']]);
  assert.equal(calls, 0, 'empty delayed periods must not spend calls');
  const removed = f.read(); const oldJob = removed.reviews.find(job => job.kind === 'day');
  removed.reviews = [];
  removed.reviewPlan.cursors.day = reviewSlot('day', at('2026-11-09T12:00:00'), removed.settings);
  f.persisted.set('journal', removed);
  await f.journal.alarm();
  assert.equal(f.read().reviews.length, 0); assert.equal(calls, 0);
  const response = await (await f.get('/api/reviews?kind=day&date=2026-11-09')).json();
  assert.equal(response.status, 'expired'); assert.equal(response.analytics, null);
  assert.ok(f.persisted.has(`review-ledger:${oldJob.key}`));
});

test('legacy reports are preserved without invented snapshots and old schema activation arms a real review alarm', async t => {
  t.mock.method(Date, 'now', () => due);
  const f = await fixture(); const state = f.read();
  state.insights.push({ id: 'legacy-older-report', kind: 'day', date: '2026-10-30', createdAt: due - 2000, output: { ...report, summary: '较早的一版' } },
    { id: 'legacy-report', kind: 'day', date: '2026-10-30', createdAt: due - 1000, output: report });
  f.persisted.set('journal', state);
  await f.journal.alarm();
  const bundle = await (await f.get('/api/reviews?kind=day&date=2026-10-30')).json();
  assert.equal(bundle.status, 'legacy'); assert.equal(bundle.report.id, 'legacy-report');
  assert.equal(bundle.analytics, null); assert.deepEqual(bundle.report.output, report);
  const old = f.read(); delete old.reviewPlan; old.reviews = []; old.schemaVersion = 3;
  f.persisted.set('journal', old); f.ctx.nextAlarm = null;
  assert.equal((await f.get('/api/state')).status, 200);
  assert.equal(f.read().reviewPlan.version, 1); assert.ok(f.ctx.nextAlarm > due);
});

test('changing the week definition after a slot is due preserves its original snapshot boundaries', async t => {
  const sunday = at('2026-11-01T22:05:00');
  t.mock.method(Date, 'now', () => sunday);
  const f = await fixture({ now: sunday, activatedAt: at('2026-10-30T12:00:00') });
  assert.equal((await f.post('/api/settings', { weekStart: 7, requestId: 'change-week-after-due' })).status, 200);
  await f.journal.alarm(); await f.journal.alarm();
  const job = f.read().reviews.find(item => item.kind === 'week');
  assert.equal(job.status, 'ready');
  assert.equal(job.weekStart, 1);
  assert.equal(job.date, '2026-10-26');
  assert.equal(job.analytics.date, job.date);
  assert.equal(job.analytics.days.at(-1).day, '2026-11-01');
  assert.equal(job.analytics.totalSeconds, 600);
  const read = await (await f.get('/api/reviews?kind=week&date=2026-10-26')).json();
  assert.deepEqual(read.analytics, job.analytics);
});

test('an invalid daily opening fails once without publishing partial prose or replacing the frozen statistics', async t => {
  t.mock.method(Date, 'now', () => due);
  let calls = 0;
  const f = await fixture({ ai: { run: async () => {
    calls++;
    return { response: { ...dailyReport, opening: { strength: '有记录支持的阅读投入', adjustment: '文'.repeat(65) } } };
  } } });
  await f.journal.alarm();
  const first = f.read().reviews[0];
  assert.equal(first.status, 'failed');
  assert.equal(first.report, null);
  assert.equal(first.analytics.totalSeconds, 600);
  assert.equal(f.read().aiUsage.count, 1);
  await f.journal.alarm();
  const readback = await (await f.get('/api/reviews?kind=day&date=2026-10-30')).json();
  assert.equal(calls, 1);
  assert.equal(readback.report, null);
  assert.deepEqual(readback.analytics, first.analytics);
  assert.equal(readback.status, 'failed');
});

test('a previously persisted daily prepared job publishes its original schema without adding an opening', async t => {
  t.mock.method(Date, 'now', () => due);
  let calls = 0, sent;
  const f = await fixture({ ai: { run: async (_, options) => {
    calls++; sent = structuredClone(options);
    return { response: structuredClone(report) };
  } } });
  const state = f.read();
  const claimed = await claimScheduledReview(state, due, f.ctx.storage, true);
  const prepared = state.reviews[0].prepared;
  delete prepared.context.openingVersion;
  delete prepared.context.reviewPresentationVersion;
  delete prepared.options.response_format.json_schema.properties.opening;
  prepared.options.response_format.json_schema.required = ['summary', 'observations', 'adjustments'];
  prepared.messages[0].content = prepared.messages[0].content.replace(/\nopening用于[\s\S]*?\nrhythm/, '\nrhythm');
  claimed.prepared = structuredClone(prepared);
  const beforePrepared = structuredClone(prepared), beforeAnalytics = structuredClone(state.reviews[0].analytics);
  await f.journal.save(state, due);
  await runScheduledReview(f.journal, claimed);
  const readback = await (await f.get('/api/reviews?kind=day&date=2026-10-30')).json();
  assert.equal(readback.status, 'ready');
  assert.deepEqual(readback.report.output, report);
  assert.equal(Object.hasOwn(readback.report.output, 'opening'), false);
  assert.equal(Object.hasOwn(readback.report, 'reviewPresentationVersion'), false);
  assert.deepEqual(readback.analytics, beforeAnalytics);
  assert.deepEqual(claimed.prepared, beforePrepared);
  assert.deepEqual(sent.response_format, beforePrepared.options.response_format);
  await f.get('/api/reviews?kind=day&date=2026-10-30');
  assert.equal(calls, 1);
  assert.equal(f.read().aiUsage.count, 1);
});

test('a daily opening with no needed correction publishes once with a frozen calendar-week accumulation', async t => {
  let now = due, calls = 0;
  t.mock.method(Date, 'now', () => now);
  const output = { ...dailyReport, opening: { strength: '为阅读留出了真实投入。', adjustment: '' } };
  const f = await fixture({ ai: { run: async () => { calls++; return { response: output }; } } });
  const state = f.read();
  state.sessions.push(
    { id: 'previous-week', taskId: 'reading', categoryId: null, start: at('2026-10-25T20:00:00'), end: at('2026-10-25T20:30:00') },
    { id: 'across-week', taskId: 'reading', categoryId: 'shared', start: at('2026-10-25T23:50:00'), end: at('2026-10-26T00:10:00') },
    { id: 'monday', taskId: 'reading', categoryId: 'shared', start: at('2026-10-26T08:00:00'), end: at('2026-10-26T08:20:00') },
    { id: 'still-working', taskId: 'reading', categoryId: 'shared', start: at('2026-10-30T21:45:00'), end: null },
    { id: 'after-cutoff', taskId: 'reading', categoryId: 'shared', start: at('2026-10-30T22:05:00'), end: at('2026-10-30T22:10:00') },
    { id: 'future', taskId: 'reading', categoryId: 'shared', start: at('2026-10-31T08:00:00'), end: at('2026-10-31T08:20:00') },
  );
  state.activeSessionId = 'still-working';
  f.persisted.set('journal', state);
  await f.journal.alarm(); await f.journal.alarm();
  const readback = await (await f.get('/api/reviews?kind=day&date=2026-10-30')).json();
  assert.equal(readback.status, 'ready'); assert.equal(calls, 1);
  assert.deepEqual(readback.report.output, output);
  assert.deepEqual(readback.analytics.accumulation, { kind: 'week', date: '2026-10-26', throughDate: '2026-10-30',
    asOf: due, totalSeconds: 3300, recordedDays: 2 });
  const saved = structuredClone(readback);
  now += 60000;
  assert.equal((await f.post('/api/stop', { requestId: 'frozen-accumulation-stop', expectedRevision: f.read().revision })).status, 200);
  assert.equal((await f.post('/api/sessions/update', { sessionId: 'record-1', start: at('2026-10-30T21:30:00'),
    end: at('2026-10-30T21:35:00'), requestId: 'frozen-accumulation-edit', expectedRevision: f.read().revision })).status, 200);
  const after = await (await f.get('/api/reviews?kind=day&date=2026-10-30')).json();
  assert.deepEqual(after, saved);
  const exported = await (await f.get('/api/export')).json();
  assert.deepEqual(exported.reviews.find(item => item.report?.id === saved.report.id).analytics.accumulation, saved.analytics.accumulation);
  assert.equal(calls, 1);
});

test('persisted version-one openings retain their strict nonempty correction contract during publication', async t => {
  t.mock.method(Date, 'now', () => due);
  for (const blank of [false, true]) await t.test(blank ? 'blank is rejected without retry' : 'original pair publishes unchanged', async () => {
    let calls = 0, sent;
    const expected = { ...dailyReport, opening: { ...dailyReport.opening, ...(blank ? { adjustment: '' } : {}) } };
    const f = await fixture({ ai: { run: async (_, options) => { calls++; sent = structuredClone(options); return { response: expected }; } } });
    const state = f.read();
    const claimed = await claimScheduledReview(state, due, f.ctx.storage, true);
    const prepared = state.reviews[0].prepared;
    prepared.context.openingVersion = 1;
    delete prepared.context.reviewPresentationVersion;
    prepared.options.response_format.json_schema.properties.opening.properties.adjustment.minLength = 1;
    prepared.messages[0].content = '保留原版日复盘的必填短建议，按原 schema 输出。';
    claimed.prepared = structuredClone(prepared);
    const original = structuredClone(prepared), frozen = structuredClone(state.reviews[0].analytics);
    await f.journal.save(state, due);
    await runScheduledReview(f.journal, claimed); await f.journal.alarm();
    const readback = await (await f.get('/api/reviews?kind=day&date=2026-10-30')).json();
    assert.equal(readback.status, blank ? 'failed' : 'ready');
    assert.deepEqual(readback.report?.output ?? null, blank ? null : expected);
    assert.deepEqual(readback.analytics, frozen);
    assert.deepEqual(claimed.prepared, original);
    assert.deepEqual(sent.response_format, original.options.response_format);
    assert.equal(calls, 1); assert.equal(f.read().aiUsage.count, 1);
  });
});

test('already published report shapes are not backfilled with openings or cumulative statistics on read or alarm replay', async t => {
  t.mock.method(Date, 'now', () => due);
  let calls = 0;
  const f = await fixture({ ai: { run: async () => { calls++; return { response: dailyReport }; } } });
  await f.journal.alarm();
  const old = f.read(), historical = old.reviews[0];
  delete historical.analytics.accumulation;
  delete historical.report.output.opening;
  delete historical.report.reviewPresentationVersion;
  for (const insight of old.insights) if (insight.id === historical.report.id) { delete insight.output.opening; delete insight.reviewPresentationVersion; }
  const saved = structuredClone(historical);
  old.sessions.push({ id: 'more-live-history', taskId: 'reading', categoryId: null,
    start: at('2026-10-29T10:00:00'), end: at('2026-10-29T11:00:00') });
  f.persisted.set('journal', old);
  for (let i = 0; i < 2; i++) {
    const response = await (await f.get('/api/reviews?kind=day&date=2026-10-30')).json();
    assert.deepEqual(response.analytics, saved.analytics);
    assert.deepEqual(response.report, saved.report);
    await f.journal.alarm();
  }
  assert.deepEqual(f.read().reviews.find(job => job.key === saved.key), saved);
  assert.equal(calls, 1);
});

test('compact presentation version survives actual publication, public state and legacy lookup while old reports remain unmarked', async t => {
  t.mock.method(Date, 'now', () => due);
  let calls = 0;
  const compact = { ...dailyReport, summary: '本期为**阅读**保留了投入。', adjustments: ['继续保留**原有阅读安排**。'] };
  const f = await fixture({ ai: { run: async () => { calls++; return { response: compact }; } } });
  await f.journal.alarm();
  const first = await (await f.get('/api/reviews?kind=day&date=2026-10-30')).json();
  assert.equal(first.report.reviewPresentationVersion, 2);
  assert.deepEqual(first.report.output, compact);
  const publicData = await (await f.get('/api/state')).json();
  assert.equal(publicData.insights.find(row => row.id === first.report.id).reviewPresentationVersion, 2);
  const state = f.read();
  state.reviews = [];
  state.insights.push({ id: 'legacy-plain-text', kind: 'day', date: '2026-10-29', createdAt: due - 86400000,
    output: { ...report, summary: '旧记录中的 **字符** 保持原文。' } });
  f.persisted.set('journal', state);
  const fallback = await (await f.get('/api/reviews?kind=day&date=2026-10-30')).json();
  assert.equal(fallback.status, 'legacy');
  assert.equal(fallback.report.reviewPresentationVersion, 2);
  assert.deepEqual(fallback.report.output, compact);
  const old = await (await f.get('/api/reviews?kind=day&date=2026-10-29')).json();
  assert.equal(old.status, 'legacy');
  assert.equal(Object.hasOwn(old.report, 'reviewPresentationVersion'), false);
  const again = await (await f.get('/api/state')).json();
  assert.equal(Object.hasOwn(again.insights.find(row => row.id === 'legacy-plain-text'), 'reviewPresentationVersion'), false);
  assert.equal(calls, 1);
  assert.equal(f.read().aiUsage.count, 1);
});
