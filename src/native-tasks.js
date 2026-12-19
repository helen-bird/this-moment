import { dateKey, calendarDateValue as dateValue, calendarWeekday as weekday, addCalendarDays as addDays } from './calendar.js';

const DAY = 86_400_000;
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const clone = value => structuredClone(value);

function fail(message, status = 400, helpers = {}) {
  if (helpers.ClientError) throw new helpers.ClientError(message, status);
  const error = new Error(message); error.status = status; throw error;
}

const validDay = day => finite(dateValue(day));
const validTime = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
const monday = day => addDays(day, 1 - weekday(day));
const taskDone = task => finite(task?.completedAt);
const taskDeleted = task => finite(task?.deletedAt);
const manual = task => task?.source === 'manual';
const live = task => manual(task) && !taskDeleted(task) && !task.archived && !task.projectArchived;

function projectFields(state, task) {
  const project = state.projects.find(item => item.id === task.projectId);
  const section = project?.sections?.find(item => item.id === task.sectionId);
  return { projectName: project?.name || '收集箱', projectOrder: project?.order ?? 999999, projectArchived: !!project?.archived,
    sectionName: section?.name || null, sectionOrder: section?.order ?? 999999 };
}

export function normalizeNativeState(state, now = Date.now()) {
  state.projects ||= [];
  for (const project of state.projects) {
    project.order ??= state.projects.indexOf(project);
    project.archived ??= false;
    project.createdAt ??= now;
  }
  for (const task of state.tasks || []) {
    if (!manual(task)) continue;
    task.notes ??= '';
    task.priority ??= 4;
    task.projectId ??= null;
    task.parentId ??= null;
    task.sectionId ??= null;
    task.labels ??= [];
    task.deadlineDate ??= null;
    task.completedAt ??= null;
    task.deletedAt ??= null;
    task.recurrence ??= null;
    task.dueTime ??= null;
    task.reminderMinutes ??= null;
    task.dailyOverrideDate ??= null;
    task.recurrenceOverride ??= null;
    Object.assign(task, projectFields(state, task));
  }
  return state;
}

export function nativeTaskIsToday(task, day, timezone) {
  if (!live(task) || taskDone(task) || !validDay(day)) return false;
  if (task.scheduleMode === 'daily') return task.dailyOverrideDate
    ? task.dailyOverrideDate === day : finite(task.createdAt) && day >= dateKey(task.createdAt, timezone);
  return task.plannedDate === day;
}

export function validateTaskRecurrence(value, plannedDate, helpers = {}, { allowBeforeAnchor = false } = {}) {
  if (!value || Array.isArray(value) || typeof value !== 'object') fail('请设置有效的循环规则。', 400, helpers);
  const allowed = ['frequency', 'interval', 'basis', 'weekdays', 'anchorDate', 'endDate', 'monthPattern', 'ordinal', 'weekday'];
  if (Object.keys(value).some(key => !allowed.includes(key))) fail('循环规则包含不支持的字段。', 400, helpers);
  const { frequency, interval = 1, basis = 'schedule', anchorDate = plannedDate, endDate = null } = value;
  if (!['day', 'week', 'month', 'year'].includes(frequency) || !Number.isInteger(interval) || interval < 1 || interval > 365)
    fail('循环间隔须为 1–365 天、周、月或年。', 400, helpers);
  if (!['schedule', 'completion'].includes(basis)) fail('请选择按计划日期或完成日期循环。', 400, helpers);
  if (!validDay(plannedDate) || !validDay(anchorDate) || !allowBeforeAnchor && plannedDate < anchorDate)
    fail('循环任务需要有效的开始日期，安排日期不能早于开始日期。', 400, helpers);
  if (endDate !== null && (!validDay(endDate) || endDate < plannedDate || endDate < anchorDate))
    fail('循环结束日期不能早于当前安排日期。', 400, helpers);
  const result = { frequency, interval, basis, anchorDate, endDate };
  if (value.weekdays !== undefined) {
    if (frequency !== 'week' || basis !== 'schedule' || !Array.isArray(value.weekdays) || !value.weekdays.length
      || value.weekdays.some(day => !Number.isInteger(day) || day < 1 || day > 7) || new Set(value.weekdays).size !== value.weekdays.length)
      fail('指定星期只用于按计划日期的每周循环，至少选一天且不能重复。', 400, helpers);
    result.weekdays = [...value.weekdays].sort((a, b) => a - b);
  }
  const pattern = value.monthPattern === undefined ? 'date' : value.monthPattern;
  if (!['date', 'last-day', 'nth-weekday'].includes(pattern) || (pattern !== 'date' && frequency !== 'month'))
    fail('月末或第几个星期的循环只适用于每月安排。', 400, helpers);
  if (pattern === 'nth-weekday') {
    if (basis !== 'schedule' || !Number.isInteger(value.ordinal) || ![-1, 1, 2, 3, 4, 5].includes(value.ordinal)
      || !Number.isInteger(value.weekday) || value.weekday < 1 || value.weekday > 7)
      fail('每月第几个星期须按计划日期循环，选择第 1–5 个或最后一个星期几。', 400, helpers);
    result.monthPattern = pattern; result.ordinal = value.ordinal; result.weekday = value.weekday;
  } else {
    if (value.ordinal !== undefined || value.weekday !== undefined) fail('只有每月第几个星期的循环可填写星期序号。', 400, helpers);
    if (own(value, 'monthPattern') || pattern !== 'date') result.monthPattern = pattern;
  }
  return result;
}

