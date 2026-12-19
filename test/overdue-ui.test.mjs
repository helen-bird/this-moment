import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { browserHelpers, browserContext } from './browser-helpers.mjs';
import { initialState, normalizeState, applyAction } from '../src/core.js';

// Execute the shipping rollover controller with confirmed synthetic records.
// Mutations use the real local date-adjustment action; browser rendering,
// iPhone behavior and production data are deliberately separate evidence.
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const DAY = 86400000;
const TODAY = '2026-11-05';
const NOW = Date.parse(`${TODAY}T12:00:00+08:00`);
const plain = value => JSON.parse(JSON.stringify(value));
function section(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `shipping section exists: ${start}`);
  return source.slice(from, to);
}
const task = (id = 'past', extra = {}) => ({ id, title: `任务${id}`, source: 'manual',
  scheduleMode: 'date', plannedDate: '2026-11-04', createdAt: NOW - 8 * DAY,
  priority: 4, quotaSeconds: 0, categoryId: null, projectId: null, parentId: null,
  completedAt: null, deletedAt: null, archived: false, ...extra });

function harness({ tasks = [task()], checkins = [], storage = new Map(), storageFails = false, ...stateExtra } = {}) {
  const nodes = new Map(), mutations = [], attempts = [], retries = [], messages = [], timers = [], documentHandlers = {};
  const document = { visibilityState: 'visible', activeElement: null, body: null };
  class Node {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase(); this.id = id; this.children = []; this.parentElement = null;
      this.hidden = false; this.inert = false; this.open = false; this.disabled = false; this.value = '';
      this.textContent = ''; this.innerHTML = ''; this.dataset = {}; this.handlers = {}; this.attributes = new Map();
      const classes = new Set();
      this.classList = { add: name => classes.add(name), remove: name => classes.delete(name),
        contains: name => classes.has(name), toggle: (name, value = !classes.has(name)) => value ? classes.add(name) : classes.delete(name) };
    }
    append(...children) { for (const child of children) { child.parentElement = this; this.children.push(child); } }
    replaceChildren(...children) { this.children = []; this.innerHTML = ''; this.append(...children); }
    get disabled() { return this._disabled || false; }
    set disabled(value) {
      this._disabled = !!value;
      // Match the observed Chromium focus loss on native disabling.
      if (this._disabled && document.activeElement === this) document.body?.focus();
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    addEventListener(type, callback) { (this.handlers[type] ||= []).push(callback); }
    emit(type, extra = {}) { for (const callback of this.handlers[type] || []) callback({ type, target: this, preventDefault() {}, ...extra }); }
    contains(target) { return target === this || this.children.some(child => child.contains(target)); }
    matches(selector) {
      return selector.split(',').some(raw => {
        const part = raw.trim();
        if (part === '[hidden]') return this.hidden;
        if (part === '[inert]') return this.inert;
        if (part === 'dialog[open]') return this.tagName === 'DIALOG' && this.open;
        if (part.startsWith('.')) return this.classList.contains(part.slice(1));
        if (part.startsWith('#')) return this.id === part.slice(1);
        return this.tagName === part.toUpperCase();
      });
    }
    closest(selector) { for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node; return null; }
    querySelectorAll(selector) { return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus(options) { if (!this.disabled && !this.closest('[hidden], [inert]')) { document.activeElement = this; this.lastFocus = options; } }
    showModal() { this.tagName = 'DIALOG'; this.open = true; this.showCount = (this.showCount || 0) + 1; }
    close() { this.open = false; this.emit('close'); }
  }
  const body = new Node('body'); document.body = body;
  const node = id => {
    if (!nodes.has(id)) { const value = new Node('div', id); body.append(value); nodes.set(id, value); }
    return nodes.get(id);
  };
  document.querySelectorAll = selector => [...nodes.values()].filter(value => value.matches(selector));
  document.querySelector = selector => document.querySelectorAll(selector)[0] || null;
  document.getElementById = node;
  document.createElement = tag => new Node(tag);
  document.addEventListener = (type, callback) => { (documentHandlers[type] ||= []).push(callback); };
  const session = new Map();
  const localStorage = { getItem(key) { if (storageFails) throw new Error('Synthetic unavailable storage'); return storage.get(key) ?? null; },
    setItem(key, value) { if (storageFails) throw new Error('Synthetic unavailable storage'); storage.set(key, String(value)); },
    removeItem(key) { if (storageFails) throw new Error('Synthetic unavailable storage'); storage.delete(key); } };
  let outcome = 'success', outcomeAt = null, appliedBeforeLoss = false, heldResponse = null, sequence = 0, onApplied = null, reads = 0;
  const state = normalizeState({ ...initialState(), tasks, checkins, revision: 7, ...stateExtra }, NOW);
  state.serverNow = NOW;
  const context = browserContext({
    ...browserHelpers,
    state, $: node, document, localStorage, window: { localStorage, addEventListener() {} }, navigator: { onLine: true },
    clock: NOW, now: () => context.clock,
    localDate: (stamp = context.clock) => new Date(stamp + 28800000).toISOString().slice(0, 10),
    DAY, busy: false, pendingMutation: null, connected: true, fetching: false, syncing: false,
    insightBusy: false, insightRequest: null, activePanel: 'today', navigationStack: [],
    taskFilter: 'all', taskDateFilter: 'all', taskFilterDate: '', taskLimit: 50,
    completionRequests: {}, completingTasks: new Set(), editingTaskId: null, editingTaskBaseline: null,
    escape: value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]),
    taskFor: id => context.state.tasks.find(value => value.id === id),
    completionPending: value => !!(value?.completionStatus || context.completionRequests[value?.id]),
    hasCheckin: (id, day = context.localDate()) => context.state.checkins.some(value => value.taskId === id && value.day === day && !value.undoneAt),
    feedback: (message, error = false) => { messages.push({ message, error }); node('feedback').textContent = message; },
    renderControls() {}, renderToday() {}, renderTasks() {}, renderRecommendation() {}, renderBatchControls() {},
    readStorage: key => session.get(key) ?? null,
    writeStorage: (key, value) => value === null ? session.delete(key) : session.set(key, value),
    crypto: { randomUUID: () => `synthetic-overdue-${++sequence}` },
    setTimeout: callback => { timers.push(callback); return timers.length; }, clearTimeout() {}, queueMicrotask: callback => timers.push(callback),
    mutate: async (path, payload, successMessage) => {
      if (context.busy || context.pendingMutation) return false;
      const pending = { path, body: { ...plain(payload), requestId: `synthetic-mutation-${++sequence}` }, successMessage };
      mutations.push(pending); context.pendingMutation = pending;
      return perform(pending);
    },
    sendPendingMutation: async () => { const pending = context.pendingMutation; if (!pending || context.busy) return false; retries.push(pending); return perform(pending); },
    loadState: async () => {
      reads++; context.connected = true;
      vm.runInContext('overdueStateReady = true; overdueConfirmedDay = localDate()', context);
      return true;
    },
    showLibraryView() {}, showPanel() {},
  });
  async function perform(pending) {
    context.busy = true; attempts.push(plain(pending));
    const failure = !outcomeAt || attempts.length === outcomeAt;
    const apply = () => {
      assert.equal(pending.path, '/api/tasks/reschedule', 'rollover must reuse the local date route');
      applyAction(context.state, 'tasks/reschedule', pending.body, context.clock, pending.body.requestId);
      onApplied?.(pending);
    };
    try {
      if (failure && outcome === 'held') await new Promise(resolve => { heldResponse = resolve; });
      if (failure && outcome === 'uncertain') { if (appliedBeforeLoss) apply(); return false; }
      if (failure && outcome === 'rejected') { context.pendingMutation = null; node('feedback').textContent = '虚构版本冲突'; return false; }
      apply(); context.pendingMutation = null; return true;
    } finally { context.busy = false; }
  }
  return { context, node, storage, session, mutations, attempts, retries, messages,
    init() {
      vm.runInContext(section('  function taskInScope(', '  function taskIsToday(')
        + section('  function taskDate(', '  async function rescheduleTasks(')
        + section('  async function rescheduleTasks(', '  function openReschedule(')
        + section('  const OVERDUE_PROMPT_KEY =', '  function taskTimingPayload('), context);
      return this;
    },
    run: code => vm.runInContext(code, context),
    flush: async () => { for (let count = 0; timers.length && count < 30; count++) { await timers.shift()(); } },
    outcome(value, at = null, applied = false) { outcome = value; outcomeAt = at; appliedBeforeLoss = applied; },
    onApplied(callback) { onApplied = callback; },
    fresh() { vm.runInContext('overdueStateReady = true; overdueConfirmedDay = localDate()', context); return this; },
    offer: () => vm.runInContext('overdueOffer', context),
    reads: () => reads,
    release: () => heldResponse?.(),
  };
}

