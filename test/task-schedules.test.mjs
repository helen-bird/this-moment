import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeNativeState, nativeTaskIsToday, applyNativeAction, nextOccurrence, validateTaskRecurrence } from '../src/native-tasks.js';

const at = (day, time = '12:00') => Date.parse(`${day}T${time}:00+08:00`);
const now = at('2026-10-31');
const fixture = () => normalizeNativeState({ tasks: [], projects: [], sessions: [], categories: [], checkins: [], activeSessionId: null }, now);
const rule = (frequency, anchorDate = '2026-10-31', extra = {}) => ({ frequency, anchorDate, interval: 1, basis: 'schedule', endDate: null, ...extra });
const action = (state, kind, data, id = 'action', when = now) => applyNativeAction(state, kind, data, when, id);
const create = (state, id, extra = {}) => {
  action(state, 'tasks', { title: id, plannedDate: '2026-10-31', ...extra }, id);
  return state.tasks.find(item => item.id === id);
};
const recurring = (state, id, recurrence, extra = {}) => create(state, id, {
  plannedDate: recurrence.anchorDate, scheduleMode: 'recurring', recurrence, ...extra,
});
function rejectsUnchanged(state, kind, data, pattern = /./) {
  const before = structuredClone(state);
  assert.throws(() => action(state, kind, data), pattern);
  assert.deepEqual(state, before);
}

test('old tasks normalize time, reminder and exceptional occurrence fields to null without adding reminders', () => {
  const state = fixture();
  state.tasks.push({ id: 'old', title: 'old', source: 'manual', scheduleMode: 'daily', createdAt: now - 86400000 });
  state.reminders = [{ id: 'existing', kind: 'quota', status: 'accepted' }];
  const reminders = structuredClone(state.reminders);
  normalizeNativeState(state, now);
  for (const key of ['dueTime', 'reminderMinutes', 'dailyOverrideDate', 'recurrenceOverride']) assert.equal(state.tasks[0][key], null);
  assert.deepEqual(state.reminders, reminders);
});

test('explicit task reminders require a valid date and 24-hour time while legacy daily can repeat without a plannedDate', () => {
  const state = fixture();
  const dated = create(state, 'dated', { dueTime: '08:05', reminderMinutes: 0 });
  assert.equal(dated.dueTime, '08:05'); assert.equal(dated.reminderMinutes, 0);
  action(state, 'tasks/update', { taskId: dated.id, reminderMinutes: 10080 });
  for (const change of [{ dueTime: '24:00' }, { dueTime: '08:60' }, { dueTime: '8:05' }, { dueTime: '08:05:00' }, { dueTime: 800 },
    { reminderMinutes: -1 }, { reminderMinutes: 10081 }, { reminderMinutes: 0.5 }, { reminderMinutes: '5' },
    { reminderMinutes: true }, { dueTime: null }, { plannedDate: null }])
    rejectsUnchanged(state, 'tasks/update', { taskId: dated.id, ...change }, /时间|提醒|日期/);
  action(state, 'tasks/update', { taskId: dated.id, dueTime: null, reminderMinutes: null, plannedDate: null });
  assert.equal(dated.plannedDate, null); assert.equal(dated.reminderMinutes, null);
  const legacy = create(state, 'legacy', { scheduleMode: 'daily', dueTime: '23:59', reminderMinutes: 10 });
  assert.equal(legacy.plannedDate, null); assert.equal(legacy.dueTime, '23:59');
});

test('notes-only updates preserve all schedule fields, exact recurrence shape and reminder configuration', () => {
  const state = fixture();
  const task = recurring(state, 'monthly', rule('month', '2026-10-31'), { dueTime: '09:00', reminderMinutes: 30 });
  action(state, 'tasks/reschedule', { taskIds: [task.id], plannedDate: '2026-11-02' });
  const before = structuredClone(task);
  action(state, 'tasks/update', { taskId: task.id, notes: '  一段\n新的备注  ' });
  const after = { ...task, notes: before.notes };
  assert.deepEqual(after, before);
  assert.equal(task.notes, '  一段\n新的备注  ');
});