function monthDate(anchor, offset, rule = {}) {
  const source = new Date(dateValue(anchor));
  const year = source.getUTCFullYear(), month = source.getUTCMonth() + offset;
  const first = new Date(0); first.setUTCFullYear(year, month, 1);
  if (!finite(first.getTime()) || first.getUTCFullYear() > 9999 || first.getUTCFullYear() < 0) return undefined;
  const last = new Date(first); last.setUTCMonth(first.getUTCMonth() + 1, 0);
  const pattern = rule.monthPattern || 'date';
  let date = Math.min(source.getUTCDate(), last.getUTCDate());
  if (pattern === 'last-day') date = last.getUTCDate();
  else if (pattern === 'nth-weekday') {
    if (rule.ordinal === -1) {
      const lastWeekday = last.getUTCDay() || 7;
      date = last.getUTCDate() - (lastWeekday - rule.weekday + 7) % 7;
    } else date = 1 + (rule.weekday - (first.getUTCDay() || 7) + 7) % 7 + 7 * (rule.ordinal - 1);
    if (date > last.getUTCDate()) return null;
  }
  first.setUTCDate(date);
  return first.toISOString().slice(0, 10);
}

function calendarOccurrence(rule, day, direction = 1) {
  if (!validDay(day) || direction < 0 && day < rule.anchorDate) return null;
  const anchor = new Date(dateValue(rule.anchorDate)), target = new Date(dateValue(day));
  const interval = rule.interval * (rule.frequency === 'year' ? 12 : 1);
  const months = (target.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + target.getUTCMonth() - anchor.getUTCMonth();
  let count = Math.max(0, Math.floor(months / interval));
  // Gregorian calendars repeat every 4800 months; fifth weekdays may be absent
  // for several eligible months and must be skipped instead of clamped.
  for (let attempt = 0; attempt <= 4800 && count >= 0; attempt++, count += direction) {
    const candidate = monthDate(rule.anchorDate, count * interval, rule);
    if (candidate === null) continue;
    if (!validDay(candidate)) return null;
    if (candidate >= rule.anchorDate && (direction > 0 ? candidate >= day : candidate <= day))
      return !rule.endDate || candidate <= rule.endDate ? candidate : null;
  }
  return null;
}

function weeklyOccurrence(rule, day, direction = 1) {
  if (!validDay(day) || direction < 0 && day < rule.anchorDate) return null;
  const startWeek = monday(rule.anchorDate), targetWeek = monday(day);
  let block = Math.max(0, Math.floor((dateValue(targetWeek) - dateValue(startWeek)) / (7 * DAY) / rule.interval));
  const weekdays = rule.weekdays || [weekday(rule.anchorDate)];
  const days = direction > 0 ? weekdays : [...weekdays].reverse();
  for (let attempt = 0; attempt < 2 && block >= 0; attempt++, block += direction) {
    for (const scheduledDay of days) {
      const candidate = addDays(startWeek, block * rule.interval * 7 + scheduledDay - 1);
      if (validDay(candidate) && candidate >= rule.anchorDate && (direction > 0 ? candidate >= day : candidate <= day)) return candidate;
    }
  }
  return null;
}

function fixedOccurrence(rule, day, direction) {
  if (!validDay(day) || direction < 0 && day < rule.anchorDate) return null;
  if (rule.frequency === 'week') return weeklyOccurrence(rule, day, direction);
  if (rule.frequency === 'month' || rule.frequency === 'year') return calendarOccurrence(rule, day, direction);
  const steps = (dateValue(day) - dateValue(rule.anchorDate)) / DAY / rule.interval;
  const index = direction > 0 ? Math.max(0, Math.ceil(steps)) : Math.floor(steps);
  return addDays(rule.anchorDate, index * rule.interval);
}

// Fixed dates come from the recurrence anchor. A date override changes when
// this task is shown, but does not let a check-in consume a future occurrence.
function recurrenceCompletion(task, completedDay, helpers = {}) {
  if (!validDay(completedDay) || !task?.recurrence || !validDay(task.plannedDate))
    return { occurrenceDate: null, next: null };
  const override = task.recurrenceOverride;
  const hasOverride = override && override.date === task.plannedDate && validDay(override.fromDate);
  const rule = validateTaskRecurrence(task.recurrence, task.plannedDate, helpers, { allowBeforeAnchor: !!hasOverride });
  let occurrenceDate, next;
  if (rule.basis === 'completion') {
    occurrenceDate = task.plannedDate;
    next = rule.frequency === 'day' || rule.frequency === 'week'
      ? addDays(completedDay, rule.interval * (rule.frequency === 'week' ? 7 : 1))
      : monthDate(completedDay, rule.interval * (rule.frequency === 'year' ? 12 : 1), rule);
  } else {
    const lastEligibleDay = rule.endDate && rule.endDate < completedDay ? rule.endDate : completedDay;
    occurrenceDate = fixedOccurrence(rule, lastEligibleDay, -1);
    next = fixedOccurrence(rule, addDays(completedDay, 1), 1);
  }
  return { occurrenceDate: validDay(occurrenceDate) ? occurrenceDate : null,
    next: validDay(next) && (!rule.endDate || next <= rule.endDate) ? next : null };
}

export function nextOccurrence(task, completedDay, helpers = {}) {
  return recurrenceCompletion(task, completedDay, helpers).next;
}

function checkedProject(state, projectId, helpers) {
  if (projectId === null) return null;
  if (typeof projectId !== 'string' || !state.projects.some(project => project.id === projectId && !project.archived))
    fail('请选择有效项目，或先恢复归档项目。', 400, helpers);
  return projectId;
}

function checkedParent(state, task, proposed, helpers) {
  if (proposed.parentId !== null) {
    const parent = state.tasks.find(item => item.id === proposed.parentId);
    if (!live(parent) || parent.id === task?.id || parent.projectId !== proposed.projectId)
      fail('父任务须是同一项目中的有效本地任务。', 400, helpers);
    const seen = new Set(task ? [task.id] : []);
    for (let cursor = parent; cursor; cursor = state.tasks.find(item => item.id === cursor.parentId)) {
      if (seen.has(cursor.id)) fail('任务不能循环归属到自己的子任务。', 400, helpers);
      seen.add(cursor.id);
    }
  }
  if (task && state.tasks.some(item => manual(item) && item.parentId === task.id && !taskDeleted(item) && item.projectId !== proposed.projectId))
    fail('请先将子任务移到目标项目，再调整父任务项目；也可先解除子任务关系。', 409, helpers);
}

function unhandledChildren(state, task) {
  const queue = [task.id], seen = new Set(queue);
  while (queue.length) {
    const parentId = queue.pop();
    for (const child of state.tasks.filter(item => manual(item) && item.parentId === parentId && !taskDeleted(item))) {
      if (!child.archived && !taskDone(child)) return true;
      if (!seen.has(child.id)) { seen.add(child.id); queue.push(child.id); }
    }
  }
  return false;
}

function equivalentRecurrence(left, right, date, helpers) {
  if (left === null || right === null) return left === right;
  const normalize = rule => {
    const result = validateTaskRecurrence(rule, date, helpers, { allowBeforeAnchor: true });
    if (result.frequency === 'month') result.monthPattern ||= 'date';
    return result;
  };
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

function checkedTask(state, data, task, now, helpers) {
  const title = data.title === undefined ? task?.title : typeof data.title === 'string' ? data.title.trim() : '';
  if (typeof title !== 'string' || !title || title.length > 500) fail('任务名称须为 1–500 个字符。', 400, helpers);
  const notes = data.notes === undefined ? task?.notes ?? '' : data.notes;
  if (typeof notes !== 'string' || notes.length > 5000) fail('备注请控制在 5000 字以内。', 400, helpers);
  const rawLabels = data.labels === undefined ? task?.labels ?? [] : data.labels;
  if (!Array.isArray(rawLabels) || rawLabels.length > 30 || rawLabels.some(label => typeof label !== 'string' || !label.trim() || label.trim().length > 100))
    fail('最多设置 30 个标签，每个标签须为 1–100 个字。', 400, helpers);
  const labels = [...new Set(rawLabels.map(label => label.trim()))];
  const deadlineDate = data.deadlineDate === undefined ? task?.deadlineDate ?? null : data.deadlineDate;
  if (deadlineDate !== null && !validDay(deadlineDate)) fail('请选择有效的截止日期。', 400, helpers);
  const priority = data.priority === undefined ? task?.priority ?? 4 : data.priority;
  if (!Number.isInteger(priority) || priority < 1 || priority > 4) fail('优先级须为 1–4，1 最高。', 400, helpers);
  const quotaSeconds = data.quotaSeconds === undefined ? task?.quotaSeconds ?? 0 : data.quotaSeconds;
  if (!Number.isInteger(quotaSeconds) || !(quotaSeconds === 0 || quotaSeconds >= 15 && quotaSeconds <= 86400))
    fail('每日配额可不设置，或设为 15 秒到 24 小时。', 400, helpers);
  const estimateMinutes = data.estimateMinutes === undefined ? task?.estimateMinutes ?? null : data.estimateMinutes;
  if (estimateMinutes !== null && (!Number.isInteger(estimateMinutes) || estimateMinutes < 1 || estimateMinutes > 480))
    fail('预计时长须在 1–480 分钟之间。', 400, helpers);
  const archived = data.archived === undefined ? task?.archived ?? false : data.archived;
  if (typeof archived !== 'boolean') fail('任务归档状态无效。', 400, helpers);
  const projectId = data.projectId === undefined ? task?.projectId ?? null : data.projectId;
  // An unchanged archived project can stay attached while editing notes or quota.
  if (!task || projectId !== task.projectId) checkedProject(state, projectId, helpers);
  const sectionId = data.sectionId === undefined ? (projectId === (task?.projectId ?? null) ? task?.sectionId ?? null : null) : data.sectionId;
  if (sectionId !== null && (typeof sectionId !== 'string' || !state.projects.find(project => project.id === projectId)?.sections?.some(section => section.id === sectionId && (!section.archived || sectionId === task?.sectionId && projectId === task?.projectId))))
    fail('请选择当前项目中的分区。', 400, helpers);
  const parentId = data.parentId === undefined ? task?.parentId ?? null : data.parentId;
  if (parentId !== null && typeof parentId !== 'string') fail('父任务无效。', 400, helpers);
  const categoryId = state.projectBudgetMigration
    ? state.categories.find(item => item.projectId === projectId)?.id ?? null
    : data.categoryId === undefined ? task?.categoryId ?? null : data.categoryId;
  if (!state.projectBudgetMigration && (!task || categoryId !== task.categoryId) && categoryId !== null) {
    if (helpers.checkedCategory) helpers.checkedCategory(state, categoryId);
    else if (!state.categories?.some(item => item.id === categoryId && !item.archived)) fail('请选择有效分类。', 400, helpers);
  }
  let scheduleMode = data.scheduleMode === undefined ? task?.scheduleMode ?? 'date' : data.scheduleMode;
  if (!['date', 'daily', 'recurring'].includes(scheduleMode)) fail('请选择指定日期或循环安排。', 400, helpers);
  const timezone = state.settings?.timezone;
  let plannedDate = data.plannedDate === undefined ? task?.plannedDate ?? (task ? null : dateKey(now, timezone)) : data.plannedDate;
  let recurrence = data.recurrence === undefined ? task?.recurrence ?? null : data.recurrence;
  const dueTime = data.dueTime === undefined ? task?.dueTime ?? null : data.dueTime;
  const reminderMinutes = data.reminderMinutes === undefined ? task?.reminderMinutes ?? null : data.reminderMinutes;
  if (data.replaceReminders !== undefined && typeof data.replaceReminders !== 'boolean') fail('提醒替换设置无效。', 400, helpers);
  let reminderRules = task?.reminderRules ? clone(task.reminderRules) : [];
  if (data.replaceReminders === true || data.reminderMinutes !== undefined && data.reminderMinutes !== (task?.reminderMinutes ?? null)) reminderRules.length = 0;
  if (dueTime !== null && !validTime(dueTime)) fail('具体时间须为有效的 24 小时制时刻。', 400, helpers);
  if (reminderMinutes !== null && (!Number.isInteger(reminderMinutes) || reminderMinutes < 0 || reminderMinutes > 10080))
    fail('提醒提前量须为 0–10080 分钟，或不设置提醒。', 400, helpers);
  if (plannedDate !== null && !validDay(plannedDate)) fail('请选择有效的任务日期。', 400, helpers);
  const sameRule = !!task && scheduleMode === task.scheduleMode && (scheduleMode !== 'recurring'
    || equivalentRecurrence(recurrence, task.recurrence ?? null, plannedDate, helpers));
  const scheduleChanged = !task || scheduleMode !== task.scheduleMode || plannedDate !== task.plannedDate || !sameRule;
  let recurrenceOverride = !scheduleChanged ? clone(task?.recurrenceOverride ?? null) : null;
  let dailyOverrideDate = scheduleMode === 'daily' && task?.scheduleMode === 'daily' ? task.dailyOverrideDate ?? null : null;
  if (scheduleMode === 'daily') { plannedDate = null; recurrence = null; }
  else if (scheduleMode === 'recurring') {
    const hasOverride = recurrenceOverride && recurrenceOverride.date === plannedDate && validDay(recurrenceOverride.fromDate);
    recurrence = validateTaskRecurrence(recurrence, plannedDate, helpers, { allowBeforeAnchor: !!hasOverride });
    if (recurrence.basis === 'schedule' && scheduleChanged && ['week', 'month', 'year'].includes(recurrence.frequency)) {
      const aligned = fixedOccurrence(recurrence, plannedDate, 1);
      if (!aligned || recurrence.endDate && aligned > recurrence.endDate)
        fail('所选循环日期范围内没有符合星期或循环规则的任务日期，请调整日期或循环结束日。', 400, helpers);
      plannedDate = aligned;
    }
    if (!scheduleChanged) recurrence = clone(task.recurrence);
  }
  else recurrence = null;
  if (reminderMinutes !== null && (!validTime(dueTime) || scheduleMode !== 'daily' && !validDay(plannedDate)))
    fail('请先设置有效的任务日期和具体时间，再开启提醒。', 400, helpers);
  if (data.reminderRules !== undefined) {
    if (!Array.isArray(data.reminderRules) || data.reminderRules.length > 20) fail('每项任务最多设置 20 条提醒。', 400, helpers);
    const ids = new Set();
    reminderRules = data.reminderRules.map(rule => {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule) || typeof rule.id !== 'string' || !/^[A-Za-z0-9:_-]{1,150}$/.test(rule.id) || ids.has(rule.id))
        fail('提醒标识无效或重复。', 400, helpers);
      ids.add(rule.id);
      if (rule.type === 'relative') {
        if (Object.keys(rule).some(key => !['id','type','minuteOffset'].includes(key)) || !Number.isInteger(rule.minuteOffset) || rule.minuteOffset < 0 || rule.minuteOffset > 10080)
          fail('提醒提前量须为 0–10080 分钟。', 400, helpers);
        if (!validTime(dueTime) || scheduleMode !== 'daily' && !validDay(plannedDate)) fail('提前提醒需要任务日期和具体时刻。', 400, helpers);
        return {id:rule.id,type:'relative',minuteOffset:rule.minuteOffset};
      }
      if (rule.type === 'absolute') {
        if (Object.keys(rule).some(key => !['id','type','at','forDate'].includes(key)) || !Number.isSafeInteger(rule.at)
          || !/^\d{4}-/.test(dateKey(rule.at, timezone)))
          fail('请选择有效的提醒日期和时间。', 400, helpers);
        const forDate = rule.forDate === undefined ? scheduleMode === 'daily' ? dailyOverrideDate || dateKey(now, timezone) : plannedDate : rule.forDate;
        const old = task?.reminderRules?.find(item => item.id === rule.id && item.type === 'absolute' && item.at === rule.at);
        const currentDate = scheduleMode === 'daily' ? dailyOverrideDate || dateKey(now, timezone) : plannedDate;
        if (forDate === null && currentDate !== null && !(old && (old.forDate ?? null) === null))
          fail('指定时间提醒须关联当前任务日期。', 409, helpers);
        if (forDate !== null && (!validDay(forDate) || forDate !== currentDate && old?.forDate !== forDate))
          fail('这条提醒的任务日期已变化，请重新核对提醒。', 409, helpers);
        return {id:rule.id,type:'absolute',at:rule.at,forDate};
      }
      fail('请选择提前提醒或指定时间提醒。', 400, helpers);
    });
  }
  const proposed = { title, notes, labels, deadlineDate, sectionId, priority, quotaSeconds, estimateMinutes, archived, projectId, parentId,
    categoryId, scheduleMode, plannedDate, recurrence, dueTime, reminderMinutes, reminderRules, dailyOverrideDate, recurrenceOverride };
  checkedParent(state, task, proposed, helpers);
  if (archived && task && !task.archived && unhandledChildren(state, task))
    fail('请先处理未完成的子任务，再归档父任务。', 409, helpers);
  return proposed;
}

