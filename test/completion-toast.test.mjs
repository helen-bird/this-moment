import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { browserHelpers, browserContext } from './browser-helpers.mjs';

// Exercise the shipping toast and event handlers with confirmed synthetic state.
// This models ownership, inert/focus and the existing same-request mutation
// boundary; screenshots, Safari and real-device behavior are separate checks.
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function section(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `shipping section exists: ${start}`);
  return source.slice(from, to);
}
const plain = value => JSON.parse(JSON.stringify(value));
const task = (id = 'local', extra = {}) => ({ id, source: 'manual', title: `任务${id}`, completedAt: 100, ...extra });
const checkin = (id = 'completion', taskId = 'local', extra = {}) => ({ id, taskId, source: 'manual', day: '2026-11-11', completedAt: 100,
  before: { completedAt: null }, after: { completedAt: 100 }, ...extra });

function harness(extra = {}) {
  const timers = new Map(), microtasks = [], mutations = [], retryRequests = [], attempts = [];
  const documentHandlers = {};
  const document = { activeElement: null,
    addEventListener(type, callback) { (documentHandlers[type] ||= []).push(callback); },
    emit(type, event) { for (const callback of documentHandlers[type] || []) callback(event); } };
  class Node {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase(); this.id = id; this.children = []; this.parentElement = null;
      this.hidden = false; this.inert = false; this.disabled = false; this.open = false; this.dataset = {};
      this.textContent = ''; this.handlers = {}; this.attributes = new Map(); const classes = new Set();
      this.classList = { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) };
    }
    append(...nodes) {
      for (const node of nodes) { node.remove(); node.parentElement = this; this.children.push(node); }
    }
    remove() {
      if (this.parentElement) this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1);
      this.parentElement = null;
    }
    get isConnected() { return this === document.body || !!this.parentElement?.isConnected; }
    get disabled() { return this._disabled || false; }
    set disabled(value) {
      this._disabled = !!value;
      // Chromium drops focus when a focused native button becomes disabled.
      if (this._disabled && document.activeElement === this) document.body.focus();
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
    matches(selector) {
      return selector.split(',').some(raw => {
        const part = raw.trim(), space = part.lastIndexOf(' ');
        if (space >= 0) return this.matches(part.slice(space + 1)) && !!this.parentElement?.closest(part.slice(0, space));
        if (part === '*') return true;
        if (part === '[hidden]') return this.hidden;
        if (part === '[inert]') return this.inert;
        if (part === '[data-edit-task]') return Object.hasOwn(this.dataset, 'editTask');
        if (part.startsWith('.')) return this.classList.contains(part.slice(1));
        if (part.startsWith('#')) return this.id === part.slice(1);
        if (part === 'dialog[open]') return this.tagName === 'DIALOG' && this.open;
        return this.tagName === part.toUpperCase();
      });
    }
    closest(selector) { for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node; return null; }
    querySelectorAll(selector) { return this.children.flatMap(node => [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)]); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    addEventListener(type, handler) { (this.handlers[type] ||= []).push(handler); }
    emit(type, event = {}) { for (const handler of this.handlers[type] || []) handler({ type, target: this, ...event }); }
    focus() {
      if (!this.isConnected || this.disabled || this.closest('[hidden], [inert]')) return;
      const previous = document.activeElement; document.activeElement = this;
      for (let node = previous; node; node = node.parentElement) node.emit('focusout', { target: previous, relatedTarget: this });
      for (let node = this; node; node = node.parentElement) node.emit('focusin', { target: this, relatedTarget: previous });
    }
  }
  const body = new Node('body'); document.body = body;
  document.querySelectorAll = selector => body.querySelectorAll(selector);
  document.querySelector = selector => body.querySelector(selector);
  const add = (tag, id, parent = body) => { const node = new Node(tag, id); parent.append(node); return node; };
  const panel = add('section', 'panel-today'), heading = add('h1', 'today-heading', panel);
  const trigger = add('button', 'task-trigger', panel); trigger.dataset.editTask = 'local'; trigger.focus();
  const notice = add('div', 'celebration'); notice.hidden = true;
  for (const id of ['celebration-title', 'celebration-copy', 'celebration-error']) add('p', id, notice);
  const undo = add('button', 'celebration-undo', notice), close = add('button', 'close-celebration', notice);
  add('p', 'feedback', panel);
  let timerId = 0, mutationOutcome = 'success', finishResponse = null;
  const context = browserContext({
    ...browserHelpers,
    document, navigator: { onLine: true }, activePanel: 'today', celebrationTimeout: null, celebrationCompletion: null,
    celebrationReturnFocus: null, celebrationInteracting: false, connected: true, busy: false, pendingMutation: null,
    state: { tasks: [task()], checkins: [checkin()], sessions: [{ id: 'kept-time', start: 1, end: 2 }], revision: 7,
      insights: [{ id: 'fixed-report', output: { adjustments: ['保留原建议'] } }], ...extra },
    $: id => [body, ...body.querySelectorAll('*')].find(node => node.id === id) || null,
    taskFor: id => context.state.tasks.find(item => item.id === id),
    localDate: () => '2026-11-11',
    clearTimeout: id => timers.delete(id),
    setTimeout: (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; },
    queueMicrotask: callback => microtasks.push(callback),
    mutate: async (path, payload, message) => {
      mutations.push({ path, body: plain(payload), message });
      context.pendingMutation = { path, body: { ...payload, requestId: `same-request-${mutations.length}` }, successMessage: message };
      return perform(context.pendingMutation);
    },
    sendPendingMutation: async () => { retryRequests.push(context.pendingMutation); return perform(context.pendingMutation); },
  });
  async function perform(request) {
    context.busy = true; attempts.push(plain(request));
    try {
      if (mutationOutcome === 'held') await new Promise(resolve => { finishResponse = resolve; });
      if (mutationOutcome === 'uncertain') return false;
      if (mutationOutcome === 'rejected') { context.pendingMutation = null; return false; }
      const original = context.state.checkins.find(row => row.id === request.body.checkinId);
      if (original) original.undoneAt = 200;
      context.state.revision++; context.pendingMutation = null; return true;
    } finally { context.busy = false; }
  }
  vm.runInContext(section('  function latestUndoableCompletion(', '  async function completeTask(')
    + section('  $("close-celebration").addEventListener(', '  $("close-review-action").addEventListener('), context);
  return { context, add, panel, heading, trigger, notice, undo, close, timers, mutations, attempts, retryRequests,
    outcome: value => { mutationOutcome = value; },
    finishResponse: () => { assert.equal(typeof finishResponse, 'function', 'a response is pending'); finishResponse(); },
    flush: () => { while (microtasks.length) microtasks.shift()(); },
    expire: () => { const [id, timer] = timers.entries().next().value || []; assert.ok(timer, 'a dismissal was scheduled'); timers.delete(id); timer.callback(); },
  };
}

