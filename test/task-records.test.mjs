import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTaskRecords, applyTaskRecordAction, recordTaskChange, publicTaskRecords } from '../src/task-records.js';

const now = Date.parse('2026-10-31T12:00:00+08:00');
const fixture = () => normalizeTaskRecords({ tasks: [{ id: 'local', source: 'manual' },
  { id: 'second', source: 'manual' }],
  sessions: [{ id: 'active', taskId: 'local', start: now - 30_000, end: null }], activeSessionId: 'active',
  checkins: [{ id: 'past', taskId: 'local', completedAt: now - 60_000 }], revision: 17 });
const action = (state, suffix, data, id = 'comment-a', at = now) => applyTaskRecordAction(state, `tasks/comments/${suffix}`, data, at, id);
function localRow(id, taskId = 'local', extra = {}) { return { id, taskId, text: id, createdAt: now, source: 'local', ...extra }; }
const rejectUnchanged = (state, fn, pattern = /./) => {
  const before = structuredClone(state);
  assert.throws(fn, pattern);
  assert.deepEqual(state, before);
};

test('normalizing a legacy state initializes only record arrays and is idempotent', () => {
  const state = { tasks: [{ id: 'legacy', notes: '保留备注' }], sessions: [{ id: 'timer', end: null }], activeSessionId: 'timer',
    checkins: [{ id: 'original' }], settings: { privateValue: 'PRIVATE_SENTINEL' } };
  const before = structuredClone(state);
  assert.equal(normalizeTaskRecords(state), state);
  assert.deepEqual(state, { ...before, taskComments: [], taskChanges: [] });
  const once = structuredClone(state); normalizeTaskRecords(state);
  assert.deepEqual(state, once);
});

test('local comments are plain text, stay with their own task, and leave task and timing records untouched', () => {
  const state = fixture(); const original = structuredClone(state);
  const text = '<script>alert("xss")</script>\n![image](javascript:alert(1)) & 文本';
  assert.equal(action(state, 'add', { taskId: 'local', text }), true);
  action(state, 'add', { taskId: 'second', text: '另一项任务的补充记录' }, 'comment-b');
  assert.deepEqual(state.taskComments[0], { id: 'comment-a', taskId: 'local', text, createdAt: now, source: 'local' });
  assert.equal(state.taskComments[1].source, 'local');
  for (const key of ['tasks', 'sessions', 'activeSessionId', 'checkins', 'revision']) assert.deepEqual(state[key], original[key]);
  assert.equal(publicTaskRecords(state).taskComments[0].text, text, 'renderers receive text and must escape it');
});

test('replaying a local comment id is idempotent and cannot replace another task or content', () => {
  const state = fixture();
  action(state, 'add', { taskId: 'local', text: '原内容' });
  const once = structuredClone(state);
  action(state, 'add', { taskId: 'local', text: '原内容' }, 'comment-a', now + 1);
  assert.deepEqual(state, once);
  rejectUnchanged(state, () => action(state, 'add', { taskId: 'second', text: '原内容' }), /标识重复/);
  rejectUnchanged(state, () => action(state, 'add', { taskId: 'local', text: '更改内容' }), /标识重复/);
});

test('input bounds, source identity and server timestamps cannot be forged', () => {
  const state = fixture();
  for (const text of ['', ' \n ', '长'.repeat(5001), null, 12]) rejectUnchanged(state, () => action(state, 'add', { taskId: 'local', text }));
  for (const field of ['id', 'attachment', 'source', 'createdAt', 'updatedAt', 'deletedAt', 'projectSnapshot', 'linkPreview'])
    rejectUnchanged(state, () => action(state, 'add', { taskId: 'local', text: '内容', [field]: 'forged' }), /不可修改/);
  action(state, 'add', { taskId: 'local', text: '长'.repeat(5000), requestId: 'core-envelope', expectedRevision: 17 });
  assert.equal(state.taskComments[0].text.length, 5000);
  rejectUnchanged(state, () => action(state, 'update', { commentId: 'comment-a', taskId: 'second', text: '偷换任务' }), /不可修改/);
  rejectUnchanged(state, () => action(state, 'add', { taskId: 'missing', text: '无主评论' }, 'missing'), /不存在/);
  state.tasks[0].deletedAt = now;
  rejectUnchanged(state, () => action(state, 'add', { taskId: 'local', text: 'deleted' }, 'deleted'), /先恢复任务/);
});

test('completed and archived tasks retain useful comment records', () => {
  const state = fixture();
  Object.assign(state.tasks[0], { archived: true, completedAt: now - 1000 });
  action(state, 'add', { taskId: 'local', text: '完成后的补记' });
  assert.equal(state.taskComments.length, 1);
});

