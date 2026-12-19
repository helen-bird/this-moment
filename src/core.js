import { REVIEW_DEFAULTS, normalizeReviewSchedule, publicReviewSchedule, validReviewTime, reviewSettingsEditableAt, markReviewSettingsChange, rescheduleReviews } from './review-schedule.js';
import { normalizeNativeState, nativeTaskIsToday, applyNativeAction } from './native-tasks.js';
import { normalizeTaskRecords, applyTaskRecordAction, recordTaskChange, publicTaskRecords } from './task-records.js';
import { reconcileTaskReminders } from './task-reminders.js';
import { normalizeTimeRecords, applyTimeRecordAction, publicTimeRecords } from './time-records.js';
import { saveDayPlan } from './day-plan.js';
import { DEFAULT_TIMEZONE, canonicalTimezone, dateKey, calendarDateStart,
  addCalendarDays, dayBounds, zonedDateTime } from './calendar.js';

export const TZ = DEFAULT_TIMEZONE;
export { dayBounds };
const DEFAULT_SETTINGS = { quotaDeadline: '21:00', reminderTime: '20:00', weekStart: 1, ...REVIEW_DEFAULTS };
const isQuota = value => Number.isInteger(value) && (value === 0 || (value >= 15 && value <= 86400));
const isTime = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);

export function spentMs(state, taskId, now) {
  const { start, end } = dayBounds(now, state.settings?.timezone);
  return state.sessions.filter(s => s.taskId === taskId).reduce((sum, s) =>
    sum + Math.max(0, Math.min(s.end ?? now, end, now) - Math.max(s.start, start)), 0);
}

export function categorySpentMs(state, categoryId, now) {
  const { start, end } = dayBounds(now, state.settings?.timezone);
  const elapsed = state.sessions.filter(session => session.categoryId === categoryId).reduce((sum, session) =>
    sum + Math.max(0, Math.min(session.end ?? now, end, now) - Math.max(session.start, start)), 0);
  const category = state.categories?.find(item => item.id === categoryId);
  return elapsed + budgetCarryoverMs(state, category, start, Math.min(end, now));
}

export function budgetCarryoverMs(state, category, start, end) {
  const carryover = category?.carryover;
  if (!carryover || dayBounds(carryover.before, state.settings?.timezone).start !== start) return 0;
  return state.sessions.filter(session => session.taskId === carryover.taskId && session.categoryId !== category.id)
    .reduce((sum, session) => sum + Math.max(0, Math.min(session.end ?? end, carryover.before, end)
      - Math.max(session.start, start)), 0);
}

export function taskIsToday(task, day, timezone) {
  // Snapshots predating the source field are still valid journal tasks.
  return nativeTaskIsToday(task && !task.source ? { ...task, source: 'manual' } : task, day, timezone);
}

export function hasCheckin(state, taskId, day) {
  return (state.checkins || []).some(checkin => checkin.taskId === taskId && checkin.day === day && !Number.isFinite(checkin.undoneAt));
}

function effectiveCategory(state, task) {
  return (state.categories || []).find(category => category.id === task.categoryId && !category.archived);
}

export function taskQuotaTarget(state, task) {
  if (!task || task.archived || task.projectArchived || Number.isFinite(task.deletedAt) || Number.isFinite(task.completedAt)) return null;
  const category = effectiveCategory(state, task);
  if (category) return category.quotaSeconds > 0
    ? { kind: 'category', id: category.id, title: category.name, quotaSeconds: category.quotaSeconds } : null;
  return task.quotaSeconds > 0 ? { kind: 'task', id: task.id, title: task.title, quotaSeconds: task.quotaSeconds } : null;
}

export function initialState() {
  return normalizeState({ tasks: [], sessions: [], activeSessionId: null, reminders: [], subscriptions: [], requests: {}, revision: 0 });
}