test('rollover selects only unfinished overdue local tasks, including explicit daily overrides', () => {
  const h = harness({ tasks: [task('past'), task('older', { plannedDate: '2026-10-01' }),
    task('today', { plannedDate: TODAY }), task('future', { plannedDate: '2026-11-06' }), task('undated', { plannedDate: null }),
    task('done', { completedAt: NOW - 100 }), task('deleted', { deletedAt: NOW - 100 }), task('archived', { archived: true }),
    task('project-archived', { projectId: 'archived-project' }),
    task('uncertain', { completionStatus: 'uncertain' }), task('locally-pending'), task('checked-today'),
    task('daily', { scheduleMode: 'daily', plannedDate: null }),
    task('daily-explicit', { scheduleMode: 'daily', plannedDate: null, dailyOverrideDate: '2026-11-04' })],
    projects: [{ id: 'archived-project', name: '已归档项目', archived: true }],
    checkins: [{ id: 'today-done', taskId: 'checked-today', day: TODAY, completedAt: NOW, source: 'manual' }] }).init();
  h.context.completionRequests['locally-pending'] = { body: { taskId: 'locally-pending', requestId: 'kept-completion' } };
  assert.deepEqual(plain(h.context.overdueCandidates().map(value => value.id)), ['past', 'older', 'daily-explicit']);
  assert.equal(h.mutations.length, 0);
});

