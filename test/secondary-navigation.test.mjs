import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { browserHelpers, browserContext } from './browser-helpers.mjs';
import { readFileSync } from 'node:fs';

// Execute the shipping navigation and filter handlers. The adapter models DOM
// ownership, inert/focus, scroll and asynchronous browser history, not rendering.
// Mobile viewport, Safari and VoiceOver acceptance remain browser/device checks.
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const section = (start, end) => {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `shipping section exists: ${start}`);
  return source.slice(from, to);
};
const plain = value => JSON.parse(JSON.stringify(value));

function harness() {
  const documentHandlers = {}, windowHandlers = {}, traversals = [];
  const document = { title: '', activeElement: null };
  class Node {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase(); this.id = id; this.children = []; this.parentElement = null;
      this.dataset = {}; this.attributes = new Map(); this.handlers = {}; this.hidden = false; this.inert = false;
      this.open = false; this.disabled = false; this.scrollTop = 0; this.scrollLeft = 0; this.value = ''; this.text = '';
      const classes = new Set();
      this.classList = { add: (...names) => names.forEach(name => classes.add(name)), remove: (...names) => names.forEach(name => classes.delete(name)),
        contains: name => classes.has(name), toggle: (name, force = !classes.has(name)) => { if (force) classes.add(name); else classes.delete(name); } };
    }
    set className(value) { value.split(/\s+/).filter(Boolean).forEach(name => this.classList.add(name)); }
    set textContent(value) { this.text = String(value); this.children = []; }
    get textContent() { return this.text + this.children.map(node => node.textContent).join(''); }
    append(...nodes) { for (const node of nodes) { node.remove(); this.children.push(node); node.parentElement = this; } }
    insertBefore(node, before) { node.remove(); this.children.splice(this.children.indexOf(before), 0, node); node.parentElement = this; }
    remove() { if (this.parentElement) this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1); this.parentElement = null; }
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    addEventListener(type, handler) { (this.handlers[type] ||= []).push(handler); }
    matches(selector) {
      return selector.split(',').some(part => {
        part = part.trim();
        const not = part.match(/:not\(([^)]+)\)/);
        if (not) { part = part.replace(not[0], ''); if (this.matches(not[1])) return false; }
        const space = part.lastIndexOf(' ');
        if (space >= 0) return this.matches(part.slice(space + 1)) && !!this.parentElement?.closest(part.slice(0, space));
        if (part === '[hidden]') return this.hidden;
        if (part === '[inert]') return this.inert;
        if (part.startsWith('#')) return this.id === part.slice(1);
        if (part.startsWith('.')) return this.classList.contains(part.slice(1));
        const attr = part.match(/^([\w-]*)\[([^\]]+)\]$/);
        if (attr) {
          const data = attr[2].startsWith('data-') ? attr[2].slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase()) : null;
          return (!attr[1] || this.tagName === attr[1].toUpperCase()) && (data ? Object.hasOwn(this.dataset, data) : this[attr[2]] === true || this.attributes.has(attr[2]));
        }
        return this.tagName === part.toUpperCase();
      });
    }
    closest(selector) { for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node; return null; }
    querySelectorAll(selector) {
      if (selector === ':scope > summary') return this.children.filter(node => node.tagName === 'SUMMARY');
      return this.children.flatMap(node => [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus(options) { document.activeElement = this; this.lastFocus = options; }
    getClientRects() { return this.closest('[hidden]') ? [] : [{}]; }
  }
  const body = new Node('body'); document.body = body;
  document.getElementById = id => [body, ...body.querySelectorAll('*')].find(node => node.id === id) || null;
  // The wildcard is only needed for ID lookup.
  const matches = Node.prototype.matches;
  Node.prototype.matches = function(selector) { return selector === '*' || matches.call(this, selector); };
  document.createElement = tag => new Node(tag);
  document.querySelectorAll = selector => body.querySelectorAll(selector);
  document.querySelector = selector => body.querySelector(selector);
  document.addEventListener = (type, handler) => { (documentHandlers[type] ||= []).push(handler); };
  const add = (tag, id, parent = body, text = '') => { const node = new Node(tag, id); node.textContent = text; parent.append(node); return node; };
  const panel = {};
  for (const [name, title] of [['today', '今日'], ['review', '复盘'], ['library', '任务库'], ['settings', '设置']]) {
    panel[name] = add('section', `panel-${name}`); panel[name].classList.add('panel'); panel[name].hidden = name !== 'today';
    add('h1', `${name}-heading`, panel[name], title);
    const tab = add('button', `${name}-tab`); tab.dataset.panel = name;
  }
  const details = (id, parent, title) => { const node = add('details', id, parent); add('summary', '', node, title); return node; };
  const records = details('records-details', panel.review, '计时记录');
  add('div', 'feedback', body);
  details('review-save-details', panel.review, '复盘信息');
  const first = details('first-settings', panel.settings, '每日配额提醒');
  const form = add('form', 'draft-form', first), draft = add('input', 'draft-input', form); draft.value = '未保存的草稿';
  const nested = details('', form, '更多设置');
  const search = add('input', 'task-search', panel.library); search.value = '保留搜索';
  const filter = add('select', 'task-status-filter', panel.library); filter.value = 'all';
  add('select', 'task-date-filter', panel.library).value = 'all';
  add('input', 'task-filter-date', panel.library);
  const results = add('div', 'task-list', panel.library), resultAction = add('button', 'result-action', results);
  const dialog = add('dialog', 'task-editor'), dialogPage = details('edit-metadata-details', dialog, '任务安排');
  const dialogDraft = add('input', 'dialog-draft', dialogPage); dialogDraft.value = '保留编辑';
  const location = { hash: '#today' }, entries = [{ state: null, url: '#today' }]; let index = 0;
  const history = { scrollRestoration: 'auto', get state() { return entries[index].state; },
    replaceState(state, _unused, url = entries[index].url) { entries[index] = { state: plain(state), url }; location.hash = url; },
    pushState(state, _unused, url = entries[index].url) { entries.splice(index + 1); entries.push({ state: plain(state), url }); index++; location.hash = url; },
    go(delta) { traversals.push(index + delta); }, back() { this.go(-1); }, forward() { this.go(1); } };
  const window = { scrollX: 0, scrollY: 0,
    scrollTo({ left = this.scrollX, top = this.scrollY }) { this.scrollX = left; this.scrollY = top; },
    addEventListener(type, handler) { (windowHandlers[type] ||= []).push(handler); } };
  let renders = 0, resultClicks = 0;
  resultAction.addEventListener('click', () => resultClicks++);
  const context = browserContext({ ...browserHelpers,  $, document, window, history, location, activePanel: 'today', state: null, insightRequest: null,
    taskFilter: 'all', taskDateFilter: 'all', taskFilterDate: '', taskLimit: 50, batchMode: false, batchTaskIds: new Set(), renderTasks() { renders++; }, renderControls() {}, renderRecords() {}, loadAnalytics() {}, refreshOwnSubscription() {},
    navigator: { onLine: true }, pendingMutation: null, busy: false, fetching: false, connected: true,
    feedbackTimeout: null, clearTimeout() {}, setTimeout() {}, sendPendingMutation() { context.retried = context.pendingMutation; },
    MutationObserver: class { observe() {} disconnect() {} } });
  function $(id) { return document.getElementById(id); }
  vm.runInContext([
    section('  function showPanel(', '  async function stopTimer('),
    section('  $("task-status-filter").addEventListener', '  $("show-more-tasks").addEventListener('),
    section('  window.addEventListener("hashchange"', '  document.addEventListener("visibilitychange"'),
    section('  // Secondary pages retain', '  // DATE_PICKER_COMPONENT_START'),
    section('  function feedback(', '  function showLogin('),
  ].join('\n'), context);
  context.showPanel('today');
  function emit(type, target, fields = {}, handlers = documentHandlers) {
    const event = { target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...fields };
    for (const handler of handlers[type] || []) handler(event);
    return event;
  }
  function click(target) {
    for (let node = target; node; node = node.parentElement) emit('click', target, {}, node.handlers);
    return emit('click', target);
  }
  function flush() {
    let turns = 0;
    while (traversals.length) {
      assert.ok(++turns < 15, 'history reconciliation settles');
      const next = traversals.shift(); assert.ok(next >= 0 && next < entries.length, 'traversal remains in the app fixture');
      const oldHash = location.hash; index = next; location.hash = entries[index].url;
      emit('popstate', null, { state: entries[index].state }, windowHandlers);
      if (oldHash !== location.hash) emit('hashchange', null, {}, windowHandlers);
    }
  }
  return { context, document, window, history, entries, panel, records, first, nested, form, draft, filter, results, resultAction, search, dialog, dialogPage, dialogDraft,
    click, emit, flush, depth: () => vm.runInContext('navigationStack.length', context), path: () => plain(history.state.thisMomentNavigation.path), index: () => index,
    renders: () => renders, resultClicks: () => resultClicks };
}

test('native task filtering keeps results usable and does not create a secondary history entry', () => {
  const h = harness(); h.context.showPanel('library');
  h.filter.focus(); h.filter.value = 'archived';
  h.emit('change', h.filter, {}, h.filter.handlers);
  assert.equal(h.depth(), 0); assert.equal(h.results.inert, false);
  assert.equal(h.document.body.classList.contains('has-secondary-page'), false);
  assert.equal(h.document.activeElement, h.filter);
  assert.equal(h.context.taskFilter, 'archived');
  assert.equal(h.search.value, '保留搜索'); assert.equal(h.renders(), 1);
  h.click(h.resultAction); assert.equal(h.resultClicks(), 1);
  h.flush(); assert.equal(h.index(), 0); assert.deepEqual(h.path(), []);
});

test('browser back and forward replay actual nested pages, preserve drafts and restore parent scroll and focus', () => {
  const h = harness(); h.context.showPanel('settings'); h.window.scrollY = 760;
  h.context.openSecondaryPage(h.first); h.first.scrollTop = 240;
  h.context.openSecondaryPage(h.nested); h.nested.scrollTop = 84;
  const nestedId = h.nested.id;
  assert.ok(nestedId); assert.deepEqual(h.path(), ['first-settings', nestedId]);
  h.history.back(); h.flush();
  assert.equal(h.depth(), 1); assert.equal(h.first.scrollTop, 240);
  assert.equal(h.document.activeElement, h.nested.querySelector('summary'));
  h.history.back(); h.flush();
  assert.equal(h.depth(), 0); assert.equal(h.window.scrollY, 760);
  assert.equal(h.document.activeElement, h.first.querySelector('summary'));
  assert.equal(h.document.title, '设置 · 此刻');
  h.history.forward(); h.flush(); h.history.forward(); h.flush();
  assert.equal(h.depth(), 2); assert.equal(h.first.scrollTop, 240); assert.equal(h.nested.scrollTop, 84);
  assert.equal(h.nested.id, nestedId); assert.equal(h.draft.value, '未保存的草稿'); assert.equal(h.draft.parentElement, h.form);
  assert.equal(h.document.activeElement.dataset.pageBack, ''); assert.equal(h.document.activeElement.lastFocus.preventScroll, true);
  assert.equal(h.document.title, '更多设置 · 此刻'); assert.equal(h.history.scrollRestoration, 'manual');
});

test('Escape and the page back button traverse once instead of creating duplicate history entries', () => {
  const h = harness(); h.context.showPanel('settings'); h.context.openSecondaryPage(h.first);
  assert.equal(h.entries.length, 2);
  assert.equal(h.emit('keydown', h.document.activeElement, { key: 'Escape' }).defaultPrevented, true);
  h.emit('keydown', h.document.activeElement, { key: 'Escape' });
  h.flush(); assert.equal(h.index(), 0); assert.equal(h.depth(), 0); assert.equal(h.entries.length, 2);
  h.history.forward(); h.flush();
  h.click(h.first.querySelector('[data-page-back]')); h.flush();
  assert.equal(h.index(), 0); assert.equal(h.depth(), 0); assert.equal(h.entries.length, 2);
});

test('switching panel while a secondary close is traversing keeps the destination heading focused and history in sync', () => {
  const h = harness(); h.context.showPanel('review'); h.context.openSecondaryPage(h.records);
  h.context.showPanel('library');
  assert.equal(h.depth(), 0); assert.equal(h.panel.library.hidden, false); assert.equal(h.panel.today.hidden, true);
  assert.equal(h.document.activeElement.id, 'library-heading'); assert.equal(h.document.title, '任务库 · 此刻');
  h.flush();
  assert.equal(h.index(), 0); assert.equal(h.history.state.thisMomentNavigation.panel, 'library');
  assert.equal(h.document.activeElement.id, 'library-heading'); assert.deepEqual(h.path(), []);
});

test('opening a new secondary page while closing another records only its actual path', () => {
  const h = harness(); h.context.showPanel('settings'); h.context.openSecondaryPage(h.first);
  h.context.closeAllSecondaryPages(); h.context.showPanel('review');
  const reviewInfo = h.document.getElementById('review-save-details');
  h.click(reviewInfo.querySelector('summary')); h.flush();
  assert.equal(h.depth(), 1); assert.equal(h.index(), 1); assert.equal(h.entries.length, 2);
  assert.deepEqual(h.path(), ['review-save-details']); assert.equal(h.document.title, '复盘信息 · 此刻');
  h.history.back(); h.flush(); assert.equal(h.depth(), 0); assert.equal(h.document.title, '复盘 · 此刻');
});

test('dialog cancel returns from a secondary page while keeping the editor and draft; closing an editor is not undone by Forward', () => {
  const h = harness(); h.context.showPanel('library'); h.dialog.open = true;
  h.context.openSecondaryPage(h.dialogPage);
  const cancelled = h.emit('cancel', h.dialog, {}, h.dialog.handlers);
  assert.equal(cancelled.defaultPrevented, true); assert.equal(h.depth(), 0); assert.equal(h.dialog.open, true);
  h.flush(); assert.equal(h.index(), 0); assert.equal(h.dialogDraft.value, '保留编辑');
  h.history.forward(); h.flush(); assert.equal(h.depth(), 1);
  h.dialog.open = false; h.emit('close', h.dialog, {}, h.dialog.handlers); h.flush();
  assert.equal(h.depth(), 0); assert.equal(h.index(), 0);
  h.history.forward(); h.flush();
  assert.equal(h.depth(), 0); assert.deepEqual(h.path(), []); assert.equal(h.dialog.open, false); assert.equal(h.dialogDraft.value, '保留编辑');
});

test('secondary navigation restores pre-existing inert and accessible labels instead of enabling unrelated content', () => {
  const h = harness(); h.context.showPanel('settings');
  h.panel.review.inert = true;
  h.first.setAttribute('role', 'group'); h.first.setAttribute('aria-label', '原设置分组');
  h.context.openSecondaryPage(h.first); h.context.closeSecondaryPage(); h.flush();
  assert.equal(h.panel.review.inert, true); assert.equal(h.panel.library.inert, false);
  assert.equal(h.first.getAttribute('role'), 'group'); assert.equal(h.first.getAttribute('aria-label'), '原设置分组');
  assert.equal(h.draft.value, '未保存的草稿');
});

test('leaving quick progress clears its automatic return without discarding the task draft', () => {
  const h = harness(); h.dialog.open = true;
  h.dialogPage.id = 'task-comments-fold';
  h.dialogPage._effortReturn = { taskId: 'read', closeEditor: true };
  h.context.openSecondaryPage(h.dialogPage);
  h.context.closeSecondaryPage(); h.flush();
  assert.equal(h.dialogPage._effortReturn, undefined);
  assert.equal(h.dialog.open, true);
  assert.equal(h.dialogDraft.value, '保留编辑');
  h.history.forward(); h.flush();
  assert.equal(h.dialogPage._effortReturn, undefined, 'history restoration cannot turn a manual visit into quick capture');
});

test('save results appear inside the active secondary page with the original retry action', () => {
  const h = harness(); h.context.showPanel('settings'); h.context.openSecondaryPage(h.first);
  h.context.feedback('提醒时间需要早于预算达标时间。', true);
  const result = h.first.querySelector('.secondary-feedback');
  assert.equal(result.hidden, false);
  assert.equal(result.closest('[inert]'), null);
  assert.equal(result.getAttribute('role'), 'alert');
  assert.match(result.textContent, /提醒时间需要早于/);
  assert.equal(h.document.getElementById('feedback').inert, true, 'the hidden outer message is not the only accessible result');
  h.context.pendingMutation = { body: { requestId: 'same-operation' } };
  h.context.renderSecondaryConnection();
  const retry = result.querySelector('button');
  assert.equal(retry.hidden, false); assert.equal(retry.disabled, false);
  h.click(retry);
  assert.equal(h.context.retried, h.context.pendingMutation, 'retry keeps the existing operation object');
  h.context.pendingMutation = null;
  h.context.feedback('已保存。');
  assert.equal(result.getAttribute('role'), 'status');
  assert.equal(result.classList.contains('warning'), false);
  assert.equal(retry.hidden, true);
  h.context.clearSecondaryFeedback(); assert.equal(result.hidden, true);
  h.context.closeSecondaryPage();
  assert.equal(h.first.querySelector('.secondary-feedback'), null);
  assert.equal(h.document.getElementById('feedback').inert, false);
});
