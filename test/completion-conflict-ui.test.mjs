import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { browserHelpers, browserContext } from './browser-helpers.mjs';
import { readFileSync } from 'node:fs';
import { initialState, normalizeState, applyAction, publicState, hasCheckin } from '../src/core.js';

// Executes the shipping completion entry, request parsing and acknowledgement
// code. Core completion/cycle accounting is real; transport and UI surfaces are
// synthetic. Worker persistence has separate runtime coverage.
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const NOW = Date.parse('2026-11-06T11:00:00+08:00'), DAY = 86_400_000;
const plain = value => JSON.parse(JSON.stringify(value));
const day = stamp => new Date(stamp + 8 * 3600_000).toISOString().slice(0, 10);
function section(from, until) {
  const start = source.indexOf(from), end = source.indexOf(until, start);
  assert.ok(start >= 0 && end > start, `shipping section exists: ${from}`);
  return source.slice(start, end);
}
function fixture({ recurring = false, running = false } = {}) {
  const state = normalizeState({ ...initialState(), revision: 7,
    tasks: ['reading', 'other'].map(id => ({ id, title: id, source: 'manual', createdAt: NOW - DAY,
      scheduleMode: 'date', plannedDate: day(NOW), quotaSeconds: 0, categoryId: null,
      completedAt: null, archived: false })),
    sessions: running ? [{ id: 'original-session', taskId: 'reading', categoryId: null, start: NOW - 60_000, end: null }] : [],
    activeSessionId: running ? 'original-session' : null }, NOW);
  if (recurring) Object.assign(state.tasks[0], { scheduleMode: 'recurring',
    recurrence: { frequency: 'day', anchorDate: day(NOW), interval: 1, basis: 'schedule', endDate: null } });
  return state;
}

function harness({ server = fixture(), view, requests = {}, fromTimer = false, clock = NOW } = {}) {
  const authoritative = plain(server), attempts = [], writes = [], messages = [], celebrations = [], renders = [];
  const storage = new Map(), nodes = new Map();
  let requestNumber = 0, commits = 0, beforePost = null, afterCommit = null, envelope = null, failReads = false;
  const completeButton = { id: 'complete-current-task' }, originButton = { id: 'task-complete-trigger' };
  const node = id => {
    if (id === 'complete-current-task') return completeButton;
    if (id === 'today-tasks-heading') return { focus: () => renders.push('focus-today-entry') };
    if (!nodes.has(id)) nodes.set(id, { hidden: true });
    return nodes.get(id);
  };
  const context = browserContext({ ...browserHelpers,  state: plain(view || publicState(authoritative, clock)), clock,
    document: { activeElement: fromTimer ? completeButton : originButton }, navigator: { onLine: true },
    pendingMutation: null, busy: false, connected: true, completingTasks: new Set(), completionRequests: plain(requests),
    COMPLETION_KEY: 'completion-requests', STATE_KEY: 'cached-state', serverOffset: 0,
    activePanel: 'today', analyticsLoading: false, AbortController, setTimeout, clearTimeout,
    crypto: { randomUUID: () => `synthetic-complete-${++requestNumber}` }, $: node,
    localDate: (stamp = context.clock) => day(stamp),
    taskFor: id => context.state?.tasks.find(row => row.id === id),
    hasCheckin: (id, when = day(context.clock)) => hasCheckin(context.state, id, when),
    feedback: (message, error = false) => messages.push({ message, error }),
    celebrate: (task, focus) => celebrations.push({ taskId: task.id, focus }),
    writeStorage: (key, value) => { storage.set(key, plain(value)); writes.push({ key, value: plain(value) }); },
    showLogin() { context.state = null; }, showApp() {}, observeLegacyReview() {}, loadAnalytics() {},
    render: () => renders.push('state'), renderToday: () => renders.push('today'),
    renderTasks: () => renders.push('tasks'), renderControls: () => renders.push('controls'),
    fetch: async (path, options) => {
      if (options.method === 'GET') {
        if (failReads) throw new TypeError('Synthetic read unavailable');
        return Response.json(publicState(authoritative, context.clock));
      }
      assert.equal(path, '/api/tasks/complete');
      const payload = JSON.parse(options.body); attempts.push(plain(payload));
      if (beforePost) await beforePost({ state: authoritative, payload, number: attempts.length, context });
      try {
        const changed = applyAction(authoritative, 'checkin', payload, context.clock, `checkin-${payload.requestId}`);
        if (changed) {
          commits++;
          if (afterCommit) await afterCommit({ state: authoritative, payload, number: attempts.length, context });
        }
        return Response.json(publicState(authoritative, context.clock));
      } catch (error) {
        if (!Number.isInteger(error.status)) throw error;
        const response = { error: error.message, definitive: true,
          ...(error.code === 'completion-revision-conflict' ? { code: error.code } : {}),
          state: publicState(authoritative, context.clock) };
        if (envelope) envelope(response);
        return Response.json(response, { status: error.status });
      }
    },
  });
  context.loadState = async () => {
    try { context.adoptState(await context.api('/api/state')); return true; }
    catch { context.connected = false; return false; }
  };
  vm.runInContext(section('  function connectionError(', '  function connectionFailureMessage(')
    + section('  async function api(', '  async function loadState(')
    + section('  function taskInScope(', '  function taskIsToday(')
    + section('  function completionIntent(', '  let editingSessionId ='), context);
  return { context, attempts, writes, storage, messages, celebrations, renders, server: () => authoritative,
    commits: () => commits, before: hook => { beforePost = hook; }, after: hook => { afterCommit = hook; },
    envelope: hook => { envelope = hook; }, failReads: value => { failReads = value; },
    complete: (confirm = false) => context.completeTask('reading', confirm) };
}