function categoryChange(state, task, categoryId, now, id, helpers) {
  if (helpers.moveTaskCategory) return helpers.moveTaskCategory(state, task, categoryId, now, id);
  if (task.categoryId !== categoryId) {
    const active = state.sessions.find(item => item.id === state.activeSessionId && item.taskId === task.id);
    if (active) {
      active.end = Math.max(now, active.start);
      const next = { id: `${id}-session`, taskId: task.id, start: active.end, end: null, categoryId };
      state.sessions.push(next); state.activeSessionId = next.id;
    }
    task.categoryId = categoryId;
  }
}

function quotaHistory(state, task, now, helpers) {
  if (helpers.setTaskQuotaHistory) helpers.setTaskQuotaHistory(task, dateKey(now, state.settings?.timezone), state);
}

function completionState(task) {
  return { scheduleMode: task.scheduleMode, plannedDate: task.plannedDate ?? null,
    recurrence: clone(task.recurrence ?? null), completedAt: task.completedAt ?? null,
    dueTime: task.dueTime ?? null, reminderMinutes: task.reminderMinutes ?? null,
    reminderRules: clone(task.reminderRules ?? []),
    dailyOverrideDate: task.dailyOverrideDate ?? null, recurrenceOverride: clone(task.recurrenceOverride ?? null) };
}