test('batch rescheduling is all-or-nothing and leaves timers, history, quotas, recurrence and time untouched', () => {
  const state = fixture();
  const one = recurring(state, 'weekly', rule('week', '2026-11-02', { weekdays: [1], interval: 2 }), { dueTime: '10:00', reminderMinutes: 15, quotaSeconds: 600 });
  const two = create(state, 'dated', { dueTime: '09:30', reminderMinutes: 5 });
  state.sessions.push({ id: 'active', taskId: one.id, start: now - 60000, end: null }); state.activeSessionId = 'active';
  state.checkins.push({ id: 'old', taskId: one.id, day: '2026-10-29', completedAt: now - 2 * 86400000 });
  const unrelated = structuredClone({ sessions: state.sessions, checkins: state.checkins, activeSessionId: state.activeSessionId });
  const recurrence = structuredClone(one.recurrence), quotaHistory = structuredClone(one.quotaHistory);
  action(state, 'tasks/reschedule', { taskIds: [one.id, two.id], plannedDate: '2026-11-04' });
  assert.equal(one.plannedDate, '2026-11-04'); assert.equal(two.plannedDate, '2026-11-04');
  assert.deepEqual(one.recurrence, recurrence); assert.deepEqual(one.quotaHistory, quotaHistory);
  assert.equal(one.dueTime, '10:00'); assert.equal(one.reminderMinutes, 15); assert.equal(one.quotaSeconds, 600);
  assert.deepEqual({ sessions: state.sessions, checkins: state.checkins, activeSessionId: state.activeSessionId }, unrelated);
  assert.deepEqual(one.recurrenceOverride, { date: '2026-11-04', fromDate: '2026-11-02' });
  state.tasks.push({ id: 'unsupported', source: 'unknown' });
  rejectsUnchanged(state, 'tasks/reschedule', { taskIds: [one.id, 'unsupported'], plannedDate: '2026-11-05' }, /本地/);
  rejectsUnchanged(state, 'tasks/reschedule', { taskIds: [one.id, two.id, 'missing'], plannedDate: '2026-11-05' }, /不存在/);
});

test('rescheduling rejects invalid batches, closed or pending tasks, and recurrence end overflow before mutation', () => {
  const state = fixture(); const task = recurring(state, 'ending', rule('day', '2026-10-31', { endDate: '2026-11-03' }));
  for (const taskIds of [[], [task.id, task.id], Array(101).fill(task.id), null, [12]])
    rejectsUnchanged(state, 'tasks/reschedule', { taskIds, plannedDate: '2026-11-01' }, /1–100/);
  rejectsUnchanged(state, 'tasks/reschedule', { taskIds: [task.id], plannedDate: '2026-02-30' }, /日期/);
  rejectsUnchanged(state, 'tasks/reschedule', { taskIds: [task.id], plannedDate: '2026-11-04' }, /结束日/);
  for (const flags of [{ archived: true }, { deletedAt: now }, { completedAt: now }, { projectArchived: true },
    { completionStatus: 'pending' }, { completionStatus: 'uncertain' }]) {
    const old = structuredClone(task); Object.assign(task, flags);
    rejectsUnchanged(state, 'tasks/reschedule', { taskIds: [task.id], plannedDate: '2026-11-01' }, /只能顺延/);
    Object.keys(task).forEach(key => delete task[key]); Object.assign(task, old);
  }
});

test('an early check-in before the first scheduled occurrence preserves that date and the repeating rule', () => {
  const state = fixture();
  const task = recurring(state, 'weekly', rule('week', '2026-11-16', { weekdays: [1] }));
  const beforeRule = structuredClone(task.recurrence);
  action(state, 'tasks/reschedule', { taskIds: [task.id], plannedDate: '2026-11-13' });
  action(state, 'tasks/reschedule', { taskIds: [task.id], plannedDate: '2026-11-12' });
  assert.deepEqual(task.recurrenceOverride, { date: '2026-11-12', fromDate: '2026-11-16' });
  assert.equal(nextOccurrence(task, '2026-11-12'), '2026-11-16');
  action(state, 'tasks/update', { taskId: task.id, notes: '临时提前做' });
  assert.deepEqual(task.recurrence, beforeRule);
  action(state, 'checkin', { taskId: task.id }, 'early-completion', at('2026-11-12'));
  assert.equal(state.checkins.at(-1).occurrenceDate, null);
  assert.equal(task.plannedDate, '2026-11-16'); assert.equal(task.recurrenceOverride, null);
  action(state, 'tasks/reopen', { taskId: task.id, checkinId: 'early-completion' }, 'undo', at('2026-11-12', '13:00'));
  assert.equal(task.plannedDate, '2026-11-12');
  assert.deepEqual(task.recurrenceOverride, { date: '2026-11-12', fromDate: '2026-11-16' });
  rejectsUnchanged(state, 'tasks', { title: 'untrusted', plannedDate: '2026-11-12', scheduleMode: 'recurring', recurrence: beforeRule,
    recurrenceOverride: { date: '2026-11-12', fromDate: '2026-11-16' } }, /早于开始/);
});