for (const [label, options] of [['ordinary task', {}], ['daily recurrence', { recurring: true }],
  ['currently timing task', { running: true }], ['timing recurring task', { recurring: true, running: true }]]) {
  test(`one completion gesture survives an unrelated revision for ${label}`, async () => {
    const h = harness({ server: fixture(options), fromTimer: options.running }); h.server().revision++;
    await h.complete();
    assert.equal(h.attempts.length, 2); assert.equal(h.commits(), 1);
    assert.equal(h.attempts[0].requestId, h.attempts[1].requestId);
    assert.equal(h.server().checkins.length, 1); assert.equal(h.celebrations.length, 1);
    assert.equal(h.context.completingTasks.size, 0); assert.equal(h.context.completionRequests.reading, undefined);
    assert.equal(h.messages.some(row => row.error), false);
    assert.ok(h.renders.includes('today')); assert.ok(h.renders.includes('tasks'));
    assert.ok(h.writes.some(row => row.value.reading?.body.expectedRevision === h.attempts[1].expectedRevision), 'rebased body is saved before its POST');
    if (options.recurring) { assert.equal(h.server().tasks[0].plannedDate, '2026-11-07'); assert.equal(h.server().tasks[0].completedAt, null); }
    else assert.equal(h.server().tasks[0].completedAt, NOW);
    if (options.running) { assert.equal(h.server().activeSessionId, null); assert.equal(h.server().sessions[0].end, NOW); assert.ok(h.renders.includes('focus-today-entry')); }
  });
}

const unsafe = [
  ['task title', state => { state.tasks[0].title = 'Changed elsewhere'; }],
  ['task date', state => { state.tasks[0].plannedDate = '2026-11-07'; }],
  ['recurrence rule', state => { state.tasks[0].recurrence.interval = 2; }],
  ['active timer', state => { state.sessions.push({ id: 'new-session', taskId: 'reading', start: NOW, end: null, categoryId: null }); state.activeSessionId = 'new-session'; }],
  ['prior timer edited', state => { state.sessions.push({ id: 'backfilled', taskId: 'reading', start: NOW - 30_000, end: NOW - 1000, categoryId: null }); }],
  ['completion history', state => { state.checkins.push({ id: 'another-completion', taskId: 'reading', day: day(NOW - DAY), completedAt: NOW - DAY }); }],
];
for (const [label, change] of unsafe) test(`completion will not rebase after ${label} changed`, async () => {
  const h = harness({ server: fixture({ recurring: true }) }); change(h.server()); h.server().revision++;
  await h.complete(); assert.equal(h.attempts.length, 1); assert.equal(h.commits(), 0);
  assert.equal(h.celebrations.length, 0); assert.equal(h.context.completionRequests.reading, undefined);
  assert.equal(h.messages.at(-1).error, true);
});

test('crossing midnight never advances yesterday’s completion intent automatically', async () => {
  const h = harness(); h.before(({ state, context }) => { state.revision++; context.clock += DAY; });
  await h.complete(); assert.equal(h.attempts.length, 1); assert.equal(h.commits(), 0);
});

test('two consecutive unrelated revisions permit only one automatic retry', async () => {
  const h = harness(); h.before(({ state }) => { state.revision++; });
  await h.complete(); assert.equal(h.attempts.length, 2); assert.equal(h.commits(), 0);
  assert.equal(h.context.completionRequests.reading, undefined);
});

