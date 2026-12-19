import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState, applyAction, spentMs, reconcileSchedule, dayBounds } from '../src/core.js';

const at = Date.parse('2026-10-25T12:00:00+08:00');
function fixture() {
  const state = initialState();
  applyAction(state, 'tasks', { title: '阅读', quotaSeconds: 60, requestId: 'task-0001' }, at, 'reading');
  return state;
}
function run(state, taskId, now, requestId, id) {
  applyAction(state, 'start', { taskId, expectedRevision: state.revision, requestId }, now, id);
}
function stop(state, now, requestId) {
  applyAction(state, 'stop', { expectedRevision: state.revision, requestId }, now);
}

test('multiple sessions accumulate; paused time is excluded and alarm reschedules', () => {
  const state = fixture();
  run(state, 'reading', at, 'start-0001', 's1');
  assert.equal(reconcileSchedule(state, at), at + 60000);
  stop(state, at + 20000, 'stop-0001');
  assert.equal(reconcileSchedule(state, at + 20000), Date.parse('2026-10-25T20:00:00+08:00'));
  run(state, 'reading', at + 120000, 'start-0002', 's2');
  assert.equal(spentMs(state, 'reading', at + 130000), 30000);
  assert.equal(reconcileSchedule(state, at + 130000), at + 160000);
});

test('duplicate start or stop is idempotent even when original revision is stale', () => {
  const state = fixture();
  const data = { taskId: 'reading', expectedRevision: 1, requestId: 'start-0001' };
  applyAction(state, 'start', data, at, 's1');
  assert.equal(applyAction(state, 'start', data, at + 10), false);
  assert.equal(state.sessions.length, 1);
  const ending = { expectedRevision: 2, requestId: 'stop-0001' };
  applyAction(state, 'stop', ending, at + 60000);
  assert.equal(applyAction(state, 'stop', ending, at + 90000), false);
  assert.equal(state.sessions[0].end, at + 60000);
});

test('stale page cannot stop a newly started session', () => {
  const state = fixture();
  run(state, 'reading', at, 'start-0001', 's1');
  stop(state, at + 1000, 'stop-0001');
  run(state, 'reading', at + 2000, 'start-0002', 's2');
  assert.throws(() => applyAction(state, 'stop', { expectedRevision: 2, requestId: 'stop-late' }, at + 3000), /页面状态/);
  assert.equal(state.activeSessionId, 's2');
});

test('natural-day accounting splits midnight and next alarm wakes the new day', () => {
  const state = fixture();
  const midnight = Date.parse('2026-10-26T00:00:00+08:00');
  run(state, 'reading', midnight - 30000, 'start-0001', 's1');
  assert.equal(reconcileSchedule(state, midnight - 30000), midnight);
  assert.equal(spentMs(state, 'reading', midnight + 10000), 10000);
  assert.equal(reconcileSchedule(state, midnight + 10000), midnight + 60000);
  assert.equal(dayBounds(midnight).day, '2026-10-26');
  assert.equal(state.reminders[0].status, 'cancelled');
});

test('delayed midnight alarm cannot fulfill yesterday quota with today time', () => {
  const state = fixture();
  const midnight = Date.parse('2026-10-26T00:00:00+08:00');
  run(state, 'reading', midnight - 30000, 'start-0001', 's1');
  reconcileSchedule(state, midnight - 30000);
  assert.equal(reconcileSchedule(state, midnight + 40000), midnight + 60000);
  assert.equal(state.reminders[0].status, 'cancelled');
  assert.equal(state.reminders.filter(r => r.status === 'scheduled' && r.dueAt <= midnight + 40000).length, 0);
});

test('accepted quota does not repeat or stop the timer', () => {
  const state = fixture();
  run(state, 'reading', at, 'start-0001', 's1');
  reconcileSchedule(state, at);
  state.reminders[0].status = 'accepted';
  assert.equal(reconcileSchedule(state, at + 70000), Date.parse('2026-10-25T20:00:00+08:00'));
  assert.equal(state.activeSessionId, 's1');
  assert.equal(spentMs(state, 'reading', at + 70000), 70000);
});

test('late alarm preserves original due time; stopping after target does not erase reminder', () => {
  const state = fixture();
  run(state, 'reading', at, 'start-0001', 's1');
  reconcileSchedule(state, at);
  reconcileSchedule(state, at + 65000);
  assert.equal(state.reminders[0].dueAt, at + 60000);
  stop(state, at + 65000, 'stop-0001');
  assert.equal(reconcileSchedule(state, at + 65000), at + 65020);
  assert.equal(state.reminders[0].status, 'scheduled');
});

test('only one active session and no reuse of request IDs with altered data', () => {
  const state = fixture();
  run(state, 'reading', at, 'start-0001', 's1');
  assert.throws(() => run(state, 'reading', at, 'start-0002', 's2'), /已有任务/);
  assert.throws(() => applyAction(state, 'tasks', { title: '改名', quotaSeconds: 60, requestId: 'task-0001' }, at), /内容不一致/);
});

test('test reminder needs subscription and explicit receipt confirmation', () => {
  const state = fixture();
  assert.throws(() => applyAction(state, 'test', { delaySeconds: 30, requestId: 'test-0001' }, at), /允许通知/);
  state.subscriptions.push({ endpoint: 'https://web.push.apple.com/test' });
  applyAction(state, 'test', { delaySeconds: 30, requestId: 'test-0001' }, at, 'notification');
  assert.equal(reconcileSchedule(state, at), at + 30000);
  assert.throws(() => applyAction(state, 'confirm', { reminderId: 'notification', requestId: 'confirm-01' }, at), /尚未发送/);
  state.reminders[0].status = 'accepted';
  applyAction(state, 'confirm', { reminderId: 'notification', requestId: 'confirm-01' }, at + 32000);
  assert.equal(state.reminders[0].confirmedAt, at + 32000);
});

test('capacity limit still permits ending an active timer and idempotent retry', () => {
  const state = fixture();
  run(state, 'reading', at, 'start-0001', 's1');
  for (let i = 0; i < 10000; i++) state.requests[`filled-${i}`] = { signature: 'used', at };
  const data = { expectedRevision: state.revision, requestId: 'stop-limit' };
  applyAction(state, 'stop', data, at + 120000);
  assert.equal(state.activeSessionId, null);
  assert.equal(state.sessions[0].end, at + 120000);
  assert.equal(applyAction(state, 'stop', data, at + 180000), false);
  assert.throws(() => run(state, 'reading', at + 200000, 'start-limit', 's2'), /记录已满/);
});
