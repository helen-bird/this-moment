import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState, normalizeState, applyAction, reconcileSchedule, shortfallSnapshot, quotaForDay, publicState } from '../src/core.js';

const at = date => Date.parse(`${date}+08:00`);
const noon = at('2026-10-27T12:00:00');
const evening = at('2026-10-27T20:00:00');
let request = 0;
function act(state, action, data, now = noon, id) {
  return applyAction(state, action, { ...data, requestId: `quota-test-${++request}` }, now, id);
}
function fixture(quotaSeconds = 3600) {
  const state = initialState();
  act(state, 'tasks', { title: '阅读', quotaSeconds }, noon, 'reading');
  return state;
}
const shortfall = state => state.reminders.find(r => r.id === 'shortfall-2026-10-27');

test('migration retains real records and starts legacy quota history on an evidenced day', () => {
  const state = { tasks: [{ id: 'old', title: '旧任务', quotaSeconds: 60, color: '#abc' }],
    sessions: [{ id: 's1', taskId: 'old', start: at('2026-10-25T10:00:00'), end: null }],
    activeSessionId: 's1', reminders: [], subscriptions: [{ endpoint: 'private', keys: { auth: 'private' } }],
    requests: { 'old-request': { signature: 'private-signature' } }, revision: 12 };
  const originalSession = structuredClone(state.sessions);
  const originalSubscriptions = structuredClone(state.subscriptions);
  assert.equal(normalizeState(state, noon), state);
  assert.deepEqual(state.settings, { quotaDeadline: '21:00', reminderTime: '20:00', weekStart: 1, dailyReviewTime: '22:00', weeklyReviewTime: '22:00' });
  assert.equal(state.tasks[0].source, 'manual');
  assert.equal(quotaForDay(state.tasks[0], '2026-10-24'), 0);
  assert.equal(quotaForDay(state.tasks[0], '2026-10-25'), 60);
  assert.equal(state.activeSessionId, 's1');
  assert.deepEqual(state.sessions, originalSession.map(session => ({ ...session, categoryId: null })));
  assert.deepEqual(state.subscriptions, originalSubscriptions);
  assert.equal(state.revision, 12);
  const before = structuredClone(state);
  normalizeState(state, noon + 86400000);
  assert.deepEqual(state, before, 'a second migration changes no task, quota or delivery history');
});

test('optional quotas do not schedule quota pushes or prevent ordinary timing', () => {
  const state = fixture(0);
  act(state, 'start', { taskId: 'reading', expectedRevision: state.revision }, noon, 'active');
  assert.equal(reconcileSchedule(state, noon), null);
  assert.equal(state.activeSessionId, 'active');
  act(state, 'stop', { expectedRevision: state.revision }, noon + 40000);
  assert.equal(state.sessions[0].end, noon + 40000);
  assert.equal(reconcileSchedule(state, noon + 40000), null);
});

test('daily shortfall wakes with no active timer and includes only unmet quotas at send time', () => {
  const state = fixture();
  act(state, 'tasks', { title: '运动', quotaSeconds: 1200 }, noon, 'exercise');
  act(state, 'tasks', { title: '随手记', quotaSeconds: 0 }, noon, 'optional');
  assert.equal(reconcileSchedule(state, noon), evening);
  state.sessions.push({ id: 'done', taskId: 'exercise', start: evening - 1200000, end: evening });
  state.sessions.push({ id: 'part', taskId: 'reading', start: evening - 600000, end: evening });
  assert.equal(reconcileSchedule(state, evening), evening + 20);
  assert.deepEqual(shortfall(state).shortfall.taskIds, ['reading']);
  assert.equal(shortfall(state).shortfall.remainingSeconds, 3000);
  assert.equal(shortfall(state).shortfall.deadlineAt, evening + 3600000);
  assert.equal(shortfall(state).shortfall.deadlineTime, '21:00');
  // The stop/session data received before claiming replaces the earlier snapshot.
  state.sessions.push({ id: 'new', taskId: 'reading', start: evening - 3000000, end: evening });
  assert.equal(reconcileSchedule(state, evening + 10), at('2026-10-28T20:00:00'));
  assert.equal(shortfall(state).status, 'skipped');
  assert.equal(shortfall(state).shortfall, undefined);
  assert.equal(state.activeSessionId, null);
});

