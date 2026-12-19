import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { browserHelpers, browserContext } from './browser-helpers.mjs';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const shell = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const section = (start, end) => {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return source.slice(from, to);
};
const offset = 8 * 3600000, day = 86400000;
const stamp = date => Date.parse(date + 'T00:00:00+08:00');
const now = stamp('2026-11-04') + 12 * 3600000;
const currentWeek = { kind: 'week', date: '2026-11-02', start: stamp('2026-11-02'), end: stamp('2026-11-09'), asOf: now,
  checkinCount: 0, totalSeconds: 0, tasks: [], categories: [] };

function harness(extra = {}) {
  const nodes = new Map(), calls = [], stored = [];
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', value: '', hidden: false, open: false,
      replaceChildren() { this.innerHTML = ''; }, showModal() { this.open = true; } });
    return nodes.get(id);
  };
  const context = browserContext({ ...browserHelpers,  $: node, reviewKind: 'week', reviewDate: '', reviewDateExplicit: false,
    analytics: null, reviewBundle: null, reviewReadError: '', analyticsFetchedAt: 0,
    analyticsLoading: false, analyticsSequence: 0, reviewLoadingKey: '', reviewBundles: new Map(),
    legacyReviewRequests: [], observingLegacyReview: false, LEGACY_REVIEW_KEY: 'legacy-key',
    ZONE_OFFSET: offset, DAY: day, serverOffset: 0, Date: class extends Date { static now() { return now; } },
    state: { settings: { weekStart: 1 }, taskChanges: [], taskComments: [], sessionChanges: [] },
    document: { activeElement: null }, navigator: { onLine: true }, connected: true,
    writeStorage: (...args) => stored.push(args), adoptState: next => { context.state = next; }, renderControls() {},
    api: async (path, body) => { calls.push({ path, body }); return context.result; }, ...extra });
  vm.runInContext(section('  const escape =', '  function dailySeconds(')
    + section('  async function observeLegacyReview(', '  function notificationPermission('), context);
  return { context, calls, stored, node };
}

function fixedBundle(date = '2026-11-04', seconds = 1800) {
  return { kind: 'day', date, status: 'ready', asOf: stamp(date) + 12 * 3600000,
    report: { id: 'report-' + date, output: { summary: '保存的总结', observations: ['过去的观察'], adjustments: ['保留原建议'] } },
    analytics: { kind: 'day', date, start: stamp(date), end: stamp(date) + day, asOf: stamp(date) + 12 * 3600000,
      totalSeconds: seconds, checkinCount: 1, tasks: [{ id: 'old', title: '原任务', checkinCount: 1 }], categories: [] } };
}

test('the week view uses current-week records when its report is still scheduled', async () => {
  const h = harness();
  h.context.api = async path => {
    h.calls.push(path);
    return path.startsWith('/api/reviews') ? { kind: 'week', date: currentWeek.date, status: 'scheduled', latestDate: '2026-10-26' } : currentWeek;
  };
  await h.context.loadAnalytics();
  assert.deepEqual(h.calls, ['/api/reviews?kind=week&date=2026-11-04', '/api/analytics?kind=week&date=2026-11-04']);
  assert.equal(h.context.reviewDate, '2026-11-04');
  assert.match(h.node('review-period').textContent, /本周 · 2026-11-02 至 2026-11-08/);
  assert.match(h.node('review-status').textContent, /按当前记录汇总.*12:00/);
  assert.match(h.node('analytics-result').innerHTML, /这段时间还没有完成记录/);
  assert.match(shell, /class="selected" type="button" data-review-kind="day" aria-pressed="true"/);
  assert.doesNotMatch(shell, /id="review-feedback-form"|id="review-generate"|id="review-result"|id="review-conclusions"/);
});

test('adjacent day navigation reads the chosen frozen package and keeps it explicitly selected', async () => {
  const h = harness({ reviewKind: 'day', reviewDate: '2026-11-04' });
  const saved = fixedBundle('2026-11-03'), before = JSON.stringify(saved);
  h.context.api = async (path, body) => { h.calls.push({ path, body }); return saved; };
  await h.context.moveReviewPeriod(-1);
  assert.equal(h.context.reviewDate, '2026-11-03');
  assert.equal(h.node('review-date').value, '2026-11-03');
  assert.equal(h.context.reviewDateExplicit, true);
  assert.equal(h.context.analytics.totalSeconds, saved.analytics.totalSeconds);
  assert.equal(JSON.stringify(saved), before, 'navigation never rewrites a saved report');
  assert.deepEqual(h.calls, [{ path: '/api/reviews?kind=day&date=2026-11-03', body: undefined }]);
  await h.context.loadAnalytics();
  assert.equal(h.context.reviewDate, '2026-11-03', 'background reads do not reset the chosen historical day');
  assert.equal(h.calls.length, 1, 'the saved package is reused without a generation request');
});