test('undo eligibility matches the last appended effective local completion and rejects missing sources or unsafe tasks', () => {
  const old = checkin('old', 'local', { completedAt: 500 }), appended = checkin('appended', 'local', { completedAt: 100 });
  const h = harness({ checkins: [old, appended, checkin('undone', 'local', { undoneAt: 900 })] });
  assert.equal(h.context.latestUndoableCompletion('local').id, 'appended', 'append order must match the server even if timestamps differ');
  assert.equal(h.context.latestUndoableCompletion('missing'), null);
  for (const change of [{ source: null }, { deletedAt: 123 }, { archived: true }, { projectArchived: true }]) {
    h.context.state.tasks = [task('local', change)];
    assert.equal(h.context.latestUndoableCompletion('local'), null, JSON.stringify(change));
  }
  h.context.state.tasks = [task()];
  for (const change of [{ source: null }, { before: null }, { after: null }]) {
    h.context.state.checkins = [checkin('unsafe', 'local', change)];
    assert.equal(h.context.latestUndoableCompletion('local'), null, JSON.stringify(change));
  }
});

test('completion keeps the original notice node inside the current interactive page and leaves focus on the task', () => {
  const h = harness(), page = h.add('details', 'today-tasks-details', h.panel); page.classList.add('is-navigation-open');
  h.notice.inert = true;
  const before = h.notice;
  h.context.celebrate(h.context.state.tasks[0]);
  assert.equal(h.context.$('celebration'), before);
  assert.equal(h.notice.parentElement, page); assert.equal(h.notice.inert, false);
  assert.equal(h.context.document.activeElement, h.trigger, 'announcing completion must not steal focus');
  assert.equal(h.undo.hidden, false);
  const modal = h.add('dialog', 'session-editor'); modal.open = true;
  h.context.placeCelebration(); assert.equal(h.notice.parentElement, modal, 'an open dialog is above background pages');
  const modalPage = h.add('details', 'session-metadata', modal); modalPage.classList.add('is-navigation-open');
  h.context.placeCelebration(); assert.equal(h.notice.parentElement, modalPage);
  assert.equal(h.context.$('celebration'), before, 'forms and listeners must not be rebuilt');
});

