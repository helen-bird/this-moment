import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeState, syncProjectBudget } from '../src/core.js';
import { buildAnalytics, prepareInsight } from '../src/insights.js';
import { addCalendarDays } from '../src/calendar.js';

const at = (date, clock = '22:00') => Date.parse(`${date}T${clock}:00Z`);
const today = '2026-11-16', now = at(today);
const created = at('2026-10-01', '00:00');
const project = (id, extra = {}) => ({ id, name: id, target: 1800, minutes: 10, ...extra });

function dataFor(day, specs = [project('reading')], { timezone = 'UTC', comments = [], checkins = [] } = {}) {
  const state = normalizeState({ settings: { timezone, language: 'en', weekStart: 1 },
    projects: specs.map(row => ({ id: row.id, name: row.name, createdAt: row.createdAt ?? created, quotaMinutes: row.target / 60 })),
    categories: specs.map(row => ({ id: `budget-${row.id}`, projectId: row.id, name: row.name,
      createdAt: row.createdAt ?? created, quotaSeconds: row.target,
      quotaHistory: [{ day: row.createdAt ? new Date(row.createdAt).toISOString().slice(0, 10) : '2026-10-01', quotaSeconds: row.target }] })),
    tasks: specs.map(row => ({ id: `task-${row.id}`, source: 'manual', title: `Work on ${row.name}`, projectId: row.id,
      projectName: row.name, categoryId: `budget-${row.id}`, createdAt: row.createdAt ?? created,
      scheduleMode: 'daily', quotaSeconds: 0, quotaHistory: [{ day: '2026-10-01', quotaSeconds: 0 }] })),
    sessions: specs.filter(row => row.minutes > 0).map((row, index) => ({ id: `${day}-${row.id}`, taskId: `task-${row.id}`,
      categoryId: `budget-${row.id}`, start: at(day, '09:00') + index * 3600000,
      end: at(day, '09:00') + index * 3600000 + row.minutes * 60000 })),
    taskComments: comments, checkins,
    projectBudgetMigration: { at: created, priorProjects: {} },
  }, at(day));
  return state;
}

function frozen(day, specs = [project('reading')], options = {}) {
  const asOf = options.asOf ?? at(day);
  return { kind: 'day', date: day, status: 'statistics', asOf, capturedAt: options.capturedAt ?? asOf,
    analytics: buildAnalytics(dataFor(day, specs, options), { kind: 'day', date: day }, asOf) };
}
function prepared(reviews, specs = [project('reading')], extra = {}, kind = 'day') {
  const state = Object.assign(dataFor(today, specs), extra, { reviews });
  return { state, result: prepareInsight(state, { kind, date: today }, now) };
}

test('history uses frozen daily cutoffs, excludes the selected period and unknown or future snapshots, without filling missing days', () => {
  const old = frozen('2026-10-19'), first = frozen('2026-10-20'), recent = frozen('2026-11-15');
  const current = frozen(today), tomorrow = frozen('2026-11-17');
  const late = frozen('2026-11-14', undefined, { capturedAt: at('2026-11-17') });
  const differentZone = frozen('2026-11-13'); differentZone.analytics.timezone = 'Asia/Shanghai';
  const duplicate = structuredClone(recent);
  const { state, result } = prepared([old, first, recent, duplicate, current, tomorrow, late, differentZone]);
  const before = structuredClone(state);
  const history = result.input.projectHistory;
  assert.equal(history.coverage.coverageDays, 2);
  assert.equal(history.coverage.calendarDaysBeforeSelectedPeriod, 27);
  assert.equal(history.coverage.excludedTimezoneSnapshots, 1);
  assert.deepEqual(history.dailyCutoffs.map(row => row.date), ['2026-10-20', '2026-11-15']);
  assert.equal(history.coverage.coveredThrough, at('2026-11-15'));
  assert.equal(history.historyEndExclusive, at(today, '00:00'));
  assert.equal(history.excludesSelectedPeriod, true);
  assert.equal(history.projects[0].recordedSeconds, 1200);
  assert.equal(result.input.statistics.totalSeconds, 600);
  assert.equal(history.blocks.reduce((sum, block) => sum + block.coverageDays, 0), 2);
  assert.ok(history.blocks.every(block => block.coveredThrough === null || block.coveredThrough <= at('2026-11-15')));
  prepareInsight(state, { kind: 'day', date: today }, now);
  assert.deepEqual(state, before);
});