test('editing, soft deletion and restoration preserve identity and are safe to replay', () => {
  const state = fixture();
  action(state, 'add', { taskId: 'local', text: '第一版' });
  action(state, 'update', { commentId: 'comment-a', text: '第二版\n有换行' }, 'ignored', now + 1);
  const edited = structuredClone(state.taskComments[0]);
  action(state, 'update', { commentId: 'comment-a', text: '第二版\n有换行' }, 'ignored', now + 2);
  assert.deepEqual(state.taskComments[0], edited);
  action(state, 'delete', { commentId: 'comment-a' }, 'ignored', now + 3);
  action(state, 'delete', { commentId: 'comment-a' }, 'ignored', now + 4);
  assert.equal(state.taskComments[0].deletedAt, now + 3);
  assert.equal(publicTaskRecords(state).taskComments[0].text, edited.text, 'export retains recoverable deleted content');
  rejectUnchanged(state, () => action(state, 'update', { commentId: 'comment-a', text: '不能暗中编辑' }), /先恢复/);
  action(state, 'restore', { commentId: 'comment-a' });
  assert.equal(Object.hasOwn(state.taskComments[0], 'deletedAt'), false);
  assert.equal(state.taskComments[0].updatedAt, now + 1);
  const restored = structuredClone(state);
  action(state, 'restore', { commentId: 'comment-a' });
  assert.deepEqual(state, restored);
});

test('single-task capacity counts live comments and restoration cannot bypass its limit', () => {
  const state = fixture();
  state.taskComments = Array.from({ length: 500 }, (_, i) => localRow(`existing-${i}`));
  rejectUnchanged(state, () => action(state, 'add', { taskId: 'local', text: '第501条' }), /500/);
  action(state, 'delete', { commentId: 'existing-0' });
  action(state, 'add', { taskId: 'local', text: '空出的位置' });
  rejectUnchanged(state, () => action(state, 'restore', { commentId: 'existing-0' }), /500/);
  action(state, 'delete', { commentId: 'comment-a' });
  action(state, 'restore', { commentId: 'existing-0' });
  assert.equal(state.taskComments.filter(row => !Number.isFinite(row.deletedAt)).length, 500);
});

test('global comment capacity includes soft-deleted content and never silently removes it', () => {
  const state = fixture();
  state.taskComments = Array.from({ length: 10_000 }, (_, i) => localRow(`deleted-${i}`, `task-${i}`, { deletedAt: now }));
  rejectUnchanged(state, () => action(state, 'add', { taskId: 'local', text: '新评论' }), /10000/);
  assert.equal(state.taskComments.length, 10_000);
});

test('unrecognized comment metadata cannot be edited or exposed', () => {
  const state = fixture();
  state.taskComments.push(localRow('invalid', 'local', { source: 'unknown' }));
  for (const suffix of ['update', 'delete', 'restore']) rejectUnchanged(state,
    () => action(state, suffix, { commentId: 'invalid', ...(suffix === 'update' ? { text: '改写' } : {}) }), /仅供查看/);
  assert.deepEqual(publicTaskRecords(state).taskComments, []);
});

test('attachment and link previews expose only safe display fields on saved comments', () => {
  const state = fixture();
  const attachment = { id: 'a'.repeat(64), name: 'outline.txt', size: 128, contentType: 'text/plain' };
  const linkPreview = { url: 'https://example.org/essay', title: 'Essay', description: 'Reading notes' };
  state.taskComments.push(localRow('one', 'local', {
    attachment: { ...attachment, token: 'PRIVATE' }, linkPreview: { ...linkPreview, internal: 'PRIVATE' }
  }));
  const first = publicTaskRecords(state).taskComments[0];
  assert.deepEqual(first.attachment, attachment);
  assert.deepEqual(first.linkPreview, linkPreview);
  for (const url of ['javascript:alert(1)', 'https://user:password@example.org/essay', 'file:///private']) {
    state.taskComments[0].linkPreview = { url };
    state.taskComments[0].attachment = { ...attachment, id: 'invalid' };
    const result = publicTaskRecords(state).taskComments[0];
    assert.ok(!Object.hasOwn(result, 'linkPreview') && !Object.hasOwn(result, 'attachment'));
  }
});

test('editing a comment captures project membership at the time of each change', () => {
  const state = fixture();
  Object.assign(state.tasks[0], { projectId: 'writing', projectName: 'Writing' });
  action(state, 'add', { taskId: 'local', text: 'Outline' });
  Object.assign(state.tasks[0], { projectId: 'reading', projectName: 'Reading' });
  const before = publicTaskRecords(state).taskComments[0];
  assert.deepEqual(before.projectSnapshot, { id: 'writing', name: 'Writing' });
  action(state, 'update', { commentId: 'comment-a', text: 'Notes' }, 'ignored', now + 1000);
  const after = publicTaskRecords(state).taskComments[0];
  assert.deepEqual(after.projectSnapshot, { id: 'reading', name: 'Reading' });
  assert.equal(after.id, before.id);
  assert.equal(after.createdAt, before.createdAt);
  assert.equal(after.updatedAt, now + 1000);
});

