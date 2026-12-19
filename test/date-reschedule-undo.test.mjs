import { browserContext } from './browser-helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, initialState, publicState } from '../src/core.js';
const at = Date.parse('2026-11-16T10:00:00+08:00');
const copy = value => structuredClone(value);
const schedule = task => ({ scheduleMode: task.scheduleMode, plannedDate: task.plannedDate ?? null,
  recurrence: copy(task.recurrence ?? null), completedAt: task.completedAt ?? null,
  dueTime: task.dueTime ?? null, reminderMinutes: task.reminderMinutes ?? null, reminderRules: copy(task.reminderRules ?? []),
  dailyOverrideDate: task.dailyOverrideDate ?? null, recurrenceOverride: copy(task.recurrenceOverride ?? null) });
function setup(extra = {}) {
  const state = initialState(); let count = 0;
  const act = (action, values, id) => {
    const requestId = id || `schedule-request-${++count}`;
    const body = { ...values, requestId, expectedRevision: state.revision };
    applyAction(state, action, body, at + count, requestId);
    return body;
  };
  act('tasks', { title: '虚构阅读任务', plannedDate: '2026-11-16', ...extra }, 'schedule-create-task');
  const task = state.tasks[0];
  const move = date => act('tasks/reschedule', { taskIds: [task.id], plannedDate: date, undoable: true, expectedSchedule: schedule(task) });
  const undo = request => act('tasks/reschedule/undo', { taskId: task.id, rescheduleRequestId: request.requestId });
  return { state, task, act, move, undo };
}
const unchangedReject = (state, action) => {
  const before = copy(state); assert.throws(action, /变化|更新|撤销/); assert.deepEqual(state, before);
};

test('confirmed single date adjustment can undo an undated task without changing history or timers', () => {
  const h = setup({ plannedDate: null });
  h.state.sessions.push({ id: 'kept-session', taskId: h.task.id, start: at - 60000, end: null, categoryId: null });
  h.state.activeSessionId = 'kept-session';
  h.state.checkins.push({ id: 'kept-completion', taskId: h.task.id, day: '2026-11-01', completedAt: at - 100000 });
  h.state.reviews = [{ id: 'kept-review', title: 'Frozen' }];
  const saved = copy({ sessions: h.state.sessions, checkins: h.state.checkins, reviews: h.state.reviews });
  const before = schedule(h.task), request = h.move('2026-11-22');
  assert.equal(publicState(h.state, at).tasks[0].rescheduleUndo.requestId, request.requestId);
  h.undo(request);
  assert.deepEqual(schedule(h.task), before); assert.equal(h.task.rescheduleUndo, undefined);
  assert.deepEqual({ sessions: h.state.sessions, checkins: h.state.checkins, reviews: h.state.reviews }, saved);
  assert.equal(h.state.activeSessionId, 'kept-session');
  assert.equal(h.state.taskChanges.filter(row => row.kind === 'reschedule').length, 2);
});

test('undo restores exact legacy daily and recurring occurrence overrides', () => {
  for (const extra of [{ scheduleMode: 'daily', plannedDate: null }, { scheduleMode: 'recurring', recurrence: {
    frequency: 'week', interval: 1, basis: 'schedule', anchorDate: '2026-11-16', weekdays: [1], endDate: null },
    dueTime: '10:00', reminderMinutes: 5 }]) {
    const h = setup(extra);
    h.act('tasks/reschedule', { taskIds: [h.task.id], plannedDate: '2026-11-17' });
    const before = schedule(h.task), request = h.move('2026-11-20');
    h.undo(request); assert.deepEqual(schedule(h.task), before);
    assert.equal(h.task.recurrenceOverride?.fromDate ?? null, extra.recurrence ? '2026-11-16' : null);
  }
});

test('lost response replay keeps original request identity and never applies a move or undo twice', () => {
  const h = setup(), request = h.move('2026-11-22');
  const moved = copy(h.state); assert.equal(applyAction(h.state, 'tasks/reschedule', request, at + 1000), false); assert.deepEqual(h.state, moved);
  const undo = h.undo(request), restored = copy(h.state);
  assert.equal(applyAction(h.state, 'tasks/reschedule/undo', undo, at + 2000), false); assert.deepEqual(h.state, restored);
});

test('a new date change invalidates old undo even when it selects the same target date', () => {
  const h = setup(), first = h.move('2026-11-22'), second = h.move('2026-11-22');
  unchangedReject(h.state, () => h.undo(first)); h.undo(second);
  assert.equal(h.task.plannedDate, '2026-11-22');
});