// Migrate in place: existing sessions, reminders, subscriptions, and request IDs
// remain intact. Historical quotas begin only on the earliest evidenced day.
export function normalizeState(state, now = Date.now()) {
  state.tasks ||= [];
  state.sessions ||= [];
  state.reminders ||= [];
  state.subscriptions ||= [];
  state.requests ||= {};
  state.activeSessionId ??= null;
  state.revision ??= 0;
  state.settings = { ...DEFAULT_SETTINGS, ...state.settings };
  if (Object.hasOwn(state.settings, 'timezone')) {
    const zone = canonicalTimezone(state.settings.timezone);
    if (zone) state.settings.timezone = zone;
    else delete state.settings.timezone;
  }
  if (Object.hasOwn(state.settings, 'language') && !['zh', 'en'].includes(state.settings.language))
    delete state.settings.language;
  const timezone = state.settings.timezone;
  if (!isTime(state.settings.quotaDeadline) || !isTime(state.settings.reminderTime) || state.settings.reminderTime >= state.settings.quotaDeadline) {
    state.settings.quotaDeadline = DEFAULT_SETTINGS.quotaDeadline;
    state.settings.reminderTime = DEFAULT_SETTINGS.reminderTime;
  }
  if (!Number.isInteger(state.settings.weekStart) || state.settings.weekStart < 1 || state.settings.weekStart > 7)
    state.settings.weekStart = DEFAULT_SETTINGS.weekStart;
  normalizeReviewSchedule(state, now);
  state.insights ||= [];
  state.feedback ||= [];
  state.categories ||= [];
  state.checkins ||= [];
  normalizeTaskRecords(state);
  normalizeTimeRecords(state);
  state.taskPlanningVersion = 1;
  for (const category of state.categories) {
    category.archived ??= false;
    category.quotaSeconds ??= 0;
    category.createdAt ??= now;
    if (!Array.isArray(category.quotaHistory) || !category.quotaHistory.length) {
      category.quotaHistory = [];
      setTaskQuotaHistory(category, dateKey(category.createdAt, timezone));
    }
  }
  for (const task of state.tasks) {
    task.source ||= 'manual';
    task.archived ??= false;
    task.estimateMinutes ??= null;
    task.quotaSeconds ??= 0;
    task.categoryId ??= null;
    task.completionStatus ??= null;
    if (!Number.isFinite(task.createdAt)) {
      const evidence = [now, ...state.sessions.filter(s => s.taskId === task.id).map(s => s.start),
        ...state.reminders.filter(r => r.taskId === task.id && r.day).map(r => calendarDateStart(r.day, timezone))];
      task.createdAt = Math.min(...evidence.filter(Number.isFinite));
    }
    if (!Array.isArray(task.quotaHistory) || !task.quotaHistory.length) {
      task.quotaHistory = [];
      setTaskQuotaHistory(task, dateKey(task.createdAt, timezone), state);
    }
    task.scheduleMode ||= 'date';
    task.plannedDate ??= null;
  }
  for (const session of state.sessions) session.categoryId ??= null;
  normalizeNativeState(state, now);
  state.nativeSchemaVersion = 1;
  state.schemaVersion = 3;
  return state;
}

export function setTaskQuotaHistory(task, day, state) {
  task.quotaHistory ||= [];
  const entry = { day, quotaSeconds: task.archived || task.projectArchived || Number.isFinite(task.deletedAt)
    || (state && effectiveCategory(state, task)) ? 0 : task.quotaSeconds };
  const index = task.quotaHistory.findIndex(item => item.day === day);
  if (index < 0) task.quotaHistory.push(entry);
  else task.quotaHistory[index] = entry;
  task.quotaHistory.sort((a, b) => a.day.localeCompare(b.day));
}

export function quotaForDay(task, day) {
  const applicable = (task.quotaHistory || []).filter(entry => entry.day <= day && isQuota(entry.quotaSeconds));
  return applicable.sort((a, b) => b.day.localeCompare(a.day))[0]?.quotaSeconds ?? 0;
}