test('current budgets and task moves cannot rewrite historical project attribution, budget size or same-name identities', () => {
  const snapshot = frozen('2026-11-15', [project('a', { name: 'Same name', target: 1800 }), project('b', { name: 'Same name', target: 900, minutes: 5 })]);
  const { result } = prepared([snapshot], [project('a', { name: 'Renamed', target: 60 }), project('b', { name: 'Same name', target: 3600 })]);
  const rows = result.input.projectHistory.projects;
  assert.equal(rows.length, 2);
  const a = rows.find(row => row.key === 'project:a'), b = rows.find(row => row.key === 'project:b');
  assert.equal(a.name, 'Same name'); assert.equal(a.recordedSeconds, 600); assert.equal(a.targetSeconds, 1800);
  assert.equal(b.recordedSeconds, 300); assert.equal(b.targetSeconds, 900);
  assert.deepEqual(a.currentCommitment, { status: 'active_budget', currentTargetSeconds: 60 });
  assert.deepEqual(b.currentCommitment, { status: 'active_budget', currentTargetSeconds: 3600 });
  assert.equal(result.input.statistics.projectTargets.find(row => row.key === 'project:a').budgets[0].targetSeconds, 60);
  assert.equal(result.input.statistics.quotaSummary.targetSeconds, 3660);
});

test('archiving a project retires its current commitment without erasing frozen targets or effort', () => {
  const snapshot = frozen('2026-11-15'), saved = structuredClone(snapshot);
  const state = dataFor(today, [project('reading', { minutes: 0 })]);
  state.projects[0].archived = true;
  syncProjectBudget(state, state.projects[0], now);
  state.reviews = [snapshot];
  const input = prepareInsight(state, { kind: 'day', date: today }, now).input;
  const row = input.projectHistory.projects[0];
  assert.deepEqual(row.currentCommitment, { status: 'archived', currentTargetSeconds: 0 });
  assert.equal(row.latestObservedTargetSeconds, 1800);
  assert.equal(row.recordedSeconds, 600);
  assert.equal(input.statistics.projectTargets.length, 0);
  assert.deepEqual(snapshot, saved);
});

test('removing a budget is distinguishable from an active goal, without turning a saved target into a current debt', () => {
  const snapshot = frozen('2026-11-15'), saved = structuredClone(snapshot);
  const state = dataFor(today, [project('reading', { minutes: 0 })]);
  state.projects[0].quotaMinutes = 0;
  syncProjectBudget(state, state.projects[0], now);
  state.reviews = [snapshot];
  const input = prepareInsight(state, { kind: 'day', date: today }, now).input;
  const row = input.projectHistory.projects[0];
  assert.deepEqual(row.currentCommitment, { status: 'active_no_budget', currentTargetSeconds: 0 });
  assert.equal(row.targetSeconds, 1800);
  assert.equal(row.budgetObservedDays, 1);
  assert.equal(input.statistics.projectTargets.length, 0);
  assert.deepEqual(snapshot, saved);
});

test('legacy categories and absent project IDs stay historical even when a current project has the same name', () => {
  const category = frozen('2026-11-14');
  category.analytics.projectDetails[0].key = 'category:budget-reading';
  const absent = frozen('2026-11-15');
  absent.analytics.projectDetails[0].key = 'project:old-reading';
  const rows = prepared([category, absent]).result.input.projectHistory.projects;
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.deepEqual(row.currentCommitment, { status: 'historical_only', currentTargetSeconds: null });
    assert.equal(row.targetSeconds, 1800);
  }
});

test('new or changed targets count only their saved observations, not prior days, and unknown change times are not invented', () => {
  const snapshots = [
    frozen('2026-11-12', [project('reading', { target: 0 })]),
    frozen('2026-11-14', [project('reading', { target: 1800, createdAt: at('2026-11-14', '21:00'), minutes: 0 })]),
    frozen('2026-11-15', [project('reading', { target: 900 })]),
  ];
  const row = prepared(snapshots).result.input.projectHistory.projects[0];
  assert.equal(row.budgetObservedDays, 2); assert.equal(row.targetSeconds, 2700);
  assert.equal(row.targetChangesObserved, 1);
  assert.equal(row.latestObservedTargetSeconds, 900); assert.equal(row.latestObservedTargetAt, at('2026-11-15'));
  assert.equal(row.zeroRecordedBudgetDays, 1);
  assert.equal(row.firstObservedAt, at('2026-11-12'));
  assert.equal(Object.hasOwn(row, 'createdAt'), false);
  assert.equal(Object.hasOwn(row, 'budgetChangedAt'), false);
});