test('a day with all quotas met sends no reminder and still schedules the next day', () => {
  const state = fixture(60);
  state.sessions.push({ id: 'done', taskId: 'reading', start: noon, end: noon + 60000 });
  assert.equal(reconcileSchedule(state, noon + 60000), evening);
  assert.equal(reconcileSchedule(state, evening), at('2026-10-28T20:00:00'));
  assert.equal(shortfall(state).status, 'skipped');
  assert.equal(shortfallSnapshot(state, evening), null);
  assert.throws(() => act(state, 'confirm', { reminderId: shortfall(state).id }, evening), /尚未发送/);
  const tomorrow = at('2026-10-28T20:00:00');
  assert.equal(reconcileSchedule(state, tomorrow), tomorrow + 20);
  assert.equal(state.reminders.find(r => r.day === '2026-10-28').shortfall.remainingSeconds, 60);
});

test('late daily wake never sends yesterday or after-deadline shortfalls', () => {
  const state = fixture();
  reconcileSchedule(state, noon);
  const deadline = at('2026-10-27T21:00:00');
  assert.equal(shortfallSnapshot(state, deadline), null);
  assert.equal(reconcileSchedule(state, deadline), at('2026-10-28T20:00:00'));
  assert.equal(shortfall(state).status, 'cancelled');
  assert.equal(reconcileSchedule(state, at('2026-10-28T00:00:00')), at('2026-10-28T20:00:00'));
  assert.equal(state.reminders.filter(r => r.status === 'scheduled' && r.dueAt <= deadline).length, 0);
  const late = fixture();
  reconcileSchedule(late, noon);
  reconcileSchedule(late, at('2026-10-29T20:00:00'));
  assert.equal(shortfall(late).status, 'cancelled');
  assert.deepEqual(late.reminders.filter(r => r.status === 'scheduled').map(r => r.day), ['2026-10-29']);
});

test('changing settings moves unclaimed reminders and never sends twice in a day', () => {
  const state = fixture();
  reconcileSchedule(state, noon);
  act(state, 'settings', { reminderTime: '19:00', quotaDeadline: '22:00', weekStart: 1 });
  const nineteen = at('2026-10-27T19:00:00');
  assert.equal(reconcileSchedule(state, noon), nineteen);
  reconcileSchedule(state, nineteen);
  assert.equal(shortfall(state).shortfall.deadlineTime, '22:00');
  shortfall(state).status = 'uncertain';
  act(state, 'settings', { reminderTime: '20:00', quotaDeadline: '21:00' }, nineteen + 1000);
  assert.equal(reconcileSchedule(state, evening), at('2026-10-28T20:00:00'));
  assert.equal(shortfall(state).status, 'uncertain');
  assert.equal(state.reminders.filter(r => r.kind === 'shortfall').length, 1);
  const before = structuredClone(state.settings);
  assert.throws(() => act(state, 'settings', { reminderTime: '22:00', quotaDeadline: '21:00' }), /早于/);
  assert.throws(() => act(state, 'settings', { weekStart: 8 }), /星期/);
  assert.deepEqual(state.settings, before);
});

test('quota edits retain history and archiving cancels pushes without stopping the active timer', () => {
  const state = fixture(60);
  const task = state.tasks[0];
  assert.equal(quotaForDay(task, '2026-10-26'), 0);
  act(state, 'start', { taskId: 'reading', expectedRevision: state.revision }, noon, 'active');
  reconcileSchedule(state, noon);
  act(state, 'tasks/update', { taskId: 'reading', quotaSeconds: 120 }, noon + 1000);
  assert.equal(task.quotaHistory.length, 1, 'same-day change replaces today, not the past');
  assert.equal(reconcileSchedule(state, noon + 1000), noon + 120000);
  act(state, 'tasks/update', { taskId: 'reading', archived: true }, noon + 2000);
  assert.equal(reconcileSchedule(state, noon + 2000), null);
  assert.equal(state.activeSessionId, 'active');
  assert.equal(quotaForDay(task, '2026-10-27'), 0);
  act(state, 'stop', { expectedRevision: state.revision }, noon + 3000);
  assert.throws(() => act(state, 'start', { taskId: 'reading', expectedRevision: state.revision }, noon + 4000), /归档/);
  const tomorrow = at('2026-10-28T12:00:00');
  act(state, 'tasks/update', { taskId: 'reading', archived: false, quotaSeconds: 180 }, tomorrow);
  assert.equal(quotaForDay(task, '2026-10-27'), 0);
  assert.equal(quotaForDay(task, '2026-10-28'), 180);
  assert.equal(reconcileSchedule(state, tomorrow), at('2026-10-28T20:00:00'));
});