export class ClientError extends Error {
  constructor(message, status = 400, code) { super(message); this.status = status; if (code) this.code = code; }
}

function checkedCategory(state, categoryId) {
  if (categoryId === null) return null;
  if (typeof categoryId !== 'string' || !state.categories.some(category => category.id === categoryId && !category.archived))
    throw new ClientError('请选择有效分类。');
  return categoryId;
}

function checkedMembers(state, taskIds) {
  if (taskIds === undefined) return null;
  if (!Array.isArray(taskIds) || taskIds.some(id => typeof id !== 'string' || !state.tasks.some(task => task.id === id)))
    throw new ClientError('分类包含不存在的任务，请刷新后重试。');
  if (new Set(taskIds).size !== taskIds.length) throw new ClientError('分类任务不能重复。');
  return new Set(taskIds);
}

export function moveTaskCategory(state, task, categoryId, now, id) {
  if (task.categoryId === categoryId) return;
  const session = state.sessions.find(item => item.id === state.activeSessionId && item.taskId === task.id);
  if (session) {
    const splitAt = Math.max(session.start, now);
    session.end = splitAt;
    const continued = { id: `${id}-session`, taskId: task.id, start: splitAt, end: null, categoryId };
    state.sessions.push(continued);
    state.activeSessionId = continued.id;
  }
  task.categoryId = categoryId;
}

export function syncProjectBudget(state, project, now) {
  let budget = state.categories.find(item => item.projectId === project.id);
  if (!budget) {
    budget = { id: crypto.randomUUID(), projectId: project.id, createdAt: now, quotaHistory: [] };
    state.categories.push(budget);
  }
  Object.assign(budget, { name: project.name, archived: project.archived, quotaSeconds: Math.round(project.quotaMinutes * 60) });
  setTaskQuotaHistory(budget, dateKey(now, state.settings?.timezone));
  return budget;
}

function updateCategoryMembers(state, category, members, now, id) {
  const affected = new Set(state.tasks.filter(task => task.categoryId === category.id));
  if (members) {
    for (const task of state.tasks) {
      if (members.has(task.id)) { affected.add(task); moveTaskCategory(state, task, category.id, now, id); }
      else if (task.categoryId === category.id) moveTaskCategory(state, task, null, now, id);
    }
  }
  // A category's archive/restore or membership change alters which individual
  // quotas apply today, while each task retains its original configured value.
  for (const task of affected) setTaskQuotaHistory(task, dateKey(now, state.settings?.timezone), state);
}

