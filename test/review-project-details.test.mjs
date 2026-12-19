import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeState } from '../src/core.js';
import { buildAnalytics } from '../src/insights.js';
import { applyTaskRecordAction, recordTaskChange, publicTaskRecords } from '../src/task-records.js';
import { claimScheduledReview, readReviewPackage } from '../src/reviews.js';

const date = '2026-11-12';
const at = (time, day = date) => Date.parse(`${day}T${time}+08:00`);
const now = at('22:00:00');
const project = id => ({ id, name: '阅读', quotaMinutes: 30, createdAt: at('00:00:00'), archived: false });
const budget = (id, projectId) => ({ id, projectId, name: '阅读', quotaSeconds: 1800,
  createdAt: at('00:00:00'), quotaHistory: [{ day: date, quotaSeconds: 1800 }] });
const fixture = extra => normalizeState({ projects: [project('a'), project('b')],
  categories: [budget('ca', 'a'), budget('cb', 'b')],
  tasks: [{ id: 'read', title: '读第三章', source: 'manual', projectId: 'b', categoryId: 'cb',
    createdAt: at('08:00:00'), plannedDate: date, quotaSeconds: 0 }],
  projectBudgetMigration: { at: at('00:00:00'), priorProjects: {} }, ...extra }, now);
const details = state => buildAnalytics(state, { date, includeRhythm: false }, now).projectDetails;
const find = (rows, key) => rows.find(row => row.key === key);

test('project groups keep same-name identities and segment/checkin/progress membership after a task moves', () => {
  const state = fixture({ sessions: [
    { id: 'a', taskId: 'read', categoryId: 'ca', start: at('09:00:00'), end: at('09:10:00') },
    { id: 'b', taskId: 'read', categoryId: 'cb', start: at('10:00:00'), end: at('10:20:00') },
    { id: 'none', taskId: 'read', categoryId: null, start: at('11:00:00'), end: at('11:05:00') },
  ], checkins: [{ id: 'done', taskId: 'read', day: date, completedAt: at('09:30:00'),
    title: '原任务标题', projectId: 'a', projectName: '阅读' }],
  taskComments: [
    { id: 'new', taskId: 'read', text: '记下了第三章的观点', createdAt: at('09:20:00'), source: 'local', projectSnapshot: { id: 'a', name: '阅读' } },
    { id: 'legacy', taskId: 'read', text: '旧版没有项目快照', createdAt: at('08:20:00'), source: 'local' },
  ] });
  const before = structuredClone(state);
  const result = buildAnalytics(state, { date, includeRhythm: false }, now);
  assert.equal(find(result.projectDetails, 'project:a').seconds, 600);
  assert.equal(find(result.projectDetails, 'project:b').seconds, 1200);
  assert.equal(find(result.projectDetails, 'unassigned').seconds, 300);
  assert.equal(result.projectDetails.reduce((sum, row) => sum + row.seconds, 0), result.totalSeconds);
  assert.deepEqual(find(result.projectDetails, 'project:a').completedTasks, [{ id: 'read', title: '原任务标题', checkinCount: 1 }]);
  assert.deepEqual(find(result.projectDetails, 'project:b').completedTasks, []);
  assert.equal(find(result.projectDetails, 'project:a').progressRecords[0].text, '记下了第三章的观点');
  assert.equal(find(result.projectDetails, 'unassigned').progressRecords[0].text, '旧版没有项目快照');
  assert.equal(find(result.projectDetails, 'project:a').budgets[0].actualSeconds, 600);
  assert.equal(find(result.projectDetails, 'project:a').budgets[0].goalSeconds, 1800);
  assert.deepEqual(state, before, 'rendering a report cannot migrate or reassign the journal');
});

