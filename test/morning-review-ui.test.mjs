import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { browserHelpers, browserContext } from './browser-helpers.mjs';

// Runs the shipping first-open controller with frozen synthetic report packages.
// This is isolated behavior evidence, not browser/iPhone or production proof.
const DAY = 86_400_000;
const TODAY = '2026-11-05';
const YESTERDAY = '2026-11-04';
const NOW = Date.parse(`${TODAY}T10:00:00+08:00`);
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const bundle = (extra = {}) => ({ kind: 'day', date: YESTERDAY, status: 'ready',
  asOf: Date.parse(`${YESTERDAY}T22:00:00+08:00`),
  generatedAt: Date.parse(`${YESTERDAY}T22:00:03+08:00`),
  report: { id: 'frozen-yesterday', kind: 'day', date: YESTERDAY,
    output: { summary: '固定的原复盘。', observations: ['保留原观察。'], adjustments: ['明天先给写作留二十分钟。'],
      opening: { strength: '阅读投入达到了自己的目标。', adjustment: '今天先写二十分钟，再处理零散事务。' } } },
  analytics: { kind: 'day', date: YESTERDAY, totalSeconds: 3600, checkinCount: 2,
    categories: [{ id: 'reading', name: '阅读', seconds: 1800, quotaSeconds: 1800, quotaMetDays: 1, quotaEligibleDays: 1 }],
    tasks: [], days: [{ day: YESTERDAY, seconds: 3600, checkinCount: 2, quotaMetTargets: 1, quotaEligibleTargets: 2 }] },
  ...extra });