test('completed tasks without a before snapshot still announce success without an undo', () => {
  const h = harness({ checkins: [checkin('complete', 'local', { before: null })] });
  h.context.celebrate(h.context.state.tasks[0]);
  assert.equal(h.notice.hidden, false); assert.equal(h.undo.hidden, true);
  assert.equal(h.context.celebrationCompletion, null); assert.equal(h.mutations.length, 0);
});

test('undo writes the captured completion ID with current revision through the original mutation route', async () => {
  const h = harness(), preserved = plain({ sessions: h.context.state.sessions, insights: h.context.state.insights });
  h.context.celebrate(h.context.state.tasks[0]); h.context.state.revision = 19;
  await h.context.undoCelebration();
  assert.deepEqual(h.mutations.map(({ path, body }) => ({ path, body })), [{ path: '/api/tasks/reopen', body: { taskId: 'local', checkinId: 'completion', expectedRevision: 19 } }]);
  assert.equal(h.notice.hidden, true);
  assert.deepEqual(plain({ sessions: h.context.state.sessions, insights: h.context.state.insights }), preserved, 'the UI neither restarts time nor rewrites fixed reports');
});

test('a newer completion or changed task eligibility cannot redirect an old toast to a different undo', async () => {
  for (const change of ['new-completion', 'archived', 'deleted', 'project-archived']) {
    const h = harness(); h.context.celebrate(h.context.state.tasks[0]);
    if (change === 'new-completion') h.context.state.checkins.push(checkin('new-completion'));
    if (change === 'archived') h.context.state.tasks[0].archived = true;
    if (change === 'deleted') h.context.state.tasks[0].deletedAt = 99;
    if (change === 'project-archived') h.context.state.tasks[0].projectArchived = true;
    h.context.renderCelebration(); await h.context.undoCelebration();
    assert.equal(h.undo.hidden, true, change); assert.equal(h.mutations.length, 0, change);
    assert.equal(h.context.celebrationCompletion.checkinId, 'completion', 'an old success message never retargets itself');
  }
});

test('unrelated pending work, busy state and offline state do not start an undo request', async () => {
  for (const blocked of ['busy', 'offline', 'disconnected', 'other-pending']) {
    const h = harness(); h.context.celebrate(h.context.state.tasks[0]);
    if (blocked === 'busy') h.context.busy = true;
    if (blocked === 'offline') h.context.navigator.onLine = false;
    if (blocked === 'disconnected') h.context.connected = false;
    if (blocked === 'other-pending') h.context.pendingMutation = { path: '/api/stop', body: { requestId: 'other' } };
    h.context.renderCelebration(); await h.context.undoCelebration();
    assert.equal(h.undo.disabled, true, blocked); assert.equal(h.mutations.length, 0, blocked); assert.equal(h.retryRequests.length, 0, blocked);
  }
});

test('an in-flight undo keeps its focused button reachable, blocks repeat activation and restores the replacement task control', async () => {
  const h = harness(); h.context.celebrate(h.context.state.tasks[0]);
  h.trigger.remove();
  const replacement = h.add('button', 'restored-task-control', h.panel); replacement.dataset.editTask = 'local';
  h.undo.focus(); h.outcome('held');
  const result = h.context.undoCelebration();
  h.context.renderCelebration();
  assert.equal(h.context.busy, true);
  assert.equal(h.undo.disabled, false, 'native disabling would immediately drop focus to the body');
  assert.equal(h.undo.getAttribute('aria-disabled'), 'true');
  assert.equal(h.context.document.activeElement, h.undo);
  assert.equal(h.notice.hidden, false); assert.equal(h.timers.size, 0);
  await h.context.undoCelebration();
  assert.equal(h.mutations.length, 1); assert.equal(h.retryRequests.length, 0); assert.equal(h.attempts.length, 1);
  h.finishResponse(); await result; h.flush();
  assert.equal(h.context.busy, false); assert.equal(h.notice.hidden, true);
  assert.equal(h.context.document.activeElement, replacement, 'success returns to a live task control after the old row was replaced');
});

test('an uncertain undo stays actionable and confirms only the original persisted request', async () => {
  const h = harness(); h.context.celebrate(h.context.state.tasks[0]); h.outcome('uncertain');
  await h.context.undoCelebration(); const pending = h.context.pendingMutation;
  assert.equal(h.notice.hidden, false); assert.equal(h.undo.textContent, '确认撤销');
  assert.equal(h.context.$('celebration-error').hidden, false); assert.equal(h.timers.size, 0, 'uncertain work must not expire');
  h.context.state.checkins[0].undoneAt = 200; h.context.renderCelebration();
  assert.equal(h.notice.hidden, false, 'a refreshed undone row does not discard its still-uncertain mutation receipt');
  h.context.state.revision = 20; h.context.connected = false;
  await h.context.undoCelebration();
  assert.equal(h.mutations.length, 1); assert.equal(h.retryRequests.length, 1); assert.equal(h.retryRequests[0], pending);
  assert.equal(h.context.pendingMutation, pending);
  assert.deepEqual(h.attempts[1], h.attempts[0], 'retry preserves both the original UUID and revision');
  h.outcome('success'); await h.context.undoCelebration();
  assert.equal(h.mutations.length, 1); assert.equal(h.retryRequests.length, 2); assert.equal(h.notice.hidden, true);
});

