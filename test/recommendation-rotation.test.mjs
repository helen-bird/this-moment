import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareInsight, validateInsightOutput } from '../src/insights.js';

const minute = 60_000;
const hour = 60 * minute;
const time = value => Date.parse(`${value}+08:00`);
const now = time('2026-10-30T12:00:00');
const task = (id, extra = {}) => ({ id, title: id, source: 'manual', archived: false,
  scheduleMode: 'daily', plannedDate: null, quotaSeconds: 0, categoryId: null,
  createdAt: now - 3 * 24 * hour, quotaHistory: [{ day: '2026-10-27', quotaSeconds: 0 }], ...extra });
const fixture = (ids = ['a', 'b'], extra = {}) => ({ tasks: ids.map(id => task(id)),
  sessions: [], insights: [], categories: [], checkins: [], feedback: [], activeSessionId: null,
  settings: { quotaDeadline: '21:00', reminderTime: '20:00', weekStart: 1 }, ...extra });
const output = (taskId, minutes = 10) => ({ summary: '换一件事情，先推进一小段。',
  suggestions: [{ taskId, minutes, reason: '符合当前可用时间。' }] });
const suggested = (taskIds, at) => ({ id: `recommendation-${at}`, kind: 'recommendation',
  date: new Date(at + 8 * hour).toISOString().slice(0, 10), createdAt: at,
  output: { summary: '此前推荐。', suggestions: taskIds.map(id => output(id).suggestions[0]) } });
const stopped = (taskId, end, duration = minute) => ({ id: `session-${taskId}-${end}`, taskId,
  start: end - duration, end, categoryId: null });
const prepare = (data, at = now, availableMinutes = 20) => prepareInsight(data,
  { kind: 'recommendation', availableMinutes, maxSuggestions: 1 }, at);
const candidateIds = prepared => prepared.context.candidates.map(item => item.id).sort();
const noAlternative = error => error.status === 409 && /没有其他可推荐/.test(error.message);

test('a recommended task paused halfway is excluded from the next valid recommendation', () => {
  const data = fixture();
  const first = prepare(data, now - 15 * minute);
  assert.deepEqual(validateInsightOutput(output('a'), first.context), output('a'));
  data.insights.push(suggested(['a'], now - 15 * minute));
  data.sessions.push(stopped('a', now - minute, 8 * minute));

  const next = prepare(data);
  assert.deepEqual(candidateIds(next), ['b']);
  assert.throws(() => validateInsightOutput(output('a'), next.context), /不符合要求/);
  assert.deepEqual(validateInsightOutput(output('b'), next.context), output('b'));
});

test('a recent stop renews exclusion even when the recommendation is older than one hour', () => {
  const end = now - 2 * minute;
  const data = fixture(['a', 'b'], { insights: [suggested(['a'], now - 2 * hour)],
    sessions: [stopped('a', end, 20 * minute)] });
  assert.deepEqual(candidateIds(prepare(data)), ['b']);
  assert.deepEqual(candidateIds(prepare(data, end + hour)), ['a', 'b']);
});

test('successive recommendations rotate through all tasks without falling back after exhaustion', () => {
  const data = fixture(['a', 'b', 'c']);
  for (const [index, id] of ['a', 'b', 'c'].entries()) {
    const at = now + index * minute;
    const prepared = prepare(data, at);
    assert.deepEqual(candidateIds(prepared), ['a', 'b', 'c'].slice(index));
    validateInsightOutput(output(id), prepared.context);
    data.insights.push(suggested([id], at));
  }
  assert.throws(() => prepare(data, now + 3 * minute), noAlternative);
  assert.equal(data.insights.length, 3, 'preparation must not add a fabricated fallback recommendation');
  assert.deepEqual(candidateIds(prepare(data, now + hour)), ['a']);
});

test('every task in a recent persisted multi-choice recommendation is excluded', () => {
  const data = fixture(['a', 'b', 'c'], { insights: [suggested(['a', 'b'], now - minute)] });
  const prepared = prepare(data);
  assert.deepEqual(candidateIds(prepared), ['c']);
  for (const id of ['a', 'b']) assert.throws(() => validateInsightOutput(output(id), prepared.context), /不符合要求/);
});

