import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRhythm } from '../src/rhythm.js';

const at = value => Date.parse(`${value}+08:00`);
const DAY = 86_400_000;
const now = at('2026-10-30T18:00:00');
const start = at('2026-10-30T00:00:00'), end = start + DAY;
const session = (taskId, from, to, categoryId = null, extra = {}) => ({ taskId, start: at(from), end: to == null ? to : at(to), categoryId, ...extra });
const state = (sessions = [], extra = {}) => ({ tasks: [{ id: 'a', title: '阅读', categoryId: 'current' }, { id: 'b', title: '整理' }],
  categories: [{ id: 'old', name: '历史分类', archived: true }, { id: 'current', name: '当前分类' }], sessions, ...extra });
const rhythm = data => buildRhythm(data, { start, end }, now);
const sum = rows => rows.reduce((total, row) => total + row.seconds, 0);

test('midnight and hour boundaries split exact real time, with historical category ownership', () => {
  const data = state([
    session('a', '2026-10-29T23:59:59.500', '2026-10-30T00:00:00.500', 'old'),
    session('b', '2026-10-30T09:30:00', '2026-10-30T10:15:00'),
  ]);
  const result = buildRhythm(data, { start: start - DAY, end }, now);
  assert.equal(result.timelineCount, 3);
  assert.deepEqual(result.timeline.slice(0, 2).map(row => [row.day, row.seconds]), [['2026-10-29', 0.5], ['2026-10-30', 0.5]]);
  assert.equal(result.hourly.length, 24);
  assert.equal(result.hourly[23].seconds, 0.5); assert.equal(result.hourly[0].seconds, 0.5);
  assert.equal(result.hourly[9].seconds, 1800); assert.equal(result.hourly[10].seconds, 900);
  assert.deepEqual(result.hourly[0].leadingCategories, [{ name: '历史分类', seconds: 0.5 }]);
  assert.equal(sum(result.hourly), sum(result.timeline));
  assert.equal(result.continuity.completedBlocks, 2);
  assert.equal(result.history.slots[11].eligibleBlocks, 1);
  assert.equal(result.history.slots[0].eligibleBlocks, 0);
  assert.equal(result.history.recordedDays, 2);
});

test('same-task touching and overlapping segments merge, category changes do not manufacture samples, gaps stay separate', () => {
  const data = state([
    session('a', '2026-10-30T09:00:00', '2026-10-30T09:20:00', 'old'),
    session('a', '2026-10-30T09:10:00', '2026-10-30T09:30:00', 'old'),
    session('a', '2026-10-30T09:30:00', '2026-10-30T09:40:00', 'current'),
    session('a', '2026-10-30T09:40:01', '2026-10-30T09:50:01', 'old'),
  ]);
  const result = rhythm(data), slot = result.history.slots[4];
  assert.deepEqual(result.continuity, { completedBlocks: 2, medianSeconds: 1500, longestSeconds: 2400, taskSwitches: 0 });
  assert.equal(slot.eligibleBlocks, 2);
  assert.equal(slot.categories.find(row => row.id === 'old').medianSeconds, 1200); // union 30 min, then 10 min
  assert.equal(slot.categories.find(row => row.id === 'current').medianSeconds, 600);
  assert.equal(slot.categories.find(row => row.id === 'old').eligibleBlocks, 2);
  assert.equal(slot.categories.find(row => row.id === 'current').eligibleBlocks, 1);
  // Raw time totals stay consistent with the source records; only sample
  // duration deduplicates overlaps, rather than silently repairing stored data.
  assert.equal(sum(result.hourly), 3600);
});

test('task switches count only different tasks with a zero-to-five-minute same-day gap', () => {
  const data = state([
    session('a', '2026-10-30T08:00:00', '2026-10-30T08:10:00'),
    session('b', '2026-10-30T08:10:00', '2026-10-30T08:20:00'),
    session('a', '2026-10-30T08:25:00', '2026-10-30T08:30:00'),
    session('b', '2026-10-30T08:35:01', '2026-10-30T08:40:00'),
    session('a', '2026-10-30T09:00:00', '2026-10-30T10:00:00'),
    session('b', '2026-10-30T09:15:00', '2026-10-30T09:20:00'),
  ]);
  assert.equal(rhythm(data).continuity.taskSwitches, 2);
  const midnight = state([
    session('a', '2026-10-29T23:58:00', '2026-10-30T00:00:00'),
    session('b', '2026-10-30T00:00:00', '2026-10-30T00:05:00'),
  ]);
  assert.equal(buildRhythm(midnight, { start: start - DAY, end }, now).continuity.taskSwitches, 0);
});

