// Derived timing evidence only. This module never assigns energy, focus,
// productivity or intent, and never changes saved sessions or task membership.
import { dateKey, zonedIso, dayBounds, calendarDateStart, addCalendarDays, nextClockBoundary } from './calendar.js';

const HOUR = 3_600_000;
const MAX_BLOCK = 4 * HOUR;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const text = (value, fallback, maximum) => typeof value === 'string' && value.trim()
  ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maximum) || fallback : fallback;
const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const overlap = (row, start, end) => [Math.max(row.start, start), Math.min(row.end, end)];

// Split only time contributions. These pieces must never become sample counts.
function pieces(row, start, end, boundary, visit) {
  let [cursor, stop] = overlap(row, start, end);
  while (cursor < stop) {
    const next = Math.min(stop, boundary(cursor));
    visit(cursor, next);
    cursor = next;
  }
}

function continuousBlocks(rows) {
  const byTask = new Map();
  for (const row of rows) {
    if (!byTask.has(row.taskId)) byTask.set(row.taskId, []);
    byTask.get(row.taskId).push(row);
  }
  const blocks = [];
  for (const taskRows of byTask.values()) {
    let block;
    for (const row of taskRows) {
      if (!block || row.start > block.end) {
        block = { taskId: row.taskId, start: row.start, end: row.end, ongoing: row.ongoing, rows: [row] };
        blocks.push(block);
      } else {
        block.end = Math.max(block.end, row.end);
        block.ongoing ||= row.ongoing;
        block.rows.push(row);
      }
    }
  }
  return blocks.sort((a, b) => a.start - b.start || a.end - b.end || a.taskId.localeCompare(b.taskId));
}

function unionMilliseconds(rows) {
  let total = 0, start = null, end = null;
  for (const row of rows) {
    if (end === null || row.start > end) {
      if (end !== null) total += end - start;
      start = row.start; end = row.end;
    } else end = Math.max(end, row.end);
  }
  return total + (end === null ? 0 : end - start);
}