test('removing a quota cancels a projected reminder; changing quota does not erase elapsed time', () => {
  const state = fixture(60);
  act(state, 'start', { taskId: 'reading', expectedRevision: state.revision }, noon, 'active');
  reconcileSchedule(state, noon);
  act(state, 'tasks/update', { taskId: 'reading', quotaSeconds: 0 }, noon + 30000);
  assert.equal(reconcileSchedule(state, noon + 30000), null);
  assert.equal(state.sessions[0].start, noon);
  assert.equal(state.activeSessionId, 'active');
  act(state, 'tasks/update', { taskId: 'reading', quotaSeconds: 60 }, noon + 40000);
  assert.equal(reconcileSchedule(state, noon + 40000), noon + 60000);
});

test('raising a stopped task quota cancels an obsolete earned reminder without deleting recorded time', () => {
  const state = fixture(60);
  act(state, 'start', { taskId: 'reading', expectedRevision: state.revision }, noon, 'active');
  reconcileSchedule(state, noon);
  act(state, 'stop', { expectedRevision: state.revision }, noon + 60000);
  assert.equal(reconcileSchedule(state, noon + 60000), noon + 60020);
  act(state, 'tasks/update', { taskId: 'reading', quotaSeconds: 120 }, noon + 61000);
  assert.equal(reconcileSchedule(state, noon + 61000), evening);
  assert.equal(state.reminders.find(r => r.kind === 'quota').status, 'cancelled');
  assert.equal(state.sessions[0].end, noon + 60000);
});

test('changing estimates or quotas preserves the task title, notes and date', () => {
  const state = fixture();
  const task = state.tasks[0];
  act(state, 'tasks/update', { taskId: task.id, notes: '读完第一章' });
  const before = structuredClone(task);
  act(state, 'tasks/update', { taskId: task.id, quotaSeconds: 0, estimateMinutes: 30 });
  assert.equal(task.quotaSeconds, 0);
  assert.equal(task.estimateMinutes, 30);
  for (const key of ['title', 'notes', 'plannedDate']) assert.equal(task[key], before[key]);
});

test('feedback is bounded, idempotent, and public state omits private jobs and credentials', () => {
  const state = fixture();
  state.credentials = { token: 'secret-token', signingKey: 'secret-key' };
  state.job = 'private-job';
  state.subscriptions.push({ endpoint: 'private-endpoint', keys: { auth: 'private-auth' } });
  state.insights.push({ id: 'insight-1', kind: 'day', date: '2026-10-27', createdAt: noon, output: { summary: '已记录一小时', observations: [], adjustments: [] }, job: 'private-job' });
  for (let i = 0; i < 101; i++) act(state, 'feedback', { insightId: 'insight-1', text: `反馈 ${i}` });
  assert.equal(state.feedback.length, 100);
  assert.equal(state.feedback[0].text, '反馈 1');
  const data = { requestId: 'feedback-replay', insightId: 'insight-1', text: '希望晚间安排轻任务' };
  applyAction(state, 'feedback', data, noon, 'feedback');
  assert.equal(applyAction(state, 'feedback', data, noon + 1000), false);
  assert.equal(state.feedback.filter(f => f.id === 'feedback').length, 1);
  const result = publicState(state, noon, 'safe-public-key');
  assert.equal(result.settings.quotaDeadline, '21:00');
  assert.equal(result.feedback.at(-1).text, data.text);
  assert.doesNotMatch(JSON.stringify(result), /secret-|private-|signature|signingKey/);
});