export function applyAction(state, action, data, now, id = crypto.randomUUID()) {
  normalizeState(state, now);
  if (!data || typeof data !== 'object' || typeof data.requestId !== 'string' || !/^[\w-]{8,80}$/.test(data.requestId))
    throw new ClientError('请求标识无效，请刷新后重试。');
  const signature = JSON.stringify({ action, ...data });
  const previous = state.requests[data.requestId];
  if (previous) {
    if (previous.signature !== signature) throw new ClientError('重复请求的内容不一致。', 409);
    return false;
  }
  if (state.projectBudgetMigration) {
    if (['categories', 'categories/update'].includes(action))
      throw new ClientError('请在项目中设置每日时间预算。', 410);
    if (['tasks', 'tasks/update'].includes(action) && (Object.hasOwn(data, 'categoryId') || Object.hasOwn(data, 'quotaSeconds')))
      throw new ClientError('请更新页面，再从项目设置每日时间预算。', 409);
  }
  // Reaching the validation limit must never prevent an existing timer or
  // reminder from being finished. Keep those final actions idempotent too.
  if (Object.keys(state.requests).length >= 10000 && !['stop', 'checkin', 'confirm', 'cancel'].includes(action))
    throw new ClientError('记录已满，不能新增记录；已有计时仍可结束，记录仍可导出。', 409);
  if (action === 'start' || action === 'stop' || action === 'checkin') {
    if (data.expectedRevision !== state.revision) throw new ClientError('页面状态已更新，请核对当前计时后重试。', 409,
      action === 'checkin' ? 'completion-revision-conflict' : 'timer-revision-conflict');
  }
  if ((['tasks/delete', 'tasks/restore', 'tasks/reopen', 'tasks/reschedule', 'tasks/reschedule/undo', 'projects/update'].includes(action)
    || action.startsWith('tasks/comments/') || action.startsWith('sessions/')
    || data.expectedRevision !== undefined) && data.expectedRevision !== state.revision)
    throw new ClientError('记录已更新，请核对最新任务后重试。', 409);
  const timezone = state.settings.timezone;
  const nativeHelpers = { ClientError, dayBounds: at => dayBounds(at, timezone),
    checkedCategory, moveTaskCategory, setTaskQuotaHistory, syncProjectBudget };
  const changedScheduleIds = action === 'tasks/reschedule' && Array.isArray(data.taskIds) ? data.taskIds
    : action === 'tasks/reschedule/undo' ? [data.taskId] : [];
  const changes = changedScheduleIds.length ? changedScheduleIds.map(taskId => {
    const task = state.tasks.find(item => item.id === taskId);
    return { taskId, kind: 'reschedule', before: { plannedDate: task?.plannedDate ?? null,
      dailyOverrideDate: task?.dailyOverrideDate ?? null, dueTime: task?.dueTime ?? null } };
  }) : action === 'tasks/update' && Object.hasOwn(data, 'notes')
    ? state.tasks.filter(item => item.id === data.taskId && item.source === 'manual').map(task => ({ taskId: task.id, kind: 'notes', before: task.notes || '' })) : [];
  const nativeHandled = applyTimeRecordAction(state, action, data, now, id, { ClientError })
    || applyTaskRecordAction(state, action, data, now, id, { ClientError })
    || applyNativeAction(state, action, data, now, id, nativeHelpers);
  if (!nativeHandled) switch (action) {
    case 'day-plan': {
      const day = dateKey(now, timezone);
      saveDayPlan(state, data, day, task => taskIsToday(task, day, timezone)
        && !hasCheckin(state, task.id, day), ClientError);
      break;
    }
    case 'categories': {
      const name = typeof data.name === 'string' ? data.name.trim() : '';
      if (!name || name.length > 100) throw new ClientError('分类名称须为 1–100 个字符。');
      const quotaSeconds = data.quotaSeconds ?? 0;
      if (!isQuota(quotaSeconds)) throw new ClientError('分类每日配额可不设置，或设为 15 秒到 24 小时。');
      const members = checkedMembers(state, data.taskIds);
      const category = { id, name, quotaSeconds, archived: false, createdAt: now, quotaHistory: [] };
      state.categories.push(category);
      setTaskQuotaHistory(category, dateKey(now, timezone));
      updateCategoryMembers(state, category, members, now, id);
      break;
    }
    case 'categories/update': {
      const category = state.categories.find(item => item.id === data.categoryId);
      if (!category) throw new ClientError('分类不存在。', 404);
      const name = data.name === undefined ? category.name : typeof data.name === 'string' ? data.name.trim() : '';
      const quotaSeconds = data.quotaSeconds === undefined ? category.quotaSeconds : data.quotaSeconds;
      if (!name || name.length > 100) throw new ClientError('分类名称须为 1–100 个字符。');
      if (!isQuota(quotaSeconds)) throw new ClientError('分类每日配额可不设置，或设为 15 秒到 24 小时。');
      if (data.archived !== undefined && typeof data.archived !== 'boolean') throw new ClientError('分类归档状态无效。');
      const members = checkedMembers(state, data.taskIds);
      if (members && (data.archived ?? category.archived) && [...members].some(taskId => state.tasks.find(task => task.id === taskId).categoryId !== category.id))
        throw new ClientError('请先恢复分类，再添加任务。');
      Object.assign(category, { name, quotaSeconds, archived: data.archived ?? category.archived });
      setTaskQuotaHistory(category, dateKey(now, timezone));
      updateCategoryMembers(state, category, members, now, id);
      break;
    }
    case 'settings': {
      const settings = { ...state.settings, quotaDeadline: data.quotaDeadline ?? state.settings.quotaDeadline,
        reminderTime: data.reminderTime ?? state.settings.reminderTime, weekStart: data.weekStart ?? state.settings.weekStart,
        dailyReviewTime: data.dailyReviewTime ?? state.settings.dailyReviewTime,
        weeklyReviewTime: data.weeklyReviewTime ?? state.settings.weeklyReviewTime };
      if (Object.hasOwn(data, 'timezone')) {
        const selected = canonicalTimezone(data.timezone);
        if (!selected) throw new ClientError('请选择有效的时区。');
        settings.timezone = selected;
      }
      if (Object.hasOwn(data, 'language')) {
        if (!['zh', 'en'].includes(data.language)) throw new ClientError('请选择中文或英文。');
        settings.language = data.language;
      }
      if (!isTime(settings.quotaDeadline) || !isTime(settings.reminderTime) || settings.reminderTime >= settings.quotaDeadline)
        throw new ClientError('提醒时间须早于配额完成时间。');
      if (!Number.isInteger(settings.weekStart) || settings.weekStart < 1 || settings.weekStart > 7)
        throw new ClientError('请选择一周从星期几开始。');
      if (!validReviewTime(settings.dailyReviewTime) || !validReviewTime(settings.weeklyReviewTime))
        throw new ClientError('请选择有效的复盘生成时间。');
      const reviewChanged = ['dailyReviewTime', 'weeklyReviewTime', 'weekStart'].some(key => settings[key] !== state.settings[key]);
      if (reviewChanged && reviewSettingsEditableAt(state, now) > now)
        throw new ClientError('复盘生成设置每个自然周只能修改一次，下周一可再修改。', 409);
      const timezoneChanged = (settings.timezone ?? TZ) !== (timezone ?? TZ);
      if (timezoneChanged && !Number.isFinite(state.reviewPlan.changedWeekUntil)) {
        const editableAt = reviewSettingsEditableAt(state, now);
        if (editableAt > now) state.reviewPlan.changedWeekUntil = editableAt;
      }
      state.settings = settings;
      if (reviewChanged) markReviewSettingsChange(state, now);
      else if (timezoneChanged) rescheduleReviews(state, now);
      if (timezoneChanged) {
        for (const reminder of state.reminders) {
          if (reminder.kind === 'quota' && reminder.status === 'scheduled') reminder.status = 'cancelled';
        }
      }
      break;
    }
    case 'feedback': {
      if (!state.insights.some(insight => insight.id === data.insightId) && !state.reviews.some(item => item.report?.id === data.insightId))
        throw new ClientError('这条建议或复盘不存在，请刷新后重试。', 404);
      const text = typeof data.text === 'string' ? data.text.trim() : '';
      if (!text || text.length > 1000) throw new ClientError('反馈须为 1–1000 个字符。');
      state.feedback.push({ id, insightId: data.insightId, text, createdAt: now });
      state.feedback = state.feedback.slice(-100);
      break;
    }
    case 'start':
      if (!state.tasks.some(t => t.id === data.taskId && t.source === 'manual')) throw new ClientError('任务不存在。', 404);
      if (state.tasks.find(t => t.id === data.taskId).archived) throw new ClientError('这项任务已归档，请先恢复任务。', 409);
      if (state.tasks.find(t => t.id === data.taskId).projectArchived) throw new ClientError('这项任务的项目已归档，请先恢复项目。', 409);
      if (Number.isFinite(state.tasks.find(t => t.id === data.taskId).deletedAt)) throw new ClientError('这项任务已删除，请先恢复任务。', 409);
      if (Number.isFinite(state.tasks.find(t => t.id === data.taskId).completedAt)) throw new ClientError('这项任务已完成，可从完成历史撤销后继续。', 409);
      if (['pending', 'uncertain'].includes(state.tasks.find(t => t.id === data.taskId).completionStatus))
        throw new ClientError('这项任务的完成结果还在确认中，请先处理完成状态。', 409);
      if (state.activeSessionId) throw new ClientError('已有任务正在计时，请先结束当前计时。', 409);
      state.sessions.push({ id, taskId: data.taskId, start: now, end: null,
        categoryId: state.tasks.find(t => t.id === data.taskId).categoryId });
      state.activeSessionId = id;
      break;
    case 'stop': {
      const session = state.sessions.find(s => s.id === state.activeSessionId);
      if (!session) throw new ClientError('当前没有正在进行的计时。', 409);
      session.end = Math.max(now, session.start);
      state.activeSessionId = null;
      break;
    }
    case 'test': {
      if (![15, 30, 60].includes(data.delaySeconds)) throw new ClientError('请选择 15、30 或 60 秒测试。');
      if (!state.subscriptions.length) throw new ClientError('请先在这台设备上允许通知。');
      if (state.reminders.some(r => r.kind === 'test' && r.status === 'scheduled'))
        throw new ClientError('已有提醒测试在等待，请先完成或取消。', 409);
      state.reminders.push({ id, kind: 'test', dueAt: now + data.delaySeconds * 1000, status: 'scheduled' });
      break;
    }
    case 'confirm': {
      const reminder = state.reminders.find(r => r.id === data.reminderId);
      if (!reminder || ['scheduled', 'cancelled', 'skipped'].includes(reminder.status)) throw new ClientError('这条提醒尚未发送。');
      if (reminder.confirmedAt) return false;
      reminder.confirmedAt = now;
      break;
    }
    case 'cancel': {
      const reminder = state.reminders.find(r => r.id === data.reminderId && r.kind === 'test');
      if (!reminder || reminder.status !== 'scheduled') throw new ClientError('这条提醒已经发送或取消。');
      reminder.status = 'cancelled';
      break;
    }
    default: throw new ClientError('不支持的操作。', 404);
  }
  for (const change of changes) {
    const task = state.tasks.find(item => item.id === change.taskId);
    const after = change.kind === 'notes' ? task.notes || '' : { plannedDate: task.plannedDate ?? null,
      dailyOverrideDate: task.dailyOverrideDate ?? null, dueTime: task.dueTime ?? null };
    recordTaskChange(state, { ...change, id: `${data.requestId}:${change.taskId}:${change.kind}`, at: now, after });
  }
  // Keep entity identity in the existing bounded, account-local request ledger.
  // A create replay must identify the same random task ID after a lost response.
  state.requests[data.requestId] = { signature, at: now, ...(action === 'tasks' ? { result: { taskId: id } } : {}) };
  state.revision++;
  return true;
}

