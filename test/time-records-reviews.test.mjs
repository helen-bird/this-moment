import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeState, applyAction } from '../src/core.js';
import { buildAnalytics } from '../src/insights.js';
import { claimScheduledReview } from '../src/reviews.js';

const at = time => Date.parse(`2026-10-31T${time}+08:00`);
const fixture = (active = false) => normalizeState({ tasks: [{ id: 'read', title: '阅读', source: 'manual',
  plannedDate: '2026-10-31', quotaSeconds: 0, createdAt: at('19:00:00') }],
  sessions: [{ id: 'original', taskId: 'read', categoryId: null,
    start: at('21:30:00'), end: active ? null : at('22:00:00') }],
  activeSessionId: active ? 'original' : null }, at('20:00:00'));
const storage = () => { const map = new Map(); return { get: async key => map.get(key), put: async (key, value) => map.set(key, value) }; };
const change = (state, action, data, now = at('22:05:00')) => applyAction(state, action, {
  ...data, expectedRevision: state.revision, requestId: `time-review-${state.revision}`,
}, now, `time-review-${state.revision}`);

test('a delayed fixed review excludes post-cutoff backfill and restores earlier timing while live history uses corrections', async () => {
  const state = fixture();
  change(state, 'sessions/update', { sessionId: 'original', start: at('21:30:00'), end: at('21:45:00') });
  change(state, 'sessions/add', { taskId: 'read', start: at('20:00:00'), end: at('20:10:00') });
  const live = buildAnalytics(state, { kind: 'day', date: '2026-10-31' }, at('22:06:00'));
  assert.equal(live.totalSeconds, 1500);
  const sessions = structuredClone(state.sessions), audit = structuredClone(state.sessionChanges);
  const result = await claimScheduledReview(state, at('22:06:00'), storage(), true);
  assert.equal(result.skip, false);
  assert.equal(state.reviews[0].analytics.totalSeconds, 1800);
  assert.equal(state.reviews[0].analytics.asOf, at('22:00:00'));
  assert.deepEqual(state.reviews[0].analytics.accumulation, { kind: 'week', date: '2026-10-26', throughDate: '2026-10-31',
    asOf: at('22:00:00'), totalSeconds: 1800, recordedDays: 1 });
  assert.equal(state.reviews[0].prepared.input.statistics.totalSeconds, 1800);
  assert.deepEqual(state.sessions, sessions); assert.deepEqual(state.sessionChanges, audit);
  assert.equal(buildAnalytics(state, { kind: 'day', date: '2026-10-31' }, at('22:06:00')).totalSeconds, 1500);
});

test('ending a forgotten timer after the cutoff cannot rewrite what the scheduled review knew then', async () => {
  const state = fixture(true);
  change(state, 'sessions/update', { sessionId: 'original', start: at('21:30:00'), end: at('21:45:00') });
  assert.equal(state.activeSessionId, null);
  await claimScheduledReview(state, at('22:06:00'), storage(), false);
  assert.equal(state.reviews[0].analytics.totalSeconds, 1800);
  assert.equal(state.reviews[0].analytics.activeIncluded, true);
  assert.equal(buildAnalytics(state, { kind: 'day', date: '2026-10-31' }, at('22:06:00')).totalSeconds, 900);
});

test('a cutoff outside retained edit history is explicitly incomplete and does not reserve inference', async () => {
  const state = fixture();
  Object.assign(state.sessions[0], { editedAt: at('22:05:00'), editCount: 120 });
  await claimScheduledReview(state, at('22:06:00'), storage(), true);
  const job = state.reviews[0];
  assert.equal(job.status, 'failed');
  assert.deepEqual(job.analytics.timeRecordCoverage, { complete: false, omittedSessionCount: 1 });
  assert.equal(Object.hasOwn(job.analytics, 'accumulation'), false, 'incomplete history cannot imply a complete cumulative total');
  assert.equal(job.analytics.totalSeconds, 0);
  assert.match(job.error, /修改历史.*保留范围/);
  assert.equal(job.prepared, undefined); assert.equal(state.aiUsage, undefined);
});