test('zero timed effort can still carry explicit completion and progress evidence without historical prose entering the model input', () => {
  const day = '2026-11-15';
  const snapshot = frozen(day, [project('reading', { minutes: 0 })], {
    comments: [{ id: 'comment', taskId: 'task-reading', text: 'HISTORY_TEXT_SENTINEL', createdAt: at(day, '15:00'),
      projectSnapshot: { id: 'reading', name: 'reading' } }],
    checkins: [{ id: 'done', taskId: 'task-reading', day, completedAt: at(day, '16:00'),
      projectId: 'reading', projectName: 'reading', title: 'Reading completed' }],
  });
  const input = prepared([snapshot]).result.input, row = input.projectHistory.projects[0];
  assert.equal(row.recordedSeconds, 0); assert.equal(row.recordedDays, 0);
  assert.equal(row.completedCheckins, 1); assert.equal(row.progressRecordCount, 1);
  assert.equal(row.blocks[0].completedCheckins, 1);
  assert.doesNotMatch(JSON.stringify(input), /HISTORY_TEXT_SENTINEL/);
});

test('the historical window has at most 28 days, four interval summaries and twelve projects with explicit omissions', () => {
  const specs = Array.from({ length: 16 }, (_, index) => project(`p${index}`, { target: (index + 1) * 60, minutes: 0 }));
  const snapshots = Array.from({ length: 40 }, (_, index) => frozen(addCalendarDays(today, -40 + index), specs));
  const history = prepared(snapshots, specs).result.input.projectHistory;
  assert.equal(history.coverage.coverageDays, 27);
  assert.equal(history.blocks.length, 4);
  assert.equal(history.projects.length, 12);
  assert.equal(history.coverage.omittedProjects, 4);
  assert.match(history.coverage.projectSelection, /not_importance/);
  assert.equal(history.projects[0].targetSeconds, 16 * 60 * 27);
  assert.equal(history.blocks.reduce((sum, block) => sum + block.targetSeconds, 0), 136 * 60 * 27);
  assert.ok(history.blocks.every(block => block.coverageDays <= 7));
});

test('weekly coaching history does not repeat snapshots already represented in this selected week', () => {
  const cutoff = at('2026-11-15');
  const snapshots = Array.from({ length: 28 }, (_, index) => frozen(addCalendarDays('2026-11-15', -27 + index)));
  const state = dataFor('2026-11-15'); state.reviews = snapshots;
  const result = prepareInsight(state, { kind: 'week', date: '2026-11-15' }, cutoff);
  assert.equal(result.input.statistics.date, '2026-11-09');
  assert.equal(result.input.projectHistory.historyEndExclusive, at('2026-11-09', '00:00'));
  assert.equal(result.input.projectHistory.coverage.coverageDays, 21);
  assert.ok(result.input.projectHistory.dailyCutoffs.every(row => row.date < result.input.statistics.date));
});

test('optional historical projects yield to current progress when preserving the hard model input bound', () => {
  const specs = Array.from({ length: 12 }, (_, index) => project(`p${index}`, { name: 'Project name '.repeat(5) + index, minutes: 0 }));
  const snapshots = Array.from({ length: 26 }, (_, index) => frozen(addCalendarDays(today, -26 + index), specs));
  const comments = [today, addCalendarDays(today, -1)].flatMap((day, offset) => specs.map((row, index) => ({
    id: `${offset}-${index}`, taskId: `task-${row.id}`, text: `CURRENT_PROGRESS_${offset}_${index} ` + 'evidence '.repeat(36),
    createdAt: at(day, '15:00'), projectSnapshot: { id: row.id, name: row.name },
  })));
  const state = dataFor(today, specs, { comments }); state.reviews = snapshots;
  const input = prepareInsight(state, { kind: 'day', date: today }, now).input;
  assert.ok(JSON.stringify(input).length <= 30000);
  assert.ok(input.statistics.progressRecords.length > 0);
  assert.ok(input.previousPeriod.progressRecords.length > 0);
  if (input.statistics.progressRecords.length < 12 || input.previousPeriod.progressRecords.length < 12)
    assert.equal(input.projectHistory.projects.length, 0, 'all optional history was removed before concrete progress');
  assert.equal(input.projectHistory.coverage.includedProjects + input.projectHistory.coverage.omittedProjects, 12);
});
