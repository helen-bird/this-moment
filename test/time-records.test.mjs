import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTimeRecords, applyTimeRecordAction, publicTimeRecords, sessionsAsOf } from '../src/time-records.js';
import { spentMs } from '../src/core.js';

const at = value => Date.parse(`${value}+08:00`);
const now = at('2026-11-01T12:00:00');
const hour = 3_600_000, day = 24 * hour;
let serial = 0;
const fixture = () => normalizeTimeRecords({
  tasks: [{ id: 'a', source: 'manual', categoryId: 'learning', notes: '原备注' },
    { id: 'b', source: 'manual', categoryId: null, archived: true, completedAt: now - day, deletedAt: now - hour },
    { id: 'archived-reading', source: 'manual', categoryId: 'old-category', archived: true }],
  categories: [{ id: 'learning', archived: false }, { id: 'old-category', archived: true }],
  sessions: [], activeSessionId: null, checkins: [{ id: 'existing-checkin', taskId: 'a' }],
  settings: { quotaDeadline: '21:00' }, reviews: [{ id: 'fixed', report: { summary: '已有复盘' } }],
  reminders: [{ id: 'already-sent', status: 'accepted' }], subscriptions: [{ endpoint: 'PRIVATE_ENDPOINT' }],
  requests: { original: { signature: 'original' } }, quotaHistory: [{ day: '2026-10-31', quotaSeconds: 60 }],
});
const action = (state, kind, data, id = `time-action-${++serial}`) => applyTimeRecordAction(state, kind, data, now, id);
const add = (state, start, end, extra = {}, id) => action(state, 'sessions/add', { taskId: 'a', start, end, ...extra }, id);
const update = (state, sessionId, start, end, extra = {}, id) => action(state, 'sessions/update', { sessionId, start, end, ...extra }, id);
const rejectsUnchanged = (state, kind, data, pattern = /./) => {
  const before = structuredClone(state);
  assert.throws(() => action(state, kind, data), pattern);
  assert.deepEqual(state, before, 'a rejected time correction must not partially modify timers or audit history');
};
const snapshot = (taskId = 'a', start = now - hour, end = now) => ({ taskId, categoryId: null, start, end });

test('normalization initializes only audit metadata and unknown actions remain untouched', () => {
  const state = { sessions: [{ id: 'old', taskId: 'a', start: now - hour, end: now }], checkins: [{ id: 'done' }], reviews: [{ id: 'review' }] };
  const before = structuredClone(state);
  assert.equal(action(state, 'tasks/update', {}), false); assert.deepEqual(state, before);
  normalizeTimeRecords(state);
  assert.deepEqual(state.sessionChanges, []); assert.equal(state.timeRecordsVersion, 1);
  assert.deepEqual(state.sessions, before.sessions); assert.deepEqual(state.checkins, before.checkins); assert.deepEqual(state.reviews, before.reviews);
  const once = structuredClone(state); normalizeTimeRecords(state); assert.deepEqual(state, once);
});

test('adding actual ended time defaults to the task category without changing tasks, check-ins or unrelated state', () => {
  const state = fixture(), before = structuredClone(state);
  add(state, now - hour, now - hour / 2, { note: '午后忘了开始，补记实际时段。' }, 'manual-add');
  assert.deepEqual(state.sessions, [{ id: 'manual-add', taskId: 'a', categoryId: 'learning',
    start: now - hour, end: now - hour / 2, entryType: 'manual', createdAt: now }]);
  assert.deepEqual(state.sessionChanges, [{ id: 'manual-add', sessionId: 'manual-add', kind: 'create', at: now,
    before: null, after: { taskId: 'a', categoryId: 'learning', start: now - hour, end: now - hour / 2 },
    note: '午后忘了开始，补记实际时段。' }]);
  for (const key of Object.keys(before).filter(key => !['sessions', 'sessionChanges'].includes(key))) assert.deepEqual(state[key], before[key]);
});

test('completed, deleted and archived tasks can receive historical time with explicit category attribution', () => {
  const state = fixture();
  add(state, now - 3 * hour, now - 2 * hour, { taskId: 'b', categoryId: 'old-category' });
  add(state, now - 2 * hour, now - hour, { taskId: 'archived-reading' });
  add(state, now - hour, now, { categoryId: null });
  assert.deepEqual(state.sessions.map(item => item.categoryId), ['old-category', 'old-category', null]);
  assert.equal(state.tasks[0].categoryId, 'learning'); assert.equal(state.tasks[1].categoryId, null);
  rejectsUnchanged(state, 'sessions/add', { taskId: 'a', start: now - 4 * hour, end: now - 3 * hour, categoryId: 'missing' }, /分类不存在/);
  rejectsUnchanged(state, 'sessions/add', { taskId: 'missing', start: now - 4 * hour, end: now - 3 * hour }, /任务不存在/);
});