export function buildRhythm(state, { start, end }, now = Date.now()) {
  if (![start, end, now].every(finite) || end <= start) throw new RangeError('Invalid rhythm period');
  const timezone = state.settings?.timezone;
  const dayKey = value => dateKey(value, timezone);
  const hourOf = value => Number(zonedIso(value, timezone).slice(11, 13));
  const nextDay = value => dayBounds(value, timezone).end;
  const nextHour = value => nextClockBoundary(value, HOUR, timezone);
  const nextSlot = value => nextClockBoundary(value, 2 * HOUR, timezone);
  const cutoff = Math.min(end, now);
  const tasks = new Map((state.tasks || []).filter(item => item && typeof item.id === 'string').map(item => [item.id, item]));
  const categories = new Map((state.categories || []).filter(item => item && typeof item.id === 'string').map(item => [item.id, item]));
  const rows = [];
  for (const session of state.sessions || []) {
    if (!session || typeof session.taskId !== 'string' || !session.taskId || !finite(session.start)
      || session.start >= cutoff || session.start >= now
      || (session.end != null && (!finite(session.end) || session.end <= session.start))) continue;
    const categoryId = typeof session.categoryId === 'string' && session.categoryId ? session.categoryId : null;
    rows.push({ start: session.start, end: Math.min(session.end ?? cutoff, cutoff),
      ongoing: session.end == null || session.end > cutoff, taskId: session.taskId,
      title: text(tasks.get(session.taskId)?.title, '未命名任务', 160), categoryId,
      categoryName: categoryId === null ? '未分类' : text(categories.get(categoryId)?.name, '已移除分类', 100) });
  }
  rows.sort((a, b) => a.start - b.start || a.end - b.end || a.taskId.localeCompare(b.taskId));
  const blocks = continuousBlocks(rows);
  // Whole completed blocks only: clipping a window does not manufacture a
  // shorter completion. A category split followed by an ongoing piece is open.
  const completed = blocks.filter(block => !block.ongoing && block.start >= start && block.end <= cutoff);
  const visibleBlocks = blocks.filter(block => block.end > start && block.start < cutoff);
  let taskSwitches = 0;
  for (let index = 1; index < visibleBlocks.length; index++) {
    const before = visibleBlocks[index - 1], after = visibleBlocks[index];
    const gap = after.start - before.end;
    if (before.taskId !== after.taskId && gap >= 0 && gap <= 5 * 60_000
      && dayKey(before.end - 1) === dayKey(after.start)) taskSwitches++;
  }

  const timeline = [], hours = Array.from({ length: 24 }, (_, hour) => ({ hour, milliseconds: 0, categories: new Map() }));
  for (const row of rows) {
    pieces(row, start, cutoff, nextDay, (from, to) => timeline.push({ start: from, end: to, day: dayKey(from),
      taskId: row.taskId, title: row.title, categoryId: row.categoryId, categoryName: row.categoryName,
      seconds: (to - from) / 1000, ongoing: row.ongoing }));
    pieces(row, start, cutoff, nextHour, (from, to) => {
      const hour = hours[hourOf(from)];
      hour.milliseconds += to - from;
      const previous = hour.categories.get(row.categoryId) || { name: row.categoryName, milliseconds: 0 };
      previous.milliseconds += to - from; hour.categories.set(row.categoryId, previous);
    });
  }
  timeline.sort((a, b) => a.start - b.start || a.end - b.end || a.taskId.localeCompare(b.taskId));

  // end is exclusive. A selected day's midnight end must not include tomorrow.
  const historyStart = calendarDateStart(addCalendarDays(dayKey(cutoff - 1), -27), timezone);
  const recordedDays = new Set();
  const slots = Array.from({ length: 12 }, (_, index) => ({ startHour: index * 2, endHour: index * 2 + 2,
    milliseconds: 0, days: new Set(), eligibleDays: new Set(), samples: [], categories: new Map() }));
  const categoryIn = (slot, row) => {
    if (!slot.categories.has(row.categoryId)) slot.categories.set(row.categoryId, {
      id: row.categoryId, name: row.categoryName, milliseconds: 0, days: new Set(), eligibleDays: new Set(), samples: [],
    });
    return slot.categories.get(row.categoryId);
  };
  for (const row of rows) pieces(row, historyStart, cutoff, nextSlot, (from, to) => {
    const day = dayKey(from), slot = slots[Math.floor(hourOf(from) / 2)];
    recordedDays.add(day); slot.days.add(day); slot.milliseconds += to - from;
    const category = categoryIn(slot, row);
    category.days.add(day); category.milliseconds += to - from;
  });
  const historyBlocks = blocks.filter(block => !block.ongoing && block.start >= historyStart && block.end <= cutoff);
  const eligible = historyBlocks.filter(block => block.end - block.start <= MAX_BLOCK);
  for (const block of eligible) {
    const slot = slots[Math.floor(hourOf(block.start) / 2)];
    slot.samples.push((block.end - block.start) / 1000);
    slot.eligibleDays.add(dayKey(block.start));
    // One sample per complete block, per category. Categories may share that
    // block, so their counts must not be summed to obtain the slot sample count.
    // Category medians describe its contribution, not the entire task block.
    const contributions = new Map();
    for (const row of block.rows) {
      categoryIn(slot, row);
      if (!contributions.has(row.categoryId)) contributions.set(row.categoryId, []);
      contributions.get(row.categoryId).push(row);
    }
    for (const [id, categoryRows] of contributions) {
      const category = slot.categories.get(id);
      category.samples.push(unionMilliseconds(categoryRows) / 1000);
      category.eligibleDays.add(dayKey(block.start));
    }
  }
  const historySlots = slots.map(slot => ({ startHour: slot.startHour, endHour: slot.endHour,
    seconds: slot.milliseconds / 1000, recordedDays: slot.days.size, eligibleDays: slot.eligibleDays.size, eligibleBlocks: slot.samples.length,
    medianSeconds: median(slot.samples), canCompare: slot.eligibleDays.size >= 3 && slot.samples.length >= 3,
    categories: [...slot.categories.values()].sort((a, b) => b.milliseconds - a.milliseconds || String(a.id).localeCompare(String(b.id)))
      .slice(0, 8).map(category => ({ id: category.id, name: category.name, seconds: category.milliseconds / 1000,
        eligibleBlocks: category.samples.length, recordedDays: category.days.size, eligibleDays: category.eligibleDays.size, medianSeconds: median(category.samples) })),
  }));
  const completedSeconds = completed.map(block => (block.end - block.start) / 1000);
  return {
    timeline: timeline.slice(0, 200), timelineCount: timeline.length, timelineTruncated: timeline.length > 200,
    hourly: hours.map(hour => ({ hour: hour.hour, seconds: hour.milliseconds / 1000,
      leadingCategories: [...hour.categories.values()].sort((a, b) => b.milliseconds - a.milliseconds || a.name.localeCompare(b.name))
        .map(category => ({ name: category.name, seconds: category.milliseconds / 1000 })),
    })),
    continuity: { completedBlocks: completed.length, medianSeconds: median(completedSeconds),
      longestSeconds: completedSeconds.length ? Math.max(...completedSeconds) : null, taskSwitches },
    history: { start: historyStart, end: cutoff, windowDays: 28, recordedDays: recordedDays.size,
      completedBlocks: historyBlocks.length, eligibleBlocks: eligible.length, excludedLongBlocks: historyBlocks.length - eligible.length,
      status: recordedDays.size >= 5 && eligible.length >= 12 && historySlots.filter(slot => slot.canCompare).length >= 2 ? 'emerging' : 'insufficient',
      minRecordedDays: 5, minEligibleBlocks: 12, slots: historySlots },
  };
}