test('the one-hour boundary is inclusive for recovery and future records do not block tasks', () => {
  const ids = ['recommendation-expired', 'recommendation-recent', 'recommendation-future',
    'stop-expired', 'stop-recent', 'stop-future', 'open-timer', 'invalid-stop'];
  const data = fixture(ids, {
    insights: [suggested(['recommendation-expired'], now - hour),
      suggested(['recommendation-recent'], now - hour + 1), suggested(['recommendation-future'], now + 1)],
    sessions: [stopped('stop-expired', now - hour), stopped('stop-recent', now - hour + 1),
      stopped('stop-future', now + 1), { id: 'open', taskId: 'open-timer', start: now - minute, end: null },
      { id: 'invalid', taskId: 'invalid-stop', start: now, end: now - 1 }],
    activeSessionId: 'open',
  });
  assert.deepEqual(candidateIds(prepare(data)), ['invalid-stop', 'open-timer', 'recommendation-expired',
    'recommendation-future', 'stop-expired', 'stop-future']);
  for (const origin of ['recommendation', 'stop']) {
    const atNow = origin === 'recommendation'
      ? fixture(['a', 'b'], { insights: [suggested(['a'], now)] })
      : fixture(['a', 'b'], { sessions: [stopped('a', now)] });
    assert.deepEqual(candidateIds(prepare(atNow)), ['b'], 'a record ending exactly now is recent');
  }
});

test('rotation survives Beijing midnight for daily tasks, then recovers normally', () => {
  const midnight = time('2026-10-31T00:00:00');
  const data = fixture(['a', 'b', 'c'], { insights: [suggested(['a'], midnight - 10 * minute)],
    sessions: [stopped('b', midnight - 5 * minute)] });
  assert.deepEqual(candidateIds(prepare(data, midnight + minute)), ['c']);
  assert.deepEqual(candidateIds(prepare(data, midnight + 50 * minute)), ['a', 'c']);
  assert.deepEqual(candidateIds(prepare(data, midnight + 55 * minute)), ['a', 'b', 'c']);
});

test('rotation is per task and preserves the remaining shared category quota and time bound', () => {
  const category = { id: 'languages', name: '语言', quotaSeconds: 180, archived: false,
    createdAt: now - 2 * hour, quotaHistory: [{ day: '2026-10-30', quotaSeconds: 180 }] };
  const data = fixture([], { categories: [category], tasks: [
    task('a', { categoryId: category.id }), task('b', { categoryId: category.id }), task('free'),
  ], insights: [suggested(['a'], now - 10 * minute)],
  sessions: [{ ...stopped('a', now - minute), categoryId: category.id }] });
  const prepared = prepare(data, now, 20);
  assert.deepEqual(candidateIds(prepared), ['b', 'free']);
  const alternative = prepared.input.candidates.find(candidate => candidate.id === 'b');
  assert.equal(alternative.remainingQuotaSeconds, 120);
  assert.equal(alternative.maxMinutes, 2);
  validateInsightOutput(output('b', 2), prepared.context);
  assert.throws(() => validateInsightOutput(output('b', 3), prepared.context), /不符合要求/);
  assert.equal(prepare(data, now, 1).context.candidates.find(candidate => candidate.id === 'b').maxMinutes, 1);

  data.sessions.push({ ...stopped('b', now, 2 * minute), categoryId: category.id });
  const met = prepare(data);
  assert.deepEqual(candidateIds(met), ['free']);
  assert.throws(() => validateInsightOutput(output('b', 1), met.context), /不符合要求/);
});

test('exhausted recommendation rotation does not suppress daily or weekly review statistics', () => {
  const data = fixture(['a'], { insights: [suggested(['a'], now - 10 * minute)],
    sessions: [stopped('a', now - minute, 5 * minute)] });
  assert.throws(() => prepare(data), noAlternative);
  const reviewOutput = { summary: '已记录一段投入。', observations: ['记录结束不代表事项已经完成。'],
    adjustments: ['下一周期核对关键事项的安排。'] };
  for (const kind of ['day', 'week']) {
    const prepared = prepareInsight(data, { kind, date: '2026-10-30' }, now);
    assert.equal(prepared.input.statistics.totalSeconds, 300);
    assert.equal(prepared.input.statistics.recordedTasks.find(item => item.title === 'a').recordedSeconds, 300);
    const output = kind === 'day' ? { ...reviewOutput, opening: { strength: '已为当前事项投入一段时间。', adjustment: '下一天核对关键事项的现实安排。' } } : reviewOutput;
    assert.deepEqual(validateInsightOutput(output, prepared.context), output);
  }
});