test('a prompt requires confirmed online state and never competes with existing work or overlays', () => {
  const cached = harness().init(); cached.context.maybePromptOverdue();
  assert.equal(cached.node('overdue-dialog').open, false, 'a cached boot cannot offer a write');
  for (const blocked of ['disconnected', 'offline', 'busy', 'pending', 'dialog', 'navigation', 'hidden', 'completion', 'server-completion']) {
    const h = harness().init().fresh();
    if (blocked === 'disconnected') h.context.connected = false;
    if (blocked === 'offline') h.context.navigator.onLine = false;
    if (blocked === 'busy') h.context.busy = true;
    if (blocked === 'pending') h.context.pendingMutation = { path: '/api/stop', body: { requestId: 'kept-stop' } };
    if (blocked === 'dialog') h.node('existing-editor').showModal();
    if (blocked === 'navigation') h.node('existing-page').classList.add('is-navigation-open');
    if (blocked === 'hidden') h.context.document.visibilityState = 'hidden';
    if (blocked === 'completion') h.context.completingTasks.add('other');
    if (blocked === 'server-completion') h.context.state.tasks.push(task('pending-other', { completionStatus: 'pending' }));
    h.context.maybePromptOverdue();
    assert.equal(h.node('overdue-dialog').open, false, blocked);
    assert.equal(h.mutations.length, 0, blocked);
  }
  cached.fresh().context.maybePromptOverdue();
  assert.equal(cached.node('overdue-dialog').showCount, 1);
  cached.context.maybePromptOverdue(); assert.equal(cached.node('overdue-dialog').showCount, 1, 'a poll cannot stack the same prompt');
});

