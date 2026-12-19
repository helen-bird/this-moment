import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, normalizeState, publicState, reconcileSchedule, spentMs } from '../src/core.js';
import { dayBounds, zonedDateTime } from '../src/calendar.js';
import { buildAnalytics } from '../src/insights.js';
import { reviewSlot } from '../src/review-schedule.js';
import { taskDueReminder } from '../src/task-reminders.js';

const pacific = 'America/Los_Angeles';
const utc = value => Date.parse(value + 'Z');
const hour = 3_600_000;
const settings = timezone => ({ timezone, weekStart: 1, dailyReviewTime: '22:00', weeklyReviewTime: '22:00' });

test('two accounts at the same instant have independent local dates, quota totals and review cutoffs', () => {
  const now = utc('2026-03-08T08:30:00');
  const data = { tasks: [{ id: 'task', source: 'manual', title: 'Read', quotaSeconds: 1800 }],
    sessions: [{ id: 'first', taskId: 'task', start: utc('2026-03-08T07:45:00'), end: utc('2026-03-08T08:15:00') }] };
  const losAngeles = normalizeState({ ...structuredClone(data), settings: settings(pacific) }, now);
  const tokyo = normalizeState({ ...structuredClone(data), settings: settings('Asia/Tokyo') }, now);
  assert.equal(publicState(losAngeles, utc('2026-03-08T07:45:00')).day, '2026-03-07');
  assert.equal(publicState(tokyo, utc('2026-03-08T07:45:00')).day, '2026-03-08');
  assert.equal(spentMs(losAngeles, 'task', now), 15 * 60_000);
  assert.equal(spentMs(tokyo, 'task', now), 30 * 60_000);
  assert.equal(losAngeles.reviewPlan.cursors.day.scheduledAt, utc('2026-03-09T05:00:00'));
  assert.equal(tokyo.reviewPlan.cursors.day.scheduledAt, utc('2026-03-08T13:00:00'));
  assert.equal(reviewSlot('week', now, losAngeles.settings).periodEnd
    - reviewSlot('week', now, losAngeles.settings).periodStart, 167 * hour);
});

test('review timeline counts both occurrences of a repeated hour and no nonexistent spring hour', () => {
  const data = (start, end) => ({ settings: settings(pacific), tasks: [{ id: 'task', title: 'Read' }],
    sessions: [{ id: 'first', taskId: 'task', start: utc(start), end: utc(end) }] });
  const fallNow = utc('2026-11-02T08:00:00');
  const fall = buildAnalytics(data('2026-11-01T08:00:00', '2026-11-01T10:00:00'), { date: '2026-11-01' }, fallNow);
  assert.equal(fall.end - fall.start, 25 * hour);
  assert.equal(fall.totalSeconds, 7200);
  assert.equal(fall.rhythm.hourly.find(row => row.hour === 1).seconds, 7200);
  const spring = buildAnalytics(data('2026-03-08T09:00:00', '2026-03-08T11:00:00'),
    { date: '2026-03-08' }, utc('2026-03-09T07:00:00'));
  assert.equal(spring.end - spring.start, 23 * hour);
  assert.deepEqual(spring.rhythm.hourly.filter(row => row.seconds > 0).map(row => row.hour), [1, 3]);
});

test('task clocks choose the first repeated time and shift across a skipped hour', () => {
  const task = { id: 'task', title: 'Read', source: 'manual', scheduleMode: 'date',
    plannedDate: '2026-03-08', dueTime: '02:30', reminderMinutes: 30 };
  const spring = taskDueReminder(task, utc('2026-03-08T08:00:00'), pacific);
  assert.equal(spring.occurrenceAt, utc('2026-03-08T10:30:00'));
  assert.equal(spring.dueAt, utc('2026-03-08T10:00:00'));
  const fall = taskDueReminder({ ...task, plannedDate: '2026-11-01', dueTime: '01:30' }, utc('2026-11-01T07:00:00'), pacific);
  assert.equal(fall.occurrenceAt, utc('2026-11-01T08:30:00'));
  assert.ok(Number.isNaN(zonedDateTime('2026-11-01', '01:30', pacific, 'reject')));
  assert.equal(dayBounds(fall.occurrenceAt, pacific).end, utc('2026-11-02T08:00:00'));
});

test('changing account timezone moves queued local clocks and keeps recorded data and review allowance', () => {
  const now = utc('2026-11-02T17:00:00');
  const state = normalizeState({ settings: settings(pacific),
    tasks: [{ id: 'task', title: 'Read', source: 'manual', plannedDate: '2026-11-02', dueTime: '22:00', reminderMinutes: 5 }],
    sessions: [{ id: 'first', taskId: 'task', start: now - hour, end: now - 20_000 }],
    checkins: [{ id: 'checkin', taskId: 'task', day: '2026-11-02', completedAt: now - 10_000 }],
    reviews: [{ key: 'review-day-2026-11-01', kind: 'day', date: '2026-11-01', status: 'ready' }],
  }, now);
  reconcileSchedule(state, now);
  const original = structuredClone({ sessions: state.sessions, checkins: state.checkins, reviews: state.reviews });
  const taskReminder = state.reminders.find(row => row.kind === 'task-due');
  assert.equal(taskReminder.occurrenceAt, utc('2026-11-03T06:00:00'));
  applyAction(state, 'settings', { requestId: 'change-daily-review', dailyReviewTime: '21:00' }, now);
  const unlockedAt = state.reviewPlan.changedWeekUntil;
  applyAction(state, 'settings', { requestId: 'timezone-language', timezone: 'America/New_York', language: 'en' }, now);
  reconcileSchedule(state, now);
  assert.equal(taskReminder.occurrenceAt, utc('2026-11-03T03:00:00'));
  assert.equal(state.reviewPlan.cursors.day.scheduledAt, utc('2026-11-03T02:00:00'));
  assert.equal(state.reviewPlan.changedWeekUntil, unlockedAt);
  assert.deepEqual({ sessions: state.sessions, checkins: state.checkins, reviews: state.reviews }, original);
  assert.equal(publicState(state, now).settings.language, 'en');
  assert.throws(() => applyAction(state, 'settings', { requestId: 'invalid-timezone', timezone: '+01:00' }, now), /时区/);
});