test('active and legacy unended segments contribute time but cannot turn a preceding category split into a completed block', () => {
  const data = state([
    session('a', '2026-10-30T16:00:00', '2026-10-30T16:30:00', 'old'),
    session('a', '2026-10-30T16:30:00', null, 'current'),
    session('b', '2026-10-30T17:50:00', undefined),
  ]);
  const result = rhythm(data);
  assert.equal(sum(result.hourly), 7800);
  assert.equal(result.timeline.filter(row => row.ongoing).length, 2);
  assert.deepEqual(result.continuity, { completedBlocks: 0, medianSeconds: null, longestSeconds: null, taskSwitches: 0 });
  assert.equal(result.history.eligibleBlocks, 0);
  assert.equal(result.history.recordedDays, 1);
  assert.equal(result.history.status, 'insufficient');
});

test('invalid and future-start sessions do not count; future ends are clipped and remain unfinished as of the cutoff', () => {
  const data = state([
    session('a', '2026-10-31T09:00:00', '2026-10-31T10:00:00'),
    { taskId: 'a', start: NaN, end: now }, { taskId: 'a', start: start + 1, end: start },
    { taskId: 'a', start, end: Infinity }, { taskId: 'a', start: String(start), end: now },
    { taskId: null, start, end: now },
    session('b', '2026-10-30T17:45:00', '2026-10-31T09:00:00'),
  ]);
  const result = rhythm(data);
  assert.equal(result.timelineCount, 1); assert.equal(result.timeline[0].seconds, 900);
  assert.equal(result.timeline[0].ongoing, true); assert.equal(result.timeline[0].end, now);
  assert.equal(result.history.completedBlocks, 0);
});

test('historical reports use the exclusive cutoff and preceding 28 natural days without later records or sample leakage', () => {
  const cutoff = at('2026-10-11T00:00:00'), historyStart = at('2026-09-13T00:00:00');
  const data = state([
    session('a', '2026-09-12T23:59:00', '2026-09-13T00:01:00'),
    session('a', '2026-09-13T12:00:00', '2026-09-13T12:30:00'),
    session('b', '2026-10-10T23:50:00', '2026-10-11T00:20:00'),
    session('later', '2026-10-20T09:00:00', '2026-10-20T10:00:00'),
  ], { tasks: [{ id: 'later', title: 'FUTURE_SENTINEL' }] });
  const result = buildRhythm(data, { start: cutoff - DAY, end: cutoff }, now);
  assert.equal(result.history.start, historyStart); assert.equal(result.history.end, cutoff);
  assert.equal(result.history.windowDays, 28); assert.equal(result.history.recordedDays, 2);
  assert.equal(sum(result.history.slots), 60 + 1800 + 600);
  assert.equal(result.history.completedBlocks, 1);
  assert.equal(result.timelineCount, 1); assert.equal(result.timeline[0].seconds, 600);
  assert.equal(result.timeline[0].ongoing, true); assert.equal(result.continuity.completedBlocks, 0);
  assert.equal(JSON.stringify(result).includes('FUTURE_SENTINEL'), false);
  const laterChanged = structuredClone(data);
  laterChanged.sessions[2].end = at('2026-10-21T03:00:00');
  laterChanged.sessions[3].end = at('2026-10-22T22:00:00');
  assert.deepEqual(buildRhythm(laterChanged, { start: cutoff - DAY, end: cutoff }, now), result);
});

test('long complete blocks retain actual time while being excluded from historical pattern samples', () => {
  const data = state([
    session('a', '2026-10-30T06:00:00', '2026-10-30T10:00:00', 'old'),
    session('b', '2026-10-30T11:00:00', '2026-10-30T16:00:00', 'current'),
  ]);
  const result = rhythm(data);
  assert.equal(result.history.completedBlocks, 2); assert.equal(result.history.eligibleBlocks, 1);
  assert.equal(result.history.excludedLongBlocks, 1); assert.equal(sum(result.history.slots), 9 * 3600);
  assert.equal(result.history.slots[3].medianSeconds, 4 * 3600);
  assert.equal(result.history.slots[5].medianSeconds, null);
  assert.equal(result.continuity.longestSeconds, 5 * 3600);
});

test('cross-slot contributions never manufacture completed samples, and categories retain contribution medians', () => {
  const data = state([
    session('a', '2026-10-30T09:30:00', '2026-10-30T10:10:00', 'old'),
    session('a', '2026-10-30T10:10:00', '2026-10-30T11:00:00', 'current'),
  ]);
  const result = rhythm(data), slots = result.history.slots;
  assert.equal(result.history.eligibleBlocks, 1);
  assert.equal(slots.reduce((total, row) => total + row.eligibleBlocks, 0), 1);
  assert.equal(slots[4].seconds, 1800); assert.equal(slots[5].seconds, 3600);
  assert.equal(slots[4].medianSeconds, 5400); assert.equal(slots[5].medianSeconds, null);
  assert.equal(slots[4].categories.find(row => row.id === 'old').medianSeconds, 2400);
  assert.equal(slots[4].categories.find(row => row.id === 'current').medianSeconds, 3000);
});