test('keeping dates suppresses repeat prompts across reloads and tabs, but the next day can ask again', () => {
  const storage = new Map(), first = harness({ storage }).init().fresh();
  first.context.maybePromptOverdue();
  assert.equal(storage.size, 0, 'merely displaying a prompt is not a decision');
  first.context.dismissOverduePrompt();
  assert.equal(first.context.readOverdueChoice(), TODAY);
  const second = harness({ storage }).init().fresh(); second.context.maybePromptOverdue();
  assert.equal(second.node('overdue-dialog').open, false);
  second.context.clock += DAY; second.fresh().context.maybePromptOverdue();
  assert.equal(second.node('overdue-dialog').open, true);
  assert.equal(second.offer().day, '2026-11-06');
  assert.equal(second.mutations.length, 0);
});

test('unavailable persistent storage falls back to this visit without losing the keep decision', () => {
  const h = harness({ storageFails: true }).init().fresh(); h.context.maybePromptOverdue(); h.context.dismissOverduePrompt();
  assert.equal(h.context.readOverdueChoice(), TODAY);
  h.context.maybePromptOverdue(); assert.equal(h.node('overdue-dialog').open, false);
  h.context.clock += DAY; h.fresh().context.maybePromptOverdue();
  assert.equal(h.node('overdue-dialog').showCount, 2);
});

test('a prior day confirmation cannot prompt after midnight until a new confirmed read', () => {
  const h = harness().init();
  h.run('overdueStateReady = true'); h.context.maybePromptOverdue();
  assert.equal(h.node('overdue-dialog').open, false, 'a readiness flag alone has no confirmed current-day read');
  h.fresh().context.maybePromptOverdue(); h.context.dismissOverduePrompt();
  assert.equal(h.node('overdue-dialog').showCount, 1);
  h.context.clock += DAY; h.context.maybePromptOverdue();
  assert.equal(h.node('overdue-dialog').open, false, 'old cached state cannot be reused as a new-day confirmation');
  assert.equal(h.node('overdue-dialog').showCount, 1);
  h.fresh().context.maybePromptOverdue();
  assert.equal(h.node('overdue-dialog').showCount, 2); assert.equal(h.offer().day, '2026-11-06');
});

test('ended recurrence stays explicit and untouched while eligible dates move without altering rules or time', async () => {
  const recurring = { frequency: 'day', interval: 1, basis: 'schedule', anchorDate: '2026-11-01', endDate: null };
  const expired = { ...recurring, endDate: '2026-11-04' };
  const h = harness({ tasks: [task('repeating', { scheduleMode: 'recurring', recurrence: recurring, quotaSeconds: 600,
      dueTime: '18:00', reminderRules: [{ id: 'relative', type: 'relative', minuteOffset: 15 }] }),
    task('expired', { scheduleMode: 'recurring', recurrence: expired }), task('once')],
    sessions: [{ id: 'running', taskId: 'repeating', start: NOW - 3600000, end: null }], activeSessionId: 'running' }).init().fresh();
  h.context.maybePromptOverdue();
  assert.deepEqual(plain(h.offer().moveIds), ['repeating', 'once']);
  assert.deepEqual(plain(h.offer().blockedIds), ['expired']);
  assert.match(h.node('overdue-list').innerHTML, /循环已结束/);
  const kept = plain({ sessions: h.context.state.sessions, active: h.context.state.activeSessionId,
    rule: h.context.state.tasks[0].recurrence, reminders: h.context.state.tasks[0].reminderRules, quota: h.context.state.tasks[0].quotaSeconds });
  await h.context.moveOverdueToToday();
  assert.equal(h.context.state.tasks.find(value => value.id === 'expired').plannedDate, '2026-11-04');
  assert.equal(h.context.state.tasks.find(value => value.id === 'repeating').plannedDate, TODAY);
  assert.deepEqual(plain({ sessions: h.context.state.sessions, active: h.context.state.activeSessionId,
    rule: h.context.state.tasks[0].recurrence, reminders: h.context.state.tasks[0].reminderRules, quota: h.context.state.tasks[0].quotaSeconds }), kept);
  assert.match(h.messages.at(-1).message, /已将 2 项.*另有 1 项循环已结束/);
  assert.equal(h.context.readOverdueChoice(), TODAY);
});