test('late or off-weekday rescheduling is a one-time exception and completion rejoins the original anchor', () => {
  const state = fixture();
  const task = recurring(state, 'weekly', rule('week', '2026-11-02', { weekdays: [1] }));
  action(state, 'tasks/reschedule', { taskIds: [task.id], plannedDate: '2026-11-04' });
  assert.equal(task.plannedDate, '2026-11-04');
  action(state, 'tasks/update', { taskId: task.id, plannedDate: task.plannedDate, scheduleMode: 'recurring', recurrence: task.recurrence,
    dueTime: '08:00', reminderMinutes: 0, notes: '完整表单不应重新对齐例外日期' });
  assert.equal(task.plannedDate, '2026-11-04');
  action(state, 'checkin', { taskId: task.id }, 'late-completion', at('2026-11-04'));
  assert.equal(task.plannedDate, '2026-11-09'); assert.equal(task.dueTime, '08:00'); assert.equal(task.reminderMinutes, 0);
});

test('rescheduling a legacy daily task preserves its everyday basis and undo restores its moved occurrence', () => {
  const state = fixture(); const task = create(state, 'legacy', { scheduleMode: 'daily', dueTime: '20:00', reminderMinutes: 15 });
  action(state, 'tasks/reschedule', { taskIds: [task.id], plannedDate: '2026-11-03' });
  assert.equal(task.scheduleMode, 'daily'); assert.equal(task.plannedDate, null); assert.equal(task.recurrence, null);
  assert.equal(task.dailyOverrideDate, '2026-11-03');
  assert.equal(nativeTaskIsToday(task, '2026-11-02'), false); assert.equal(nativeTaskIsToday(task, '2026-11-03'), true);
  assert.equal(nativeTaskIsToday(task, '2026-11-04'), false, 'an overdue moved occurrence remains overdue until handled');
  action(state, 'checkin', { taskId: task.id }, 'daily-completion', at('2026-11-03'));
  assert.equal(task.dailyOverrideDate, null); assert.equal(task.completedAt, null); assert.equal(nativeTaskIsToday(task, '2026-11-04'), true);
  assert.equal(state.checkins[0].occurrenceDate, '2026-11-03');
  action(state, 'tasks/reopen', { taskId: task.id, checkinId: 'daily-completion' }, 'undo', at('2026-11-03', '13:00'));
  assert.equal(task.dailyOverrideDate, '2026-11-03'); assert.equal(task.dueTime, '20:00'); assert.equal(task.reminderMinutes, 15);
});

test('yearly rules clamp leap-day occurrences but recover February 29 from the original anchor', () => {
  const task = { plannedDate: '2024-02-29', recurrence: rule('year', '2024-02-29') };
  assert.equal(nextOccurrence(task, '2024-02-29'), '2025-02-28');
  task.plannedDate = '2025-02-28'; assert.equal(nextOccurrence(task, '2025-02-28'), '2026-02-28');
  task.plannedDate = '2027-02-28'; assert.equal(nextOccurrence(task, '2027-02-28'), '2028-02-29');
  assert.equal(nextOccurrence({ plannedDate: '2026-10-31', recurrence: rule('year', '2026-10-31', { basis: 'completion' }) }, '2026-11-02'), '2027-11-02');
  const state = fixture(); const aligned = recurring(state, 'yearly', rule('year', '2024-02-29'), { plannedDate: '2025-03-01' });
  assert.equal(aligned.plannedDate, '2026-02-28');
});