test('cross-midnight actual times retain their timestamps and the shipping natural-day counter splits them correctly', () => {
  const state = fixture();
  add(state, at('2026-10-31T23:30:00'), at('2026-11-01T00:30:00'));
  assert.equal(state.sessions[0].end - state.sessions[0].start, hour);
  assert.equal(spentMs(state, 'a', at('2026-10-31T23:59:59')) + 1000, hour / 2);
  assert.equal(spentMs(state, 'a', now), hour / 2);
  rejectsUnchanged(state, 'sessions/add', { taskId: 'a', start: at('2026-11-01T00:00:00'), end: at('2026-11-01T01:00:00') }, /重叠/);
});

test('new records require safe UTC timestamps, a positive ended interval and no future times', () => {
  const state = fixture();
  for (const range of [{ start: -1, end: 1 }, { start: now - 1000.5, end: now },
    { start: 'yesterday', end: now }, { start: now - 1000, end: Number.MAX_SAFE_INTEGER + 1 },
    { start: now, end: now }, { start: now, end: now - 1 }, { start: now + 1, end: now + 2 },
    { start: now - 1000, end: now + 1 }, { start: now - 1000, end: null }, { start: now - 1000 }])
    rejectsUnchanged(state, 'sessions/add', { taskId: 'a', ...range }, /时间|时段/);
  add(state, 0, 1, { categoryId: null });
  assert.equal(state.sessions[0].start, 0);
});

test('new records have a seven-day maximum and exactly seven days is allowed', () => {
  const state = fixture();
  rejectsUnchanged(state, 'sessions/add', { taskId: 'a', start: now - 7 * day - 1, end: now }, /7 天/);
  add(state, now - 7 * day, now); assert.equal(state.sessions[0].end - state.sessions[0].start, 7 * day);
});

test('half-open ranges allow adjacent periods but reject nested, enclosing and partial overlaps', () => {
  const state = fixture(); add(state, now - 3 * hour, now - 2 * hour);
  add(state, now - 4 * hour, now - 3 * hour); add(state, now - 2 * hour, now - hour);
  for (const [start, end] of [[now - 3.5 * hour, now - 2.5 * hour], [now - 2.8 * hour, now - 2.2 * hour],
    [now - 5 * hour, now], [now - 2.5 * hour, now - 1.5 * hour]])
    rejectsUnchanged(state, 'sessions/add', { taskId: 'a', start, end }, /重叠/);
});

test('actual time cannot overlap another task, including its current active timer', () => {
  const state = fixture(); state.sessions.push({ id: 'active', taskId: 'archived-reading', categoryId: null, start: now - hour, end: null }); state.activeSessionId = 'active';
  add(state, now - 2 * hour, now - hour);
  rejectsUnchanged(state, 'sessions/add', { taskId: 'b', start: now - hour / 2, end: now }, /重叠/);
  assert.equal(state.activeSessionId, 'active'); assert.equal(state.sessions[0].end, null);
});

test('caller-supplied identifiers, sources, creation metadata and unrelated fields are rejected instead of copied', () => {
  const state = fixture();
  for (const field of ['id', 'source', 'entryType', 'createdAt', 'editedAt', 'editCount', 'after', 'sessionChanges', 'unknown'])
    rejectsUnchanged(state, 'sessions/add', { taskId: 'a', start: now - hour, end: now, [field]: 'PRIVATE_INJECTED' }, /不支持的字段/);
  rejectsUnchanged(state, 'sessions/add', { taskId: 'a', start: now - hour, end: now, note: 'a'.repeat(1001) }, /1000/);
  rejectsUnchanged(state, 'sessions/add', { taskId: 'a', start: now - hour, end: now, note: {} }, /1000/);
});

