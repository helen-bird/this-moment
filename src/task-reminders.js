import { dateKey, dayBounds, calendarDateValue, zonedDateTime, zonedIso } from './calendar.js';

// A reminder is independent of timing/quota rewards and never completes or
// starts a task.
const validDay = day => Number.isFinite(calendarDateValue(day));
const validTime = time => typeof time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
const live = task => task.source === 'manual' && !task.archived && !task.projectArchived
  && !Number.isFinite(task.deletedAt) && !Number.isFinite(task.completedAt)
  && !['pending', 'uncertain'].includes(task.completionStatus);

export function taskDueReminder(task, now, timezone) {
  if (!live(task) || !validTime(task.dueTime) || !Number.isInteger(task.reminderMinutes)
    || task.reminderMinutes < 0 || task.reminderMinutes > 10080) return null;
  const date = task.scheduleMode === 'daily' ? task.dailyOverrideDate || dateKey(now, timezone) : task.plannedDate;
  if (!validDay(date)) return null;
  const occurrenceAt = zonedDateTime(date, task.dueTime, timezone);
  if (!Number.isFinite(occurrenceAt) || dateKey(occurrenceAt, timezone) !== date) return null;
  return { id: `task-due-${task.id}-${date}-${task.dueTime.replace(':', '')}-${task.reminderMinutes}`,
    kind: 'task-due', taskId: task.id, targetTitle: task.title, occurrenceDate: date,
    dueTime: zonedIso(occurrenceAt, timezone).slice(11, 16), reminderMinutes: task.reminderMinutes, occurrenceAt,
    dueAt: occurrenceAt - task.reminderMinutes * 60000 };
}

export function taskDueReminders(task, now, timezone) {
  const legacy=taskDueReminder(task,now,timezone);
  if(!live(task))return [];
  const result=legacy?[legacy]:[];
  const date=task.scheduleMode==='daily'?task.dailyOverrideDate||dateKey(now,timezone):task.plannedDate;
  for(const rule of task.reminderRules||[]) {
    if(!rule||typeof rule.id!=='string')continue;
    if(rule.type==='relative'&&Number.isInteger(rule.minuteOffset)&&rule.minuteOffset>=0&&rule.minuteOffset<=10080) {
      const candidate=taskDueReminder({...task,reminderMinutes:rule.minuteOffset},now,timezone);
      if(candidate&&!result.some(row=>row.dueAt===candidate.dueAt))result.push({...candidate,id:`${candidate.id}-import-${rule.id}`});
    } else if(rule.type==='absolute'&&Number.isFinite(rule.at)&&(!Object.hasOwn(rule,'forDate')||rule.forDate===(date||null))) {
      const occurrenceDate=dateKey(rule.at,timezone);
      result.push({id:`task-absolute-${task.id}-${rule.id}-${rule.at}`,kind:'task-due',taskId:task.id,targetTitle:task.title,occurrenceDate,
        dueTime:zonedIso(rule.at,timezone).slice(11,16),reminderMinutes:0,occurrenceAt:rule.at,dueAt:rule.at,absolute:true});
    }
  }
  return result;
}

export function reconcileTaskReminders(state, now) {
  const targets = new Map(), reminders = new Map(state.reminders.map(row => [row.id, row]));
  const timezone = state.settings?.timezone;
  const { day, end } = dayBounds(now, timezone);
  let next = null;
  for (const task of state.tasks) {
    const candidates = taskDueReminders(task, now, timezone);
    for (const candidate of candidates) {
    if (task.scheduleMode === 'daily') {
      // A legacy daily task has no explicit next date. Wake tomorrow even if
      // today's task was completed, so stopping all timers cannot stop alerts.
      next = Math.min(next ?? Infinity, end);
      if ((state.checkins || []).some(row => row.taskId === task.id && row.day === candidate.occurrenceDate && !Number.isFinite(row.undoneAt))) continue;
    }
    targets.set(candidate.id, candidate);
    }
  }
  for (const row of state.reminders) {
    if (row.kind !== 'task-due' || row.status !== 'scheduled') continue;
    const candidate = targets.get(row.id);
    if (!candidate) row.status = 'cancelled';
    else if (day > candidate.occurrenceDate) { row.status = 'skipped'; row.skipReason = 'past-day'; }
  }
  for (const candidate of targets.values()) {
    let row = reminders.get(candidate.id);
    if (!row) {
      // Enabling an already-past alert does not send a burst of catch-up pushes.
      row = { ...candidate, createdAt: now, status: candidate.dueAt < now ? 'skipped' : 'scheduled' };
      if (row.status === 'skipped') row.skipReason = 'past-time';
      state.reminders.push(row);
    } else if (row.status === 'cancelled' && candidate.dueAt >= now) {
      Object.assign(row, candidate, { status: 'scheduled' });
      delete row.skipReason;
    } else if (row.status === 'scheduled') {
      // A timezone change moves queued reminders using the same civil
      // occurrence key. A reminder that now lands in the past is not replayed.
      const movedToPast = candidate.dueAt !== row.dueAt && candidate.dueAt < now;
      Object.assign(row, candidate);
      if (movedToPast) { row.status = 'skipped'; row.skipReason = 'past-time'; }
    }
    // accepted/displayed/uncertain/failed/skipped are terminal for this exact
    // date+time+offset, including refresh, undo and restoring old task settings.
    if (row.status === 'scheduled') next = Math.min(next ?? Infinity, row.dueAt);
  }
  return next;
}

export function taskReminderMessage(claimed) {
  if (claimed.language === 'en') {
    const lead = claimed.reminderMinutes > 0
      ? `${claimed.reminderMinutes} min early` : 'due now';
    return { title: 'Task reminder', body: `${String(claimed.taskTitle || 'Your task').slice(0, 100)} is scheduled for ${claimed.occurrenceDate} at ${claimed.dueTime} (${lead}).` };
  }
  const lead = claimed.reminderMinutes > 0 ? `提前 ${claimed.reminderMinutes} 分钟提醒` : '到时间了';
  return { title: '任务时间提醒', body: `「${String(claimed.taskTitle || '这件事').slice(0, 100)}」安排在 ${claimed.occurrenceDate} ${claimed.dueTime}，${lead}。` };
}