test('month-end rules align their first date and completion-based month-end uses the actual completion month', () => {
  const state = fixture(); const task = recurring(state, 'month-end', rule('month', '2026-10-01', { monthPattern: 'last-day' }));
  assert.equal(task.plannedDate, '2026-10-31'); assert.equal(nextOccurrence(task, '2026-10-31'), '2026-11-30');
  assert.equal(nextOccurrence({ plannedDate: '2026-01-31', recurrence: rule('month', '2026-01-01', { monthPattern: 'last-day', basis: 'completion' }) }, '2026-02-03'), '2026-03-31');
  rejectsUnchanged(state, 'tasks', { title: 'ends-too-soon', plannedDate: '2026-10-01', scheduleMode: 'recurring',
    recurrence: rule('month', '2026-10-01', { monthPattern: 'last-day', endDate: '2026-10-30' }) }, /日期范围/);
});

test('monthly nth and last weekdays align correctly; missing fifth weekdays skip months without clamping', () => {
  const state = fixture();
  const fifth = recurring(state, 'fifth-friday', rule('month', '2026-01-01', { monthPattern: 'nth-weekday', ordinal: 5, weekday: 5 }));
  assert.equal(fifth.plannedDate, '2026-01-30'); assert.equal(nextOccurrence(fifth, '2026-01-30'), '2026-05-29');
  const second = recurring(state, 'second-monday', rule('month', '2026-10-01', { monthPattern: 'nth-weekday', ordinal: 2, weekday: 1 }));
  assert.equal(second.plannedDate, '2026-10-12'); assert.equal(nextOccurrence(second, '2026-10-12'), '2026-11-09');
  const last = recurring(state, 'last-monday', rule('month', '2026-10-01', { monthPattern: 'nth-weekday', ordinal: -1, weekday: 1 }));
  assert.equal(last.plannedDate, '2026-10-26'); assert.equal(nextOccurrence(last, '2026-10-26'), '2026-11-30');
  const alternate = recurring(state, 'alternate-fifth', rule('month', '2026-01-01', { monthPattern: 'nth-weekday', ordinal: 5, weekday: 5, interval: 2 }));
  assert.equal(nextOccurrence(alternate, '2026-01-30'), '2026-05-29');
});

test('unsupported month/year rule combinations are rejected by the public strict validator', () => {
  for (const extra of [{ monthPattern: 'nth-weekday', ordinal: 0, weekday: 1 }, { monthPattern: 'nth-weekday', ordinal: 6, weekday: 1 },
    { monthPattern: 'nth-weekday', ordinal: 2, weekday: 0 }, { monthPattern: 'nth-weekday', ordinal: 2, weekday: 8 },
    { monthPattern: 'nth-weekday', ordinal: 2, weekday: 1, basis: 'completion' }, { monthPattern: 'nope' },
    { monthPattern: null }, { monthPattern: 'date', ordinal: 1 }, { monthPattern: 'last-day', weekday: 1 }])
    assert.throws(() => validateTaskRecurrence(rule('month', '2026-10-31', extra), '2026-10-31'), /循环|星期|月末/);
  assert.throws(() => validateTaskRecurrence(rule('year', '2026-10-31', { monthPattern: 'last-day' }), '2026-10-31'), /每月/);
  assert.throws(() => validateTaskRecurrence(rule('day', '2026-11-02'), '2026-11-01'), /早于开始/);
});

test('completion snapshots include time/reminder configuration and old snapshots remain undo-compatible', () => {
  const state = fixture(); const task = create(state, 'timed', { dueTime: '08:30', reminderMinutes: 15 });
  action(state, 'checkin', { taskId: task.id }, 'timed-completion');
  assert.equal(state.checkins[0].before.dueTime, '08:30'); assert.equal(state.checkins[0].after.reminderMinutes, 15);
  action(state, 'tasks/update', { taskId: task.id, dueTime: '09:00' });
  rejectsUnchanged(state, 'tasks/reopen', { taskId: task.id, checkinId: 'timed-completion' }, /安排已变化/);
  const old = create(state, 'old-snapshot'); action(state, 'checkin', { taskId: old.id }, 'old-completion');
  const snapshot = state.checkins.at(-1);
  for (const side of ['before', 'after']) for (const key of ['dueTime', 'reminderMinutes', 'dailyOverrideDate', 'recurrenceOverride']) delete snapshot[side][key];
  action(state, 'tasks/reopen', { taskId: old.id, checkinId: 'old-completion' });
  assert.equal(old.completedAt, null); assert.equal(old.dueTime, null); assert.equal(old.reminderMinutes, null);
});