test('comparison evidence requires eligible samples on three days, not active or long sessions on extra days', () => {
  const data = state([
    session('a', '2026-10-28T08:00:00', '2026-10-28T13:00:00', 'old'),
    session('b', '2026-10-29T08:00:00', null, 'old'),
    session('a', '2026-10-30T08:00:00', '2026-10-30T08:10:00', 'old'),
    session('a', '2026-10-30T08:20:00', '2026-10-30T08:30:00', 'old'),
    session('a', '2026-10-30T08:40:00', '2026-10-30T08:50:00', 'old'),
  ]);
  const slot = rhythm(data).history.slots[4];
  assert.equal(slot.recordedDays, 3); assert.equal(slot.eligibleBlocks, 3);
  assert.equal(slot.eligibleDays, 1); assert.equal(slot.canCompare, false);
  assert.equal(slot.categories.find(row => row.id === 'old').eligibleDays, 1);
});

test('emerging patterns require all minimums, including two independently comparable slots', () => {
  const rows = [];
  for (let index = 0; index < 6; index++) for (const hour of ['09', '16']) {
    const day = `2026-10-${24 + index}`;
    rows.push(session('a', `${day}T${hour}:00:00`, `${day}T${hour}:20:00`, 'old'));
  }
  const history = rhythm(state(rows)).history;
  assert.equal(history.recordedDays, 6); assert.equal(history.eligibleBlocks, 12);
  assert.equal(history.slots.filter(slot => slot.canCompare).length, 2); assert.equal(history.status, 'emerging');
  assert.equal(rhythm(state(rows.slice(0, 11))).history.status, 'insufficient');
  const oneSlot = rows.map(row => ({ ...row, start: row.start - (hourAt(row.start) === 16 ? 6 * 3600000 + 20 * 60000 : 0),
    end: row.end - (hourAt(row.end) === 16 ? 6 * 3600000 + 20 * 60000 : 0) }));
  assert.equal(rhythm(state(oneSlot)).history.status, 'insufficient');
});
const hourAt = value => new Date(value + 8 * 3600000).getUTCHours();

test('timeline truncation is disclosed without truncating totals or evidence', () => {
  const rows = Array.from({ length: 205 }, (_, index) => ({ taskId: 'a', start: start + index * 60000, end: start + index * 60000 + 1000 }));
  const result = rhythm(state(rows.reverse()));
  assert.equal(result.timeline.length, 200); assert.equal(result.timelineCount, 205); assert.equal(result.timelineTruncated, true);
  assert.ok(result.timeline.every((row, index, array) => !index || row.start > array[index - 1].start));
  assert.equal(sum(result.hourly), 205); assert.equal(result.history.eligibleBlocks, 205);
  assert.equal(result.history.status, 'insufficient');
});

test('category lists are capped by actual contribution, missing names are safe, and private fields are never copied or mutated', () => {
  const rows = Array.from({ length: 10 }, (_, index) => ({ taskId: 'unknown', categoryId: `c${index}`,
    start: start + 9 * 3600000 + index * 60000, end: start + 9 * 3600000 + index * 60000 + (index + 1) * 1000,
    note: 'PRIVATE_SESSION_SENTINEL' }));
  const data = state(rows, { token: 'PRIVATE_TOKEN_SENTINEL', subscriptions: [{ endpoint: 'PRIVATE_ENDPOINT_SENTINEL' }],
    requests: { signature: 'PRIVATE_REQUEST_SENTINEL' }, tasks: [{ id: 'a', title: '阅读', secret: 'PRIVATE_TASK_SENTINEL' }],
    categories: [{ id: 'c9', name: '分类九', privateField: 'PRIVATE_CATEGORY_SENTINEL' }] });
  const before = structuredClone(data), result = rhythm(data), categories = result.history.slots[4].categories;
  assert.equal(categories.length, 8); assert.equal(categories[0].id, 'c9');
  assert.equal(result.timeline[0].title, '未命名任务'); assert.equal(result.timeline[0].categoryName, '已移除分类');
  assert.equal(JSON.stringify(result).includes('PRIVATE_'), false);
  assert.deepEqual(data, before);
  assert.deepEqual(Object.keys(result), ['timeline', 'timelineCount', 'timelineTruncated', 'hourly', 'continuity', 'history']);
});