test('editing schedule and completing a task prevent old date undo while notes remain intact', () => {
  for (const operation of ['schedule', 'completion', 'delete']) {
    const h = setup(), request = h.move('2026-11-22');
    if (operation === 'schedule') h.act('tasks/update', { taskId: h.task.id, plannedDate: '2026-11-23' });
    if (operation === 'completion') h.act('checkin', { taskId: h.task.id });
    if (operation === 'delete') h.act('tasks/delete', { taskId: h.task.id });
    unchangedReject(h.state, () => h.undo(request));
  }
  const h = setup(), request = h.move('2026-11-22');
  h.act('tasks/update', { taskId: h.task.id, notes: '保存新想法' });
  h.undo(request); assert.equal(h.task.notes, '保存新想法');
});

test('selection-time snapshot rejects a changed task even with the newest global revision', () => {
  const h = setup(), previous = schedule(h.task);
  h.act('tasks/update', { taskId: h.task.id, plannedDate: '2026-11-20' });
  unchangedReject(h.state, () => h.act('tasks/reschedule', { taskIds: [h.task.id], plannedDate: '2026-11-22', undoable: true, expectedSchedule: previous }));
});

test('global revision is still enforced for undo and a supplied restoration payload is never trusted', () => {
  const h = setup(), request = h.move('2026-11-22');
  unchangedReject(h.state, () => applyAction(h.state, 'tasks/reschedule/undo', { taskId: h.task.id, rescheduleRequestId: request.requestId,
    requestId: 'schedule-stale-undo', expectedRevision: h.state.revision - 1 }, at + 1000));
  h.act('tasks/reschedule/undo', { taskId: h.task.id, rescheduleRequestId: request.requestId, before: { plannedDate: '1900-01-01' } });
  assert.equal(h.task.plannedDate, '2026-11-16');
});

test('batch rollover retains existing behavior and clears stale single-task undo receipts', () => {
  const h = setup(), request = h.move('2026-11-22');
  h.act('tasks', { title: '第二项', plannedDate: '2026-11-01' }, 'second-task-create');
  const ids = h.state.tasks.map(task => task.id);
  h.act('tasks/reschedule', { taskIds: ids, plannedDate: '2026-11-24' });
  assert.equal(h.task.rescheduleUndo, undefined);
  assert.deepEqual(h.state.tasks.map(task => task.plannedDate), ['2026-11-24', '2026-11-24']);
  unchangedReject(h.state, () => h.undo(request));
});

// Exercise the shipping calendar-entry functions; calendar keyboard navigation
// itself is covered by date-picker-ui.test.mjs. This is not a browser layout test.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const appSource = readFileSync(process.env.THIS_MOMENT_DATE_UI_SOURCE || new URL('../public/app.js', import.meta.url), 'utf8');
function dateUi() {
  const h = setup(), nodes = new Map(), calls = [], messages = [];
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { id, value: '', textContent: '', hidden: false, open: false,
      setAttribute() {}, showModal() { this.open = true; }, querySelector() { return null; } });
    return nodes.get(id);
  };
  let picker;
  const context = browserContext({ state: h.state, busy: false, pendingMutation: null, connected: true,
    navigator: { onLine: true }, editingTaskId: null, editingTaskBaseline: null, taskScheduleDirty: false,
    rescheduleTaskIds: [], $: node, taskFor: id => h.state.tasks.find(task => task.id === id),
    taskInScope: task => !task.deletedAt && !task.projectArchived,
    localDate: () => '2026-11-16', dayAfter: () => '',
    t: (value, ...items) => value.replace(/\{(\d+)\}/g, (_, i) => items[i]),
    feedback: (text, error) => messages.push({ text, error }),
    mutate: async (path, body) => { calls.push({ path, body: copy(body) }); return false; },
    openDatePicker: options => { picker = options; },
  });
  const start = appSource.indexOf('  function taskDate('), end = appSource.indexOf('  const MORNING_REVIEW_KEY', start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(appSource.slice(start, end), context);
  return { ...h, context, node, calls, messages, picker: () => picker };
}

test('single-task date entry opens one calendar and selecting applies exactly once without confirmation dialog', async () => {
  const h = dateUi();
  h.context.openReschedule([h.task.id]);
  assert.ok(h.picker()); assert.equal(h.node('reschedule-editor').open, false); assert.equal(h.calls.length, 0);
  await h.picker().onSelect('2026-11-22');
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].path, '/api/tasks/reschedule');
  assert.equal(h.calls[0].body.undoable, true); assert.deepEqual(h.calls[0].body.expectedSchedule, schedule(h.task));
});