test('period shortcuts cross date boundaries and block future days or weeks', async () => {
  const h = harness({ reviewKind: 'day', reviewDate: '2026-01-01' });
  let reads = 0;
  h.context.loadAnalytics = async () => { reads++; };
  await h.context.moveReviewPeriod(-1);
  assert.equal(h.context.reviewDate, '2025-12-31');
  await h.context.moveReviewPeriod(1);
  assert.equal(h.context.reviewDate, '2026-01-01');
  h.context.reviewDate = '2026-11-04'; h.context.renderReview();
  assert.equal(h.node('review-next-period').disabled, true);
  await h.context.moveReviewPeriod(1);
  assert.equal(reads, 2);
  h.context.reviewKind = 'week'; h.context.reviewDate = '2026-10-31';
  h.context.state.settings.weekStart = 7;
  await h.context.moveReviewPeriod(1);
  assert.equal(h.context.reviewDate, '2026-11-04', 'the current week selects today rather than a future weekday');
  assert.equal(h.node('review-next-period').disabled, true);
  assert.equal(h.node('review-previous-period').textContent, '‹ 上一周');
  await h.context.moveReviewPeriod(1);
  assert.equal(reads, 3);
  await h.context.moveReviewPeriod(-1);
  assert.equal(h.context.reviewDate, '2026-10-28');
  assert.equal(h.node('review-next-period').disabled, false);
  assert.match(shell, /id="review-previous-period"/);
  assert.match(shell, /id="review-next-period"/);
});

test('returning to a cached day while the previous day is loading restores its numeric records', async () => {
  const h = harness({ reviewKind: 'day', reviewDate: '2026-11-04', reviewDateExplicit: true });
  const saved = { ...fixedBundle(), requestedDate: '2026-11-04' };
  h.context.reviewBundle = saved; h.context.analytics = saved.analytics;
  h.context.reviewBundles.set('day:2026-11-04', saved);
  h.context.renderAnalytics();
  const original = h.node('analytics-result').innerHTML;
  assert.ok(original);
  let resolvePrevious;
  h.context.api = () => new Promise(resolve => { resolvePrevious = resolve; });
  const previous = h.context.moveReviewPeriod(-1);
  assert.equal(h.node('analytics-result').innerHTML, '');
  await h.context.moveReviewPeriod(1);
  assert.equal(h.node('analytics-result').innerHTML, original);
  resolvePrevious(fixedBundle('2026-11-03'));
  await previous;
  assert.equal(h.context.reviewDate, '2026-11-04');
  assert.equal(h.node('analytics-result').innerHTML, original, 'late reads cannot replace the restored period');
});

test('today’s recorded effort is available without a scheduled-advice panel', async () => {
  const h = harness({ reviewKind: 'day' });
  const stats = { ...fixedBundle().analytics, totalSeconds: 1200, checkinCount: 0,
    projects: [{ name: '论文研究', seconds: 1200 }],
    categories: [{ name: '论文研究', seconds: 1200, quotaSeconds: 3600 }] };
  h.context.api = async path => path.startsWith('/api/reviews')
    ? { kind: 'day', date: '2026-11-04', status: 'scheduled', scheduledAt: now + 10 * 3600000 }
    : stats;
  await h.context.loadAnalytics();
  const html = h.node('analytics-result').innerHTML;
  assert.match(html, /论文研究.*20 分钟/);
  assert.doesNotMatch(html, /准备本期回顾|本期结论/);
});

test('review period labels stay available and only record read errors are surfaced', () => {
  const h = harness({ reviewKind: 'day', reviewDate: '2026-11-04', reviewBundle: { kind: 'day', date: '2026-11-04', requestedDate: '2026-11-04', status: 'empty' } });
  h.context.renderReview();
  assert.equal(h.node('review-state-note').hidden, true);
  assert.equal(h.node('records-period-label').textContent, '当天记录');
  h.context.reviewBundle.status = 'failed';
  h.context.reviewBundle.error = '本期总结暂不可用。';
  h.context.renderReview();
  assert.equal(h.node('review-state-note').hidden, true);
  h.context.reviewReadError = '暂时无法读取记录。';
  h.context.renderReview();
  assert.equal(h.node('review-state-note').textContent, '暂时无法读取记录。');
  assert.equal(h.node('review-state-note').hidden, false);
  h.context.reviewKind = 'week'; h.context.renderReview();
  assert.equal(h.node('records-period-label').textContent, '当周记录');
});