test('migration splits identity at its boundary and carries over budget without counting the same time twice', () => {
  const state = fixture({ projectBudgetMigration: { at: at('12:00:00'), priorProjects: { read: '原项目' } },
    sessions: [{ id: 'across', taskId: 'read', categoryId: 'ca', start: at('11:55:00'), end: at('12:05:00') }],
  });
  const rows = details(state);
  assert.equal(find(rows, 'category:ca').seconds, 300);
  assert.equal(find(rows, 'project:a').seconds, 300);
  assert.equal(find(rows, 'project:a').budgets[0].actualSeconds, 600);
  assert.equal(rows.reduce((sum, row) => sum + row.seconds, 0), 600);
  assert.deepEqual(find(rows, 'category:ca').budgets, []);
});

test('a newly created project keeps its backfilled time in one group across first-app initialization', () => {
  const state = fixture({ projectBudgetMigration: { at: at('21:30:00'), priorProjects: {} },
    projects: [{ ...project('a'), createdAt: at('21:45:00') }],
    categories: [{ ...budget('ca', 'a'), createdAt: at('21:45:00') }],
    sessions: [
      { id: 'backfill', taskId: 'read', categoryId: 'ca', start: at('21:00:00'), end: at('21:20:00'), entryType: 'manual', createdAt: at('21:55:00') },
      { id: 'timer', taskId: 'read', categoryId: 'ca', start: at('21:59:00'), end: at('21:59:02') },
    ],
  });
  assert.deepEqual(details(state).map(row => row.key), ['project:a']);
  assert.equal(find(details(state), 'project:a').seconds, 1202);
  assert.equal(find(details(state), 'project:a').budgets[0].actualSeconds, 1202);
  // Project identity alone is sufficient even if an older version omitted the
  // manual-entry flag; it was not a category present at the migration.
  delete state.sessions[0].entryType;
  delete state.sessions[0].createdAt;
  assert.deepEqual(details(state).map(row => row.key), ['project:a']);
});

test('manual backfill into a migrated project preserves explicit membership while original time stays historical', () => {
  const state = fixture({ projectBudgetMigration: { at: at('12:00:00'), priorProjects: { read: '原项目' } },
    categories: [budget('ca', 'a')], projects: [project('a')],
    sessions: [
      { id: 'original', taskId: 'read', categoryId: 'ca', start: at('09:00:00'), end: at('09:10:00') },
      { id: 'manual', taskId: 'read', categoryId: 'ca', start: at('11:50:00'), end: at('12:10:00'), entryType: 'manual', createdAt: at('20:00:00') },
    ],
  });
  const rows = details(state);
  assert.equal(find(rows, 'category:ca').seconds, 600);
  assert.equal(find(rows, 'project:a').seconds, 1200);
  assert.equal(find(rows, 'project:a').budgets[0].actualSeconds, 1800);
  assert.equal(rows.reduce((sum, row) => sum + row.seconds, 0), 1800);
});

test('independent legacy task targets remain explicit and do not add task totals to recorded project time', () => {
  const state = fixture({ projectBudgetMigration: null,
    categories: [], projects: [],
    tasks: [{ id: 'task', title: '练习', source: 'manual', quotaSeconds: 900, createdAt: at('08:00:00'),
      quotaHistory: [{ day: date, quotaSeconds: 900 }] }],
    sessions: [{ id: 'time', taskId: 'task', categoryId: null, start: at('09:00:00'), end: at('09:10:00') }],
  });
  const rows = details(state);
  assert.equal(find(rows, 'unassigned').seconds, 600);
  assert.equal(find(rows, 'task-budget:task').seconds, 0);
  assert.deepEqual(find(rows, 'task-budget:task').budgets, [{ kind: 'task', id: 'task', title: '练习', actualSeconds: 600, goalSeconds: 900, metDays: 0, days: 1 }]);
});