function quotaTargets(state) {
  return [
    ...state.categories.filter(category => !category.archived && category.quotaSeconds > 0)
      .map(category => ({ kind: 'category', id: category.id, title: category.name, quotaSeconds: category.quotaSeconds })),
    ...state.tasks.map(task => taskQuotaTarget(state, task)).filter(target => target?.kind === 'task'),
  ];
}

function targetSpentMs(state, target, now) {
  return target.kind === 'category' ? categorySpentMs(state, target.id, now) : spentMs(state, target.id, now);
}

function reminderQuotaTarget(state, reminder) {
  if (reminder.targetKind === 'category' || reminder.categoryId) {
    const category = state.categories.find(item => item.id === (reminder.categoryId || reminder.targetId));
    return category && !category.archived && category.quotaSeconds > 0
      ? { kind: 'category', id: category.id, title: category.name, quotaSeconds: category.quotaSeconds } : null;
  }
  const task = state.tasks.find(item => item.id === (reminder.taskId || reminder.targetId));
  const target = taskQuotaTarget(state, task);
  return target?.kind === 'task' ? target : null;
}

export function shortfallSnapshot(state, now) {
  normalizeState(state, now);
  const { timezone, quotaDeadline, reminderTime } = state.settings;
  const day = dateKey(now, timezone);
  const deadlineAt = zonedDateTime(day, quotaDeadline, timezone);
  if (now < zonedDateTime(day, reminderTime, timezone) || now >= deadlineAt) return null;
  const tasks = quotaTargets(state).filter(target => target.kind === 'category' || !hasCheckin(state, target.id, day)).map(target => ({
    kind: target.kind, id: target.id, ...(target.kind === 'category' ? { categoryId: target.id } : { taskId: target.id }),
    title: target.title, remainingSeconds: Math.ceil(Math.max(0, target.quotaSeconds * 1000 - targetSpentMs(state, target, now)) / 1000)
  })).filter(target => target.remainingSeconds > 0);
  if (!tasks.length) return null;
  return { day, deadlineAt, deadlineTime: state.settings.quotaDeadline, tasks, targets: tasks,
    taskIds: tasks.filter(target => target.kind === 'task').map(target => target.taskId),
    categoryIds: tasks.filter(target => target.kind === 'category').map(target => target.categoryId),
    remainingSeconds: tasks.reduce((sum, target) => sum + target.remainingSeconds, 0) };
}

