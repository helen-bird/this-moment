import { DEFAULT_TIMEZONE, addCalendarDays, calendarDateStart, dateKey, weekStartDay, zonedDateTime } from './calendar.js';

export const REVIEW_DEFAULTS = { dailyReviewTime: '22:00', weeklyReviewTime: '22:00' };
export const validReviewTime = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);

export function reviewWeekStart(now, firstDay = 1, timezone = DEFAULT_TIMEZONE) {
  return calendarDateStart(weekStartDay(dateKey(now, timezone), firstDay), timezone);
}

export function reviewSlot(kind, now, settings) {
  const { timezone = DEFAULT_TIMEZONE } = settings;
  const today = dateKey(now, timezone);
  const date = kind === 'week' ? weekStartDay(today, settings.weekStart) : today;
  const lastDay = kind === 'week' ? addCalendarDays(date, 6) : date;
  const clock = kind === 'week' ? settings.weeklyReviewTime : settings.dailyReviewTime;
  return { key: `review-${kind}-${date}`, kind, date, timezone, clock,
    ...(kind === 'week' ? { weekStart: settings.weekStart } : {}),
    periodStart: calendarDateStart(date, timezone), periodEnd: calendarDateStart(addCalendarDays(lastDay, 1), timezone),
    scheduledAt: zonedDateTime(lastDay, clock, timezone) };
}

export function nextReviewSlot(kind, from, settings) {
  let slot = reviewSlot(kind, from, settings);
  if (slot.scheduledAt < from) slot = reviewSlot(kind, slot.periodEnd, settings);
  return slot;
}

export function normalizeReviewSchedule(state, now) {
  for (const [key, value] of Object.entries(REVIEW_DEFAULTS))
    if (!validReviewTime(state.settings[key])) state.settings[key] = value;
  state.reviews ||= [];
  if (state.reviewPlan?.version !== 1) {
    state.settings.weekStart = 1;
    state.reviewPlan = { version: 1, enabledAt: now, changedWeek: null, cursors: {} };
  }
  state.reviewPlan.cursors ||= {};
  for (const kind of ['day', 'week'])
    state.reviewPlan.cursors[kind] ||= nextReviewSlot(kind, now, state.settings);
}

export function reviewSettingsEditableAt(state, now) {
  const timezone = state.settings.timezone;
  const week = weekStartDay(dateKey(now, timezone));
  if (Number.isFinite(state.reviewPlan.changedWeekUntil))
    return Math.max(now, state.reviewPlan.changedWeekUntil);
  return state.reviewPlan.changedWeek === week ? calendarDateStart(addCalendarDays(week, 7), timezone) : now;
}

export function markReviewSettingsChange(state, now) {
  const timezone = state.settings.timezone;
  state.reviewPlan.changedWeek = weekStartDay(dateKey(now, timezone));
  state.reviewPlan.changedWeekUntil = calendarDateStart(addCalendarDays(state.reviewPlan.changedWeek, 7), timezone);
  rescheduleReviews(state, now);
}

export function rescheduleReviews(state, now) {
  for (const kind of ['day', 'week']) {
    // An already due slot keeps its original identity and cutoff.
    if (state.reviewPlan.cursors[kind].scheduledAt <= now) continue;
    let slot = nextReviewSlot(kind, now, state.settings);
    while (state.reviews.some(item => item.key === slot.key)) slot = nextReviewSlot(kind, slot.periodEnd, state.settings);
    state.reviewPlan.cursors[kind] = slot;
  }
}

export function nextReviewAlarm(state, now) {
  const values = Object.values(state.reviewPlan.cursors).map(slot => slot.scheduledAt);
  for (const review of state.reviews) if (review.status === 'running') values.push(review.runningUntil);
  return Math.max(now + 100, Math.min(...values.filter(Number.isFinite)));
}

export function publicReviewSchedule(state, now) {
  return { enabledAt: state.reviewPlan.enabledAt, changedWeek: state.reviewPlan.changedWeek,
    editableAt: reviewSettingsEditableAt(state, now),
    nextDailyAt: state.reviewPlan.cursors.day.scheduledAt, nextWeeklyAt: state.reviewPlan.cursors.week.scheduledAt };
}

export function advanceReviewSlot(state, slot, now) {
  // A delayed alarm processes at most the latest due period, never a paid backlog.
  let next = nextReviewSlot(slot.kind, Math.max(now, slot.scheduledAt) + 1, state.settings);
  while (next.key === slot.key || state.reviews.some(item => item.key === next.key))
    next = nextReviewSlot(slot.kind, next.periodEnd, state.settings);
  state.reviewPlan.cursors[slot.kind] = next;
}

export function latestDueReviewSlot(slot, now, settings) {
  if ((slot.timezone || DEFAULT_TIMEZONE) !== (settings.timezone || DEFAULT_TIMEZONE)) return slot;
  const clock = slot.kind === 'week' ? settings.weeklyReviewTime : settings.dailyReviewTime;
  if (slot.clock && slot.clock !== clock || slot.weekStart && slot.weekStart !== settings.weekStart) return slot;
  let latest = reviewSlot(slot.kind, now, settings);
  if (latest.scheduledAt > now) latest = reviewSlot(slot.kind, latest.periodStart - 1, settings);
  return latest.key !== slot.key && latest.scheduledAt > slot.scheduledAt ? latest : slot;
}
