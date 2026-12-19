import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { initialState, applyAction, publicState } from '../src/core.js';
import { migrateProjectBudgets } from '../src/project-budgets.js';
import { buildAnalytics } from '../src/insights.js';
import { createBackup, readBackup } from '../src/local-backup.js';

const now = Date.parse('2026-12-04T12:00:00Z');
const day = '2026-12-04';
function act(state, action, data, at = now) {
  const requestId = crypto.randomUUID();
  applyAction(state, action, { ...data, requestId, expectedRevision: state.revision }, at,
    action === 'projects' ? requestId : undefined);
}
function sample() {
  const state = initialState();
  migrateProjectBudgets(state, now);
  act(state, 'settings', { language: 'en', timezone: 'Europe/London' });
  act(state, 'projects', { name: 'Writing', quotaMinutes: 60 });
  act(state, 'tasks', { projectId: state.projects[0].id, title: 'Sketch <chapter>', notes: 'Part A & B',
    scheduleMode: 'recurring', plannedDate: day, dueTime: '11:00', recurrence: { frequency: 'week', weekdays: [1, 5] } });
  const taskId = state.tasks[0].id;
  act(state, 'tasks/comments/add', { taskId, text: 'See draft' });
  act(state, 'tasks/update', { taskId, notes: 'Draft ready' });
  act(state, 'sessions/add', { taskId, start: now - 3600000, end: now - 1800000, note: 'Added later' });
  act(state, 'sessions/update', { sessionId: state.sessions[0].id, start: now - 3600000, end: now - 1200000 });
  act(state, 'day-plan', { day, expectedPlanVersion: 0, planHours: Array(24).fill('long'),
    blocks: { 11: { taskIds: [taskId], note: 'Draft' }, 15: { taskIds: [taskId], note: 'Revise' } } });
  act(state, 'start', { taskId });
  return state;
}

test('local backup restores an active timer, audit trails and hourly plans without carrying private runtime state', async () => {
  const state = sample();
  for (const key of ['subscriptions', 'insights', 'reviews', 'reminders', 'feedback']) state[key].push({ value: 'not portable' });
  state.requests.private = { signature: 'not portable' };
  const original = structuredClone(state);
  const json = JSON.stringify(await createBackup(state, now));
  assert.deepEqual(state, original);
  assert.ok(!json.includes('not portable'));
  const saved = JSON.parse(json);
  const restored = await readBackup(saved, now + 60000);
  for (const key of ['subscriptions', 'insights', 'reviews', 'reminders', 'feedback']) assert.deepEqual(restored[key], []);
  assert.deepEqual(restored.requests, {});
  assert.deepEqual(await createBackup(restored, now), saved);
  assert.equal(restored.activeSessionId, state.activeSessionId);
  assert.deepEqual(publicState(restored, now, null).planHours, Array(24).fill('long'));
  act(restored, 'stop', {}, now + 60000);
  assert.equal(restored.sessions.at(-1).end, now + 60000);
  assert.equal(saved.data.sessions.at(-1).end, null);
});

test('restored records preserve analytics, historical project names, recurrence, undo and deleted task recovery', async () => {
  const state = sample();
  const taskId = state.tasks[0].id;
  act(state, 'checkin', { taskId }, now + 60000);
  assert.equal(state.tasks[0].plannedDate, '2026-12-07');
  act(state, 'projects/update', { projectId: state.projects[0].id, name: 'Editing', quotaMinutes: 45 });
  act(state, 'tasks', { title: 'Recycle', projectId: state.projects[0].id });
  act(state, 'tasks/delete', { taskId: state.tasks[1].id });
  const backup = await createBackup(state, now + 60000);
  const restored = await readBackup(JSON.parse(JSON.stringify(backup)), now + 60000);
  assert.equal(restored.checkins[0].projectName, 'Writing');
  for (const kind of ['day', 'week']) {
    const stats = state => buildAnalytics(state, { kind, date: day }, now + 60000);
    assert.deepEqual(stats(restored), stats(state));
  }
  act(restored, 'tasks/restore', { taskId: restored.tasks[1].id });
  act(restored, 'tasks/reopen', { taskId, checkinId: restored.checkins[0].id });
  assert.equal(restored.tasks[0].plannedDate, day);
  act(restored, 'tasks/reschedule', { taskIds: [taskId], plannedDate: '2026-12-02', undoable: true });
  const reloaded = await readBackup(await createBackup(restored));
  act(reloaded, 'tasks/reschedule/undo', { taskId, rescheduleRequestId: reloaded.tasks[0].rescheduleUndo.requestId });
  assert.equal(reloaded.tasks[0].plannedDate, day);
  assert.equal(reloaded.checkins[0].undoneAt, now);
});

test('foreign, incomplete and accidentally changed files cannot be used for restore', async () => {
  const backup = await createBackup(sample(), now);
  const damaged = structuredClone(backup);
  damaged.data.tasks[0].title = 'Other';
  for (const invalid of [null, [], {}, sample(), backup.data, { ...backup, version: 2 },
    { ...backup, format: 'cloud' }, { ...backup, exportedAt: 'invalid' }, damaged]) {
    await assert.rejects(readBackup(invalid));
  }
});

test('even a recomputed checksum cannot bypass structural checks', async () => {
  const state = sample();
  act(state, 'checkin', { taskId: state.tasks[0].id }, now + 60000);
  const { checksum, ...backup } = await createBackup(state, now + 60000);
  for (const corrupt of [
    d => { delete d.taskComments; },
    d => { d.tasks.push(d.tasks[0]); },
    d => { d.settings.timezone = 'Invalid/Zone'; },
    d => { d.settings.planHours.pop(); },
    d => { d.settings.constructor = {}; },
    d => { d.tasks[0].parentId = d.tasks[0].id; },
    d => { d.tasks[0].id = '" onclick="x'; },
    d => { d.tasks[0].labels = [{}]; },
    d => { d.tasks[0].recurrence.interval = 0; },
    d => { d.checkins.push({ ...d.checkins[0], id: 'second-id' }); },
    d => { d.checkins[0].before.recurrence.weekdays = ['x']; },
    d => { d.taskComments[0].attachment = { name: 'invalid' }; },
    d => { d.sessionChanges[0].after = null; },
    d => { d.sessionChanges[0].after.taskId = 'unknown'; },
    d => { d.sessions[0].end = d.sessions[0].start - 1; },
    d => { d.activeSessionId = d.sessions[0].id; },
    d => { d.sessions[0].end = null; },
    d => { d.categories[0].projectId = 'unknown'; },
    d => { d.dayPlans[day].blocks[11].taskIds[0] = 'unknown'; },
    d => { d.requests = {}; }
  ]) {
    const altered = structuredClone(backup);
    corrupt(altered.data);
    altered.checksum = createHash('sha256').update(JSON.stringify(altered)).digest('hex');
    await assert.rejects(readBackup(altered), String(corrupt));
  }
});