// One durable alarm covers quotas, tests, and daily shortfall checks. The next
// daily check remains scheduled even when every timer has stopped.
export function reconcileSchedule(state, now) {
  normalizeState(state, now);
  const active = state.sessions.find(s => s.id === state.activeSessionId);
  const task = active && state.tasks.find(t => t.id === active.taskId);
  const activeTarget = taskQuotaTarget(state, task);
  const { timezone, reminderTime, quotaDeadline } = state.settings;
  const { day, end } = dayBounds(now, timezone);
  const reminderId = activeTarget ? `quota-${activeTarget.kind === 'category' ? 'category-' : ''}${activeTarget.id}-${day}` : null;
  for (const reminder of state.reminders) {
    if (reminder.kind === 'quota' && reminder.status === 'scheduled') {
      const target = reminderQuotaTarget(state, reminder);
      if (!target) { reminder.status = 'cancelled'; continue; }
      if (reminder.id === reminderId) continue;
      const periodStart = calendarDateStart(reminder.day, timezone);
      const periodEnd = calendarDateStart(addCalendarDays(reminder.day, 1), timezone);
      const owner = (target.kind === 'category' ? state.categories : state.tasks).find(item => item.id === target.id);
      const recorded = state.sessions.filter(session => target.kind === 'category' ? session.categoryId === target.id : session.taskId === target.id).reduce((sum, session) => sum +
        Math.max(0, Math.min(session.end ?? now, periodEnd, now) - Math.max(session.start, periodStart)), 0);
      if (reminder.dueAt > now || reminder.dueAt > periodEnd || recorded < quotaForDay(owner, reminder.day) * 1000)
        reminder.status = 'cancelled';
    }
  }
  let next = reconcileTaskReminders(state, now);
  if (activeTarget) {
    const remaining = activeTarget.quotaSeconds * 1000 - targetSpentMs(state, activeTarget, now);
    const dueAt = now + Math.max(0, remaining);
    const targetDetails = { targetKind: activeTarget.kind, targetId: activeTarget.id, targetTitle: activeTarget.title,
      ...(activeTarget.kind === 'category' ? { categoryId: activeTarget.id } : { taskId: activeTarget.id }) };
    let reminder = state.reminders.find(r => r.id === reminderId);
    if (!reminder) {
      reminder = { id: reminderId, kind: 'quota', ...targetDetails, day, dueAt, status: 'scheduled' };
      state.reminders.push(reminder);
    } else if (['scheduled', 'cancelled'].includes(reminder.status)) {
      if (reminder.status === 'cancelled' || remaining > 0) reminder.dueAt = dueAt;
      Object.assign(reminder, targetDetails);
      reminder.status = 'scheduled';
    }
    next = Math.min(next ?? Infinity, end); // a running session begins a fresh daily quota at midnight.
  }
  const eligible = quotaTargets(state).length > 0;
  const shortfallId = `shortfall-${day}`;
  const dailyDueAt = zonedDateTime(day, reminderTime, timezone);
  const deadlineAt = zonedDateTime(day, quotaDeadline, timezone);
  for (const reminder of state.reminders) {
    if (reminder.kind === 'shortfall' && reminder.status === 'scheduled' &&
      (reminder.id !== shortfallId || !eligible || now >= deadlineAt)) reminder.status = 'cancelled';
  }
  if (eligible) {
    // A completed, skipped, failed, or uncertain check is terminal for its day.
    // Changing settings must not cause a second notification on the same day.
    let reminder = state.reminders.find(r => r.id === shortfallId);
    if (now < deadlineAt && (!reminder || ['scheduled', 'cancelled'].includes(reminder.status))) {
      if (!reminder) {
        reminder = { id: shortfallId, kind: 'shortfall', day, status: 'scheduled' };
        state.reminders.push(reminder);
      }
      Object.assign(reminder, { dueAt: dailyDueAt, deadlineAt, status: 'scheduled' });
      delete reminder.shortfall;
      if (now >= dailyDueAt) {
        const snapshot = shortfallSnapshot(state, now);
        if (snapshot) reminder.shortfall = snapshot;
        else reminder.status = 'skipped';
      }
    }
    next = Math.min(next ?? Infinity, zonedDateTime(dateKey(end, timezone), reminderTime, timezone));
  }
  for (const reminder of state.reminders) {
    if (reminder.status === 'scheduled') next = Math.min(next ?? Infinity, reminder.dueAt);
  }
  return next === null ? null : Math.max(now + 20, next);
}