test('a model failure neither hides recorded effort nor produces a review warning', () => {
  const saved = { ...fixedBundle(), requestedDate: '2026-11-04', report: null, status: 'failed',
    error: 'DeepSeek 暂时繁忙，请稍后再试；计时和统计仍可使用。', nextAt: stamp('2026-11-05') + 22 * 3600000 };
  const h = harness({ reviewKind: 'day', reviewDate: '2026-11-04', reviewBundle: saved, analytics: saved.analytics });
  h.context.renderAnalytics(); h.context.renderReview();
  assert.equal(h.node('review-state-note').hidden, true);
  assert.match(h.node('analytics-result').innerHTML, /30 分钟/);
  assert.equal(h.calls.length, 0);
  assert.equal(saved.status, 'failed');
  assert.equal(saved.report, null);
  saved.status = 'uncertain';
  h.context.renderReview();
  assert.equal(h.node('review-state-note').hidden, true);
  assert.equal(h.calls.length, 0);
});

test('completed tasks and bounded progress lead the compact review before category time', () => {
  const h = harness({
    analytics: { ...currentWeek, checkinCount: 10, totalSeconds: 3600,
      tasks: [{ id: 'routine', title: '读书', checkinCount: 4 }, { id: 'one', title: '<专案>', checkinCount: 1 },
        { id: 'third', title: '第三项', checkinCount: 1 }, { id: 'fourth', title: '第四项', checkinCount: 1 },
        { id: 'fifth', title: '第五项', checkinCount: 1 }, { id: 'sixth', title: '第六项', checkinCount: 1 },
        { id: 'seventh', title: '第七项', checkinCount: 1 }, { id: 'zero', title: '无完成', checkinCount: 0 }],
      categories: [{ name: '<创作>', seconds: 3000 }, { name: '阅读', seconds: 600 }, { name: '未记录分类', seconds: 0 }] },
    state: {
      taskChanges: [{ kind: 'notes', taskId: 'one', at: now - 1000, before: '- 旧目标', after: '- 旧目标\n- 已提交稿件' },
        { kind: 'notes', taskId: 'third', at: now + 1, before: '', after: '未来的更新' }],
      taskComments: [{ taskId: 'routine', createdAt: currentWeek.start - 1, text: '以前的评论' },
        { taskId: 'third', createdAt: now - 500, updatedAt: now + 1000, text: '事后的内容' },
        { taskId: 'fourth', createdAt: now - 400, deletedAt: now - 1, text: '已删除评论' },
        { taskId: 'one', createdAt: now - 2000, text: '较旧进展' },
        { taskId: 'zero', createdAt: now, text: '未完成任务进展' }],
    },
  });
  h.context.renderAnalytics();
  const html = h.node('analytics-result').innerHTML;
  assert.ok(html.indexOf('已完成') < html.indexOf('投入时间'));
  assert.ok(html.indexOf('&lt;专案&gt;') < html.indexOf('读书'));
  assert.match(html, /备注更新 · 已提交稿件/);
  assert.match(html, /读书.*4 次/);
  assert.match(html, /其余 2 项/);
  assert.match(html, /&lt;创作&gt;.*50 分钟/);
  assert.doesNotMatch(html, /<专案>|<创作>|旧目标|较旧进展|以前的评论|已删除评论|未来的更新|事后的内容|未完成任务进展|未记录分类|<svg/);
});