test('editing ended time freezes the original task/category/entryType while exposing only safe audit snapshots', () => {
  const state = fixture();
  state.sessions.push({ id: 'old', taskId: 'archived-reading', categoryId: 'old-category', start: now - 3 * hour, end: now - 2 * hour,
    entryType: 'timer', createdAt: now - 3 * hour, source: 'legacy-timer', privateDebug: 'PRIVATE_SESSION_DETAIL' });
  const old = structuredClone(state.sessions[0]);
  update(state, 'old', now - 3 * hour, now - hour, { note: '忘记结束，核对后改正。' }, 'safe-update');
  const session = state.sessions[0];
  for (const key of ['id', 'taskId', 'categoryId', 'entryType', 'createdAt', 'source', 'privateDebug']) assert.equal(session[key], old[key]);
  assert.equal(session.editCount, 1); assert.equal(session.editedAt, now); assert.equal(session.end, now - hour);
  assert.deepEqual(state.sessionChanges[0].before,
    { taskId: 'archived-reading', categoryId: 'old-category', start: now - 3 * hour, end: now - 2 * hour });
  assert.equal(JSON.stringify(state.sessionChanges).includes('PRIVATE_'), false);
  for (const field of ['taskId', 'categoryId', 'source', 'createdAt', 'entryType', 'id'])
    rejectsUnchanged(state, 'sessions/update', { sessionId: 'old', start: now - 3 * hour, end: now - hour, [field]: 'forged' }, /不支持/);
});

test('explicitly ending the current active record clears only the matching active pointer', () => {
  const state = fixture();
  state.sessions.push({ id: 'active', taskId: 'a', categoryId: 'learning', start: now - hour, end: null }); state.activeSessionId = 'active';
  update(state, 'active', now - hour, now - hour / 2);
  assert.equal(state.activeSessionId, null); assert.equal(state.sessions[0].end, now - hour / 2);
  assert.equal(state.sessionChanges[0].before.end, null); assert.equal(state.sessionChanges[0].after.end, now - hour / 2);
  assert.equal(state.checkins.length, 1);
});

test('editing an older record leaves another active timer untouched and overlap conflicts are atomic', () => {
  const state = fixture();
  state.sessions.push({ id: 'old', taskId: 'a', categoryId: null, start: now - 3 * hour, end: now - 2 * hour },
    { id: 'active', taskId: 'b', categoryId: 'learning', start: now - hour, end: null }); state.activeSessionId = 'active';
  update(state, 'old', now - 4 * hour, now - 2.5 * hour);
  assert.equal(state.activeSessionId, 'active'); assert.equal(state.sessions[1].end, null);
  rejectsUnchanged(state, 'sessions/update', { sessionId: 'old', start: now - 4 * hour, end: now - hour / 2 }, /重叠/);
});

test('only the current originally open record can stay active; ended or orphaned records cannot reopen', () => {
  const state = fixture();
  state.sessions.push({ id: 'active', taskId: 'a', categoryId: null, start: now - hour, end: null }); state.activeSessionId = 'active';
  update(state, 'active', now - 2 * hour, null);
  assert.equal(state.activeSessionId, 'active'); assert.equal(state.sessions[0].start, now - 2 * hour); assert.equal(state.sessions[0].end, null);
  rejectsUnchanged(state, 'sessions/update', { sessionId: 'active', start: now + 1, end: null }, /未来/);
  update(state, 'active', now - 2 * hour, now - hour);
  rejectsUnchanged(state, 'sessions/update', { sessionId: 'active', start: now - 2 * hour, end: null }, /重新开启/);
  state.sessions.push({ id: 'orphan', taskId: 'a', categoryId: null, start: now - hour / 2, end: null });
  rejectsUnchanged(state, 'sessions/update', { sessionId: 'orphan', start: now - hour / 2, end: null }, /重新开启/);
});

test('legacy very long records can be shortened in steps but never lengthened', () => {
  const state = fixture(); state.sessions.push({ id: 'long', taskId: 'a', categoryId: null, start: now - 10 * day, end: now });
  rejectsUnchanged(state, 'sessions/update', { sessionId: 'long', start: now - 10 * day - 1, end: now }, /不能比原来/);
  update(state, 'long', now - 9 * day, now);
  rejectsUnchanged(state, 'sessions/update', { sessionId: 'long', start: now - 9 * day - 1, end: now }, /不能比原来/);
  update(state, 'long', now - 7 * day, now);
  rejectsUnchanged(state, 'sessions/update', { sessionId: 'long', start: now - 7 * day - 1, end: now }, /7 天/);
  assert.equal(state.sessions[0].editCount, 2);
});

test('an identical correction is a true no-op for audit, edit metadata and all reward-related state', () => {
  const state = fixture(); add(state, now - hour, now, {}, 'manual');
  const before = structuredClone(state);
  assert.equal(update(state, 'manual', now - hour, now, { note: '同时间不会重复留审计或领奖' }), true);
  assert.deepEqual(state, before);
});