export function publicState(state, now, publicKey) {
  normalizeState(state, now);
  const day = dateKey(now, state.settings.timezone);
  return { tasks: state.tasks, sessions: state.sessions, activeSessionId: state.activeSessionId,
    todayPlan: state.dayPlans?.[day] ?? null,
    planHours: state.settings.planHours ?? Array(24).fill('free'),
    ...publicTaskRecords(state),
    ...publicTimeRecords(state),
    categories: state.categories, checkins: state.checkins, projects: state.projects,
    reminders: state.reminders.map(({ deliveries, ...rest }) => rest),
    settings: { quotaDeadline: state.settings.quotaDeadline, reminderTime: state.settings.reminderTime, weekStart: state.settings.weekStart,
      dailyReviewTime: state.settings.dailyReviewTime, weeklyReviewTime: state.settings.weeklyReviewTime,
      ...(state.settings.timezone ? { timezone: state.settings.timezone } : {}),
      ...(state.settings.language ? { language: state.settings.language } : {}) },
    reviewSchedule: publicReviewSchedule(state, now),
    insights: state.insights.map(({ id, kind, date, createdAt, output, availableMinutes, coverage, provider, model, reviewPresentationVersion }) => ({ id, kind, date, createdAt, output, ...([1, 2].includes(reviewPresentationVersion) ? { reviewPresentationVersion } : {}), ...(availableMinutes === undefined ? {} : { availableMinutes }), ...(coverage ? { coverage } : {}), ...(provider === 'deepseek' && model === 'deepseek-flash' ? { provider, model } : {}) })),
    feedback: state.feedback.map(({ id, insightId, text, createdAt }) => ({ id, insightId, text, createdAt })),
    revision: state.revision, serverNow: now, timezone: state.settings.timezone || TZ, day,
    phase: 'time-management', push: { subscriptionCount: state.subscriptions.length, publicKey: publicKey || null } };
}