test('new tasks appearing after the offer never join its confirmed IDs', async () => {
  const h = harness().init().fresh(); h.context.maybePromptOverdue();
  h.context.state.tasks.push(task('not-offered'));
  await h.context.moveOverdueToToday();
  assert.deepEqual(h.mutations[0].body.taskIds, ['past']);
  assert.equal(h.context.state.tasks.find(value => value.id === 'not-offered').plannedDate, '2026-11-04');
});

test('a changed offered task requires a fresh check and another explicit confirmation before writing', async () => {
  const h = harness().init().fresh(); h.context.maybePromptOverdue(); h.context.state.tasks[0].title = '别处更新的任务';
  await h.context.moveOverdueToToday();
  assert.equal(h.mutations.length, 0); assert.equal(h.run('overdueNeedsRefresh'), true);
  assert.match(h.node('overdue-error').textContent, /清单已变化/);
  await h.context.moveOverdueToToday();
  assert.equal(h.reads(), 1); assert.equal(h.mutations.length, 0, 'refreshing cannot count as consent to the revised list');
  await h.context.moveOverdueToToday(); assert.equal(h.mutations.length, 1);
});

test('midnight requires a fresh day and confirmation instead of silently sending yesterday as today', async () => {
  const h = harness().init().fresh(); h.context.maybePromptOverdue(); h.context.clock += DAY;
  await h.context.moveOverdueToToday();
  assert.equal(h.mutations.length, 0); assert.equal(h.run('overdueNeedsRefresh'), true);
  assert.match(h.node('overdue-error').textContent, /进入新的一天/);
  await h.context.moveOverdueToToday();
  assert.equal(h.offer().day, '2026-11-06'); assert.equal(h.mutations.length, 0);
  await h.context.moveOverdueToToday();
  assert.equal(h.mutations[0].body.plannedDate, '2026-11-06');
});

test('101 tasks use confirmed sequential batches of 100 and 1 with updated revisions', async () => {
  const h = harness({ tasks: Array.from({ length: 101 }, (_, i) => task(`task-${i}`)) }).init().fresh();
  h.context.maybePromptOverdue(); await h.context.moveOverdueToToday();
  assert.deepEqual(h.mutations.map(value => value.body.taskIds.length), [100, 1]);
  assert.deepEqual(h.mutations.map(value => value.body.expectedRevision), [7, 8]);
  assert.equal(new Set(h.mutations.flatMap(value => value.body.taskIds)).size, 101);
  assert.ok(h.context.state.tasks.every(value => value.plannedDate === TODAY));
  assert.equal(h.offer(), null); assert.match(h.messages.at(-1).message, /已将 101 项/);
});

test('a later failed batch stops with accurate partial progress and needs a new explicit check', async () => {
  const h = harness({ tasks: Array.from({ length: 101 }, (_, i) => task(`task-${i}`)) }).init().fresh();
  h.outcome('rejected', 2); h.context.maybePromptOverdue(); await h.context.moveOverdueToToday();
  assert.deepEqual(h.mutations.map(value => value.body.taskIds.length), [100, 1]);
  assert.equal(h.context.state.tasks.filter(value => value.plannedDate === TODAY).length, 100);
  assert.equal(h.offer().doneIds.length, 100); assert.equal(h.context.readOverdueChoice(), null);
  assert.match(h.node('overdue-error').textContent, /已移 100 项，剩余 1 项尚未确认/);
  assert.equal(h.messages.some(value => /已将 101 项/.test(value.message)), false);
  await h.context.moveOverdueToToday();
  assert.equal(h.reads(), 1); assert.deepEqual(plain(h.offer().moveIds), ['task-100']); assert.equal(h.mutations.length, 2);
  await h.context.moveOverdueToToday();
  assert.ok(h.context.state.tasks.every(value => value.plannedDate === TODAY));
});