test('choosing the current date is a no-op, and cancelling the calendar creates no mutation', async () => {
  const h = dateUi(); h.context.openReschedule([h.task.id]);
  assert.equal(h.calls.length, 0, 'opening and later cancelling requires no submit');
  await h.picker().onSelect('2026-11-16'); assert.equal(h.calls.length, 0);
});

test('remote schedule change while the calendar is open cannot be silently overwritten', async () => {
  const h = dateUi(); h.context.openReschedule([h.task.id]); h.task.plannedDate = '2026-11-20';
  await h.picker().onSelect('2026-11-22');
  assert.equal(h.calls.length, 0); assert.match(h.messages.at(-1).text, /安排已变化/);
});

test('offline and unresolved requests block the single-task entry without changing an existing pending request', () => {
  for (const kind of ['offline', 'pending']) {
    const h = dateUi();
    if (kind === 'offline') h.context.navigator.onLine = false;
    else h.context.pendingMutation = { path: '/api/tasks/reschedule', body: { requestId: 'keep-original-request' } };
    const previous = copy(h.context.pendingMutation); h.context.openReschedule([h.task.id]);
    assert.equal(h.picker(), undefined); assert.equal(h.calls.length, 0); assert.deepEqual(h.context.pendingMutation, previous);
  }
});

import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions, Response as LocalResponse } from 'miniflare';

test('date undo route preserves authentication, origin checks, SQLite state and request replay', async () => {
  const origin = 'https://date-undo.invalid', code = 'synthetic-date-access-only';
  const bundled = await build({ stdin: { resolveDir: fileURLToPath(new URL('../', import.meta.url)), contents:
    `import app from './src/worker.js'; export { TimeJournal } from './src/worker.js'; Date.now=()=>${Date.parse('2032-11-16T10:00:00+08:00')}; export default app;` },
    external: ['cloudflare:workers'], bundle: true, format: 'esm', platform: 'browser', write: false });
  const runtime = new Miniflare(convertV4MiniflareOptions({ name: 'date-undo-runtime', modules: true,
    script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-25',
    bindings: { THIS_MOMENT_ACCESS_CODE: code },
    durableObjects: { JOURNAL: { className: 'TimeJournal', useSQLite: true } },
    outboundService: async () => new LocalResponse('External requests blocked by fixture', { status: 503 }),
  }));
  let cookie = '';
  async function request(path, body, expectedStatus = 200, requestOrigin = origin) {
    const r = await runtime.dispatchFetch(origin + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { Origin: requestOrigin, 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const data = await r.json(); assert.equal(r.status, expectedStatus, `${path}: ${JSON.stringify(data)}`); return { data, response: r };
  }
  try {
    await request('/api/tasks/reschedule/undo', { requestId: 'unauthorized-date-undo' }, 401);
    const login = await request('/api/login', { accessCode: code }); cookie = login.response.headers.get('Set-Cookie').split(';')[0];
    await request('/api/tasks/reschedule/undo', { requestId: 'cross-origin-date-undo' }, 403, 'https://foreign.invalid');
    const created = (await request('/api/tasks', { title: '隔离日期验收任务', plannedDate: null, requestId: 'http-date-create-task' })).data;
    const item = created.tasks[0];
    const change = { taskIds: [item.id], plannedDate: '2032-11-22', undoable: true, expectedSchedule: schedule(item),
      expectedRevision: created.revision, requestId: 'http-date-change-once' };
    const moved = (await request('/api/tasks/reschedule', change)).data;
    const replay = (await request('/api/tasks/reschedule', change)).data;
    assert.equal(replay.revision, moved.revision); assert.equal(replay.taskChanges.length, 1);
    const undo = { taskId: item.id, rescheduleRequestId: change.requestId, expectedRevision: moved.revision, requestId: 'http-date-undo-once' };
    const restored = (await request('/api/tasks/reschedule/undo', undo)).data;
    assert.equal(restored.tasks[0].plannedDate, null); assert.equal(restored.taskChanges.length, 2);
    assert.equal((await request('/api/tasks/reschedule/undo', undo)).data.revision, restored.revision);
    const readback = (await request('/api/state')).data;
    assert.equal(readback.tasks[0].plannedDate, null); assert.equal(readback.tasks[0].rescheduleUndo, undefined);
    assert.deepEqual(readback.sessions, created.sessions); assert.deepEqual(readback.checkins, created.checkins);
  } finally { await runtime.dispose(); }
});