test('unknown or ambiguous record IDs fail without modifying another session', () => {
  const state = fixture();
  rejectsUnchanged(state, 'sessions/update', { sessionId: 'absent', start: now - hour, end: now }, /不存在/);
  state.sessions.push({ id: 'duplicate', taskId: 'a', categoryId: null, start: now - hour, end: now },
    { id: 'duplicate', taskId: 'b', categoryId: null, start: now - 2 * hour, end: now - hour });
  rejectsUnchanged(state, 'sessions/update', { sessionId: 'duplicate', start: now - 3 * hour, end: now - 2 * hour }, /标识重复/);
});

test('audit retention limits are independent from real records and edit counts saturate safely', () => {
  const state = fixture(); add(state, now - hour, now, {}, 'many-edits');
  for (let index = 1; index <= 105; index++) update(state, 'many-edits', now - hour + index % 2, now, {}, `edit-${index}`);
  assert.equal(state.sessionChanges.length, 100); assert.equal(state.sessionChanges[0].id, 'edit-6');
  assert.equal(state.sessions.length, 1); assert.equal(state.sessions[0].editCount, 105);
  state.sessions[0].editCount = Number.MAX_SAFE_INTEGER;
  update(state, 'many-edits', now - hour + 2, now);
  assert.equal(state.sessions[0].editCount, 1_000_000);
  const shape = snapshot();
  state.sessionChanges = Array.from({ length: 10000 }, (_, index) => ({ id: `history-${index}`, sessionId: `session-${index}`, kind: 'update',
    at: now - 1, before: shape, after: shape, note: '' }));
  update(state, 'many-edits', now - hour + 3, now, {}, 'latest-change');
  assert.equal(state.sessionChanges.length, 10000); assert.equal(state.sessionChanges[0].id, 'history-1');
  assert.equal(state.sessionChanges.at(-1).id, 'latest-change'); assert.equal(state.sessions.length, 1);
});

test('public audit projections strip arbitrary metadata and malformed snapshots while retaining historical categories', () => {
  const state = fixture(); const shape = { ...snapshot(), categoryId: 'old-category', privateToken: 'PRIVATE_SNAPSHOT' };
  state.sessionChanges.push({ id: 'safe', sessionId: 'session', kind: 'update', at: now, before: shape, after: shape,
    note: '用户说明', privateSecret: 'PRIVATE_CHANGE', source: 'PRIVATE_SOURCE' },
    { id: 'invalid', sessionId: 'session', kind: 'update', at: now, before: { secret: 'PRIVATE_BAD' }, after: shape },
    { id: 'invalid-create', sessionId: 'session', kind: 'create', at: now, before: {}, after: shape });
  const before = structuredClone(state);
  const output = publicTimeRecords(state);
  assert.deepEqual(output.sessionChanges, [{ id: 'safe', sessionId: 'session', kind: 'update', at: now,
    before: { taskId: 'a', categoryId: 'old-category', start: now - hour, end: now },
    after: { taskId: 'a', categoryId: 'old-category', start: now - hour, end: now }, note: '用户说明' }]);
  assert.equal(JSON.stringify(output).includes('PRIVATE_'), false); assert.deepEqual(state, before);
});

test('orphan legacy task/category references can be corrected without creating new attribution', () => {
  const state = fixture();
  state.sessions.push({ id: 'orphan', taskId: 'removed-task', categoryId: 'removed-category', start: now - hour, end: now });
  update(state, 'orphan', now - 2 * hour, now - hour / 2);
  assert.equal(state.sessions[0].taskId, 'removed-task'); assert.equal(state.sessions[0].categoryId, 'removed-category');
  assert.equal(state.sessions[0].entryType, undefined, 'a legacy record is not relabelled as a manual entry');
  assert.equal(state.sessionChanges[0].before.categoryId, 'removed-category');
});

test('cutoff reconstruction excludes later backfills and preserves current data and session metadata', () => {
  const state = fixture(), cutoff = now - hour;
  state.sessions.push({ id: 'timer', taskId: 'a', categoryId: 'learning', start: now - 3 * hour, end: now - 2 * hour,
    createdAt: now - 3 * hour, entryType: 'timer', metadata: { original: true } });
  add(state, now - 5 * hour, now - 4 * hour, {}, 'late-backfill');
  const before = structuredClone(state);
  const result = sessionsAsOf(state, cutoff);
  assert.equal(result.complete, true); assert.deepEqual(result.uncertainSessionIds, []);
  assert.deepEqual(result.sessions, [before.sessions[0]]); assert.deepEqual(state, before);
});