for (const [label, change] of [
  ['business 409', response => { delete response.code; response.error = '任务安排已变化'; }],
  ['in-progress 409', response => { response.inProgress = true; response.definitive = false; }],
  ['missing definitive marker', response => { delete response.definitive; }],
  ['wrong operation marker', response => { response.code = 'timer-revision-conflict'; }],
]) test(`${label} cannot trigger a completion retry`, async () => {
  const h = harness(); h.server().revision++; h.envelope(change);
  await h.complete(); assert.equal(h.attempts.length, 1); assert.equal(h.commits(), 0);
  assert.equal(h.celebrations.length, 0);
});

test('a legacy pending completion without an intent snapshot is never rebased', async () => {
  const h = harness({ requests: { reading: { body: { taskId: 'reading', expectedRevision: 6,
    requestId: 'legacy-completion' }, day: day(NOW) } } });
  await h.complete(true); assert.equal(h.attempts.length, 1); assert.equal(h.commits(), 0);
});

test('a response lost before any acknowledgement retains the exact UUID and body', async () => {
  const h = harness(); h.before(() => { throw new TypeError('Synthetic network failure'); }); h.failReads(true);
  await h.complete(); assert.equal(h.attempts.length, 1); assert.equal(h.commits(), 0);
  assert.deepEqual(plain(h.context.completionRequests.reading.body), h.attempts[0]);
  assert.equal(h.celebrations.length, 0); assert.match(h.messages.at(-1).message, /确认/);
});

test('a confirmed fresh read resolves a lost completion response without another POST', async () => {
  const h = harness({ server: fixture({ recurring: true }) });
  h.after(() => { throw new TypeError('Synthetic response lost after commit'); });
  await h.complete(); assert.equal(h.attempts.length, 1); assert.equal(h.commits(), 1);
  assert.equal(h.server().tasks[0].plannedDate, '2026-11-07'); assert.equal(h.celebrations.length, 1);
  assert.equal(h.context.completionRequests.reading, undefined);
});

test('a lost rebased completion restores its original command and cannot stop a newer timer or advance twice', async () => {
  const first = harness({ server: fixture({ recurring: true, running: true }) });
  const oldView = plain(first.context.state); first.server().revision++;
  first.after(() => { throw new TypeError('Synthetic rebased response lost after commit'); }); first.failReads(true);
  await first.complete(); assert.equal(first.attempts.length, 2); assert.equal(first.commits(), 1);
  const pending = plain(first.context.completionRequests.reading), committedBody = first.attempts[1];
  assert.deepEqual(pending.body, committedBody); assert.equal(first.celebrations.length, 0);
  applyAction(first.server(), 'start', { taskId: 'other', expectedRevision: first.server().revision,
    requestId: 'elsewhere-start' }, NOW + 1000, 'new-active-session');
  const restored = harness({ server: first.server(), view: oldView, requests: { reading: pending }, clock: NOW + 2000 });
  await restored.complete(true);
  assert.equal(restored.attempts.length, 1); assert.deepEqual(restored.attempts[0], committedBody);
  assert.equal(restored.commits(), 0); assert.equal(restored.server().checkins.length, 1);
  assert.equal(restored.server().tasks[0].plannedDate, '2026-11-07');
  assert.equal(restored.server().activeSessionId, 'new-active-session');
  assert.equal(restored.server().sessions.at(-1).end, null); assert.equal(restored.celebrations.length, 1);
});

test('a rescheduled task changed in another tab must not be completed on its old date', async () => {
  const h = harness({ server: fixture({ recurring: true, running: true }) });
  const server = h.server();
  applyAction(server, 'tasks/reschedule', { taskIds: ['reading'], requestId: 'another-tab',
    plannedDate: day(NOW + DAY), expectedRevision: server.revision }, NOW);
  await h.complete();
  assert.equal(h.attempts.length, 1);
  assert.equal(h.commits(), 0);
  assert.equal(h.celebrations.length, 0);
  assert.equal(server.activeSessionId, 'original-session');
  assert.equal(server.tasks[0].plannedDate, day(NOW + DAY));
});

test('a repeated gesture while the original completion is in flight cannot enqueue another command', async () => {
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const h = harness(); h.before(async () => { entered(); await gate; });
  const first = h.complete(); await ready;
  assert.equal(h.context.completingTasks.has('reading'), true);
  await h.complete(); assert.equal(h.attempts.length, 1);
  release(); await first; assert.equal(h.commits(), 1); assert.equal(h.celebrations.length, 1);
});
