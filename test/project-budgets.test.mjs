import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, categorySpentMs, initialState, normalizeState } from '../src/core.js';
import { buildAnalytics } from '../src/insights.js';
import { migrateProjectBudgets } from '../src/project-budgets.js';

const now = Date.parse('2026-11-12T12:00:00+08:00');
const yesterday = now - 86400000;
const day = '2026-11-12';
const at = '2026-11-11';

test('project migration keeps history and current shared progress, and captures project changes at the time of recording', () => {
  const state = initialState();
  const act = (action, data, id, time = now) => applyAction(state, action,
    { ...data, expectedRevision: state.revision, requestId: `request-${id}` }, time, id);
  act('projects', { name: '工作' }, 'work', yesterday);
  act('projects', { name: '个人' }, 'personal', yesterday);
  act('categories', { name: '阅读', quotaSeconds: 1800 }, 'reading', yesterday);
  act('tasks', { title: '工作阅读', projectId: 'work', categoryId: 'reading' }, 'task-work', yesterday);
  act('tasks', { title: '个人阅读', projectId: 'personal', categoryId: 'reading' }, 'task-personal', yesterday);
  act('tasks', { title: '运动', quotaSeconds: 900 }, 'task-exercise', yesterday);
  state.sessions.push(
    { id: 'yesterday-work', taskId: 'task-work', categoryId: 'reading', start: yesterday, end: yesterday + 600000 },
    { id: 'today-personal', taskId: 'task-personal', categoryId: 'reading', start: now - 1800000, end: now - 1200000 },
    { id: 'today-exercise', taskId: 'task-exercise', categoryId: null, start: now - 1100000, end: now - 500000 },
    { id: 'active', taskId: 'task-work', categoryId: 'reading', start: now - 300000, end: null },
  );
  state.activeSessionId = 'active';
  state.checkins.push({ id: 'prior-checkin', taskId: 'task-work', day: at, completedAt: yesterday, projectName: '工作' });
  state.reviews.push({ key: 'review-day-2026-11-11', status: 'ready', analytics: { totalSeconds: 600 }, report: { id: 'saved' } });
  act('tasks', { title: '晨读', projectId: 'personal', notes: '阅读第一章', plannedDate: day,
    scheduleMode: 'recurring', recurrence: { frequency: 'day', anchorDate: day } }, 'daily-reading');
  normalizeState(state, now);
  const old = structuredClone(state);
  assert.ok(migrateProjectBudgets(state, now));
  assert.equal(migrateProjectBudgets(state, now + 1), false);
  for (const key of ['sessions', 'checkins', 'reviews', 'settings']) assert.deepEqual(state[key], old[key]);
  const daily = state.tasks.find(task => task.id === 'daily-reading');
  assert.equal(daily.projectId, 'personal');
  assert.equal(daily.recurrence?.frequency, 'day');
  assert.equal(daily.plannedDate, day);
  assert.equal(daily.notes, '阅读第一章');
  const reading = state.projects.find(project => project.name === '阅读');
  assert.equal(reading.quotaMinutes, 30);
  assert.deepEqual(state.tasks.filter(task => task.projectId === reading.id).map(task => task.id), ['task-work', 'task-personal']);
  assert.equal(categorySpentMs(state, 'reading', now), 900000);
  const exercise = state.categories.find(category => category.name === '运动');
  assert.equal(categorySpentMs(state, exercise.id, now), 600000);
  const before = buildAnalytics(old, { date: at }, now);
  const after = buildAnalytics(state, { date: at }, now);
  for (const key of ['totalSeconds', 'projects', 'checkinCount', 'quotaDays']) assert.deepEqual(after[key], before[key]);
  const today = buildAnalytics(state, { date: day }, now);
  assert.equal(today.quotaDays[0].categories.find(row => row.id === exercise.id).seconds, 600);
  assert.equal(today.quotaDays[0].tasks.length, 0);

  act('projects/update', { projectId: 'work', quotaMinutes: 20 }, 'budget-work');
  act('tasks/update', { taskId: 'task-work', projectId: 'work' }, 'move-active', now + 60000);
  assert.equal(state.sessions.find(session => session.id === 'active').end, now + 60000);
  const running = state.sessions.find(session => session.id === state.activeSessionId);
  assert.equal(running.start, now + 60000);
  assert.equal(state.categories.find(category => category.id === running.categoryId).projectId, 'work');
  assert.throws(() => act('tasks/update', { taskId: 'task-work', quotaSeconds: 900 }, 'legacy-editor'), { status: 409 });
});
