import { normalizeState } from './core.js';
import { calendarDateValue, canonicalTimezone } from './calendar.js';
import { validateTaskRecurrence } from './native-tasks.js';
import { validReviewTime as clock } from './review-schedule.js';
import { saveDayPlan } from './day-plan.js';

const format = 'this-moment-local';
const version = 1;
// Include records, not the request ledger, device registrations, alarms or AI results.
const portable = ['revision', 'projects', 'categories', 'tasks', 'checkins', 'sessions', 'activeSessionId',
  'sessionChanges', 'taskComments', 'taskChanges', 'settings', 'dayPlans', 'projectBudgetMigration'];

function check(ok) {
  if (!ok) throw new Error('Invalid This Moment backup');
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = (n, min = 0, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= min && n <= max;
const timestamp = n => integer(n, 0, 253402300799999);
const date = value => Number.isFinite(calendarDateValue(value));
const text = (value, limit) => typeof value === 'string' && value.length <= limit;
const title = (value, limit = 100) => text(value, limit) && value.trim().length > 0;
const id = value => typeof value === 'string' && /^[\w:-]{1,200}$/.test(value)
  && !Object.hasOwn(Object.prototype, value) && value !== 'prototype';
const flag = value => typeof value === 'boolean';
const optional = predicate => value => value === null || predicate(value);
const quota = n => n === 0 || integer(n, 15, 86400);

// Reject unknown fields even on nested snapshots. These are later used by undo
// actions, so validating only the task as currently displayed is insufficient.
function fields(row, required, extra = []) {
  check(object(row) && required.every(key => Object.hasOwn(row, key))
    && Object.keys(row).every(key => required.includes(key) || extra.includes(key)));
}
function index(rows, max = Infinity) {
  check(Array.isArray(rows) && rows.length <= max);
  const byId = new Map();
  for (const row of rows) {
    check(id(row?.id) && !byId.has(row.id));
    byId.set(row.id, row);
  }
  return byId;
}
function history(row) {
  check(timestamp(row.createdAt) && flag(row.archived) && quota(row.quotaSeconds)
    && Array.isArray(row.quotaHistory) && row.quotaHistory.length > 0);
  let previous = '';
  for (const item of row.quotaHistory) {
    fields(item, ['day', 'quotaSeconds']);
    check(date(item.day) && item.day > previous && quota(item.quotaSeconds));
    previous = item.day;
  }
}

const scheduleFields = ['scheduleMode', 'plannedDate', 'recurrence', 'completedAt', 'dueTime',
  'reminderMinutes', 'reminderRules', 'dailyOverrideDate', 'recurrenceOverride'];
function schedule(row) {
  check(['date', 'daily', 'recurring'].includes(row.scheduleMode) && optional(date)(row.plannedDate)
    && optional(clock)(row.dueTime) && optional(timestamp)(row.completedAt)
    && (row.scheduleMode === 'daily' ? row.plannedDate === null && optional(date)(row.dailyOverrideDate) : row.dailyOverrideDate === null));
  const override = row.recurrenceOverride;
  if (override !== null) {
    fields(override, ['date', 'fromDate']);
    check(row.scheduleMode === 'recurring' && override.date === row.plannedDate && date(override.fromDate));
  }
  if (row.scheduleMode === 'recurring') {
    validateTaskRecurrence(row.recurrence, row.plannedDate, {}, { allowBeforeAnchor: true });
  } else check(row.recurrence === null);
  check(row.reminderMinutes === null || integer(row.reminderMinutes, 0, 10080));
  for (const rule of index(row.reminderRules, 20).values()) {
    if (rule.type === 'relative') {
      fields(rule, ['id', 'type', 'minuteOffset']);
      check(integer(rule.minuteOffset, 0, 10080));
    } else {
      fields(rule, ['id', 'type', 'at', 'forDate']);
      check(rule.type === 'absolute' && timestamp(rule.at) && optional(date)(rule.forDate));
    }
  }
}
function receipt(row) {
  for (const snapshot of [row.before, row.after]) {
    fields(snapshot, scheduleFields);
    schedule(snapshot);
  }
}

function validateProjects(data, projects, budgets) {
  // Local installations have always used project budgets. Never replay a
  // migration from a different installation over the restored projects.
  const migration = data.projectBudgetMigration;
  fields(migration, ['at', 'priorProjects', 'detachedParents']);
  fields(migration.priorProjects, []);
  check(timestamp(migration.at) && Array.isArray(migration.detachedParents) && !migration.detachedParents.length);
  for (const row of projects.values()) {
    fields(row, ['id', 'name', 'createdAt', 'order', 'archived', 'sections', 'quotaMinutes']);
    check(title(row.name) && timestamp(row.createdAt) && flag(row.archived) && integer(row.order, 0, 100000)
      && Number.isFinite(row.quotaMinutes));
    for (const section of index(row.sections, 200).values()) {
      fields(section, ['id', 'name', 'order', 'archived']);
      check(title(section.name) && integer(section.order, 0, 100000) && flag(section.archived));
    }
  }
  const seen = new Set();
  for (const budget of budgets.values()) {
    fields(budget, ['id', 'name', 'projectId', 'quotaSeconds', 'archived', 'createdAt', 'quotaHistory']);
    history(budget);
    const project = projects.get(budget.projectId);
    check(project && !seen.has(project.id) && budget.name === project.name && budget.archived === project.archived
      && Math.abs(project.quotaMinutes * 60 - budget.quotaSeconds) <= 1e-8);
    seen.add(project.id);
  }
  check(seen.size === projects.size);
}

function validateTasks(data, tasks, projects, budgets) {
  check(data.tasks.filter(task => task.deletedAt === null).length <= 4000);
  const visited = new Set();
  for (const row of tasks.values()) {
    fields(row, ['id', 'source', 'title', 'notes', 'labels', 'deadlineDate', 'priority', 'estimateMinutes', 'archived',
      'createdAt', 'deletedAt', 'completionStatus', 'color', 'parentId', 'projectId', 'projectName', 'projectArchived',
      'projectOrder', 'sectionId', 'sectionName', 'sectionOrder', 'categoryId', 'quotaSeconds', 'quotaHistory', ...scheduleFields],
    ['rescheduleUndo']);
    check(row.source === 'manual' && title(row.title, 500) && text(row.notes, 5000)
      && Array.isArray(row.labels) && row.labels.length <= 30 && row.labels.every(label => title(label))
      && optional(date)(row.deadlineDate) && integer(row.priority, 1, 4)
      && (row.estimateMinutes === null || integer(row.estimateMinutes, 1, 480)) && optional(timestamp)(row.deletedAt)
      && row.completionStatus === null && row.color === '#527764' && row.quotaSeconds === 0);
    const project = projects.get(row.projectId);
    const section = project?.sections.find(item => item.id === row.sectionId);
    check((row.projectId === null ? row.categoryId === null : project && budgets.get(row.categoryId)?.projectId === project.id)
      && (row.sectionId === null || section) && row.projectName === (project?.name ?? '收集箱')
      && row.projectArchived === !!project?.archived && row.projectOrder === (project?.order ?? 999999)
      && row.sectionName === (section?.name ?? null) && row.sectionOrder === (section?.order ?? 999999));
    history(row);
    schedule(row);
    if (Object.hasOwn(row, 'rescheduleUndo')) {
      fields(row.rescheduleUndo, ['requestId', 'before', 'after']);
      check(id(row.rescheduleUndo.requestId));
      receipt(row.rescheduleUndo);
    }
    const path = new Set();
    for (let task = row; !visited.has(task.id); task = tasks.get(task.parentId)) {
      check(!path.has(task.id));
      path.add(task.id);
      if (task.parentId === null) break;
      check(tasks.has(task.parentId));
    }
    for (const key of path) visited.add(key);
  }
  const completed = new Set();
  for (const row of index(data.checkins).values()) {
    fields(row, ['id', 'taskId', 'day', 'completedAt', 'source', 'title', 'projectId', 'projectName',
      'occurrenceDate', 'before', 'after'], ['undoneAt']);
    check(tasks.has(row.taskId) && row.source === 'manual' && title(row.title, 500) && title(row.projectName)
      && (row.projectId === null || projects.has(row.projectId)) && date(row.day) && optional(date)(row.occurrenceDate)
      && timestamp(row.completedAt) && (row.undoneAt === undefined || timestamp(row.undoneAt)));
    if (row.undoneAt === undefined) {
      const key = row.taskId + ':' + row.day;
      check(!completed.has(key));
      completed.add(key);
    }
    receipt(row);
  }
}

function validateProgress(data, tasks, projects) {
  for (const rows of [data.taskComments, data.taskChanges]) {
    for (const row of index(rows, 10000).values()) {
      check(tasks.has(row.taskId));
      fields(row.projectSnapshot, ['id', 'name']);
      check((row.projectSnapshot.id === null || projects.has(row.projectSnapshot.id)) && title(row.projectSnapshot.name));
      if (rows === data.taskComments) {
        fields(row, ['id', 'taskId', 'text', 'source', 'createdAt', 'projectSnapshot'], ['updatedAt', 'deletedAt']);
        check(row.source === 'local' && title(row.text, 5000) && timestamp(row.createdAt)
          && (row.updatedAt === undefined || timestamp(row.updatedAt)) && (row.deletedAt === undefined || timestamp(row.deletedAt)));
      } else {
        fields(row, ['id', 'taskId', 'at', 'kind', 'before', 'after', 'projectSnapshot']);
        check(timestamp(row.at) && ['notes', 'reschedule'].includes(row.kind));
        for (const value of [row.before, row.after]) {
          if (row.kind === 'notes') check(text(value, 5000));
          else {
            fields(value, ['plannedDate', 'dailyOverrideDate', 'dueTime']);
            check(optional(date)(value.plannedDate) && optional(date)(value.dailyOverrideDate) && optional(clock)(value.dueTime));
          }
        }
      }
    }
  }
}

function validateTime(data, tasks, budgets) {
  const sessions = index(data.sessions);
  const interval = row => tasks.has(row.taskId) && (row.categoryId === null || budgets.has(row.categoryId))
    && timestamp(row.start) && (row.end === null || timestamp(row.end) && row.end >= row.start);
  const keys = ['taskId', 'categoryId', 'start', 'end'];
  let active = null;
  for (const row of sessions.values()) {
    fields(row, ['id', ...keys], ['entryType', 'createdAt', 'editedAt', 'editCount']);
    check(interval(row));
    if (row.entryType !== undefined || row.createdAt !== undefined) check(row.entryType === 'manual' && timestamp(row.createdAt) && row.end !== null);
    if (row.editedAt !== undefined || row.editCount !== undefined) check(timestamp(row.editedAt) && integer(row.editCount, 1, 1000000));
    if (row.end === null) {
      check(active === null && tasks.get(row.taskId).completedAt === null);
      active = row.id;
    }
  }
  check(data.activeSessionId === active);
  for (const row of index(data.sessionChanges, 10000).values()) {
    fields(row, ['id', 'sessionId', 'kind', 'at', 'before', 'after', 'note']);
    check(sessions.has(row.sessionId) && timestamp(row.at) && text(row.note, 1000)
      && (row.kind === 'create' ? row.before === null : row.kind === 'update' && row.before !== null));
    for (const entry of row.kind === 'create' ? [row.after] : [row.before, row.after]) {
      fields(entry, keys);
      check(interval(entry) && entry.taskId === sessions.get(row.sessionId).taskId);
    }
  }
}

function validate(data) {
  fields(data, portable);
  check(integer(data.revision) && data.revision < Number.MAX_SAFE_INTEGER);
  const settings = data.settings;
  fields(settings, ['quotaDeadline', 'reminderTime', 'weekStart', 'dailyReviewTime', 'weeklyReviewTime'],
    ['timezone', 'language', 'planHours']);
  check(clock(settings.quotaDeadline) && clock(settings.reminderTime) && settings.reminderTime < settings.quotaDeadline
    && clock(settings.dailyReviewTime) && clock(settings.weeklyReviewTime) && integer(settings.weekStart, 1, 7)
    && (settings.timezone === undefined || canonicalTimezone(settings.timezone))
    && (settings.language === undefined || ['en', 'zh'].includes(settings.language)));
  const projects = index(data.projects, 500), budgets = index(data.categories, 500), tasks = index(data.tasks);
  validateProjects(data, projects, budgets);
  validateTasks(data, tasks, projects, budgets);
  validateProgress(data, tasks, projects);
  validateTime(data, tasks, budgets);

  // Existing blocks may reference tasks no longer due on that day.
  check(object(data.dayPlans));
  const draft = { settings: {}, tasks: [] };
  const acceptHistorical = () => true;
  saveDayPlan(draft, { day: 'template', expectedPlanVersion: 0, blocks: {}, planHours: settings.planHours }, 'template', acceptHistorical, Error);
  for (const [day, plan] of Object.entries(data.dayPlans)) {
    fields(plan, ['version', 'blocks']);
    check(date(day) && integer(plan.version, 1) && object(plan.blocks));
    // Bound work by block count, not by days multiplied by all archived tasks.
    const assigned = new Set();
    for (const block of Object.values(plan.blocks)) {
      check(Array.isArray(block?.taskIds) && block.taskIds.length <= 100);
      for (const key of block.taskIds) {
        check(tasks.has(key));
        assigned.add(tasks.get(key));
      }
    }
    draft.tasks = [...assigned];
    saveDayPlan(draft, { day, expectedPlanVersion: 0, blocks: plan.blocks }, day, acceptHistorical, Error);
    check(JSON.stringify(plan.blocks) === JSON.stringify(draft.dayPlans[day].blocks));
  }
}

// The checksum detects accidental changes, not authorship. Always validate
// the full payload independently before normalizing it or touching storage.
async function checksum(payload) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const result = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function createBackup(state, now = Date.now()) {
  const data = structuredClone(Object.fromEntries(portable.map(key => [key, state[key]])));
  data.dayPlans ??= {};
  data.projectBudgetMigration ??= { at: now, priorProjects: {}, detachedParents: [] };
  validate(data);
  const payload = { format, version, exportedAt: new Date(now).toISOString(), data };
  return { ...payload, checksum: await checksum(payload) };
}

export async function readBackup(value, now = Date.now()) {
  fields(value, ['format', 'version', 'exportedAt', 'data', 'checksum']);
  check(value.format === format && value.version === version && text(value.exportedAt, 24)
    && timestamp(Date.parse(value.exportedAt)) && new Date(value.exportedAt).toISOString() === value.exportedAt);
  const exportedAt = value.exportedAt, data = structuredClone(value.data);
  check(value.checksum === await checksum({ format, version, exportedAt, data }));
  validate(data);
  return normalizeState({ ...data, reviewPlan: { version: 1, enabledAt: now, changedWeek: null, cursors: {} } }, now);
}
