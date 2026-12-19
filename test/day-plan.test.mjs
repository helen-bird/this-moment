import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, initialState, publicState } from '../src/core.js';

const now = Date.parse('2026-11-30T15:00:00+08:00');
const day = '2026-11-30';
const tomorrow = '2026-12-01';

test('a daily plan saves repeat assignments, notes and order without changing any tasks', () => {
  const state = initialState();
  const add = (id, plannedDate, title = id) => applyAction(state, 'tasks', {
    requestId: `new-${id}`, title, scheduleMode: 'date', plannedDate,
  }, now, id);
  add('task-a', day);
  add('task-b', day);
  add('task-c', tomorrow);
  const before = structuredClone(publicState(state, now).tasks);
  const request = {
    requestId: 'plan-initial', day, expectedPlanVersion: 0,
    blocks: { '11': { taskIds: ['task-a', 'task-b'], note: '备好资料' },
      '15': { taskIds: ['task-a'], note: '' } },
  };
  assert.equal(applyAction(state, 'day-plan', request, now), true);
  assert.deepEqual(publicState(state, now).todayPlan, { version: 1, blocks: request.blocks });
  assert.deepEqual(state.tasks, before);
  assert.equal(applyAction(state, 'day-plan', request, now), false);
  assert.throws(() => applyAction(state, 'day-plan', { ...request, requestId: 'plan-conflict' }, now), /其他页面/);
  assert.throws(() => applyAction(state, 'day-plan', { ...request, requestId: 'plan-wrong-day' }, now + 86400000), /日期已切换/);
  assert.throws(() => applyAction(state, 'day-plan', { ...request, expectedPlanVersion: 1, requestId: 'plan-future-task',
    blocks: { '15': { taskIds: ['task-c'], note: '' } } }, now), /不在今天/);
  assert.equal(publicState(state, now + 86400000).todayPlan, null);
  assert.equal(state.dayPlans[day].version, 1);
});

test('custom hours carry forward, including midnight and late evening, without copying tasks or notes', () => {
  const state = initialState();
  const initial = Array(24).fill('free');
  assert.deepEqual(publicState(state, now).planHours, initial);
  const hours = [...initial];
  hours[0] = 'rest'; hours[1] = 'rest'; hours[9] = 'short'; hours[23] = 'long';
  applyAction(state, 'tasks', { requestId: 'task-study', title: 'Study', scheduleMode: 'date', plannedDate: day }, now, 'task');
  const blocks = { 0: { taskIds: ['task'], note: 'One page' }, 23: { taskIds: ['task'], note: '' } };
  const plan = { requestId: 'plan-today', day, expectedPlanVersion: 0, planHours: hours, blocks };
  applyAction(state, 'day-plan', plan, now);
  assert.deepEqual(publicState(state, now).todayPlan.blocks, blocks);
  assert.deepEqual(publicState(state, now + 86400000).planHours, hours);
  assert.equal(publicState(state, now + 86400000).todayPlan, null);
  assert.throws(() => applyAction(state, 'day-plan', { ...plan, requestId: 'stale-plan', planHours: initial }, now), /其他页面/);
  assert.deepEqual(publicState(state, now).planHours, hours);
  applyAction(state, 'day-plan', { ...plan, requestId: 'reset-hours', planHours: initial, expectedPlanVersion: 1 }, now);
  assert.deepEqual(publicState(state, now).planHours, initial);
  assert.deepEqual(publicState(state, now).todayPlan.blocks, blocks);
});

test('invalid hours or blocks cannot partially change the saved schedule', () => {
  const state = initialState();
  const hours = Array(24).fill('long');
  const save = (planHours, blocks = {}) => applyAction(state, 'day-plan', {
    requestId: 'invalid-plan', day, expectedPlanVersion: 0, blocks, planHours,
  }, now);
  for (const invalid of [null, 'free', hours.slice(1), [...hours, 'free'], [...hours.slice(1), 'extra']])
    assert.throws(() => save(invalid), /时段设置无效/);
  const empty = { taskIds: [], note: 'test' };
  for (const slot of ['24', '-1', '00', '0.5', 'constructor', 'overnight'])
    assert.throws(() => save(hours, { [slot]: empty }), /时段安排无效/);
  assert.throws(() => save(hours, { 6: { ...empty, taskIds: ['missing'] } }), /不在今天/);
  assert.equal(publicState(state, now).todayPlan, null);
  assert.deepEqual(publicState(state, now).planHours, Array(24).fill('free'));
});

test('editing hours preserves an existing overnight note without creating a new recurring slot', () => {
  const state = initialState();
  const blocks = { overnight: { taskIds: [], note: 'Pack for tomorrow' } };
  state.dayPlans = { [day]: { version: 1, blocks } };
  applyAction(state, 'day-plan', { requestId: 'save-overnight', day, expectedPlanVersion: 1,
    planHours: Array(24).fill('free'), blocks }, now);
  assert.equal(publicState(state, now).todayPlan.blocks.overnight.note, 'Pack for tomorrow');
  assert.throws(() => applyAction(state, 'day-plan', { requestId: 'new-overnight', day: tomorrow,
    expectedPlanVersion: 0, blocks }, now + 86400000), /时段安排无效/);
});
