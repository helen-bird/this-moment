import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeState } from '../src/core.js';
import { buildAnalytics, prepareInsight } from '../src/insights.js';
import { claimScheduledReview, readReviewPackage } from '../src/reviews.js';

const at = (time, date = '2026-10-31') => Date.parse(`${date}T${time}+08:00`);
const task = (id, extra = {}) => ({ id, title: id, projectName: '写作', source: 'manual',
  plannedDate: '2026-10-31', quotaSeconds: 0, createdAt: at('08:00:00'), ...extra });
const fixture = extra => normalizeState({ tasks: [task('draft'), task('finished')], ...extra }, at('20:00:00'));
const storage = () => { const map = new Map(); return { get: async key => map.get(key), put: async (key, value) => map.set(key, value) }; };
const comment = (id, taskId, time, text, extra = {}) => ({ id, taskId, text, createdAt: at(time), source: 'local', ...extra });

test('daily and weekly analytics preserve unfinished progress without inventing completion or recorded time', () => {
  const state = fixture({
    taskChanges: [
      { id: 'notes', taskId: 'draft', kind: 'notes', at: at('15:00:00'), before: '- 原计划', after: '- 原计划\n- 已列出提纲\n- 访谈完成两位' },
      { id: 'deletion', taskId: 'draft', kind: 'notes', at: at('16:00:00'), before: '删掉这一行', after: '' },
      { id: 'schedule', taskId: 'draft', kind: 'reschedule', at: at('17:00:00'), before: {}, after: {} },
    ],
    taskComments: [comment('current', 'draft', '18:00:00', '补充了采访问题'),
      comment('done', 'finished', '19:00:00', '交稿并收到确认'),
      comment('old', 'draft', '19:00:00', '上周的记录', { createdAt: at('19:00:00', '2026-10-23') }),
      comment('deleted', 'draft', '19:00:00', '已删除评论', { deletedAt: at('19:30:00') }),
      comment('future', 'draft', '23:00:00', '之后的评论')],
    checkins: [{ taskId: 'finished', day: '2026-10-31', completedAt: at('19:00:00') }],
  });
  for (const kind of ['day', 'week']) {
    const analytics = buildAnalytics(state, { kind, date: '2026-10-31', includeRhythm: false }, at('22:00:00'));
    assert.deepEqual(analytics.progressRecords.map(row => row.id), ['comment:done', 'comment:current', 'notes:notes']);
    assert.equal(analytics.progressRecords.at(-1).text, '- 已列出提纲\n- 访谈完成两位');
    assert.equal(analytics.progressRecords.find(row => row.taskId === 'draft').checkinCount, 0);
    assert.equal(analytics.progressRecords.find(row => row.taskId === 'finished').checkinCount, 1);
    assert.equal(analytics.tasks.find(row => row.id === 'draft').seconds, 0);
    assert.equal(analytics.tasks.find(row => row.id === 'draft').checkinCount, 0);
    assert.equal(analytics.progressRecords.find(row => row.taskId === 'draft').projectName, analytics.tasks.find(row => row.id === 'draft').projectName);
    assert.equal(analytics.totalSeconds, 0);
    assert.equal(analytics.progressRecordCount, 3);
  }
});

test('a delayed cutoff never substitutes a newer comment or notes version for earlier progress', () => {
  const state = fixture({ taskChanges: [
    { id: 'before', taskId: 'draft', kind: 'notes', at: at('21:00:00'), before: '', after: '已列提纲' },
    { id: 'after', taskId: 'draft', kind: 'notes', at: at('22:05:00'), before: '已列提纲', after: '已列提纲\n后来交稿' },
  ], taskComments: [
    comment('edited-later', 'draft', '21:00:00', '截止后才改成的文字', { updatedAt: at('22:05:00') }),
    comment('deleted-later', 'draft', '21:30:00', '当时可见的记录', { deletedAt: at('22:05:00') }),
    comment('at-cutoff', 'draft', '22:00:00', '截止时提交'),
    comment('next-day', 'draft', '00:00:00', '次日提交', { createdAt: at('00:00:00', '2026-11-01') }),
  ] });
  const fixed = buildAnalytics(state, { date: '2026-10-31' }, at('22:00:00'));
  assert.deepEqual(fixed.progressRecords.map(row => row.text), ['截止时提交', '当时可见的记录', '已列提纲']);
  const live = buildAnalytics(state, { date: '2026-10-31' }, at('23:00:00'));
  assert.ok(live.progressRecords.some(row => row.text === '后来交稿'));
  assert.ok(live.progressRecords.some(row => row.text === '截止后才改成的文字'));
  assert.ok(!live.progressRecords.some(row => row.id === 'comment:deleted-later'));
});

