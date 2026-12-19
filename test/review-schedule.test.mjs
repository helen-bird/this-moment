import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeState, applyAction } from '../src/core.js';
import { reviewSlot, nextReviewSlot, reviewWeekStart, latestDueReviewSlot, advanceReviewSlot,
  nextReviewAlarm, publicReviewSchedule, validReviewTime } from '../src/review-schedule.js';

const at = value => Date.parse(`${value}+08:00`);
const day = 86400000;
const now = at('2026-10-30T12:00:00');
const fixture = (time = now) => normalizeState({ settings: {}, tasks: [], sessions: [] }, time);
let sequence = 0;
const settings = (state, data, time = now) => applyAction(state, 'settings', {
  ...data, requestId: `review-settings-${++sequence}`,
}, time);

test('automatic reviews preserve existing records and default to Monday without backfilling past periods', () => {
  const source = { schemaVersion: 3, settings: { weekStart: 7 }, tasks: [{ id: 'task', title: '原任务', quotaSeconds: 0, createdAt: now - day }],
    sessions: [{ id: 'old', taskId: 'task', start: now - day, end: now - day + 60000 }], insights: [{ id: 'legacy', kind: 'day', date: '2026-10-28', output: { summary: '历史复盘' } }] };
  const sessions = structuredClone(source.sessions), insights = structuredClone(source.insights);
  normalizeState(source, now);
  assert.deepEqual(source.sessions, sessions.map(item => ({ ...item, categoryId: null })));
  assert.deepEqual(source.insights, insights);
  assert.equal(source.settings.weekStart, 1);
  assert.equal(source.settings.dailyReviewTime, '22:00');
  assert.equal(source.settings.weeklyReviewTime, '22:00');
  assert.equal(source.reviewPlan.enabledAt, now);
  assert.equal(source.reviewPlan.cursors.day.scheduledAt, at('2026-10-30T22:00:00'));
  assert.equal(source.reviewPlan.cursors.week.scheduledAt, at('2026-11-01T22:00:00'));
  const frozen = structuredClone(source);
  normalizeState(source, now + day);
  assert.deepEqual(source, frozen, 'reading again must not advance or recreate pending review identities');
  const late = fixture(at('2026-10-30T22:00:00.001'));
  assert.equal(late.reviewPlan.cursors.day.scheduledAt, at('2026-10-31T22:00:00'));
});

test('daily and weekly slots use Beijing cutoffs, include exact due time and cross Monday correctly', () => {
  const state = fixture();
  assert.equal(reviewWeekStart(at('2026-11-01T23:59:59')), at('2026-10-26T00:00:00'));
  assert.equal(reviewWeekStart(at('2026-11-02T00:00:00')), at('2026-11-02T00:00:00'));
  const week = reviewSlot('week', now, state.settings);
  assert.deepEqual([week.date, week.periodStart, week.periodEnd, week.scheduledAt], ['2026-10-26', at('2026-10-26T00:00:00'), at('2026-11-02T00:00:00'), at('2026-11-01T22:00:00')]);
  const daily = nextReviewSlot('day', at('2026-10-30T22:00:00'), state.settings);
  assert.equal(daily.date, '2026-10-30');
  assert.equal(nextReviewSlot('day', daily.scheduledAt + 1, state.settings).date, '2026-10-31');
  assert.equal(nextReviewSlot('week', week.scheduledAt + 1, state.settings).date, '2026-11-02');
});

test('only actual review-setting changes use the weekly allowance; unrelated settings and idempotent replay remain available', () => {
  const state = fixture();
  settings(state, { dailyReviewTime: '22:00', weeklyReviewTime: '22:00' });
  assert.equal(state.reviewPlan.changedWeek, null);
  const change = { requestId: 'settings-first-change', dailyReviewTime: '21:30', weeklyReviewTime: '21:45' };
  applyAction(state, 'settings', change, now);
  const cursors = structuredClone(state.reviewPlan.cursors);
  assert.equal(state.reviewPlan.changedWeek, '2026-10-26');
  assert.equal(publicReviewSchedule(state, now).editableAt, at('2026-11-02T00:00:00'));
  assert.equal(applyAction(state, 'settings', change, now + 1000), false);
  settings(state, { quotaDeadline: '22:30', reminderTime: '20:30' }, now + 2000);
  assert.deepEqual(state.reviewPlan.cursors, cursors);
  const before = structuredClone(state.settings);
  assert.throws(() => settings(state, { dailyReviewTime: '20:00' }, at('2026-11-01T23:59:59')), error => error.status === 409);
  assert.deepEqual(state.settings, before);
  settings(state, { dailyReviewTime: '20:00' }, at('2026-11-02T00:00:00'));
  assert.equal(state.settings.dailyReviewTime, '20:00');
  assert.equal(state.reviewPlan.changedWeek, '2026-11-02');
});

test('moving a future time into the past schedules the next period, while an already-due slot keeps its cutoff', () => {
  const state = fixture();
  settings(state, { dailyReviewTime: '10:00' });
  assert.equal(state.reviewPlan.cursors.day.date, '2026-10-31');
  assert.equal(state.reviewPlan.cursors.day.scheduledAt, at('2026-10-31T10:00:00'));
  const due = fixture(at('2026-10-30T21:00:00'));
  const original = structuredClone(due.reviewPlan.cursors.day);
  settings(due, { dailyReviewTime: '23:00' }, at('2026-10-30T22:01:00'));
  assert.deepEqual(due.reviewPlan.cursors.day, original, 'a pending period cannot be moved after its cutoff');
  advanceReviewSlot(due, original, at('2026-10-30T22:01:00'));
  assert.equal(due.reviewPlan.cursors.day.date, '2026-10-31');
  assert.equal(due.reviewPlan.cursors.day.scheduledAt, at('2026-10-31T23:00:00'));
});

test('late wake selects only the latest due day or week and advances directly beyond now', () => {
  const state = fixture(at('2026-10-01T12:00:00'));
  const late = at('2026-11-10T12:00:00');
  const daily = latestDueReviewSlot(state.reviewPlan.cursors.day, late, state.settings);
  assert.equal(daily.date, '2026-11-09');
  const weekly = latestDueReviewSlot(state.reviewPlan.cursors.week, late, state.settings);
  assert.equal(weekly.date, '2026-11-02');
  advanceReviewSlot(state, daily, late);
  advanceReviewSlot(state, weekly, late);
  assert.equal(state.reviewPlan.cursors.day.scheduledAt, at('2026-11-10T22:00:00'));
  assert.equal(state.reviewPlan.cursors.week.scheduledAt, at('2026-11-15T22:00:00'));
});

test('running deadlines share the next alarm and invalid user times cannot change the schedule', () => {
  const state = fixture();
  state.reviews.push({ status: 'running', runningUntil: now + 90000 });
  assert.equal(nextReviewAlarm(state, now), now + 90000);
  assert.equal(nextReviewAlarm(state, now + 90001), now + 90101);
  for (const value of [null, 22, '24:00', '9:00', '22:60', '22:00:00']) {
    assert.equal(validReviewTime(value), false);
    if (value !== null) assert.throws(() => settings(state, { dailyReviewTime: value }), /复盘生成时间/);
  }
  assert.equal(validReviewTime('00:00'), true);
  assert.equal(validReviewTime('23:59'), true);
});