test('notes versions and reschedules keep exact public values without private payload fields', () => {
  const state = fixture(); const original = structuredClone(state);
  assert.equal(recordTaskChange(state, { id: 'notes', taskId: 'local', kind: 'notes', at: now, before: '', after: '<script>文字</script>\n换行' }), true);
  const before = { plannedDate: '2026-10-31', dailyOverrideDate: null, dueTime: '20:00', token: 'PRIVATE_SENTINEL' };
  const after = { plannedDate: '2026-11-01', dailyOverrideDate: null, dueTime: '21:00', privateAttachment: { url: 'PRIVATE' } };
  recordTaskChange(state, { id: 'reschedule', taskId: 'local', kind: 'reschedule', at: now + 1, before, after });
  assert.deepEqual(state.taskChanges[1].before, { plannedDate: '2026-10-31', dailyOverrideDate: null, dueTime: '20:00' });
  assert.equal(JSON.stringify(publicTaskRecords(state)).includes('PRIVATE'), false);
  for (const key of ['tasks', 'sessions', 'activeSessionId', 'checkins', 'revision']) assert.deepEqual(state[key], original[key]);
  after.plannedDate = '2027-01-01';
  assert.equal(state.taskChanges[1].after.plannedDate, '2026-11-01', 'caller mutations cannot rewrite recorded snapshots');
});

test('unchanged versions and replay do not create duplicate records; collisions cannot steal another task', () => {
  const state = fixture();
  assert.equal(recordTaskChange(state, { id: 'unchanged', taskId: 'local', kind: 'notes', at: now, before: 'same', after: 'same' }), false);
  const row = { id: 'stable-request:'.repeat(20), taskId: 'local', kind: 'notes', at: now, before: 'a', after: 'b' };
  assert.equal(recordTaskChange(state, row), true);
  const once = structuredClone(state);
  assert.equal(recordTaskChange(state, { ...row, at: now + 1000 }), false);
  assert.deepEqual(state, once);
  rejectUnchanged(state, () => recordTaskChange(state, { ...row, taskId: 'second' }), /标识重复/);
  rejectUnchanged(state, () => recordTaskChange(state, { ...row, after: 'hijacked' }), /标识重复/);
});

test('version retention keeps the latest hundred per task and latest ten thousand globally', () => {
  const state = fixture();
  for (let i = 0; i < 105; i++) recordTaskChange(state, { id: `change-${i}`, taskId: 'local', kind: 'notes', at: now + i, before: `${i}`, after: `${i + 1}` });
  assert.equal(state.taskChanges.length, 100);
  assert.equal(state.taskChanges[0].id, 'change-5');
  state.taskChanges = Array.from({ length: 10_000 }, (_, i) => ({ id: `global-${i}`, taskId: `task-${Math.floor(i / 100)}`,
    kind: 'notes', at: now + i, before: `${i}`, after: `${i + 1}` }));
  recordTaskChange(state, { id: 'newest', taskId: 'local', kind: 'notes', at: now + 20_000, before: 'old', after: 'new' });
  assert.equal(state.taskChanges.length, 10_000);
  assert.equal(state.taskChanges.some(row => row.id === 'global-0'), false);
  assert.equal(state.taskChanges.at(-1).id, 'newest');
});

test('public records expose only safe fields and return independent snapshots', () => {
  const state = fixture();
  state.taskComments.push({ ...localRow('local-record'), internal: 'PRIVATE', secret: 'PRIVATE_SENTINEL', attachment: { token: 'PRIVATE' } });
  state.taskChanges.push({ id: 'schedule', taskId: 'local', kind: 'reschedule', at: now, secret: 'PRIVATE',
    before: { plannedDate: null, token: 'PRIVATE' }, after: { plannedDate: '2026-11-01', token: 'PRIVATE' } });
  const before = structuredClone(state); const result = publicTaskRecords(state);
  assert.deepEqual(Object.keys(result), ['taskComments', 'taskChanges']);
  assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
  assert.equal(Object.hasOwn(result.taskComments[0], 'internal'), false);
  assert.deepEqual(state, before);
  result.taskComments[0].text = 'changed';
  result.taskChanges[0].after.plannedDate = '2027-01-01';
  assert.deepEqual(state, before);
});

test('invalid history dates and irrelevant actions cannot mutate task records', () => {
  const state = fixture(); const before = structuredClone(state);
  assert.equal(applyTaskRecordAction(state, 'tasks/unknown', {}, now, 'unused'), false);
  assert.deepEqual(state, before);
  for (const after of [{ plannedDate: '2026-02-30' }, { dueTime: '25:00' }, { dailyOverrideDate: 'bad' }])
    rejectUnchanged(state, () => recordTaskChange(state, { id: 'bad-date', taskId: 'local', kind: 'reschedule', at: now, before: {}, after }));
});