test('legacy completions remain unassigned, undo and cutoff rules match aggregate counts', () => {
  const state = fixture({ checkins: [
    { id: 'old', taskId: 'old', day: date, completedAt: at('09:00:00'), title: '旧完成', projectName: '阅读' },
    { id: 'duplicate', taskId: 'old', day: date, completedAt: at('09:01:00'), projectId: 'b' },
    { id: 'undone', taskId: 'read', day: date, completedAt: at('10:00:00'), undoneAt: at('11:00:00'), projectId: 'a' },
    { id: 'future', taskId: 'future', day: date, completedAt: at('23:00:00'), projectId: 'a' },
  ] });
  const result = buildAnalytics(state, { date, includeRhythm: false }, now);
  const count = result.projectDetails.flatMap(row => row.completedTasks).reduce((sum, task) => sum + task.checkinCount, 0);
  assert.equal(count, result.checkinCount);
  assert.equal(count, 1);
  assert.deepEqual(find(result.projectDetails, 'unassigned').completedTasks, [{ id: 'old', title: '旧完成', checkinCount: 1 }]);
});

test('new notes and comment versions capture project membership; retries, moves and exports preserve evidence', () => {
  const state = fixture();
  const task = state.tasks[0];
  const write = (suffix, data, time) => applyTaskRecordAction(state, `tasks/comments/${suffix}`, data, time, 'comment');
  task.projectId = 'a'; task.projectName = '原阅读';
  write('add', { taskId: task.id, text: '第一版' }, at('09:00:00'));
  recordTaskChange(state, { id: 'note', taskId: task.id, kind: 'notes', at: at('09:10:00'), before: '', after: '第一条备注' });
  task.projectId = 'b'; task.projectName = '新阅读';
  assert.equal(find(details(state), 'project:a').progressRecords.length, 2);
  write('update', { commentId: 'comment', text: '第一版' }, at('10:00:00'));
  assert.equal(state.taskComments[0].projectSnapshot.id, 'a', 'a no-op must not change membership');
  write('update', { commentId: 'comment', text: '第二版' }, at('10:01:00'));
  assert.equal(state.taskComments[0].projectSnapshot.id, 'b');
  assert.equal(state.taskChanges[0].projectSnapshot.id, 'a');
  const exported = publicTaskRecords(state);
  assert.deepEqual(exported.taskComments[0].projectSnapshot, { id: 'b', name: '新阅读' });
  exported.taskChanges[0].projectSnapshot.id = 'changed';
  assert.equal(state.taskChanges[0].projectSnapshot.id, 'a');
});

test('project details obey the same bounded progress list and fixed packages never acquire live data', async () => {
  const state = fixture({ taskComments: Array.from({ length: 105 }, (_, index) => ({ id: `row-${index}`,
    taskId: 'read', text: `进展 ${index}`, createdAt: at('12:00:00') + index, source: 'local',
    projectSnapshot: { id: 'a', name: '阅读' }, secret: 'PRIVATE_SENTINEL' })) });
  const result = buildAnalytics(state, { date, includeRhythm: false }, now);
  assert.equal(result.projectDetails.flatMap(row => row.progressRecords).length, 100);
  assert.equal(result.omittedProgressRecordCount, 5);
  assert.ok(!JSON.stringify(result.projectDetails).includes('PRIVATE_SENTINEL'));
  const map = new Map(), db = { get: async key => map.get(key), put: async (key, value) => map.set(key, value) };
  await claimScheduledReview(state, at('22:01:00'), db, false);
  const job = state.reviews[0], saved = JSON.stringify(job.analytics.projectDetails);
  state.tasks[0].projectId = 'b';
  state.taskComments[0].projectSnapshot.id = 'b';
  const params = new URLSearchParams({ kind: 'day', date });
  assert.equal(JSON.stringify((await readReviewPackage(state, params, at('22:02:00'), db)).analytics.projectDetails), saved);
  delete job.analytics.projectDetails;
  assert.equal(Object.hasOwn((await readReviewPackage(state, params, at('22:03:00'), db)).analytics, 'projectDetails'), false);
});