function findNative(state, taskId, helpers) {
  const task = state.tasks.find(item => item.id === taskId);
  if (!task) fail('任务不存在。', 404, helpers);
  if (!manual(task)) fail('这项操作仅支持此刻本地任务。', 409, helpers);
  return task;
}

export function applyNativeAction(state, action, data, now, id, helpers = {}) {
  const actions = ['tasks', 'tasks/update', 'tasks/delete', 'tasks/restore', 'tasks/reopen', 'tasks/reschedule', 'tasks/reschedule/undo', 'checkin', 'projects', 'projects/update'];
  if (!actions.includes(action)) return false;
  if (action === 'tasks') {
    if (state.tasks.filter(task => manual(task) && !taskDeleted(task)).length >= 4000)
      fail('本地任务已达到 4000 项，请先整理不再需要的任务。', 409, helpers);
    if (state.tasks.some(task => task.id === id)) fail('任务标识重复，请刷新后重试。', 409, helpers);
    const values = checkedTask(state, data, null, now, helpers);
    const task = { id, ...values, source: 'manual', color: '#527764', createdAt: now,
      completedAt: null, deletedAt: null, completionStatus: null, quotaHistory: [] };
    Object.assign(task, projectFields(state, task));
    state.tasks.push(task); quotaHistory(state, task, now, helpers); return true;
  }
  if (action === 'tasks/reschedule') {
    if (!Array.isArray(data.taskIds) || data.taskIds.length < 1 || data.taskIds.length > 100
      || data.taskIds.some(taskId => typeof taskId !== 'string' || !taskId)
      || new Set(data.taskIds).size !== data.taskIds.length)
      fail('请一次选择 1–100 项不同的任务。', 400, helpers);
    if (!validDay(data.plannedDate)) fail('请选择有效的顺延日期。', 400, helpers);
    if (data.undoable !== undefined && (typeof data.undoable !== 'boolean' || data.undoable && data.taskIds.length !== 1))
      fail('一次只能撤销一项任务的日期调整。', 400, helpers);
    const selected = data.taskIds.map(taskId => findNative(state, taskId, helpers));
    if (data.expectedSchedule !== undefined && (selected.length !== 1 || !data.expectedSchedule
      || typeof data.expectedSchedule !== 'object' || Array.isArray(data.expectedSchedule)
      || JSON.stringify(completionState(selected[0])) !== JSON.stringify(completionState(data.expectedSchedule))))
      fail('这项任务的安排已变化，请查看最新日期后再选择。', 409, helpers);
    for (const task of selected) {
      if (!live(task) || taskDone(task) || ['pending', 'uncertain'].includes(task.completionStatus))
        fail('只能顺延未删除、未归档、未完成且完成状态已确认的本地任务。', 409, helpers);
      if (task.recurrence) {
        const existing = task.recurrenceOverride;
        validateTaskRecurrence(task.recurrence, task.plannedDate, helpers, {
          allowBeforeAnchor: !!existing && existing.date === task.plannedDate && validDay(existing.fromDate),
        });
        if (task.recurrence.endDate && data.plannedDate > task.recurrence.endDate)
          fail('顺延日期不能晚于循环结束日，请先调整循环规则。', 400, helpers);
      }
    }
    // Every task is valid before changing any schedule. This moves one current
    // occurrence; the recurrence anchor, quotas, check-ins and timer stay intact.
    for (const task of selected) {
      const before = completionState(task);
      if (task.scheduleMode === 'daily') task.dailyOverrideDate = data.plannedDate;
      else {
        if (task.scheduleMode === 'recurring') task.recurrenceOverride = {
          date: data.plannedDate,
          fromDate: task.recurrenceOverride?.date === task.plannedDate && validDay(task.recurrenceOverride.fromDate)
            ? task.recurrenceOverride.fromDate : task.plannedDate,
        };
        task.plannedDate = data.plannedDate;
      }
      // One server-owned receipt per task, rather than a growing undo ledger.
      // Old clients/batch moves invalidate a previous one without changing their UI.
      delete task.rescheduleUndo;
      if (data.undoable) task.rescheduleUndo = { requestId: data.requestId || id, before, after: completionState(task) };
    }
    return true;
  }
  if (action === 'tasks/reschedule/undo') {
    const task = findNative(state, data.taskId, helpers), receipt = task.rescheduleUndo;
    if (!live(task) || taskDone(task) || ['pending', 'uncertain'].includes(task.completionStatus))
      fail('任务状态已变化，不能撤销这次日期调整。', 409, helpers);
    if (!receipt || typeof data.rescheduleRequestId !== 'string' || receipt.requestId !== data.rescheduleRequestId
      || JSON.stringify(completionState(task)) !== JSON.stringify(receipt.after))
      fail('任务安排已变化，不能撤销这次日期调整，请查看当前日期。', 409, helpers);
    Object.assign(task, completionState(receipt.before));
    delete task.rescheduleUndo;
    return true;
  }
  if (action === 'projects' || action === 'projects/update') {
    const project = action === 'projects/update' ? state.projects.find(item => item.id === data.projectId) : null;
    if (action === 'projects/update' && !project) fail('项目不存在。', 404, helpers);
    const name = data.name === undefined ? project?.name : typeof data.name === 'string' ? data.name.trim() : '';
    if (typeof name !== 'string' || !name || name.length > 100) fail('项目名称须为 1–100 个字符。', 400, helpers);
    const order = data.order === undefined ? project?.order ?? state.projects.length : data.order;
    const archived = data.archived === undefined ? project?.archived ?? false : data.archived;
    const sections = data.sections === undefined ? project?.sections ?? [] : data.sections;
    if (!Array.isArray(sections) || sections.length > 200 || sections.some(section => !section || typeof section !== 'object' || Array.isArray(section)
      || typeof section.id !== 'string' || !/^[A-Za-z0-9:_-]{1,150}$/.test(section.id)
      || typeof section.name !== 'string' || !section.name.trim() || section.name.trim().length > 100
      || !Number.isSafeInteger(section.order) || section.order < 0 || section.order > 100000
      || section.archived !== undefined && typeof section.archived !== 'boolean') || new Set(sections.map(section => section.id)).size !== sections.length)
      fail('项目分区最多 200 项，名称须为 1–100 个字。', 400, helpers);
    if (project && state.tasks.some(task => manual(task) && task.projectId === project.id && task.sectionId && !sections.some(section => section.id === task.sectionId)))
      fail('分区内仍有任务，请先移动任务，或将分区归档。', 409, helpers);
    if (!Number.isSafeInteger(order) || order < 0 || order > 100000) fail('项目排序须为 0–100000 的整数。', 400, helpers);
    if (typeof archived !== 'boolean') fail('项目归档状态无效。', 400, helpers);
    const quotaMinutes = data.quotaMinutes === undefined ? project?.quotaMinutes ?? 0 : data.quotaMinutes;
    if (typeof quotaMinutes !== 'number' || !Number.isFinite(quotaMinutes)
      || quotaMinutes !== 0 && (quotaMinutes < 0.25 || quotaMinutes > 1440 || Math.abs(quotaMinutes * 60 - Math.round(quotaMinutes * 60)) > 1e-8))
      fail('每日预算可留空，或填写 15 秒到 24 小时之间的时间。', 400, helpers);
    if (!project && state.projects.length >= 500) fail('项目已达到 500 项。', 409, helpers);
    if (!project && state.projects.some(item => item.id === id)) fail('项目标识重复。', 409, helpers);
    const target = project || { id, createdAt: now };
    Object.assign(target, { name, order, archived, sections: sections.map(section => ({ id: section.id, name: section.name.trim(), order: section.order, archived: section.archived ?? false })) });
    if (!project) state.projects.push(target);
    if (state.projectBudgetMigration) {
      target.quotaMinutes = quotaMinutes;
      helpers.syncProjectBudget(state, target, now);
    }
    for (const task of state.tasks.filter(task => manual(task) && task.projectId === target.id)) {
      Object.assign(task, projectFields(state, task)); quotaHistory(state, task, now, helpers);
    }
    return true;
  }
  const task = findNative(state, data.taskId, helpers);
  if (action === 'tasks/update') {
    if (taskDeleted(task)) fail('请先从已删除中恢复任务。', 409, helpers);
    const { categoryId, ...values } = checkedTask(state, data, task, now, helpers);
    const previousSchedule = JSON.stringify(completionState(task));
    Object.assign(task, values, projectFields(state, values));
    if (previousSchedule !== JSON.stringify(completionState(task))) delete task.rescheduleUndo;
    categoryChange(state, task, categoryId, now, id, helpers);
    quotaHistory(state, task, now, helpers); return true;
  }
  if (action === 'tasks/delete') {
    if (unhandledChildren(state, task)) fail('请先处理未完成的子任务，再删除父任务。', 409, helpers);
    task.deletedAt ??= now; delete task.rescheduleUndo; quotaHistory(state, task, now, helpers); return true;
  }
  if (action === 'tasks/restore') {
    if (taskDeleted(task) && state.tasks.filter(item => manual(item) && !taskDeleted(item)).length >= 4000)
      fail('本地任务已达到 4000 项，请先整理不再需要的任务再恢复。', 409, helpers);
    if (task.parentId !== null) checkedParent(state, task, task, helpers);
    task.deletedAt = null; quotaHistory(state, task, now, helpers); return true;
  }
  if (action === 'tasks/reopen') {
    if (!live(task)) fail('请先恢复任务及其项目，再撤销完成。', 409, helpers);
    const rows = state.checkins.filter(item => item.taskId === task.id && !finite(item.undoneAt));
    const latest = rows.at(-1);
    if (!latest || typeof data.checkinId !== 'string' || latest.id !== data.checkinId)
      fail('只能撤销这项任务最近一次尚未撤销的完成记录。', 409, helpers);
    if (!latest.before || !latest.after || JSON.stringify(completionState(task)) !== JSON.stringify(completionState(latest.after)))
      fail('任务安排已变化，无法安全撤销这次完成；请先核对任务。', 409, helpers);
    Object.assign(task, completionState(latest.before)); latest.undoneAt = now;
    quotaHistory(state, task, now, helpers); return true;
  }
  if (!live(task)) fail('请先恢复任务及其项目，再完成任务。', 409, helpers);
  const day = dateKey(now, state.settings?.timezone);
  if (state.checkins.some(item => item.taskId === task.id && item.day === day && !finite(item.undoneAt))) return true;
  if (taskDone(task)) fail('这项任务已经完成，可以从完成历史撤销。', 409, helpers);
  const before = completionState(task);
  const scheduled = task.scheduleMode === 'recurring' ? recurrenceCompletion(task, day, helpers) : null;
  let occurrenceDate = scheduled ? scheduled.occurrenceDate : before.scheduleMode === 'daily' ? before.dailyOverrideDate || day : before.plannedDate;
  if (occurrenceDate && task.recurrence?.basis === 'schedule'
    && state.checkins.some(item => item.taskId === task.id && item.occurrenceDate === occurrenceDate && !finite(item.undoneAt)))
    occurrenceDate = null;
  delete task.rescheduleUndo;
  if (scheduled?.next) task.plannedDate = scheduled.next;
  else if (task.scheduleMode !== 'daily') task.completedAt = now;
  task.recurrenceOverride = null;
  if (task.scheduleMode === 'daily') task.dailyOverrideDate = null;
  const active = state.sessions.find(item => item.id === state.activeSessionId && item.taskId === task.id);
  if (active) { active.end = Math.max(now, active.start); state.activeSessionId = null; }
  state.checkins.push({ id, taskId: task.id, day, completedAt: now, source: 'manual',
    title: task.title, projectId: task.projectId, projectName: task.projectName,
    occurrenceDate,
    before, after: completionState(task) });
  quotaHistory(state, task, now, helpers); return true;
}
