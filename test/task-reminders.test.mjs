import test from 'node:test';
import assert from 'node:assert/strict';
import { taskDueReminder, reconcileTaskReminders, taskReminderMessage } from '../src/task-reminders.js';
const at = text => Date.parse(`${text}+08:00`);
const now = at('2026-10-31T12:00:00');
const fixture = extra => ({ tasks: [{ id: 'read', title: '阅读', source: 'manual', scheduleMode: 'date',
  plannedDate: '2026-10-31', dueTime: '13:00', reminderMinutes: 15, ...extra }], reminders: [], checkins: [] });

test('task reminders are opt-in and retain exact local date/time and earlier cross-midnight delivery', () => {
  assert.equal(taskDueReminder(fixture({ reminderMinutes: null }).tasks[0], now), null);
  assert.equal(taskDueReminder(fixture({ source: 'unknown' }).tasks[0], now), null);
  for (const extra of [{ dueTime: '25:00' }, { plannedDate: '2026-02-30' }, { reminderMinutes: -1 }])
    assert.equal(taskDueReminder(fixture(extra).tasks[0], now), null);
  const candidate = taskDueReminder(fixture({ dueTime: '00:05', plannedDate: '2026-11-01' }).tasks[0], now);
  assert.equal(candidate.dueAt, at('2026-10-31T23:50:00'));
  assert.equal(candidate.occurrenceAt, at('2026-11-01T00:05:00'));
  assert.match(taskReminderMessage({ ...candidate, taskTitle: '阅读' }).body, /2026-11-01 00:05/);
});

test('same occurrence never resends after receipts, uncertain outcomes, undo, or refresh', () => {
  const state = fixture();
  assert.equal(reconcileTaskReminders(state, now), at('2026-10-31T12:45:00'));
  assert.equal(state.reminders.length, 1);
  for (const status of ['accepted', 'displayed', 'uncertain', 'failed', 'skipped']) {
    state.reminders[0].status = status;
    assert.equal(reconcileTaskReminders(state, now + 1000), null);
    assert.equal(state.reminders.length, 1);
    assert.equal(state.reminders[0].status, status);
  }
});

test('moving a date cancels the queued alert while preserving time; completion/archive/delete disables it', () => {
  const state = fixture(); reconcileTaskReminders(state, now);
  state.tasks[0].plannedDate = '2026-11-02'; reconcileTaskReminders(state, now);
  assert.deepEqual(state.reminders.map(row => row.status), ['cancelled', 'scheduled']);
  assert.equal(state.reminders[1].dueAt, at('2026-11-02T12:45:00'));
  for (const flag of ['archived', 'projectArchived', 'deletedAt', 'completedAt']) {
    const f = fixture(); reconcileTaskReminders(f, now); f.tasks[0][flag] = flag.endsWith('At') ? now : true;
    reconcileTaskReminders(f, now); assert.equal(f.reminders[0].status, 'cancelled');
  }
});

test('new past alerts are skipped; already queued delayed alerts can fire today but never a day later', () => {
  const past = fixture(); reconcileTaskReminders(past, at('2026-10-31T14:00:00'));
  assert.equal(past.reminders[0].status, 'skipped');
  const delayed = fixture(); reconcileTaskReminders(delayed, now);
  assert.equal(reconcileTaskReminders(delayed, at('2026-10-31T14:00:00')), at('2026-10-31T12:45:00'));
  reconcileTaskReminders(delayed, at('2026-11-01T00:00:00'));
  assert.equal(delayed.reminders[0].status, 'skipped');
});

test('legacy daily tasks wake tomorrow after completion and use postponed exception before returning daily', () => {
  const state = fixture({ scheduleMode: 'daily', plannedDate: null });
  state.checkins.push({ taskId: 'read', day: '2026-10-31', completedAt: now });
  assert.equal(reconcileTaskReminders(state, now), at('2026-11-01T00:00:00'));
  assert.equal(state.reminders.length, 0);
  reconcileTaskReminders(state, at('2026-11-01T00:00:00'));
  assert.equal(state.reminders[0].occurrenceDate, '2026-11-01');
  state.tasks[0].dailyOverrideDate = '2026-11-03'; reconcileTaskReminders(state, now);
  assert.equal(state.reminders.at(-1).occurrenceDate, '2026-11-03');
});