function harness({ storage = new Map(), storageFails = false, response = bundle() } = {}) {
  const nodes = new Map(), reads = [], microtasks = [], panels = [], handlers = new Map(), modalHistory = [];
  const document = { visibilityState: 'visible', activeElement: null };
  class Node {
    constructor(id = '', tagName = 'DIV') {
      this.id = id; this.tagName = tagName; this.open = false; this.hidden = false;
      this.disabled = false; this.inert = false; this.isConnected = true; this.value = ''; this.textContent = '';
      this.innerHTML = ''; this.dataset = {}; this.attrs = new Map(); this.children = [];
      const classes = new Set();
      this.classList = { contains: name => classes.has(name), add: name => classes.add(name), remove: name => classes.delete(name),
        toggle(name, value = !classes.has(name)) { if (value) classes.add(name); else classes.delete(name); } };
    }
    showModal() { this.open = true; this.showCount = (this.showCount || 0) + 1; document.activeElement = this; modalHistory.push({ action: 'show', id: this.id, count: [...nodes.values()].filter(node => node.tagName === 'DIALOG' && node.open).length }); }
    close() { if (!this.open) return; this.open = false; modalHistory.push({ action: 'close', id: this.id }); this.emit('close'); }
    focus() { document.activeElement = this; }
    setAttribute(key, value) { this.attrs.set(key, String(value)); }
    getAttribute(key) { return this.attrs.get(key) ?? null; }
    removeAttribute(key) { this.attrs.delete(key); }
    addEventListener(kind, callback) { const key = `${this.id}:${kind}`; const list = handlers.get(key) || []; list.push(callback); handlers.set(key, list); }
    emit(kind, extra = {}) {
      let prevented = false;
      const event = { target: this, ...extra, preventDefault() { prevented = true; extra.preventDefault?.(); } };
      for (const callback of handlers.get(`${this.id}:${kind}`) || []) callback(event);
      if (kind === 'cancel' && !prevented) this.close();
    }
    contains(other) { return this === other || this.children.some(child => child.contains(other)); }
    matches(selector) { return selector.split(',').some(part => part.trim() === 'dialog[open]' ? this.tagName === 'DIALOG' && this.open : part.trim() === '.is-navigation-open' ? this.classList.contains('is-navigation-open') : false); }
    closest() { return this.hidden || this.inert ? this : null; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    getClientRects() { return this.hidden ? [] : [{}]; }
  }
  const node = id => { if (!nodes.has(id)) nodes.set(id, new Node(id, id.endsWith('-dialog') ? 'DIALOG' : 'DIV')); return nodes.get(id); };
  document.body = node('body');
  document.getElementById = node;
  document.querySelector = selector => [...nodes.values()].find(value => value.matches(selector)) || null;
  document.querySelectorAll = selector => selector === '[data-review-kind]' ? [node('day-button'), node('week-button')] : [...nodes.values()].filter(value => value.matches(selector));
  node('day-button').dataset.reviewKind = 'day'; node('week-button').dataset.reviewKind = 'week';
  let nextResponse = response;
  const context = browserContext({
    ...browserHelpers,
    $, document, navigator: { onLine: true }, localStorage: {
      getItem(key) { if (storageFails) throw Error('Synthetic storage unavailable'); return storage.get(key) ?? null; },
      setItem(key, value) { if (storageFails) throw Error('Synthetic storage unavailable'); storage.set(key, String(value)); },
    },
    clock: NOW, now: () => context.clock,
    localDate: (at = context.clock) => new Date(at + 8 * 3_600_000).toISOString().slice(0, 10),
    DAY, ZONE_OFFSET: 8 * 3_600_000, state: { tasks: [] }, connected: true, busy: false,
    pendingMutation: null, insightRequest: null, completingTasks: new Set(), completionPending: value => !!value?.completionStatus,
    overdueStateReady: true, overdueConfirmedDay: TODAY, activePanel: 'today',
    reviewBundles: new Map(), reviewKind: 'week', reviewDate: '2026-10-26', reviewDateExplicit: false,
    analytics: null, reviewBundle: null, reviewReadError: 'old read error', analyticsLoading: false, analyticsSequence: 0, analyticsFetchedAt: 0,
    queueMicrotask: callback => microtasks.push(callback),
    durationText: seconds => seconds < 60 ? `${Math.floor(seconds)} 秒` : `${Math.floor(seconds / 60)} 分钟`,
    timeOf: stamp => new Date(stamp + 8 * 3_600_000).toISOString().slice(11, 16),
    dateOf: stamp => `${new Date(stamp + 8 * 3_600_000).getUTCMonth() + 1}月${new Date(stamp + 8 * 3_600_000).getUTCDate()}日`,
    showPanel: panel => { panels.push(panel); context.activePanel = panel; },
    renderAnalytics() {}, renderReview() {}, renderControls() {}, closeAllSecondaryPages() {},
    loadAnalytics() {}, renderRecords() {}, refreshOwnSubscription() {}, updateNavigationTitle() {}, writeNavigationHistory() {}, window: { scrollTo() {} },
    maybePromptOverdue: () => { context.overdueQueued = (context.overdueQueued || 0) + 1; },
    api: async (...args) => {
      reads.push(args);
      assert.match(args[0], /^\/api\/reviews\?kind=day&date=\d{4}-\d{2}-\d{2}$/);
      assert.ok(args[1] === undefined || !args[1].method || args[1].method === 'GET', 'opening reads never create or regenerate reports');
      if (nextResponse instanceof Error) throw nextResponse;
      return typeof nextResponse === 'function' ? nextResponse(...args) : structuredClone(nextResponse);
    },
  });
  function $(id) { return node(id); }
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const escapeFrom = source.indexOf('  const escape ='), escapeEnd = source.indexOf('\n', escapeFrom);
  const inlineFrom = source.indexOf('  function reviewInlineText('), inlineEnd = source.indexOf('  function renderReview()', inlineFrom);
  assert.ok(escapeFrom >= 0 && inlineFrom >= 0 && inlineEnd > inlineFrom);
  vm.runInContext(source.slice(escapeFrom, escapeEnd) + '\n' + source.slice(inlineFrom, inlineEnd), context);
  const from = source.indexOf('  const MORNING_REVIEW_KEY ='), end = source.indexOf('  const OVERDUE_PROMPT_KEY =', from);
  assert.ok(from >= 0 && end > from, 'shipping morning-review controller exists');
  vm.runInContext(source.slice(from, end), context);
  const panelFrom = source.indexOf('  function showPanel('), panelEnd = source.indexOf('  async function stopTimer(', panelFrom);
  assert.ok(panelFrom >= 0 && panelEnd > panelFrom, 'shipping panel navigation exists');
  vm.runInContext(source.slice(panelFrom, panelEnd), context);
  const realShowPanel = context.showPanel;
  context.showPanel = (...args) => { panels.push(args[0]); return realShowPanel(...args); };
  return { context, node, storage, reads, panels, modalHistory,
    run: code => vm.runInContext(code, context),
    response: value => { nextResponse = value; },
    bindControls() {
      const start = source.indexOf('  $("morning-review-start").addEventListener('), end = source.indexOf('  $("overdue-keep").addEventListener(', start);
      assert.ok(start >= 0 && end > start, 'shipping morning controls exist');
      vm.runInContext(source.slice(start, end), context);
      const close = source.indexOf('  $("close-review-action").addEventListener(');
      assert.ok(close >= 0, 'shipping suggestion close control exists');
      vm.runInContext(source.slice(close, source.indexOf('\n', close)), context);
      return this;
    },
    flush: async () => { for (let count = 0; microtasks.length && count < 30; count++) await microtasks.shift()(); },
  };
}

async function ready(h) {
  await h.context.loadMorningReview();
  h.context.maybePromptMorningReview();
  return h;
}

test('yesterday follows Beijing dates across UTC midnight, month/year changes and leap day', () => {
  const h = harness();
  assert.equal(h.context.morningReviewDate(), YESTERDAY);
  assert.equal(h.context.morningReviewDate('2027-01-01'), '2026-12-31');
  assert.equal(h.context.morningReviewDate('2028-03-01'), '2028-02-29');
  h.context.clock = Date.parse('2026-11-05T15:59:59Z');
  assert.equal(h.context.morningReviewDate(), YESTERDAY);
  h.context.clock += 1000;
  assert.equal(h.context.morningReviewDate(), TODAY);
});

test('a frozen project’s partial effort connects to its actual progress without claiming task completion', () => {
  const original = bundle(), h = harness();
  original.analytics.totalSeconds = 2400; original.analytics.checkinCount = 0;
  original.analytics.projects = [{ name: '论文研究', seconds: 2400 }];
  original.analytics.tasks = [{ id: 'paper', title: '完成论文', projectName: '论文研究', checkinCount: 0 }];
  original.analytics.progressRecords = [{ taskId: 'paper', title: '完成论文', projectName: '论文研究',
    at: original.asOf - 1000, text: '整理好了研究提纲', checkinCount: 0 }];
  original.analytics.progressRecordCount = 1;
  original.analytics.projectDetails = [{ key: 'project:paper', name: '论文研究', seconds: 2400,
    completedTasks: [], progressRecords: original.analytics.progressRecords }];
  const before = plain(original);
  h.context.state.tasks = [{ id: 'paper', title: '今天的新名字', completedAt: NOW }];
  const content = h.context.morningReviewContent(original);
  assert.equal(content.strength, '为「论文研究」留出了 40 分钟。');
  assert.equal(content.highlight, '「完成论文」的进展：整理好了研究提纲');
  assert.doesNotMatch(content.highlight, /完成了|今天的新名字/);
  assert.equal(content.adjustment, original.report.output.opening.adjustment);
  assert.deepEqual(original, before);
});

test('project morning evidence excludes other projects and future versions, then uses a frozen completed item', () => {
  const original = bundle(), h = harness();
  original.analytics.projects = [{ name: '阅读', seconds: 1800 }];
  original.analytics.tasks = [{ id: 'read', title: '读完一章', projectName: '阅读', checkinCount: 1 }];
  original.analytics.progressRecords = [
    { title: '读完一章', projectName: '阅读', at: original.asOf + 1, text: '截止后的进展' },
    { title: '其他事项', projectName: '工作', at: original.asOf - 1000, text: '其他项目的成果' },
  ];
  original.analytics.projectDetails = [{ key: 'project:reading', name: '阅读', seconds: 1800,
    completedTasks: original.analytics.tasks, progressRecords: original.analytics.progressRecords.slice(0, 1) }];
  const content = h.context.morningReviewContent(original);
  assert.equal(content.strength, '为「阅读」留出了 30 分钟。');
  assert.equal(content.highlight, '完成了「读完一章」。');
  assert.doesNotMatch(JSON.stringify(content), /截止后的进展|其他项目的成果/);
});

test('same-named projects use only the selected frozen identity group and legacy names do not imply an outcome association', () => {
  const original = bundle(), h = harness();
  original.analytics.projects = [{ name: '阅读', seconds: 3600 }];
  const detail = { title: '另一阅读项目的任务', projectName: '阅读', at: original.asOf - 1000, text: '读完了第三章' };
  original.analytics.progressRecords = [detail];
  original.analytics.projectDetails = [
    { key: 'project:first', name: '阅读', seconds: 2400, completedTasks: [], progressRecords: [] },
    { key: 'project:second', name: '阅读', seconds: 1200, completedTasks: [], progressRecords: [detail] },
  ];
  const before = plain(original), content = h.context.morningReviewContent(original);
  assert.equal(content.strength, '为「阅读」留出了 40 分钟。');
  assert.equal(content.highlight, '', 'a matching display name must not leak the other identity’s progress');
  assert.deepEqual(original, before);
  delete original.analytics.projectDetails;
  const legacy = h.context.morningReviewContent(original);
  assert.equal(legacy.strength, '为「阅读」留出了 60 分钟。');
  assert.equal(legacy.highlight, '', 'name-only old aggregates preserve time without inventing attribution');
});

test('progress without a timer is visible and quoted literally without fabricating time or praise', async () => {
  const original = bundle({ status: 'failed' });
  original.analytics.totalSeconds = 0; original.analytics.checkinCount = 0;
  original.analytics.progressRecordCount = 1;
  original.analytics.progressRecords = [{ title: '整理研究问题', projectName: '论文', at: original.asOf - 1000,
    text: '<b>已找到三个方向</b>' }];
  const h = await ready(harness({ response: original }));
  assert.equal(h.node('morning-review-strength').textContent, '「整理研究问题」有了新的进展。');
  assert.equal(h.node('morning-review-progress').textContent, '<b>已找到三个方向</b>');
  assert.equal(h.node('morning-review-progress').innerHTML, '');
  assert.equal(h.node('morning-review-advice').hidden, true);
});

test('frozen day counts lead the preview and an older saved opening still works without statistics', () => {
  const h = harness(), original = bundle();
  assert.deepEqual(plain(h.context.morningReviewContent(original)), {
    strength: '完成了 2 项，记录了 60 分钟。', highlight: '「阅读」投入 30 分钟，达成每日预算。',
    adjustment: original.report.output.opening.adjustment,
  });
  assert.deepEqual(plain(h.context.morningReviewContent({ ...original, status: 'legacy', analytics: null })),
    { ...original.report.output.opening, highlight: '' });
  assert.equal(original.report.output.summary, '固定的原复盘。');
  for (const patch of [
    { kind: 'week' }, { status: 'failed', analytics: null }, { status: 'running' },
    { report: { ...original.report, kind: 'week' } },
    { report: { ...original.report, date: '2026-11-03' } },
  ]) assert.equal(h.context.morningReviewContent(bundle(patch)), null);
  for (const strength of ['', '字'.repeat(65)]) {
    const malformed = bundle();
    malformed.report.output.opening = { strength, adjustment: '继续' };
    assert.match(h.context.morningReviewContent(malformed).strength, /完成了 2 项/);
    malformed.analytics = null;
    assert.equal(h.context.morningReviewContent(malformed), null, 'unusable legacy prose cannot stand in for missing facts');
  }
  const mismatch = bundle();
  mismatch.analytics.asOf = mismatch.asOf + 1;
  assert.equal(h.context.morningReviewContent(mismatch).strength, mismatch.report.output.opening.strength);
  assert.equal(h.context.morningReviewContent(mismatch).highlight, '', 'mismatched cutoff cannot supply facts');
});

test('completed examples are frozen, distinct and bounded, and exclude timed-only and current tasks', async () => {
  const original = bundle();
  original.analytics.tasks = [
    { title: '只是计时', checkinCount: 0, seconds: 3600 },
    { title: '历史任务', checkinCount: 1 },
    { title: '读完一章', checkinCount: 1 },
    { title: '读完一章', checkinCount: 1 },
    { title: '补齐进展记录'.repeat(8), checkinCount: 1 },
    { title: '不展示第三项', checkinCount: 1 },
  ];
  const h = harness({ response: original });
  h.context.state.tasks = [{ id: 'new-name', title: '今天改名了' }];
  const before = plain(original);
  await ready(h);
  assert.match(h.node('morning-review-progress').textContent, /^完成项包括「读完一章」、「补齐进展记录.+…」。$/);
  for (const absent of ['只是计时', '历史任务', '不展示第三项', '今天改名了']) assert.ok(!h.node('morning-review-progress').textContent.includes(absent));
  assert.deepEqual(original, before);
});

test('morning advice renders only new supported emphasis and preserves original reports', async () => {
  const recent = bundle(); delete recent.report.output.opening;
  recent.report.reviewPresentationVersion = 1;
  recent.report.output.adjustments = ['明天先 **读二十分钟**，再看其他任务。<script>bad()</script>'];
  const before = plain(recent), preview = await ready(harness({ response: recent }));
  preview.context.showMorningAdjustment();
  assert.match(preview.node('review-action-full').innerHTML, /<strong>读二十分钟<\/strong>/);
  assert.match(preview.node('review-action-full').innerHTML, /&lt;script&gt;/);
  assert.doesNotMatch(preview.node('review-action-full').innerHTML, /\*\*|<script>/);
  assert.deepEqual(recent, before);
  const old = bundle(); delete old.report.output.opening;
  old.report.output.adjustments = ['明天先 **保留原星号**，再看其他任务。'];
  const legacy = await ready(harness({ response: old }));
  legacy.context.showMorningAdjustment();
  assert.equal(legacy.node('review-action-full').textContent, old.report.output.adjustments[0]);
  assert.equal(legacy.node('review-action-full').innerHTML, '');
});

test('historical reports use frozen achievements plus original first advice, without classifying prose', async () => {
  const h = harness(), old = bundle(); delete old.report.output.opening;
  old.report.output.observations = ['写得像表扬，也不能当作事实依据。'];
  const before = plain(old), content = h.context.morningReviewContent(old);
  assert.match(content.strength, /完成了 2 项/);
  assert.match(content.highlight, /阅读.*30 分钟/);
  assert.equal(content.adjustment, old.report.output.adjustments[0]);
  assert.deepEqual(old, before, 'the old immutable report remains byte-for-byte equivalent');
  const preview = await ready(harness({ response: before }));
  assert.equal(preview.node('morning-adjustment-label').textContent, '昨日的一条建议', 'old relative-day prose is labelled as original advice');
  preview.bindControls(); preview.node('morning-review-advice').emit('click');
  assert.equal(preview.node('review-action-full').textContent, before.report.output.adjustments[0], 'the requested original 明天 wording is not rewritten');
  preview.node('close-review-action').emit('click');
  old.analytics.categories = [];
  assert.equal(h.context.morningReviewContent(old).highlight, '');
  old.analytics.totalSeconds = 0;
  assert.equal(h.context.morningReviewContent(old).strength, '完成了 2 项任务。');
  old.analytics.checkinCount = 0;
  old.analytics.totalSeconds = 3600;
  assert.match(h.context.morningReviewContent(old).strength, /60 分钟/);
  old.analytics.totalSeconds = 0;
  assert.equal(h.context.morningReviewContent(old), null);
  old.analytics = null;
  assert.equal(h.context.morningReviewContent(old), null, 'legacy text without frozen facts is not given invented praise');
});

test('reading fetches only exact yesterday and does not substitute an older latestDate', async () => {
  const original = bundle({ latestDate: '2026-11-03' }), h = await ready(harness({ response: original }));
  assert.deepEqual(h.reads, [[`/api/reviews?kind=day&date=${YESTERDAY}`]]);
  assert.equal(h.node('morning-review-dialog').open, true);
  assert.equal(h.node('morning-review-strength').textContent, '完成了 2 项，记录了 60 分钟。');
  assert.equal(h.node('morning-review-date').textContent, '11月4日 · 截至 22:00');
  assert.equal(h.node('morning-adjustment-label').textContent, '一个小建议');
  assert.equal(h.node('morning-review-advice').hidden, false, 'correction is a voluntary lightweight entry');
  assert.equal(h.node('review-action-full').textContent, '', 'opening the app does not force the correction body into view');
  assert.equal(h.run('morningReviewOffer.date'), YESTERDAY);
  assert.equal(h.storage.get('this-moment-morning-review-v1'), TODAY);
  const wrong = harness({ response: bundle({ date: '2026-11-03', latestDate: YESTERDAY }) });
  await ready(wrong);
  assert.equal(wrong.node('morning-review-dialog').open, false);
  assert.equal(wrong.storage.size, 0);
});

test('showing counts as seen for reloads and other tabs; opening the app never regenerates', async () => {
  const storage = new Map(), first = await ready(harness({ storage }));
  assert.equal(first.node('morning-review-dialog').showCount, 1);
  first.context.dismissMorningReview();
  await first.context.loadMorningReview(); first.context.maybePromptMorningReview();
  assert.equal(first.node('morning-review-dialog').showCount, 1);
  assert.equal(first.reads.length, 1);
  const second = await ready(harness({ storage }));
  assert.equal(second.node('morning-review-dialog').open, false);
  assert.equal(second.reads.length, 0);
  const alreadyLoaded = harness({ storage: new Map() });
  await alreadyLoaded.context.loadMorningReview();
  alreadyLoaded.storage.set('this-moment-morning-review-v1', TODAY);
  assert.equal(alreadyLoaded.context.maybePromptMorningReview(), false, 'a later tab sees another tab\'s displayed marker before showing');
});

test('unavailable persistent storage still suppresses repeat display during this visit', async () => {
  const h = await ready(harness({ storageFails: true }));
  assert.equal(h.context.readMorningReviewChoice(), TODAY);
  h.context.dismissMorningReview(); await h.context.loadMorningReview();
  assert.equal(h.context.maybePromptMorningReview(), false);
  assert.equal(h.node('morning-review-dialog').showCount, 1);
  assert.equal(h.storage.size, 0);
});

test('only fresh online state may read a preview; cached/offline/hidden boot does not read or mark seen', async () => {
  for (const blocked of ['cached', 'stale-day', 'disconnected', 'offline', 'hidden']) {
    const h = harness();
    if (blocked === 'cached') h.context.overdueStateReady = false;
    if (blocked === 'stale-day') h.context.overdueConfirmedDay = YESTERDAY;
    if (blocked === 'disconnected') h.context.connected = false;
    if (blocked === 'offline') h.context.navigator.onLine = false;
    if (blocked === 'hidden') h.context.document.visibilityState = 'hidden';
    await ready(h);
    assert.equal(h.reads.length, 0, blocked);
    assert.equal(h.storage.size, 0, blocked);
    assert.equal(h.node('morning-review-dialog').open, false, blocked);
  }
});

test('loaded content waits for edits, pending writes, server completions, navigation and visibility', async () => {
  for (const blocked of ['busy', 'pending', 'dialog', 'navigation', 'hidden', 'completion', 'server-completion', 'offline']) {
    const h = harness(); await h.context.loadMorningReview();
    if (blocked === 'busy') h.context.busy = true;
    if (blocked === 'pending') h.context.pendingMutation = { path: '/api/stop', body: { requestId: 'keep-this-request' } };
    if (blocked === 'dialog') h.node('task-editor-dialog').showModal();
    if (blocked === 'navigation') h.node('secondary').classList.add('is-navigation-open');
    if (blocked === 'hidden') h.context.document.visibilityState = 'hidden';
    if (blocked === 'completion') h.context.completingTasks.add('task');
    if (blocked === 'server-completion') h.context.state.tasks.push({ completionStatus: 'pending' });
    if (blocked === 'offline') h.context.navigator.onLine = false;
    assert.equal(h.context.maybePromptMorningReview(), false, blocked);
    assert.equal(h.node('morning-review-dialog').open, false, blocked);
    assert.equal(h.storage.size, 0, blocked);
  }
});

test('an in-flight read reserves popup priority and is deduplicated until it settles', async () => {
  const held = deferred(), h = harness({ response: () => held.promise });
  const loading = h.context.loadMorningReview();
  assert.equal(h.context.maybePromptMorningReview(), true, 'overdue waits while the exact review is being read');
  await h.context.loadMorningReview();
  assert.equal(h.reads.length, 1);
  held.resolve(bundle()); await loading;
  assert.equal(h.context.maybePromptMorningReview(), true);
  assert.equal(h.node('morning-review-dialog').open, true);
  assert.equal(h.context.maybePromptMorningReview(), true, 'its open modal keeps priority even after seen is stored');
  assert.equal(h.node('morning-review-dialog').showCount, 1);
});

test('a failed read releases priority and can retry after the bounded five-minute backoff', async () => {
  const h = harness({ response: Error('Synthetic network failure') });
  await ready(h);
  assert.equal(h.context.maybePromptMorningReview(), false);
  assert.equal(h.storage.size, 0);
  h.response(bundle()); await h.context.loadMorningReview();
  assert.equal(h.reads.length, 1);
  h.context.clock += 300_001; await ready(h);
  assert.equal(h.reads.length, 2);
  assert.equal(h.node('morning-review-dialog').open, true);
});

test('a running report is observed later; settled absent or unusable reports do not invent content', async () => {
  const waiting = harness({ response: bundle({ status: 'running', report: null }) });
  await ready(waiting);
  assert.equal(waiting.node('morning-review-dialog').open, false);
  waiting.context.clock += 300_001; waiting.response(bundle()); await ready(waiting);
  assert.equal(waiting.node('morning-review-dialog').open, true);
  for (const status of ['empty', 'expired', 'not-scheduled']) {
    const h = await ready(harness({ response: bundle({ status, report: null }) }));
    assert.equal(h.node('morning-review-dialog').open, false, status);
    assert.equal(h.storage.size, 0, status);
    h.context.clock += 300_001; await h.context.loadMorningReview();
    assert.equal(h.reads.length, 1, `${status} is an immutable settled result`);
  }
});

test('failed AI keeps yesterday’s verified effort and hides the advice action', async () => {
  for (const status of ['failed', 'uncertain']) {
    const h = await ready(harness({ response: bundle({ status, report: null }) }));
    assert.equal(h.node('morning-review-dialog').open, true);
    assert.match(h.node('morning-review-strength').textContent, /完成了 2 项，记录了 60 分钟/);
    assert.equal(h.node('morning-review-advice').hidden, true);
    assert.equal(h.storage.get('this-moment-morning-review-v1'), TODAY);
  }
});

test('a cross-midnight response cannot become the new day\'s yesterday preview', async () => {
  const held = deferred(), h = harness({ response: () => held.promise });
  const reading = h.context.loadMorningReview();
  h.context.clock += DAY;
  held.resolve(bundle()); await reading;
  assert.equal(h.context.maybePromptMorningReview(), false);
  assert.equal(h.node('morning-review-dialog').open, false);
  assert.equal(h.storage.size, 0);
  h.context.overdueConfirmedDay = '2026-11-06';
  h.response(bundle({ date: TODAY, report: { ...bundle().report, date: TODAY } }));
  await ready(h);
  assert.equal(h.reads[1][0], `/api/reviews?kind=day&date=${TODAY}`);
  assert.equal(h.run('morningReviewOffer.date'), TODAY);
  assert.equal(h.storage.get('this-moment-morning-review-v1'), '2026-11-06');
});

test('a newer day read wins when an old read is still outstanding', async () => {
  const old = deferred(), fresh = deferred(), h = harness({ response: () => old.promise });
  const first = h.context.loadMorningReview();
  h.context.clock += DAY; h.context.overdueConfirmedDay = '2026-11-06';
  h.response(() => fresh.promise);
  const second = h.context.loadMorningReview();
  fresh.resolve(bundle({ date: TODAY, report: { ...bundle().report, date: TODAY } })); await second;
  old.resolve(bundle()); await first;
  assert.equal(h.context.maybePromptMorningReview(), true);
  assert.equal(h.run('morningReviewOffer.date'), TODAY);
  assert.equal(h.run('morningReviewLoadingDay'), null, 'old finally cannot clear or replace the newer request state');
});

test('full report pins exact yesterday and postpones overdue until leaving the review page', async () => {
  const original = bundle({ latestDate: '2026-11-03' }), h = await ready(harness({ response: original }));
  const before = plain(original);
  h.context.openMorningReview();
  assert.equal(h.node('morning-review-dialog').open, false);
  assert.equal(h.context.activePanel, 'review');
  assert.equal(h.context.reviewKind, 'day');
  assert.equal(h.context.reviewDate, YESTERDAY);
  assert.equal(h.context.reviewDateExplicit, true);
  assert.equal(h.node('review-date').value, YESTERDAY);
  assert.equal(h.node('day-button').getAttribute('aria-pressed'), 'true');
  assert.equal(h.node('week-button').getAttribute('aria-pressed'), 'false');
  assert.equal(h.context.analytics, h.context.reviewBundle.analytics);
  assert.deepEqual(plain(h.context.reviewBundles.get(`day:${YESTERDAY}`).report), original.report);
  assert.equal(h.context.maybePromptMorningReview(), true, 'viewing the report keeps the next popup deferred');
  h.context.showPanel('today');
  assert.equal(h.context.maybePromptMorningReview(), false);
  assert.equal(h.run('morningReviewReading'), false);
  assert.deepEqual(original, before);
  assert.equal(h.reads.length, 1);
});

test('dismiss returns focus and resumes the next prompt without changing any business records', async () => {
  const h = harness(), previous = h.node('previous-control'); h.context.document.activeElement = previous;
  await ready(h);
  const stateBefore = plain(h.context.state);
  h.context.dismissMorningReview(); await h.flush();
  assert.equal(h.node('morning-review-dialog').open, false);
  assert.equal(h.context.document.activeElement, previous);
  assert.ok(h.context.overdueQueued > 0);
  assert.deepEqual(plain(h.context.state), stateBefore);
  assert.equal(h.reads.length, 1);
});

test('opening prose is literal text, not executable markup', async () => {
  const original = bundle({ analytics: null });
  original.report.output.opening = { strength: '<img src=x onerror=alert(1)>', adjustment: '<b>今天先推进一件事</b>' };
  const h = await ready(harness({ response: original }));
  assert.equal(h.node('morning-review-strength').textContent, original.report.output.opening.strength);
  h.context.showMorningAdjustment();
  assert.equal(h.node('review-action-full').textContent, original.report.output.opening.adjustment);
  assert.equal(h.node('morning-review-strength').innerHTML, '');
  assert.equal(h.node('review-action-full').innerHTML, '');
});

test('primary, close and Escape use the shipping dismiss handlers; full-report control uses the exact report route', async () => {
  for (const control of ['morning-review-start', 'close-morning-review', 'cancel']) {
    const h = await ready(harness()); h.bindControls(); let prevented = false;
    if (control === 'cancel') h.node('morning-review-dialog').emit('cancel', { preventDefault() { prevented = true; } });
    else h.node(control).emit('click');
    assert.equal(h.node('morning-review-dialog').open, false, control);
    assert.equal(h.run('morningReviewOffer'), null, control);
    assert.equal(h.storage.get('this-moment-morning-review-v1'), TODAY, control);
    assert.equal(h.reads.length, 1, control);
    if (control === 'cancel') assert.equal(prevented, true);
  }
  const h = await ready(harness()); h.bindControls();
  h.node('morning-review-full').emit('click');
  assert.equal(h.context.activePanel, 'review');
  assert.equal(h.context.reviewDate, YESTERDAY);
});

test('reading a full report defers only its opening day and does not suppress tomorrow\'s review', async () => {
  const h = await ready(harness()); h.context.openMorningReview();
  assert.equal(h.context.maybePromptMorningReview(), true);
  h.context.clock += DAY; h.context.overdueConfirmedDay = '2026-11-06';
  assert.equal(h.context.maybePromptMorningReview(), false, 'an old reading session no longer reserves popup priority');
  h.response(bundle({ date: TODAY, report: { ...bundle().report, date: TODAY } }));
  await ready(h);
  assert.equal(h.run('morningReviewOffer.date'), TODAY);
  assert.equal(h.node('morning-review-dialog').showCount, 2);
  assert.equal(h.storage.get('this-moment-morning-review-v1'), '2026-11-06');
});

test('a real achievement stands alone when a compact report has no worthwhile correction', async () => {
  const original = bundle(); original.report.output.opening.adjustment = '';
  const h = await ready(harness({ response: original })); h.bindControls();
  assert.equal(h.node('morning-review-dialog').open, true);
  assert.equal(h.node('morning-review-strength').textContent, '完成了 2 项，记录了 60 分钟。');
  assert.equal(h.node('morning-review-advice').hidden, true);
  h.node('morning-review-advice').emit('click');
  assert.equal(h.node('review-action-dialog').open, false, 'an empty correction cannot open a placeholder');
  assert.equal(h.node('morning-review-dialog').open, true);
  assert.equal(h.reads.length, 1);
  assert.equal(h.storage.get('this-moment-morning-review-v1'), TODAY);
  for (const invalid of [' ', '\t\n', null, 0]) {
    original.report.output.opening.adjustment = invalid;
    assert.equal(h.context.morningReviewContent(original).adjustment, '', 'invalid advice cannot suppress a factual achievement');
  }
});

test('an old frozen report with no advice can still recognise its evidenced achievement without rewriting it', async () => {
  const old = bundle(); delete old.report.output.opening; old.report.output.adjustments = [];
  const before = plain(old), h = await ready(harness({ response: old }));
  assert.equal(h.node('morning-review-dialog').open, true);
  assert.match(h.node('morning-review-progress').textContent, /阅读/);
  assert.equal(h.node('morning-review-advice').hidden, true);
  assert.deepEqual(old, before);
  assert.deepEqual(plain(h.context.morningReviewContent(old)),
    { strength: '完成了 2 项，记录了 60 分钟。', highlight: '「阅读」投入 30 分钟，达成每日预算。', adjustment: '' });
});

const accumulated = (extra = {}) => ({ kind: 'week', date: '2026-11-02', throughDate: YESTERDAY,
  asOf: bundle().asOf, totalSeconds: 9000, recordedDays: 3, ...extra });

test('the small accumulation context comes only from the original dated and frozen weekly snapshot', async () => {
  const original = bundle(); original.analytics.categories = []; original.analytics.accumulation = accumulated();
  const before = plain(original), h = await ready(harness({ response: original }));
  const text = h.node('morning-review-progress').textContent;
  assert.match(text, /11月2日—11月4日/);
  assert.match(text, /150 分钟/);
  assert.equal(h.node('morning-review-progress').hidden, false);
  h.context.clock += 3 * DAY;
  h.context.state.sessions = [{ start: NOW - 20 * DAY, end: NOW + DAY }];
  assert.equal(h.context.morningReviewProgress(original), text, 'current records and current day cannot recalculate a fixed package');
  assert.deepEqual(original, before);
  const old = bundle();
  assert.equal(h.context.morningReviewProgress(old), '');
});

test('a Monday opening labels the previous report week by dates, without calling it this week', () => {
  const reportDay = '2026-11-08', original = bundle({ date: reportDay, asOf: Date.parse(`${reportDay}T22:00:00+08:00`) });
  original.analytics.date = reportDay;
  original.analytics.accumulation = accumulated({ throughDate: reportDay, asOf: original.asOf, recordedDays: 5 });
  original.report.date = reportDay;
  const h = harness(); h.context.clock = Date.parse('2026-11-09T10:00:00+08:00');
  const text = h.context.morningReviewProgress(original);
  assert.match(text, /11月2日—11月8日/);
  assert.equal(text.includes('本周'), false);
});

test('wrong-cutoff, wrong-period, impossible or duplicate one-day accumulation is omitted rather than guessed', () => {
  const h = harness();
  for (const extra of [
    { kind: 'day' }, { throughDate: TODAY }, { asOf: bundle().asOf + 1 },
    { date: YESTERDAY }, { date: TODAY }, { date: '2026-10-20' }, { date: '2026-02-30' },
    { totalSeconds: 3600 }, { totalSeconds: 0 }, { totalSeconds: NaN },
    { recordedDays: 0 }, { recordedDays: 8 }, { recordedDays: 1.5 },
  ]) {
    const original = bundle(); original.analytics.accumulation = accumulated(extra);
    assert.equal(h.context.morningReviewProgress(original), '', JSON.stringify(extra));
  }
  const badAnalytics = bundle(); badAnalytics.analytics.kind = 'week'; badAnalytics.analytics.accumulation = accumulated();
  assert.equal(h.context.morningReviewProgress(badAnalytics), '');
});

test('requesting a small suggestion swaps one dialog at a time and closing restores the same achievement and focus', async () => {
  const original = bundle(), before = plain(original), h = await ready(harness({ response: original })); h.bindControls();
  const offer = h.run('morningReviewOffer');
  h.node('morning-review-advice').emit('click');
  assert.equal(h.node('morning-review-dialog').open, false);
  assert.equal(h.node('review-action-dialog').open, true);
  assert.equal(h.node('review-action-title').textContent, '今天的小建议');
  assert.equal(h.node('review-action-full').textContent, original.report.output.opening.adjustment);
  assert.equal(h.node('close-review-action').getAttribute('aria-label'), '返回昨日收获');
  assert.equal(h.context.maybePromptMorningReview(), true, 'the user-requested detail keeps the next daily prompt deferred');
  h.node('close-review-action').emit('click'); await h.flush();
  assert.equal(h.node('review-action-dialog').open, false);
  assert.equal(h.node('morning-review-dialog').open, true);
  assert.equal(h.run('morningReviewOffer'), offer);
  assert.equal(h.context.document.activeElement, h.node('morning-review-advice'));
  assert.equal(h.node('close-review-action').getAttribute('aria-label'), '关闭完整建议');
  assert.ok(h.modalHistory.filter(entry => entry.action === 'show').every(entry => entry.count === 1));
  assert.equal(h.reads.length, 1, 'reading a suggestion neither calls AI nor even fetches the report again');
  assert.equal(h.storage.get('this-moment-morning-review-v1'), TODAY);
  assert.deepEqual(original, before);
});

test('native Escape in a suggestion returns to the prior popup, while a crossed day retires the old offer', async () => {
  const h = await ready(harness()); h.bindControls(); h.node('morning-review-advice').emit('click');
  h.node('review-action-dialog').emit('cancel');
  assert.equal(h.node('morning-review-dialog').open, true);
  assert.equal(h.node('review-action-dialog').open, false);
  h.node('morning-review-advice').emit('click');
  h.context.clock += DAY;
  h.node('review-action-dialog').emit('cancel'); await h.flush();
  assert.equal(h.node('morning-review-dialog').open, false, 'an old offer is not restored as today’s first popup');
  assert.equal(h.node('review-action-dialog').open, false);
  assert.equal(h.run('morningReviewOffer'), null);
  assert.equal(h.run('morningReviewAdviceOffer'), null);
  assert.equal(h.storage.get('this-moment-morning-review-v1'), TODAY, 'the next day is not marked seen by closing yesterday’s detail');
  assert.equal(h.reads.length, 1);
});

test('a visible confirmed-stop acknowledgement is read before any delayed morning popup', async () => {
  const h = harness(); await h.context.loadMorningReview();
  h.context.celebrationEffort = { sessionId: 'confirmed-stop' }; h.node('celebration').hidden = false;
  assert.equal(h.context.maybePromptMorningReview(), true);
  assert.equal(h.node('morning-review-dialog').open, false);
  assert.equal(h.storage.size, 0);
  h.node('celebration').hidden = true; h.context.celebrationEffort = null;
  assert.equal(h.context.maybePromptMorningReview(), true);
  assert.equal(h.node('morning-review-dialog').open, true);
});
