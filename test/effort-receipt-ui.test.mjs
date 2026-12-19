import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { browserHelpers, browserContext } from './browser-helpers.mjs';
import { initialState, normalizeState, applyAction } from '../src/core.js';

// Executes the shipped acknowledgement/controller with confirmed synthetic
// records. Browser layout, live services and iPhone behavior are separate proof.
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const at = value => Date.parse(`${value}+08:00`);
const NOW = at('2026-11-05T10:18:00');
const MINUTE = 60_000, DAY = 86_400_000;
const plain = value => JSON.parse(JSON.stringify(value));
function section(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `shipping section exists: ${start}`);
  return source.slice(from, to);
}
const task = (id, extra = {}) => ({ id, source: 'manual', title: `任务${id}`, priority: 4,
  quotaSeconds: 0, scheduleMode: 'date', plannedDate: '2026-11-05', createdAt: NOW - 20 * DAY,
  completedAt: null, deletedAt: null, archived: false, ...extra });
const session = (id, taskId, categoryId, start, end) => ({ id, taskId, categoryId, start: at(start), end: end === null ? null : at(end) });
const closed = () => session('just-stopped', 'read', 'reading', '2026-11-05T10:00:00', '2026-11-05T10:18:00');
function baseState(extra = {}) {
  return normalizeState({ ...initialState(), revision: 7,
    tasks: [task('read', { title: '读几页喜欢的书', categoryId: 'now-other' }), task('language'), task('other')],
    categories: [{ id: 'reading', name: '阅读与学习', quotaSeconds: 1800, createdAt: NOW - 20 * DAY },
      { id: 'now-other', name: '后来改的分类', quotaSeconds: 0, createdAt: NOW - 20 * DAY }],
    sessions: [closed()], activeSessionId: null, ...extra }, NOW);
}