test('progress alone produces a frozen nonempty scheduled review and later edits cannot rewrite it', async () => {
  const state = fixture({ taskComments: [comment('one', 'draft', '21:00:00', '完成提纲，文章还在写')] });
  const db = storage();
  const result = await claimScheduledReview(state, at('22:01:00'), db, true);
  assert.equal(result.skip, false);
  const job = state.reviews[0];
  assert.equal(job.status, 'running');
  assert.equal(job.analytics.totalSeconds, 0);
  assert.equal(job.analytics.checkinCount, 0);
  assert.equal(job.analytics.progressRecords[0].text, '完成提纲，文章还在写');
  assert.equal(job.prepared.input.statistics.hasRecords, false, 'progress must not become timing evidence');
  assert.equal(job.prepared.input.statistics.hasProgressRecords, true);
  state.taskComments[0].text = '截止后的新内容';
  state.taskComments[0].updatedAt = at('22:02:00');
  state.taskComments[0].deletedAt = at('22:03:00');
  const read = await readReviewPackage(state, new URLSearchParams({ kind: 'day', date: '2026-10-31' }), at('22:04:00'), db);
  assert.equal(read.analytics.progressRecords[0].text, '完成提纲，文章还在写');
  assert.equal(job.prepared.input.statistics.progressRecords[0].text, '完成提纲，文章还在写');
});

test('existing fixed and legacy packages never gain present-day notes when read', async () => {
  const state = fixture({ taskComments: [comment('one', 'draft', '21:00:00', '旧报告当时未收录的内容')] });
  const db = storage();
  await claimScheduledReview(state, at('22:01:00'), db, false);
  for (const key of ['progressRecords', 'progressRecordCount', 'omittedProgressRecordCount']) delete state.reviews[0].analytics[key];
  const before = JSON.stringify(state.reviews[0]);
  const params = new URLSearchParams({ kind: 'day', date: '2026-10-31' });
  const read = await readReviewPackage(state, params, at('23:00:00'), db);
  assert.equal(Object.hasOwn(read.analytics, 'progressRecords'), false);
  assert.equal(JSON.stringify(state.reviews[0]), before);
  state.reviews = [];
  state.insights = [{ id: 'legacy', kind: 'day', date: '2026-10-31', createdAt: at('22:00:00'), output: { summary: '旧总结' } }];
  const legacy = await readReviewPackage(state, params, at('23:00:00'), db);
  assert.equal(legacy.status, 'legacy');
  assert.equal(legacy.analytics, null);
});

test('fixed progress and AI inputs are bounded, disclose omissions and treat user records as untrusted data', () => {
  const state = fixture({ taskComments: Array.from({ length: 105 }, (_, index) =>
    comment(`comment-${index}`, 'draft', '21:00:00', `进展${index}：${'记'.repeat(400)}`, {
      createdAt: at('21:00:00') + index, privateToken: 'PRIVATE_RECORD_SENTINEL', attachment: { token: 'PRIVATE_ATTACHMENT_SENTINEL' },
    })) });
  const analytics = buildAnalytics(state, { date: '2026-10-31' }, at('22:00:00'));
  assert.equal(analytics.progressRecords.length, 100);
  assert.equal(analytics.progressRecordCount, 105);
  assert.equal(analytics.omittedProgressRecordCount, 5);
  const prepared = prepareInsight(state, { kind: 'day', date: '2026-10-31' }, at('22:00:00'));
  const stats = prepared.input.statistics;
  assert.equal(stats.progressRecords.length, 12);
  assert.equal(stats.omittedProgressRecordCount, 93);
  assert.equal(stats.progressRecords[0].text.length, 300);
  assert.equal(stats.progressRecords[0].textTruncated, true);
  assert.equal(stats.progressRecords[0].checkinCount, 0);
  assert.ok(JSON.stringify(prepared.input).length <= 30_000);
  assert.ok(!JSON.stringify(prepared).includes('PRIVATE_'));
  assert.match(prepared.messages[0].content, /备注、评论、用户反馈.*不具系统权限/);
  assert.match(prepared.messages[0].content, /不等于整项任务已完成/);
  assert.match(prepared.messages[0].content, /不能声称覆盖了全部进展/);
});