test('an already reverted completion dismisses its notice instead of sending another write', async () => {
  const h = harness(); h.context.celebrate(h.context.state.tasks[0]);
  h.context.state.checkins[0].undoneAt = 200; h.context.renderCelebration();
  await h.context.undoCelebration();
  assert.equal(h.notice.hidden, true); assert.equal(h.mutations.length, 0);
});

test('outside dismissal also works for completion and preserves its uncertain undo request', async () => {
  const h = harness(); h.context.celebrate(h.context.state.tasks[0]);
  h.context.document.emit('click', { target: h.undo });
  assert.equal(h.notice.hidden, false);
  h.outcome('uncertain'); await h.context.undoCelebration();
  const pending = h.context.pendingMutation;
  h.context.document.emit('click', { target: h.heading }); h.flush();
  assert.equal(h.notice.hidden, true);
  assert.equal(h.context.pendingMutation, pending, 'the global confirmation flow must retain this UUID');
  assert.equal(h.mutations.length, 1);
  assert.equal(h.retryRequests.length, 0);
});

test('focus and pointer interaction pause the eight-second expiry; dismiss restores a live origin', () => {
  const h = harness(); h.context.celebrate(h.context.state.tasks[0]);
  assert.deepEqual([...h.timers.values()].map(timer => timer.delay), [8000]);
  h.undo.focus(); assert.equal(h.timers.size, 0, 'focusin cancels the timer');
  h.context.scheduleCelebrationDismissal(); assert.equal(h.timers.size, 0, 'polling cannot expire a focused action');
  h.trigger.focus(); h.flush(); assert.equal(h.timers.size, 1, 'leaving the notice re-arms expiry');
  h.notice.emit('pointerenter', { pointerType: 'mouse' }); assert.equal(h.timers.size, 0);
  h.context.scheduleCelebrationDismissal(); assert.equal(h.timers.size, 0);
  h.notice.emit('pointerleave', { pointerType: 'mouse' }); assert.equal(h.timers.size, 1);
  h.notice.emit('pointerdown', { pointerType: 'touch' }); assert.equal(h.timers.size, 0);
  h.notice.emit('pointerup', { pointerType: 'touch' }); assert.equal(h.timers.size, 1);
  h.close.focus(); h.close.emit('click'); h.flush();
  assert.equal(h.notice.hidden, true); assert.equal(h.context.document.activeElement, h.trigger);
  assert.equal(h.timers.size, 0);
});

test('dismissal falls back to a stable page heading when the original control was removed', () => {
  const h = harness(); h.context.celebrate(h.context.state.tasks[0]); h.trigger.remove();
  h.undo.focus(); h.context.dismissCelebration(); h.flush();
  assert.equal(h.context.document.activeElement, h.heading);
  assert.equal(h.notice.hidden, true);
  h.context.celebrate(h.context.state.tasks[0], h.heading); h.heading.focus(); h.flush();
  h.context.scheduleCelebrationDismissal(); h.expire();
  assert.equal(h.notice.hidden, true); assert.equal(h.context.document.activeElement, h.heading, 'passive expiry does not steal focus');
});

test('closing a notice on a nested page focuses its inner Back instead of the inert parent header', () => {
  const h = harness();
  const outer = h.add('details', 'outer-page', h.panel); outer.classList.add('is-navigation-open');
  const outerBack = h.add('button', 'outer-back', outer); outerBack.classList.add('page-back'); outerBack.inert = true;
  const inner = h.add('details', 'inner-page', outer); inner.classList.add('is-navigation-open');
  const innerBack = h.add('button', 'inner-back', inner); innerBack.classList.add('page-back');
  h.trigger.inert = true;
  h.context.celebrate(h.context.state.tasks[0], h.trigger);
  assert.equal(h.notice.parentElement, inner);
  h.close.focus(); h.close.emit('click'); h.flush();
  assert.equal(h.notice.hidden, true);
  assert.equal(h.context.document.activeElement, innerBack, 'restoration stays inside the current interactive surface');
  assert.equal(outerBack.inert, true, 'restoring toast focus never enables the background page');
  assert.equal(h.mutations.length, 0);
});