test('cutoff reconstruction reverses later corrections while retaining corrections already known then', () => {
  const state = fixture();
  state.sessions.push({ id: 'timer', taskId: 'a', categoryId: 'old-category', start: now - 6 * hour, end: now - 5 * hour,
    source: 'legacy-timer', metadata: 'preserve' });
  const firstEdit = now - 3 * hour, secondEdit = now - hour;
  applyTimeRecordAction(state, 'sessions/update', { sessionId: 'timer', start: now - 6 * hour, end: now - 4 * hour }, firstEdit, 'early-edit');
  applyTimeRecordAction(state, 'sessions/update', { sessionId: 'timer', start: now - 7 * hour, end: now - 4 * hour }, secondEdit, 'late-edit');
  const before = structuredClone(state);
  const result = sessionsAsOf(state, now - 2 * hour);
  assert.equal(result.complete, true); assert.equal(result.sessions[0].start, now - 6 * hour); assert.equal(result.sessions[0].end, now - 4 * hour);
  assert.equal(result.sessions[0].source, 'legacy-timer'); assert.equal(result.sessions[0].metadata, 'preserve');
  assert.equal(sessionsAsOf(state, secondEdit).sessions[0].start, now - 7 * hour, 'the cutoff includes changes at exactly that timestamp');
  assert.deepEqual(state, before);
});

test('later edits to an active timer can be reversed even when a normal stop happened afterwards', () => {
  const state = fixture();
  state.sessions.push({ id: 'active', taskId: 'a', categoryId: null, start: now - 4 * hour, end: null }); state.activeSessionId = 'active';
  applyTimeRecordAction(state, 'sessions/update', { sessionId: 'active', start: now - 5 * hour, end: null }, now - hour, 'move-start');
  state.sessions[0].end = now; state.activeSessionId = null;
  const result = sessionsAsOf(state, now - 2 * hour);
  assert.equal(result.complete, true); assert.equal(result.sessions[0].start, now - 4 * hour); assert.equal(result.sessions[0].end, null);
  assert.equal(state.sessions[0].end, now); assert.equal(state.activeSessionId, null);
});

test('a timer that only started after the cutoff is excluded even if its start was later moved backwards', () => {
  const state = fixture();
  state.sessions.push({ id: 'later-timer', taskId: 'a', categoryId: null, start: now - hour, end: now });
  update(state, 'later-timer', now - 3 * hour, now);
  const result = sessionsAsOf(state, now - 2 * hour);
  assert.deepEqual(result.sessions, []); assert.equal(result.complete, true);
});

test('audit retention gaps are explicitly incomplete; a cutoff within retained coverage still reconstructs correctly', () => {
  const state = fixture(), cutoff = at('2026-11-01T08:00:00'), originalStart = cutoff - 2 * hour;
  state.sessions.push({ id: 'many', taskId: 'a', categoryId: null, start: originalStart, end: cutoff - hour });
  for (let index = 1; index <= 101; index++) applyTimeRecordAction(state, 'sessions/update', {
    sessionId: 'many', start: originalStart + index % 2, end: cutoff - hour,
  }, cutoff + index * 60000, `change-${index}`);
  assert.equal(state.sessionChanges.length, 100);
  const beforeCoverage = sessionsAsOf(state, cutoff);
  assert.equal(beforeCoverage.complete, false); assert.deepEqual(beforeCoverage.uncertainSessionIds, ['many']);
  assert.deepEqual(beforeCoverage.sessions, []);
  const withinCoverage = sessionsAsOf(state, cutoff + 2 * 60000);
  assert.equal(withinCoverage.complete, true); assert.equal(withinCoverage.sessions[0].start, originalStart);
});

test('missing or inconsistent late audit snapshots are omitted rather than presenting a guessed past interval', () => {
  const state = fixture(), cutoff = now - hour;
  state.sessions.push({ id: 'missing', taskId: 'a', categoryId: null, start: now - 3 * hour, end: now - 2 * hour,
    editedAt: now, editCount: 1 });
  assert.deepEqual(sessionsAsOf(state, cutoff), { sessions: [], complete: false, uncertainSessionIds: ['missing'] });
  state.sessionChanges.push({ id: 'broken', sessionId: 'missing', kind: 'update', at: now,
    before: snapshot('a', now - 4 * hour, now - 2 * hour), after: snapshot('a', now - 5 * hour, now - 2 * hour), note: '' });
  assert.equal(sessionsAsOf(state, cutoff).complete, false);
  state.sessions[0].editedAt = cutoff - 1;
  state.sessionChanges = [];
  assert.equal(sessionsAsOf(state, cutoff).complete, true, 'missing older audits do not matter after their last known correction');
});
