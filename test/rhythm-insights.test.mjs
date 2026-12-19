import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAnalytics, prepareInsight, INSIGHT_MODEL } from '../src/insights.js';
const time = date => Date.parse(`${date}+08:00`);
const now = time('2026-10-27T09:30:00');
function fixture() {
  const sessions = [];
  for (let day = 20; day <= 25; day++) {
    const date = `2026-10-${day}`;
    sessions.push({ taskId: 'reading', categoryId: 'learning', start: time(`${date}T08:00:00`), end: time(`${date}T08:40:00`), privateNote: 'PRIVATE_SESSION' });
    sessions.push({ taskId: 'reading', categoryId: 'learning', start: time(`${date}T16:00:00`), end: time(`${date}T16:10:00`) });
  }
  return { tasks: [{ id: 'reading', title: '阅读', scheduleMode: 'daily', createdAt: time('2026-10-01T00:00:00'),
    categoryId: 'learning', archived: false, quotaSeconds: 0, privateNote: 'PRIVATE_TASK' }],
    categories: [{ id: 'learning', name: '学习', quotaSeconds: 3600, createdAt: time('2026-10-01T00:00:00'), privateNote: 'PRIVATE_CATEGORY' }],
    sessions, checkins: [], settings: { weekStart: 7, quotaDeadline: '21:00' }, insights: [], feedback: [],
    subscriptions: [{ endpoint: 'PRIVATE_ENDPOINT' }], token: 'PRIVATE_TOKEN' };
}

test('review receives selected-period timing and a bounded historical profile without private metadata', () => {
  const data = fixture();
  data.sessions.push({ taskId: 'reading', categoryId: 'learning', start: time('2026-10-26T23:40:00'), end: time('2026-10-27T00:20:00') });
  const prepared = prepareInsight(data, { kind: 'day', date: '2026-10-26' }, now);
  assert.equal(INSIGHT_MODEL, 'deepseek-flash');
  assert.equal(prepared.input.rhythm.timeline.length, 1);
  assert.equal(prepared.input.rhythm.timeline[0].start, '2026-10-26T23:40');
  assert.equal(prepared.input.rhythm.timeline[0].end, '2026-10-27T00:00');
  assert.equal(prepared.input.rhythm.hourly[0].hour, 23);
  assert.equal(prepared.input.rhythm.hourly[0].recordedSeconds, 1200);
  assert.equal(prepared.input.rhythm.history.end, time('2026-10-27T00:00:00'));
  assert.equal(JSON.stringify(prepared).includes('PRIVATE_'), false);
  assert.match(prepared.messages[0].content, /连续计时不等于持续专注/);
  assert.match(prepared.messages[0].content, /把时间投入自己认可的关键事项/);
  assert.match(prepared.messages[0].content, /用rhythm\.hourly和timeline说明什么时候做了什么/);
  assert.match(prepared.messages[0].content, /周复盘[^。]*跨日重复/);
});

test('supported time-of-day category evidence reaches recommendations while hard quota and free-time bounds remain authoritative', () => {
  const prepared = prepareInsight(fixture(), { kind: 'recommendation', availableMinutes: 7, maxSuggestions: 1 }, now);
  const candidate = prepared.input.candidates[0];
  assert.equal(prepared.input.rhythm.history.status, 'emerging');
  assert.equal(candidate.timingEvidence.scope, 'historical_category');
  assert.equal(candidate.timingEvidence.currentSlot.startHour, 8);
  assert.equal(candidate.timingEvidence.currentSlot.supported, true);
  assert.equal(candidate.timingEvidence.currentSlot.eligibleDays, 6);
  assert.equal(candidate.timingEvidence.currentSlot.medianSeconds, 2400);
  assert.equal(candidate.timingEvidence.otherSupportedSlots[0].startHour, 16);
  assert.equal(candidate.maxMinutes, 7);
  assert.equal(prepared.context.maxSuggestions, 1);
  assert.match(prepared.messages[0].content, /不能压过真实截止日期、用户最新状态或时间上限/);
});

test('a few or unfinished records cannot become supported energy or time-of-day evidence', () => {
  const data = fixture();
  data.categories[0].quotaSeconds = 7200;
  data.sessions = data.sessions.slice(0, 1);
  data.sessions.push({ taskId: 'reading', categoryId: 'learning', start: time('2026-10-27T08:30:00'), end: null });
  const prepared = prepareInsight(data, { kind: 'recommendation', availableMinutes: 10 }, now);
  assert.equal(prepared.input.rhythm.history.status, 'insufficient');
  assert.equal(prepared.input.candidates[0].timingEvidence.currentSlot.supported, false);
  assert.equal(prepared.input.candidates[0].timingEvidence.otherSupportedSlots.length, 0);
  assert.equal(prepared.input.rhythm.history.eligibleBlocks, 1);
  assert.match(prepared.messages[0].content, /不得宣称精力高峰、稳定习惯/);
});

test('selected historical reviews never learn from later records or rewrite segment categories using current membership', () => {
  const data = fixture();
  data.tasks[0].categoryId = 'new';
  const baseline = prepareInsight(data, { kind: 'day', date: '2026-10-21' }, now).input.rhythm;
  data.sessions.push({ taskId: 'reading', categoryId: 'new', start: time('2026-10-26T08:00:00'), end: time('2026-10-26T09:00:00') });
  assert.deepEqual(prepareInsight(data, { kind: 'day', date: '2026-10-21' }, now).input.rhythm, baseline);
  assert.equal(baseline.timeline[0].category, '学习');
  assert.equal(buildAnalytics(data, { kind: 'day', date: '2026-10-21', includeRhythm: false }, now).rhythm, undefined);
});