test('a lost response confirms the original UUID before continuing to another batch', async () => {
  const h = harness({ tasks: Array.from({ length: 101 }, (_, i) => task(`task-${i}`)) }).init().fresh();
  h.outcome('uncertain', 1); h.context.maybePromptOverdue(); await h.context.moveOverdueToToday();
  const pending = h.context.pendingMutation, original = plain(pending.body);
  assert.equal(h.mutations.length, 1); assert.equal(h.offer().doneIds.length, 0);
  assert.equal(h.context.readOverdueChoice(), null); assert.match(h.node('overdue-error').textContent, /尚未确认/);
  h.outcome('success'); await h.context.moveOverdueToToday();
  assert.equal(h.retries[0], pending); assert.deepEqual(pending.body, original);
  assert.equal(h.attempts[1].body.requestId, original.requestId);
  assert.equal(h.mutations.length, 2); assert.equal(h.attempts.length, 3);
  assert.ok(h.context.state.tasks.every(value => value.plannedDate === TODAY));
});

test('an old pending receipt retains its old day and UUID across midnight, then stops for a new-day check', async () => {
  const h = harness({ tasks: Array.from({ length: 101 }, (_, i) => task(`task-${i}`)) }).init().fresh();
  h.outcome('uncertain', 1, true); h.context.maybePromptOverdue(); await h.context.moveOverdueToToday();
  const pending = h.context.pendingMutation, original = plain(pending.body);
  assert.equal(h.context.state.revision, 8, 'the server can have saved before a response is lost');
  h.context.clock += DAY; h.outcome('success'); await h.context.moveOverdueToToday();
  assert.equal(h.retries[0], pending); assert.deepEqual(pending.body, original);
  assert.equal(h.attempts[1].body.plannedDate, TODAY); assert.equal(h.attempts[1].body.expectedRevision, 7);
  assert.equal(h.mutations.length, 1, 'the remainder cannot be assigned to yesterday after confirmation');
  assert.equal(h.run('overdueNeedsRefresh'), true); assert.equal(h.offer().doneIds.length, 100);
  await h.context.moveOverdueToToday();
  assert.equal(h.offer().day, '2026-11-06'); assert.equal(h.offer().moveIds.length, 101);
  assert.equal(h.mutations.length, 1, 'the refreshed list still needs another explicit confirmation');
});

test('repeated confirmation and keep actions cannot interrupt an in-flight batch or create another request', async () => {
  const h = harness().init().fresh(); h.outcome('held', 1); h.context.maybePromptOverdue();
  h.node('overdue-confirm').focus();
  const result = h.context.moveOverdueToToday();
  assert.equal(h.run('overdueMoving'), true);
  assert.equal(h.node('overdue-confirm').disabled, false, 'an in-flight primary remains natively focusable');
  assert.equal(h.node('overdue-confirm').getAttribute('aria-disabled'), 'true');
  assert.equal(h.node('overdue-dialog').getAttribute('aria-busy'), 'true');
  assert.equal(h.context.document.activeElement, h.node('overdue-confirm'), 'native disabling must not lose focus');
  assert.equal(h.node('overdue-keep').disabled, true); assert.equal(h.node('close-overdue').disabled, true);
  h.context.dismissOverduePrompt(); assert.equal(h.node('overdue-dialog').open, true);
  await h.context.moveOverdueToToday(); await h.context.moveOverdueToToday();
  assert.equal(h.mutations.length, 1); assert.equal(h.attempts.length, 1); assert.equal(h.retries.length, 0);
  h.release(); await result; assert.equal(h.node('overdue-dialog').open, false);
});

test('blocked-only and empty lists never claim or write a date change', async () => {
  const h = harness({ tasks: [task('expired', { scheduleMode: 'recurring', recurrence: {
    frequency: 'day', interval: 1, basis: 'schedule', anchorDate: '2026-11-01', endDate: '2026-11-04' } })] }).init().fresh();
  h.context.maybePromptOverdue(); assert.equal(h.offer().moveIds.length, 0);
  await h.context.moveOverdueToToday();
  assert.equal(h.mutations.length, 0); assert.equal(h.context.taskFilter, 'all'); assert.equal(h.context.taskDateFilter, 'overdue');
  assert.equal(h.node('overdue-dialog').open, false);
  const empty = harness({ tasks: [] }).init().fresh(); empty.context.maybePromptOverdue();
  assert.equal(empty.node('overdue-dialog').open, false); assert.equal(empty.storage.size, 0); assert.equal(empty.mutations.length, 0);
});