test('a selected day retains its cutoff and immutable statistics without the saved prose', async () => {
  const h = harness({ reviewKind: 'day', reviewDate: '2026-11-03', reviewDateExplicit: true });
  const bundle = fixedBundle('2026-11-03');
  bundle.report.output.adjustments = ['保留原建议' + '<img src=x onerror=bad()>'.repeat(4)];
  h.context.result = bundle;
  h.context.state.taskComments = [{ taskId: 'old', createdAt: stamp('2026-11-03') + 10, text: '未纳入固定报告的资料' }];
  h.context.state.sessionChanges = [{ at: now, after: { start: stamp('2026-11-03'), end: stamp('2026-11-03') + 1000 } }];
  await h.context.loadAnalytics();
  assert.deepEqual(h.calls, [{ path: '/api/reviews?kind=day&date=2026-11-03', body: undefined }]);
  assert.match(h.node('review-status').textContent, /保存时统计/);
  assert.doesNotMatch(shell, /id="review-records-note"|id="review-open-records"/);
  assert.match(h.node('analytics-result').innerHTML, /原任务/);
  assert.doesNotMatch(h.node('analytics-result').innerHTML, /未纳入固定报告的资料/);
  const before = JSON.stringify(bundle);
  assert.doesNotMatch(h.node('analytics-result').innerHTML, /保存的总结|保留原建议|<img|分析依据|过去的观察/);
  h.context.result = fixedBundle('2026-11-03', 9999);
  await h.context.loadAnalytics();
  assert.equal(h.calls.length, 1);
  assert.equal(h.context.analytics.totalSeconds, 1800);
  assert.equal(JSON.stringify(bundle), before);
});

test('weekly quotas count met days separately from total time and the peak uses the full hourly data', () => {
  const h = harness();
  const stats = { ...currentWeek, categories: [{ id: 'shared', name: '共用配额' }],
    quotaDays: [
      { categories: [{ id: 'shared', quotaSeconds: 1800, seconds: 3600, met: true }] },
      { categories: [{ id: 'shared', quotaSeconds: 1800, seconds: 0, met: false }] },
    ],
    rhythm: { hourly: [{ hour: 8, seconds: 2400 }, { hour: 17, seconds: 5400 }],
      timeline: [{ start: currentWeek.start + 8 * 3600000, end: currentWeek.start + 8.5 * 3600000, title: '<晨间练习>' }] },
  };
  h.context.analytics = stats;
  h.context.renderAnalytics();
  const html = h.node('analytics-result').innerHTML;
  assert.match(html, /共用配额.*达标 1 \/ 2 天.*1 小时 \/ 1 小时/);
  assert.match(html, /<details class="review-disclosure review-timeline" data-review-inline>/);
  assert.match(html, /17:00–18:00 投入最多/);
  assert.match(html, /08:00–08:30.*&lt;晨间练习&gt;/);
});

test('a current week follows the configured start without replacing historical saved boundaries', async () => {
  const h = harness();
  h.context.state.settings.weekStart = 7;
  const oldWeek = { ...currentWeek, totalSeconds: 5400 };
  h.context.api = async path => {
    h.calls.push(path);
    return path.startsWith('/api/reviews') ? { kind: 'week', date: oldWeek.date, status: 'ready', analytics: oldWeek }
      : { ...currentWeek, start: stamp('2026-11-01'), end: stamp('2026-11-08'), date: '2026-11-01' };
  };
  await h.context.loadAnalytics();
  assert.match(h.node('review-period').textContent, /2026-11-01 至 2026-11-07/);
  assert.equal(h.context.analytics.totalSeconds, 0);
  assert.equal(h.context.reviewBundle, null);
  h.context.reviewDateExplicit = true;
  await h.context.loadAnalytics();
  assert.match(h.node('review-period').textContent, /2026-11-02 至 2026-11-08/);
  assert.equal(h.context.analytics.totalSeconds, 5400);
  assert.match(h.node('review-status').textContent, /保存时统计/);
});

test('a delayed live result cannot replace a newly selected day', async () => {
  const h = harness();
  let release;
  h.context.api = async path => {
    if (path.startsWith('/api/analytics?kind=week')) return new Promise(resolve => { release = resolve; });
    return path.includes('kind=week') ? { kind: 'week', date: currentWeek.date, status: 'scheduled' } : fixedBundle();
  };
  const older = h.context.loadAnalytics();
  await new Promise(resolve => setImmediate(resolve));
  h.context.reviewKind = 'day';
  h.context.reviewDate = '2026-11-04';
  h.context.reviewDateExplicit = true;
  h.context.resetReviewPeriod();
  await h.context.loadAnalytics();
  release(currentWeek);
  await older;
  assert.equal(h.context.selectedReviewBundle().date, '2026-11-04');
  assert.equal(h.context.analytics.kind, 'day');
  assert.equal(h.context.analytics.totalSeconds, 1800);
});