function harness({ data = baseState(), pending = null } = {}) {
  const nodes = new Map(), timers = new Map(), microtasks = [], messages = [], writes = [], attempts = [], editors = [], storage = new Map();
  const documentHandlers = {};
  const document = { activeElement: null,
    addEventListener(type, callback) { (documentHandlers[type] ||= []).push(callback); },
    emit(type, event) { for (const callback of documentHandlers[type] || []) callback(event); } };
  class Node {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase(); this.id = id; this.children = []; this.parentElement = null;
      this.hidden = false; this.inert = false; this.open = false; this.disabled = false; this.dataset = {};
      this.textContent = ''; this.innerHTML = ''; this.attributes = new Map(); this.handlers = {};
      const classes = new Set();
      this.classList = { add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value),
        toggle(value, enabled = !classes.has(value)) { enabled ? classes.add(value) : classes.delete(value); } };
    }
    append(...children) { for (const node of children) { node.remove(); node.parentElement = this; this.children.push(node); } }
    remove() { if (this.parentElement) this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1); this.parentElement = null; }
    get isConnected() { return this === document.body || !!this.parentElement?.isConnected; }
    setAttribute(key, value) { this.attributes.set(key, String(value)); }
    getAttribute(key) { return this.attributes.get(key) ?? null; }
    removeAttribute(key) { this.attributes.delete(key); }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
    matches(selector) {
      return selector.split(',').some(raw => {
        const part = raw.trim();
        if (part === '*') return true;
        if (part === '[hidden]') return this.hidden;
        if (part === '[inert]') return this.inert;
        if (part === '[data-edit-task]') return Object.hasOwn(this.dataset, 'editTask');
        if (part === 'dialog[open]') return this.tagName === 'DIALOG' && this.open;
        if (part.startsWith('.')) return this.classList.contains(part.slice(1));
        if (part.startsWith('#')) return this.id === part.slice(1);
        return this.tagName === part.toUpperCase();
      });
    }
    closest(selector) { for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node; return null; }
    querySelectorAll(selector) { return this.children.flatMap(node => [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)]); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    addEventListener(type, callback) { (this.handlers[type] ||= []).push(callback); }
    emit(type, extra = {}) { for (const callback of this.handlers[type] || []) callback({ target: this, preventDefault() {}, ...extra }); }
    focus() { if (this.isConnected && !this.disabled && !this.closest('[hidden], [inert]')) document.activeElement = this; }
  }
  const body = new Node('body'); document.body = body;
  document.querySelectorAll = selector => body.querySelectorAll(selector);
  document.querySelector = selector => body.querySelector(selector);
  const add = (tag, id, parent = body) => { const node = new Node(tag, id); parent.append(node); nodes.set(id, node); return node; };
  const panel = add('section', 'panel-today'), heading = add('h1', 'today-heading', panel), trigger = add('button', 'stop-timer', panel);
  trigger.focus();
  const notice = add('div', 'celebration'); notice.hidden = true;
  for (const id of ['celebration-title', 'celebration-copy', 'celebration-error']) add('p', id, notice);
  const note = add('button', 'celebration-add-progress', notice);
  add('details', 'task-comments-fold'); add('textarea', 'task-comment-text');
  const taskEditors = [], pages = [];
  const undo = add('button', 'celebration-undo', notice), edit = add('button', 'celebration-edit-time', notice), close = add('button', 'close-celebration', notice);
  add('p', 'feedback', panel);
  let timerId = 0, requestId = 0, mode = 'success';
  let server = plain(data);
  const handled = new Set();
  const context = browserContext({
    ...browserHelpers,
    document, navigator: { onLine: true }, activePanel: 'today', state: plain(data), connected: true, busy: false,
    pendingMutation: pending ? plain(pending) : null, PENDING_KEY: 'pending', feedbackTimeout: null,
    celebrationTimeout: null, celebrationCompletion: null, celebrationReturnFocus: null, celebrationInteracting: false,
    DAY, ZONE_OFFSET: 8 * 3_600_000, clock: NOW, now: () => context.clock,
    localDate: (stamp = context.clock) => new Date(stamp + 8 * 3_600_000).toISOString().slice(0, 10),
    durationText(seconds) { seconds = Math.max(0, Math.floor(seconds)); const minutes = Math.floor(seconds / 60); return seconds < 60 ? `${seconds} 秒` : minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ''}`; },
    $: id => nodes.get(id) || null,
    taskFor: id => context.state.tasks.find(value => value.id === id),
    crypto: { randomUUID: () => `synthetic-stop-${++requestId}` },
    writeStorage: (key, value) => value === null ? storage.delete(key) : storage.set(key, plain(value)),
    renderControls() { if (typeof context.renderCelebration === 'function') context.renderCelebration(); }, renderConnection() {},
    feedback: (message, error = false) => { messages.push({ message, error }); nodes.get('feedback').textContent = message; nodes.get('feedback').hidden = false; },
    uncertainOutcome: error => error.definitive !== true,
    adoptState: value => { context.state = plain(value); },
    loadState: async () => { context.state = plain(server); return true; },
    openSessionEditor: value => { editors.push(plain(value)); },
    editingTaskId: null,
    openTaskEditor: id => { taskEditors.push(id); },
    openSecondaryPage: node => { pages.push(node.id); },
    setTimeout: (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; },
    clearTimeout: id => timers.delete(id), queueMicrotask: callback => microtasks.push(callback),
    api: async (path, payload) => {
      attempts.push({ path, body: plain(payload) });
      assert.equal(path, '/api/stop', 'these receipt tests never issue a task or model mutation');
      if (mode === 'rejected') { const error = new Error('Synthetic version conflict'); error.status = 409; error.definitive = true; throw error; }
      if (!handled.has(payload.requestId)) {
        applyAction(server, 'stop', payload, context.clock, payload.requestId);
        handled.add(payload.requestId); writes.push(plain(payload));
      }
      if (mode === 'uncertain') { const error = new Error('Synthetic lost response'); error.kind = 'network'; throw error; }
      return plain(server);
    },
  });
  return { context, nodes, add, panel, heading, trigger, notice, undo, edit, note, close, taskEditors, pages, timers, messages, writes, attempts, editors, storage,
    run: code => vm.runInContext(code, context),
    mode: value => { mode = value; },
    server: () => server,
    setServer: value => { server = plain(value); },
    init() {
      vm.runInContext(section('  function latestUndoableCompletion(', '  async function completeTask(')
        + section('  async function mutate(', '  function renderConnection(')
        + section('  $("close-celebration").addEventListener(', '  $("close-review-action").addEventListener('), context);
      return this;
    },
    flush: () => { for (let count = 0; microtasks.length && count < 30; count++) microtasks.shift()(); },
  };
}

test('a partial segment is recognised without a checkin or quota completion and never changes business records', () => {
  const h = harness().init(), before = plain(h.context.state);
  const receipt = plain(h.context.effortReceiptFor('just-stopped'));
  assert.equal(receipt.seconds, 18 * 60);
  assert.equal(receipt.weekSeconds, 18 * 60);
  assert.equal(receipt.categoryId, 'reading');
  assert.equal(receipt.scopeLabel, '阅读与学习', 'the task’s present category cannot reassign its recorded time');
  assert.match(receipt.title, /18 分钟/);
  assert.match(receipt.copy, /本周/);
  assert.match(receipt.title, /阅读与学习/);
  assert.deepEqual(plain(h.context.state), before);
  assert.equal(h.context.state.checkins.length, 0);
});

test('a shared category counts its recorded members once and excludes current membership guesses', () => {
  const current = closed(), earlier = session('earlier', 'language', 'reading', '2026-11-03T09:00:00', '2026-11-03T09:35:00');
  const h = harness({ data: baseState({ sessions: [current, earlier, plain(earlier),
    session('other-category', 'read', 'now-other', '2026-11-03T08:00:00', '2026-11-03T08:20:00'),
    session('no-category', 'language', null, '2026-11-03T10:00:00', '2026-11-03T10:20:00')] }) }).init();
  assert.equal(h.context.effortReceiptFor(current.id).weekSeconds, 53 * 60);
});

test('uncategorized receipts accumulate the original task across its recorded categories', () => {
  const current = { ...closed(), categoryId: null };
  const h = harness({ data: baseState({ sessions: [current,
    session('old-category', 'read', 'reading', '2026-11-03T08:00:00', '2026-11-03T08:12:00'),
    session('different-task', 'language', null, '2026-11-03T09:00:00', '2026-11-03T09:40:00')] }) }).init();
  const receipt = h.context.effortReceiptFor(current.id);
  assert.equal(receipt.weekSeconds, 30 * 60);
  assert.equal(receipt.scopeLabel, '读几页喜欢的书');
});

test('migrated task-budget time carries over only before migration on that day and is never counted twice', () => {
  const data = baseState({ sessions: [closed(),
    session('carry', 'read', null, '2026-11-05T08:00:00', '2026-11-05T09:30:00'),
    session('yesterday', 'read', null, '2026-11-04T08:00:00', '2026-11-04T08:30:00'),
    session('wrong-task', 'other', null, '2026-11-05T08:00:00', '2026-11-05T08:30:00'),
  ] });
  data.categories.find(row => row.id === 'reading').carryover = { taskId: 'read', before: at('2026-11-05T09:00:00') };
  const h = harness({ data }).init();
  assert.equal(h.context.effortReceiptFor('just-stopped').weekSeconds, 78 * 60);
});

test('the Beijing week boundary clips history and an exact-midnight stop belongs to its closing week', () => {
  const end = at('2026-11-02T00:00:00'), current = { ...closed(), start: end - 18 * MINUTE, end };
  const h = harness({ data: baseState({ sessions: [current,
    session('last-week', 'language', 'reading', '2026-10-28T09:00:00', '2026-10-28T09:20:00'),
    session('this-week', 'language', 'reading', '2026-11-02T00:00:00', '2026-11-02T00:10:00')] }) }).init();
  const receipt = h.context.effortReceiptFor(current.id);
  assert.equal(receipt.weekLabel, '10月26日—11月1日');
  assert.equal(receipt.weekSeconds, 38 * 60);
  current.end += 10_000;
  const next = harness({ data: baseState({ sessions: [current] }) }).init().context.effortReceiptFor(current.id);
  assert.equal(next.weekLabel, '本周');
  assert.equal(next.seconds, 18 * 60 + 10);
  assert.equal(next.weekSeconds, 10, 'only the part falling in the new week contributes to its total');
});

test('totals are clipped through the acknowledged end and do not absorb later or still-running time', () => {
  const current = closed(), h = harness({ data: baseState({ sessions: [current,
    session('running-earlier', 'language', 'reading', '2026-11-05T09:50:00', null),
    session('running-later', 'language', 'reading', '2026-11-05T10:20:00', null),
    session('future-ended', 'language', 'reading', '2026-11-05T10:20:00', '2026-11-05T10:40:00')] }) }).init();
  assert.equal(h.context.effortReceiptFor(current.id).weekSeconds, (18 + 28) * 60);
  h.context.clock += 3 * DAY;
  assert.equal(h.context.effortReceiptFor(current.id).weekSeconds, (18 + 28) * 60, 'the old receipt uses its own cutoff, not the client’s new clock');
});

test('open, missing, zero, subsecond or malformed segments do not receive invented positive duration', () => {
  for (const change of [{ end: null }, { end: undefined }, { end: NaN }, { start: NaN },
    { end: closed().start }, { end: closed().start + 999 }, { end: closed().start - 1000 }]) {
    const h = harness().init(); h.context.state.sessions = [{ ...closed(), ...change }];
    assert.equal(h.context.effortReceiptFor('just-stopped'), null, JSON.stringify(change));
    assert.equal(h.context.showEffortReceipt('just-stopped'), false);
    assert.equal(h.notice.hidden, true);
  }
  assert.equal(harness().init().context.effortReceiptFor('missing'), null);
});

test('a stop request captures its session ID outside the mutation body and only announces after confirmation', async () => {
  const current = { ...closed(), end: null }, h = harness({ data: baseState({ sessions: [current], activeSessionId: current.id }) }).init();
  const beforeCheckins = plain(h.context.state.checkins);
  assert.equal(await h.context.mutate('/api/stop', { expectedRevision: 7 }, '这段用时已记录。'), true);
  assert.deepEqual(h.attempts, [{ path: '/api/stop', body: { expectedRevision: 7, requestId: 'synthetic-stop-1' } }]);
  assert.equal(h.writes.length, 1);
  assert.equal(h.context.state.sessions[0].end, NOW);
  assert.equal(h.context.state.activeSessionId, null);
  assert.equal(h.notice.hidden, false);
  assert.equal(h.notice.dataset.kind, 'effort');
  assert.equal(h.undo.hidden, true);
  assert.equal(h.context.celebrationCompletion, null, 'stopping never pretends to complete the task');
  assert.equal(h.edit.hidden, false);
  assert.equal(h.edit.getAttribute('aria-disabled'), 'false');
  assert.equal(h.messages.length, 0, 'the receipt replaces the generic success banner');
  assert.deepEqual(plain(h.context.state.checkins), beforeCheckins);
  assert.equal(h.storage.has('pending'), false);
});

test('a lost response keeps the original stop metadata and UUID without celebrating the refreshed state', async () => {
  const current = { ...closed(), end: null }, h = harness({ data: baseState({ sessions: [current], activeSessionId: current.id }) }).init();
  h.mode('uncertain');
  assert.equal(await h.context.mutate('/api/stop', { expectedRevision: 7 }, '这段用时已记录。'), false);
  assert.equal(h.context.state.activeSessionId, null, 'readback may already know the stop happened');
  assert.equal(h.context.state.sessions[0].end, NOW);
  assert.equal(h.notice.hidden, true, 'an uncertain write does not become confirmed encouragement');
  const pending = plain(h.context.pendingMutation);
  assert.equal(pending.stopReceiptSessionId, current.id);
  assert.equal(h.storage.get('pending').stopReceiptSessionId, current.id);
  assert.equal('stopReceiptSessionId' in pending.body, false);
  h.mode('success'); assert.equal(await h.context.sendPendingMutation(), true);
  assert.equal(h.writes.length, 1);
  assert.deepEqual(h.attempts[1], h.attempts[0]);
  assert.equal(h.notice.hidden, false);
  assert.equal(h.run('celebrationEffort.sessionId'), current.id);
});

test('restoring an uncertain request cannot stop or credit a newer active session on confirmation', async () => {
  const current = { ...closed(), end: null }, first = harness({ data: baseState({ sessions: [current], activeSessionId: current.id }) }).init();
  first.mode('uncertain'); await first.context.mutate('/api/stop', { expectedRevision: 7 }, '这段用时已记录。');
  const pending = plain(first.context.pendingMutation);
  const next = session('newer', 'language', 'reading', '2026-11-05T10:19:00', null);
  first.server().sessions.push(next); first.server().activeSessionId = next.id; first.server().revision++;
  first.mode('success');
  const restored = harness({ data: first.server(), pending }).init();
  restored.context.api = first.context.api;
  assert.equal(await restored.context.sendPendingMutation(), true);
  assert.equal(first.writes.length, 1);
  assert.equal(restored.context.state.activeSessionId, next.id);
  assert.equal(restored.context.state.sessions.find(row => row.id === next.id).end, null);
  assert.equal(restored.run('celebrationEffort.sessionId'), current.id);
  assert.equal(restored.run('celebrationEffort.weekSeconds'), 18 * 60, 'later current work does not inflate the old stop receipt');
  assert.deepEqual(first.attempts[1], first.attempts[0]);
});

test('a definitive failure clears pending work and leaves success feedback hidden', async () => {
  const current = { ...closed(), end: null }, h = harness({ data: baseState({ sessions: [current], activeSessionId: current.id }) }).init();
  h.mode('rejected'); assert.equal(await h.context.mutate('/api/stop', { expectedRevision: 7 }, '已记录'), false);
  assert.equal(h.context.pendingMutation, null);
  assert.equal(h.notice.hidden, true);
  assert.equal(h.writes.length, 0);
  assert.equal(h.messages.at(-1).error, true);
});

test('legacy pending requests without session metadata retain only their original generic success', async () => {
  const current = { ...closed(), end: null }, h = harness({ data: baseState({ sessions: [current], activeSessionId: current.id }),
    pending: { path: '/api/stop', body: { expectedRevision: 7, requestId: 'legacy-request' }, successMessage: '这段用时已记录。' } }).init();
  assert.equal(await h.context.sendPendingMutation(), true);
  assert.equal(h.notice.hidden, true);
  assert.equal(h.messages.at(-1).message, '这段用时已记录。');
});

test('outside clicks dismiss an effort receipt without consuming the underlying action or changing records', () => {
  const h = harness().init(), before = plain(h.context.state);
  h.context.showEffortReceipt('just-stopped');
  h.context.document.emit('click', { target: h.edit });
  assert.equal(h.notice.hidden, false, 'clicks inside the receipt are left to its own controls');
  const outside = h.add('button', 'another-task', h.panel); let activated = 0;
  outside.addEventListener('click', () => activated++); outside.focus();
  h.context.document.emit('click', { target: outside,
    preventDefault() { assert.fail('outside dismissal must not consume the page action'); },
    stopPropagation() { assert.fail('outside dismissal must not block other controls'); } });
  outside.emit('click'); h.flush();
  assert.equal(h.notice.hidden, true);
  assert.equal(activated, 1);
  assert.equal(h.context.document.activeElement, outside, 'dismissal must not steal the new focus');
  assert.equal(h.timers.size, 0);
  assert.deepEqual(plain(h.context.state), before);
  assert.equal(h.writes.length, 0);
});

test('touch-style outside dismissal never restores the old timer button or cancels uncertain work', () => {
  const h = harness().init(); h.context.showEffortReceipt('just-stopped'); h.close.focus();
  const pending = { path: '/api/start', body: { requestId: 'uncertain-start', expectedRevision: 7 } };
  h.context.pendingMutation = pending;
  h.trigger.focus = () => assert.fail('an outside tap must not restore the old control');
  h.context.document.emit('click', { target: h.panel }); h.flush();
  assert.equal(h.notice.hidden, true);
  assert.equal(h.context.pendingMutation, pending);
  assert.equal(h.writes.length, 0);
});

test('the same acknowledged span is announced once while correction opens that exact record, preserving other work', () => {
  const next = session('other-running', 'language', 'reading', '2026-11-05T10:19:00', null);
  const h = harness({ data: baseState({ sessions: [closed(), next], activeSessionId: next.id }) }).init();
  const before = plain(h.context.state);
  assert.equal(h.context.showEffortReceipt('just-stopped'), true);
  assert.equal(h.context.showEffortReceipt('just-stopped'), false);
  h.edit.focus(); h.edit.emit('click');
  assert.deepEqual(h.editors, [{ sessionId: 'just-stopped' }]);
  assert.equal(h.notice.hidden, true);
  assert.deepEqual(plain(h.context.state), before);
  assert.equal(h.writes.length, 0);
  assert.equal(h.context.state.activeSessionId, next.id);
});

test('a busy, pending, disconnected or offline correction stays focusable without opening or mutating', () => {
  for (const blocked of ['busy', 'pending', 'disconnected', 'offline']) {
    const h = harness().init(); h.context.showEffortReceipt('just-stopped'); h.edit.focus();
    if (blocked === 'busy') h.context.busy = true;
    if (blocked === 'pending') h.context.pendingMutation = { path: '/api/start', body: { requestId: 'other' } };
    if (blocked === 'disconnected') h.context.connected = false;
    if (blocked === 'offline') h.context.navigator.onLine = false;
    h.context.renderCelebration(); h.edit.emit('click');
    assert.equal(h.edit.disabled, false, blocked);
    assert.equal(h.edit.getAttribute('aria-disabled'), 'true', blocked);
    assert.equal(h.context.document.activeElement, h.edit, blocked);
    assert.equal(h.editors.length, 0, blocked);
    assert.equal(h.writes.length, 0, blocked);
  }
});

test('a corrected or removed record retires stale feedback instead of keeping an old achievement visible', () => {
  for (const change of ['start', 'end', 'task', 'category', 'removed']) {
    const h = harness().init(); h.context.showEffortReceipt('just-stopped');
    if (change === 'removed') h.context.state.sessions = [];
    else { const row = h.context.state.sessions[0];
      if (change === 'start') row.start += MINUTE;
      if (change === 'end') row.end += MINUTE;
      if (change === 'task') row.taskId = 'other';
      if (change === 'category') row.categoryId = null;
    }
    h.context.renderCelebration();
    assert.equal(h.notice.hidden, true, change);
    assert.equal(h.run('celebrationEffort'), null, change);
  }
});

test('the effort variant reuses the interactive toast and leaves regular completion undo intact', () => {
  const h = harness().init(), page = h.add('details', 'today-tasks-details', h.panel); page.classList.add('is-navigation-open');
  h.notice.inert = true;
  h.context.showEffortReceipt('just-stopped');
  assert.equal(h.notice.parentElement, page);
  assert.equal(h.notice.inert, false);
  assert.equal(h.context.document.activeElement, h.trigger);
  const completed = h.context.state.tasks[0];
  h.context.state.checkins.push({ id: 'done', taskId: completed.id, source: 'manual', before: {}, after: {} });
  h.context.celebrate(completed);
  assert.equal(h.notice.dataset.kind, 'completion');
  assert.equal(h.edit.hidden, true);
  assert.equal(h.undo.hidden, false);
  assert.equal(h.context.celebrationCompletion.checkinId, 'done');
  assert.equal(h.run('celebrationEffort'), null);
});

test('untrusted labels remain literal and long labels do not create unreadable receipt prose', () => {
  const h = harness().init(); h.context.state.categories[0].name = '<img src=x onerror=alert(1)>';
  h.context.showEffortReceipt('just-stopped');
  assert.match(h.nodes.get('celebration-title').textContent, /<img src=x onerror=alert\(1\)>/);
  assert.equal(h.nodes.get('celebration-title').innerHTML, '');
  h.context.state.categories[0].name = '长'.repeat(100);
  assert.equal(h.context.effortReceiptFor('just-stopped').scopeLabel, '这个项目');
});

test('optional progress opens the stopped task’s existing composer without creating a record', () => {
  const h = harness().init(), before = plain(h.context.state);
  h.context.showEffortReceipt('just-stopped');
  assert.equal(h.note.hidden, false);
  h.note.emit('click');
  assert.deepEqual(h.taskEditors, ['read']);
  assert.deepEqual(h.pages, ['task-comments-fold']);
  assert.equal(h.nodes.get('task-comments-fold')._effortReturn.closeEditor, true);
  assert.equal(h.nodes.get('task-comments-fold')._effortReturn.taskId, 'read');
  assert.equal(h.context.document.activeElement, h.nodes.get('task-comment-text'));
  assert.equal(h.notice.hidden, true);
  assert.equal(h.writes.length, 0);
  assert.deepEqual(plain(h.context.state), before);
});

test('the progress action respects pending work and never opens an ineligible task or replaces another draft', () => {
  for (const blocked of ['busy', 'pending', 'offline', 'disconnected', 'deleted', 'archived', 'project-archived', 'other-dialog']) {
    const h = harness().init(); h.context.showEffortReceipt('just-stopped');
    if (blocked === 'busy') h.context.busy = true;
    if (blocked === 'pending') h.context.pendingMutation = { path: '/api/start', body: { requestId: 'keep-me' } };
    if (blocked === 'offline') h.context.navigator.onLine = false;
    if (blocked === 'disconnected') h.context.connected = false;
    if (blocked === 'deleted') h.context.state.tasks[0].deletedAt = NOW;
    if (blocked === 'archived') h.context.state.tasks[0].archived = true;
    if (blocked === 'project-archived') h.context.state.tasks[0].projectArchived = true;
    if (blocked === 'other-dialog') { const modal = h.add('dialog', 'other-editor'); modal.open = true; }
    h.context.renderCelebration(); h.note.emit('click');
    assert.equal(h.taskEditors.length, 0, blocked);
    assert.equal(h.pages.length, 0, blocked);
    assert.equal(h.writes.length, 0, blocked);
  }
});

test('completion feedback hides the optional stop progress action', () => {
  const h = harness().init(); h.context.showEffortReceipt('just-stopped');
  assert.equal(h.note.hidden, false);
  h.context.celebrate(h.context.state.tasks[0]);
  assert.equal(h.note.hidden, true);
});

test('the existing stopped task editor keeps its unsaved draft when opening progress', () => {
  const h = harness().init(), modal = h.add('dialog', 'task-editor');
  modal.open = true; h.context.editingTaskId = 'read';
  h.context.showEffortReceipt('just-stopped'); h.note.emit('click');
  assert.equal(h.taskEditors.length, 0, 'do not reset the task editor or its draft');
  assert.deepEqual(h.pages, ['task-comments-fold']);
  assert.equal(h.nodes.get('task-comments-fold')._effortReturn.closeEditor, false);
});