test('history with only saved text shows current numeric records and never exposes the text', async () => {
  const h = harness({ reviewKind: 'day', reviewDate: '2026-11-01', reviewDateExplicit: true });
  const saved = fixedBundle('2026-11-01');
  h.context.api = async path => {
    h.calls.push(path);
    return path.startsWith('/api/reviews') ? { ...saved, analytics: null, status: 'legacy' } : saved.analytics;
  };
  await h.context.loadAnalytics();
  assert.deepEqual(h.calls, ['/api/reviews?kind=day&date=2026-11-01', '/api/analytics?kind=day&date=2026-11-01']);
  assert.match(h.node('analytics-result').innerHTML, /原任务/);
  assert.match(h.node('review-status').textContent, /按当前记录汇总/);
  assert.doesNotMatch(h.node('analytics-result').innerHTML, /保存的总结/);
});

test('legacy pending review is observed by ID without a POST', async () => {
  const h = harness(), request = { path: '/api/insights', body: { kind: 'week', requestId: 'same-legacy-id' } };
  h.context.legacyReviewRequests = [request]; h.context.result = { status: 'running', definitive: false };
  await h.context.observeLegacyReview();
  assert.equal(h.context.legacyReviewRequests[0], request);
  h.context.result = { status: 'done', definitive: true };
  await h.context.observeLegacyReview();
  assert.equal(h.context.legacyReviewRequests.length, 0);
  assert.equal(h.calls.length, 2);
  for (const call of h.calls) { assert.equal(call.path, '/api/insights/status?requestId=same-legacy-id'); assert.equal(call.body, undefined); }
  assert.deepEqual(h.stored.at(-1), ['legacy-key', null]);
});

test('review schedule changes honor server cooldown while quota reminders remain independently editable', async () => {
  const nodes = new Map(), calls = [], notices = [];
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', dataset: {}, handlers: {}, addEventListener(name, callback) { this.handlers[name] = callback; } });
    return nodes.get(id);
  };
  const context = browserContext({ ...browserHelpers,  $: node, now: () => now, state: { reviewSchedule: { editableAt: now + day } },
    feedback: message => notices.push(message), activePanel: 'settings', renderSettings() {}, renderControls() {}, loadAnalytics() {},
    mutate: async (path, body) => { calls.push({ path, body: JSON.parse(JSON.stringify(body)) }); return true; } });
  vm.runInContext(section('  $("review-settings-form").addEventListener(', '  document.querySelectorAll("[data-review-kind]").forEach('), context);
  node('daily-review-time').value = '23:00'; node('weekly-review-time').value = '22:30'; node('week-start').value = '1';
  await node('review-settings-form').handlers.submit({ preventDefault() {} });
  assert.equal(calls.length, 0);
  assert.match(notices[0], /本周已修改过/);
  context.state.reviewSchedule.editableAt = now - 1;
  await node('review-settings-form').handlers.submit({ preventDefault() {} });
  assert.deepEqual(calls, [{ path: '/api/settings', body: { dailyReviewTime: '23:00', weeklyReviewTime: '22:30', weekStart: 1 } }]);
  assert.equal(node('review-settings-form').dataset.dirty, 'false');
  const quotaForm = section('  $("settings-form").addEventListener(', '  $("review-settings-form").addEventListener(');
  assert.doesNotMatch(quotaForm, /week-start|dailyReviewTime|weeklyReviewTime|editableAt/);
  assert.match(shell, /每个自然周可修改一次，周一恢复修改机会/);
});


test('hourly bars retain zero, partial and peak heights without inline CSS under the shipping CSP', () => {
  const h = harness();
  const html = h.context.renderReviewTimeline({kind:'day',rhythm:{hourly:[
    {hour:8,seconds:1800}, {hour:9,seconds:3600},
  ], timeline:[]}});
  const bars = [...html.matchAll(/<rect class="([^"]*)" x="0" y="([^"]+)" width="10" height="([^"]+)"/g)];
  assert.equal(bars.length,24);
  assert.deepEqual(bars[0].slice(1),['','100','0']);
  assert.deepEqual(bars[8].slice(1),['','50','50']);
  assert.deepEqual(bars[9].slice(1),['is-peak','0','100']);
  assert.doesNotMatch(html,/\sstyle=/);
  const headers = readFileSync(new URL('../public/_headers',import.meta.url),'utf8');
  assert.match(headers,/style-src 'self';/);
});

test('project review joins frozen evidence without mixing same-name projects or budget carryover', () => {
  const h = harness({analytics:{...currentWeek, totalSeconds:1800, projectDetails:[
    {key:'project:a',name:'阅读',seconds:600,budgets:[{kind:'category',title:'阅读',actualSeconds:1200,goalSeconds:1800,metDays:0,days:1}],
      completedTasks:[{id:'a',title:'第一本书',checkinCount:1}],progressRecords:[{title:'第一本书',text:'整理了提纲',at:now,kind:'comment'}]},
    {key:'project:b',name:'阅读',seconds:1200,budgets:[],completedTasks:[{id:'b',title:'第二本书',checkinCount:1}],progressRecords:[]},
  ]}});
  h.context.renderAnalytics();
  const html=h.node('analytics-result').innerHTML;
  assert.equal((html.match(/class="review-project"/g)||[]).length,2);
  assert.match(html,/已投入 10 分钟/);
  assert.match(html,/20 分钟 \/ 30 分钟/);
  const parts=html.split('<section class="review-project">');
  assert.match(parts[1],/第一本书.*整理了提纲/);
  assert.doesNotMatch(parts[1],/第二本书/);
  assert.match(parts[2],/第二本书/);
});

test('legacy grouped review uses only stored project facts and keeps unknown budget attribution separate', () => {
  const h=harness({analytics:{...currentWeek,totalSeconds:600,checkinCount:1,projects:[{name:'历史项目',seconds:600}],
    tasks:[{id:'old',title:'原完成项',projectName:'历史项目',checkinCount:1}],
    progressRecords:[{taskId:'old',title:'原完成项',projectName:'历史项目',text:'当时的记录',at:now,kind:'notes'}]},
    state:{tasks:[{id:'old',projectName:'今天的新项目'}],taskComments:[{taskId:'old',createdAt:now,text:'事后添加的内容'}]}});
  const before=JSON.stringify(h.context.analytics);
  h.context.renderAnalytics();
  const html=h.node('analytics-result').innerHTML;
  assert.match(html,/历史项目.*10 分钟.*原完成项.*当时的记录/);
  assert.doesNotMatch(html,/今天的新项目|事后添加的内容/);
  assert.equal(JSON.stringify(h.context.analytics),before);
});

test('incomplete legacy packages retain completion and time totals instead of hiding missing evidence', () => {
  const h=harness({analytics:{...currentWeek,totalSeconds:1800,checkinCount:3,
    projects:[{name:'阅读',seconds:600}],tasks:[],categories:[]}});
  h.context.renderAnalytics();
  const html=h.node('analytics-result').innerHTML;
  assert.match(html,/已完成.*3 次/);
  assert.match(html,/没有保存任务明细/);
  assert.match(html,/投入时间.*30 分钟/);
});

test('budget projects stay visible before large unassigned historical totals without changing saved order', () => {
  const h=harness({analytics:{...currentWeek, projectDetails:[
    {key:'unassigned',name:'其他历史记录',seconds:30000,budgets:[],completedTasks:[],progressRecords:[]},
    {key:'project:focus',name:'阅读',seconds:600,budgets:[{kind:'category',title:'阅读',actualSeconds:600,goalSeconds:1800,metDays:0,days:1}],completedTasks:[],progressRecords:[]}
  ]}});
  const before=JSON.stringify(h.context.analytics);
  h.context.renderAnalytics();
  const html=h.node('analytics-result').innerHTML;
  assert.ok(html.indexOf('<h3>阅读</h3>')<html.indexOf('<h3>其他历史记录</h3>'));
  assert.equal(JSON.stringify(h.context.analytics),before);
});

test('legacy markup stays literal and malformed or hostile emphasis cannot become active HTML', () => {
  const h=harness();
  assert.equal(h.context.reviewInlineText('保留 **原有星号** 与备注。',undefined),'保留 **原有星号** 与备注。');
  assert.equal(h.context.reviewInlineText('**整句话**',1),'**整句话**');
  assert.equal(h.context.reviewInlineText('**两个**和**重点**',1),'**两个**和**重点**');
  assert.equal(h.context.reviewInlineText('未闭合**重点',1),'未闭合**重点');
  const hostile=h.context.reviewInlineText('写下 **<img src=x>** 后继续。<script>bad()</script>',1);
  assert.match(hostile,/<strong>&lt;img src=x&gt;<\/strong>/);
  assert.doesNotMatch(hostile,/<img|<script/);
  assert.match(hostile,/&lt;script&gt;/);
});
