import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { browserHelpers } from './browser-helpers.mjs';

// Exercise shipping task planning, editor and comment handlers with synthetic data.
// Actual mobile layout, push delivery and deployed verification remain separate.
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const section = (start, end) => {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `shipping section exists: ${start}`);
  return source.slice(from, to);
};
const day = '2026-10-31';
const timestamp = Date.parse(`${day}T12:00:00+08:00`);
const plain = value => JSON.parse(JSON.stringify(value));

function harness(tasks = [], extras = {}) {
  const storage = new Map(), windowHandlers = {};
  const nodes = new Map(), calls = [], messages = [], selectors = new Map();
  function node(id) {
    if (!nodes.has(id)) {
      let markup = '', inputValue = '';
      const attributes = new Map();
      const element = {
        set value(value) { inputValue = String(value); }, get value() { return inputValue; },
        textContent: '', hidden: false, disabled: false, readOnly: false, inputs: [], handlers: {}, dataset: {},
        setAttribute(name, value) { attributes.set(name, String(value)); }, getAttribute(name) { return attributes.get(name) ?? null; },
        scrollIntoView() {}, focus() {}, contains() { return false; }, showModal() { this.open = true; }, close() { this.open = false; },
        classList: { toggle() {} }, replaceChildren() { this.innerHTML = ''; }, append(child) { this.inputs.push(child); },
        addEventListener(name, callback) { this.handlers[name] = callback; },
        querySelectorAll(selector) { return selector === 'input:checked' ? this.inputs.filter(input => input.checked) : []; },
        set innerHTML(value) {
          markup = value;
          if (id === 'category-members') this.inputs = [...value.matchAll(/<input type="checkbox" value="([^"]+)"([^>]*)>/g)].map(match => ({ value: match[1], checked: match[2].includes('checked') }));
        },
        get innerHTML() { return markup; },
      };
      nodes.set(id, element);
    }
    return nodes.get(id);
  }
  const context = vm.createContext({
    ...browserHelpers,
    state: { tasks, sessions: [], checkins: [], categories: [], projects: [], activeSessionId: null, revision: 7, ...extras },
    $: node, window: { addEventListener: (name, callback) => { windowHandlers[name] = callback; } }, document: { querySelectorAll: selector => selectors.get(selector) || [], createElement: () => ({}) }, navigator: { onLine: true },
    escape: value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]),
    localDate: (at = timestamp) => new Date(at + 28800000).toISOString().slice(0, 10), now: () => timestamp, dayStart: () => timestamp - 12 * 3600000,
    DAY: 86400000, dailySeconds: () => 0, durationText: seconds => `${seconds} 秒`, dateOf: () => day, timeOf: () => '12:00',
    clockText: () => ({ hours: '00', minutes: '01', seconds: '00' }),
    taskFilter: 'all', taskDateFilter: 'all', taskFilterDate: '', taskProjectFilter: '', taskLimit: 50, libraryView: 'tasks', renderedDay: day, historyLimit: 50, editingTaskId: null, taskCategoryDirty: false, taskScheduleDirty: false, editingProjectId: null, editingProjectBaseline: null, projectTaskDraft: null, selectedTaskProjectId: '', editingCategoryId: null, categoryDisplayedTaskIds: new Set(),
    insightRequest: null, insightBusy: false, insightError: '', insightErrorKind: '',
    completionRequests: {}, completingTasks: new Set(), closeAllSecondaryPages() {}, openSecondaryPage() {}, busy: false, pendingMutation: null, connected: true,
    settingsDirty: false, activePanel: 'today', COMPLETION_KEY: 'completion',
    crypto: { randomUUID: () => 'new-request' },
    TASK_DRAFT_KEY: 'task-drafts', storageScope: () => '', readStorage: key => storage.has(key) ? plain(storage.get(key)) : null,
    renderControls() {}, showPanel: panel => { context.activePanel = panel; }, writeStorage(key, value) { if (value === null) storage.delete(key); else storage.set(key, plain(value)); }, celebrate() {}, feedback: message => messages.push(message),
    mutate: async (path, body, message) => { calls.push({ path, body: plain(body) }); messages.push(message); return true; },
    api: async (path, body) => { calls.push({ path, body: plain(body) }); return context.state; },
    adoptState: next => { context.state = next; },
    loadState: async () => true, uncertainOutcome: () => true,
    activeSession: () => context.state.sessions.find(session => session.id === context.state.activeSessionId),
    taskFor: id => context.state.tasks.find(item => item.id === id),
  });
  selectors.set('[data-new-repeat]', ['date','daily','weekdays','weekly','monthly','other','yearly','custom'].map(preset => {
    const control = node('quick-' + preset); control.dataset.newRepeat = preset; return control;
  }));
  vm.runInContext([
    section('  function taskInScope(', '  function celebrate('),
    section('  function completionIntent(', '  function renderRecords('),
    section('  function fillProjectSelect(', '  function renderSettings('),
    section('  function renderSettings(', '  async function observeLegacyReview('),
    section('  async function stopTimer(', '  function urlBase64ToBytes('),
    section('  function onTaskAction(', '  $("today-task-list").addEventListener('),
    section('  for (const id of ["edit-schedule",', '  $("new-task").addEventListener('),
    section('  document.querySelectorAll("[data-new-repeat]").forEach(button => button.addEventListener', '  $("edit-project").addEventListener('),
    section('  $("project-quota").addEventListener(' , '  $("history-search").addEventListener('),
    section('  $("reschedule-form").addEventListener(', '  $("close-task-editor").addEventListener('),
    section('  $("task-edit-form").addEventListener(', '  $("settings-form").addEventListener('),
  ].join('\n'), context);
  return { context, node, calls, messages, selectors, set: code => vm.runInContext(code, context) };
}

const local = (id, extra = {}) => ({ id, title: `Local ${id}`, source: 'manual', scheduleMode: 'date', plannedDate: day, notes: '', quotaSeconds: 0, estimateMinutes: null, priority: 4, projectId: null, parentId: null, categoryId: null, createdAt: timestamp - 86400000, ...extra });
const submit = async h => h.node('task-edit-form').handlers.submit({ preventDefault() {} });

test('legacy daily override appears only on its chosen date and remains in overdue library afterwards', () => {
  const item = local('daily', { scheduleMode: 'daily', plannedDate: null, dailyOverrideDate: '2026-10-30' });
  const h = harness([item]);
  assert.equal(h.context.taskIsToday(item, '2026-10-30'), true);
  assert.equal(h.context.taskIsToday(item, day), false);
  h.context.taskDateFilter = 'overdue'; h.context.renderTasks();
  assert.match(h.node('task-list').innerHTML, /data-task-id="daily"/);
  assert.match(h.context.taskScheduleLabel(item), /2026-10-30 · 本次调整/);
});

test('task titles open details and local library dates open the original reschedule dialog', () => {
  const h = harness([local('local', { notes: 'A saved note' }), local('archived', { archived: true })]);
  const native = h.context.taskCard(h.context.state.tasks[0]);
  assert.match(native, /data-edit-task="local"/);
  assert.match(native, /data-start-task="local"/);
  h.context.onTaskAction({ target: { closest: selector => selector === '[data-edit-task]' ? { dataset: { editTask: 'local' } } : null } });
  assert.equal(h.node('task-editor').open, true);
  assert.equal(h.node('edit-notes').value, 'A saved note');
  assert.equal(h.node('edit-notes-summary').textContent, '已填写');
  assert.match(html, /id="task-comments-fold"/);
  const library = h.context.taskCard(h.context.state.tasks[0], { library: true });
  assert.match(library, /data-plan-task="local" data-plan-date="choose"/);
  h.context.onTaskAction({ target: { closest: selector => selector === '[data-plan-task]' ? { dataset: { planTask: 'local', planDate: 'choose' } } : null } });
  assert.equal(h.node('reschedule-editor').open, true);
  assert.equal(h.node('reschedule-date').value, day);
  assert.equal(h.calls.length, 0, 'opening details or the date picker performs no write');
  assert.match(html, /data-reschedule-preset="today"/); assert.match(html, /data-reschedule-preset="tomorrow"/);
  const archived = h.context.taskCard(h.context.state.tasks[1], { library: true });
  assert.match(archived, /data-edit-task="archived"/);
  assert.equal(archived.includes('data-plan-task'), false);
});

test('editing notes leaves the original schedule, time, and reminders alone', async () => {
  const recurrence = { frequency: 'month', interval: 1, basis: 'schedule', anchorDate: '2026-08-31', endDate: null };
  const h = harness([local('old', { scheduleMode: 'recurring', plannedDate: '2026-11-30', recurrence })]);
  h.context.openTaskEditor('old');
  assert.equal(h.node('edit-time-summary').textContent, '');
  assert.equal(h.node('edit-date').readOnly, true);
  h.node('edit-notes').value = 'A changed note';
  await submit(h);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].path, '/api/tasks/update');
  assert.equal(h.calls[0].body.notes, 'A changed note');
  assert.equal(Object.hasOwn(h.calls[0].body, 'dueTime'), false);
  assert.equal(Object.hasOwn(h.calls[0].body, 'reminderMinutes'), false);
  assert.equal(Object.hasOwn(h.calls[0].body, 'recurrence'), false);
  assert.equal(Object.hasOwn(h.calls[0].body, 'plannedDate'), false);
});

test('choosing and clearing an ordinary time does not create a reminder', () => {
  const h = harness([local('time')]); h.context.openTaskEditor('time');
  h.node('edit-due-time').value = '13:00'; h.context.updateTaskReminderNote();
  assert.deepEqual(plain(h.context.taskTimingPayload()), { dueTime: '13:00' });
  h.context.state.tasks[0].dueTime = '13:00';
  h.context.openTaskEditor('time'); h.node('edit-due-time').value = '';
  assert.deepEqual(plain(h.context.taskTimingPayload()), { dueTime: null });
});

test('an old at-time reminder remains visible and blocks an invalid time change', async () => {
  const h = harness([local('time', { dueTime: '12:30', reminderMinutes: 0 })]); h.context.openTaskEditor('time');
  assert.match(h.node('edit-reminder-note').textContent, /到点提醒/);
  h.node('edit-due-time').value = '';
  await submit(h);
  assert.equal(h.calls.length, 0);
  assert.match(h.node('edit-error').textContent, /原有提醒需要日期和时刻/);
  h.node('edit-due-time').value = '13:30';
  await submit(h);
  assert.equal(h.calls[0].body.dueTime, '13:30');
  assert.equal(Object.hasOwn(h.calls[0].body, 'reminderMinutes'), false);
});

test('a fixed reminder requires a time and can replace or remove existing reminders explicitly', async () => {
  const existing = local('existing', { reminderRules: [{ id: 'old', type: 'absolute', at: timestamp }] });
  const h = harness([existing]);
  h.context.openTaskEditor(existing.id);
  assert.equal(h.node('edit-reminder').value, 'existing');
  await submit(h);
  assert.equal(Object.hasOwn(h.calls[0].body, 'reminderRules'), false);
  assert.equal(Object.hasOwn(h.calls[0].body, 'reminderMinutes'), false);

  h.context.openTaskEditor(existing.id);
  h.node('edit-time-details').open = true;
  h.node('edit-reminder').value = '10';
  await submit(h);
  assert.equal(h.calls.length, 1);
  assert.match(h.node('edit-time-error').textContent, /填写任务日期和时刻/);
  h.node('edit-due-time').value = '13:00';
  await submit(h);
  assert.deepEqual([h.calls[1].body.dueTime, h.calls[1].body.reminderMinutes, h.calls[1].body.replaceReminders], ['13:00', 10, true]);

  h.context.openTaskEditor(existing.id);
  h.node('edit-reminder').value = '';
  await submit(h);
  assert.equal(h.calls[2].body.reminderMinutes, null);
  assert.equal(h.calls[2].body.replaceReminders, true);
});

test('year intervals, month-end and ordinal weekday rules round-trip from the editor', () => {
  const h = harness([local('annual', { scheduleMode: 'recurring', recurrence: { frequency: 'year', interval: 3, basis: 'schedule', anchorDate: day, endDate: null } })]);
  h.context.openTaskEditor('annual');
  assert.equal(h.node('edit-frequency').value, 'year');
  assert.equal(h.context.taskSchedulePayload(h.context.state.tasks[0]).recurrence.interval, 3);
  h.node('edit-frequency').value = 'month'; h.node('edit-month-pattern').value = 'last-day'; h.node('edit-basis').value = 'completion';
  let rule = h.context.taskSchedulePayload(h.context.state.tasks[0]).recurrence;
  assert.equal(rule.monthPattern, 'last-day'); assert.equal(rule.basis, 'completion');
  h.node('edit-month-pattern').value = 'nth-weekday'; h.node('edit-ordinal').value = '-1'; h.node('edit-month-weekday').value = '5';
  assert.throws(() => h.context.taskSchedulePayload(h.context.state.tasks[0]), /按原定日期/);
  h.node('edit-basis').value = 'schedule';
  rule = h.context.taskSchedulePayload(h.context.state.tasks[0]).recurrence;
  assert.equal(rule.ordinal, -1); assert.equal(rule.weekday, 5); assert.equal(rule.monthPattern, 'nth-weekday');
  h.node('edit-ordinal').value = '5'; assert.equal(h.context.taskSchedulePayload(h.context.state.tasks[0]).recurrence.ordinal, 5);
});

test('custom weekly multiple weekdays and completion basis remain distinct', () => {
  const h = harness([local('weekly')]); h.context.openTaskEditor('weekly');
  h.node('edit-schedule').value = 'custom'; h.node('edit-frequency').value = 'week'; h.node('edit-interval').value = '2';
  h.selectors.set('[data-weekday]:checked', [{ value: '2' }, { value: '6' }]);
  const rule = h.context.taskSchedulePayload(h.context.state.tasks[0]).recurrence;
  assert.deepEqual(plain(rule.weekdays), [2, 6]); assert.equal(rule.interval, 2);
  h.node('edit-basis').value = 'completion';
  assert.equal(Object.hasOwn(h.context.taskSchedulePayload(h.context.state.tasks[0]).recurrence, 'weekdays'), false);
});

test('date rescheduling makes exactly one request, retains anchor and never stops timer or completes', async () => {
  const recurrence = { frequency: 'week', interval: 1, basis: 'schedule', weekdays: [1], anchorDate: '2026-10-05' };
  const h = harness([local('move', { scheduleMode: 'recurring', recurrence })], { activeSessionId: 'active', sessions: [{ id: 'active', taskId: 'move', start: timestamp }] });
  assert.equal(await h.context.rescheduleTasks(['move'], '2026-11-01'), true);
  assert.deepEqual(h.calls, [{ path: '/api/tasks/reschedule', body: { taskIds: ['move'], plannedDate: '2026-11-01', expectedRevision: 7 } }]);
  assert.equal(h.context.state.activeSessionId, 'active');
  assert.equal(h.context.state.tasks[0].recurrence.anchorDate, '2026-10-05');
});

test('existing task dates use the real reschedule entry while new or changed rules keep an editable date', () => {
  const h = harness([local('overdue', { plannedDate: '2026-10-30' })]);
  h.context.openTaskEditor('overdue');
  assert.equal(h.node('edit-date').hidden, true);
  assert.equal(h.node('edit-date').disabled, true, 'the old read-only input cannot masquerade as the date editor');
  assert.equal(h.node('edit-reschedule').hidden, false);
  assert.match(h.node('edit-reschedule').textContent, /2026-10-30/);
  assert.equal(h.node('edit-date-label').getAttribute('for'), 'edit-reschedule');
  h.node('edit-reschedule').handlers.click();
  assert.equal(h.node('reschedule-editor').open, true);
  assert.equal(h.node('reschedule-date').value, '2026-10-30');
  assert.equal(h.calls.length, 0, 'opening the date editor never writes');
  h.node('close-reschedule').handlers.click();

  h.node('edit-schedule').value = 'daily';
  h.node('edit-schedule').handlers.change();
  assert.equal(h.node('edit-date').hidden, false);
  assert.equal(h.node('edit-date').disabled, false);
  assert.equal(h.node('edit-date').readOnly, false);
  assert.equal(h.node('edit-date').required, true);
  assert.equal(h.node('edit-reschedule').hidden, true);
  assert.equal(h.node('edit-date-label').getAttribute('for'), 'edit-date');

  h.context.openTaskEditor();
  assert.equal(h.node('edit-date').hidden, false);
  assert.equal(h.node('edit-date').disabled, false);
  assert.equal(h.node('edit-date').readOnly, false);
  assert.equal(h.node('edit-reschedule').hidden, true);
});

test('submitting a date adjustment refreshes the visible date and baseline without losing the task draft or timing', async () => {
  const recurrence = { frequency: 'day', interval: 1, basis: 'schedule', anchorDate: '2026-10-01', endDate: null };
  const reminders = [{ id: 'relative', type: 'relative', minuteOffset: 15 },
    { id: 'absolute', type: 'absolute', at: timestamp - 86400000, forDate: '2026-10-30' }];
  const item = local('overdue', { plannedDate: '2026-10-30', scheduleMode: 'recurring', recurrence,
    dueTime: '15:00', reminderMinutes: null, reminderRules: reminders, notes: 'Saved note' });
  const h = harness([item], { activeSessionId: 'active', sessions: [{ id: 'active', taskId: item.id, start: timestamp - 1000 }],
    checkins: [{ id: 'earlier', taskId: item.id, day: '2026-10-29', completedAt: timestamp - 2 * 86400000 }] });
  const records = plain({ sessions: h.context.state.sessions, checkins: h.context.state.checkins });
  h.context.openTaskEditor(item.id);
  h.node('edit-notes').value = 'An unsaved note I am still writing';
  h.context.mutate = async (path, body) => {
    h.calls.push({ path, body: plain(body) }); h.context.state.revision++;
    if (path === '/api/tasks/reschedule') Object.assign(item, { plannedDate: body.plannedDate,
      recurrenceOverride: { date: body.plannedDate, fromDate: '2026-10-30' } });
    return true;
  };
  h.node('edit-reschedule').handlers.click();
  h.node('reschedule-date').value = day;
  await h.node('reschedule-form').handlers.submit({ preventDefault() {} });
  assert.equal(h.node('reschedule-editor').open, false);
  assert.equal(h.node('task-editor').open, true, 'only the date editor closes');
  assert.equal(h.node('edit-date').value, day);
  assert.match(h.node('edit-reschedule').textContent, new RegExp(day));
  assert.equal(h.node('edit-notes').value, 'An unsaved note I am still writing');
  assert.deepEqual(plain(item.recurrence), recurrence);
  assert.equal(item.dueTime, '15:00');
  assert.deepEqual(plain(item.reminderRules), reminders);
  assert.equal(h.context.state.activeSessionId, 'active');
  assert.deepEqual(plain({ sessions: h.context.state.sessions, checkins: h.context.state.checkins }), records);

  await submit(h);
  assert.deepEqual(h.calls.map(call => call.path), ['/api/tasks/reschedule', '/api/tasks/update']);
  assert.deepEqual(h.calls[0].body, { taskIds: [item.id], plannedDate: day, expectedRevision: 7 });
  assert.equal(h.calls[1].body.notes, 'An unsaved note I am still writing');
  assert.equal(h.calls[1].body.expectedRevision, 8);
  assert.equal(Object.hasOwn(h.calls[1].body, 'plannedDate'), false);
  assert.equal(Object.hasOwn(h.calls[1].body, 'recurrence'), false);
  assert.equal(Object.hasOwn(h.calls[1].body, 'dueTime'), false);
  assert.equal(Object.hasOwn(h.calls[1].body, 'reminderRules'), false);
  assert.equal(h.node('task-editor').open, false, 'a successful own adjustment must not create a false stale-draft conflict');
});

test('date and task save failures show the actual rejection inside the open editor and preserve drafts', async () => {
  const item = local('ended', { plannedDate: '2026-10-30', notes: 'Saved note' });
  const h = harness([item]);
  let rejection = '顺延日期不能晚于循环结束日，请先调整循环规则。';
  const before = plain(h.context.state);
  h.context.openTaskEditor(item.id); h.node('edit-notes').value = 'My unsaved draft';
  h.context.mutate = async (path, body) => {
    h.calls.push({ path, body: plain(body) }); h.node('feedback').textContent = rejection; return false;
  };
  h.node('edit-reschedule').handlers.click(); h.node('reschedule-date').value = day;
  await h.node('reschedule-form').handlers.submit({ preventDefault() {} });
  assert.equal(h.node('reschedule-error').textContent, rejection);
  assert.equal(h.node('reschedule-editor').open, true);
  assert.equal(h.node('reschedule-date').value, day);
  assert.equal(h.node('edit-notes').value, 'My unsaved draft');
  assert.deepEqual(plain(h.context.state), before);
  h.node('close-reschedule').handlers.click();
  rejection = '记录已更新，请核对最新任务后重试。';
  await submit(h);
  assert.equal(h.node('edit-error').textContent, rejection);
  assert.equal(h.node('task-editor').open, true);
  assert.equal(h.node('edit-notes').value, 'My unsaved draft');
  assert.deepEqual(plain(h.context.state), before);
});

test('batch date changes reject archived/deleted/completed and over 100, accept exactly 100', async () => {
  const h = harness([...Array.from({ length: 101 }, (_, i) => local(`n${i}`)), local('archived', { archived: true }), local('deleted', { deletedAt: timestamp }), local('done', { completedAt: timestamp })]);
  assert.equal(await h.context.rescheduleTasks(['archived'], day), false);
  assert.equal(await h.context.rescheduleTasks(['deleted'], day), false);
  assert.equal(await h.context.rescheduleTasks(['done'], day), false);
  assert.equal(await h.context.rescheduleTasks(Array.from({ length: 101 }, (_, i) => `n${i}`), day), false);
  assert.equal(h.calls.length, 0);
  assert.equal(await h.context.rescheduleTasks(Array.from({ length: 100 }, (_, i) => `n${i}`), day), true);
  assert.equal(h.calls[0].body.taskIds.length, 100);
});

test('progress records escape text and retain restore actions without field history or source labels', () => {
  const h = harness([local('t')], { taskComments: [
    { id: 'local', taskId: 't', source: 'local', text: '<script>bad()</script>', createdAt: timestamp },
    { id: 'deleted', taskId: 't', source: 'local', text: 'Original', createdAt: timestamp, deletedAt: timestamp },
  ], taskChanges: [
    { id: 'v', taskId: 't', kind: 'notes', at: timestamp, before: { notes: '<img src=x onerror=bad()>' }, after: { notes: 'new\nline' } },
    { id: 'd', taskId: 't', kind: 'reschedule', at: timestamp, before: { plannedDate: day }, after: { dailyOverrideDate: '2026-11-01' } },
  ] });
  h.context.openTaskEditor('t');
  const list = h.node('task-comment-list').innerHTML;
  assert.equal(list.includes('<script>'), false); assert.match(list, /&lt;script&gt;/);
  assert.match(list, /data-comment-edit="local"/);
  assert.doesNotMatch(list, /data-comment-edit="deleted"|<img src=x/);
  assert.match(list, /data-comment-restore="deleted"/);
  assert.doesNotMatch(html, /id="task-changes-fold"|id="task-change-list"/);
});

test('progress writes only target records for the task being edited', async () => {
  const h = harness([local('reading'), local('another')], { taskComments: [
    { id: 'mine', taskId: 'reading', source: 'local', text: 'Before', createdAt: timestamp },
    { id: 'another-note', taskId: 'another', source: 'local', text: 'Unrelated', createdAt: timestamp }
  ] });
  h.context.openTaskEditor('reading');
  assert.equal(h.node('edit-notes').readOnly, false);
  assert.doesNotMatch(h.node('task-comment-list').innerHTML, /Unrelated/);
  h.node('task-comment-text').value = 'New local comment'; await h.context.saveTaskComment({ preventDefault() {} });
  h.set('editingCommentId = "mine"; editingCommentOriginalText = "Before"'); h.node('task-comment-text').value = 'Revised'; await h.context.saveTaskComment({ preventDefault() {} });
  await h.context.changeTaskComment('mine', 'delete'); await h.context.changeTaskComment('mine', 'restore');
  await h.context.changeTaskComment('another-note', 'delete');
  assert.deepEqual(h.calls.map(call => call.path), ['/api/tasks/comments/add', '/api/tasks/comments/update', '/api/tasks/comments/delete', '/api/tasks/comments/restore']);
  assert.deepEqual(h.calls[0].body, { taskId: 'reading', text: 'New local comment', expectedRevision: 7 });
});

test('background activity refresh preserves draft comment and note fields', () => {
  const h = harness([local('t')]); h.context.openTaskEditor('t');
  h.node('edit-notes').value = 'unsaved note'; h.node('task-comment-text').value = 'unsaved comment';
  h.context.state.taskComments = [{ id: 'new', taskId: 't', text: 'Synced', source: 'local', createdAt: timestamp }];
  h.context.renderTaskActivity();
  assert.equal(h.node('edit-notes').value, 'unsaved note'); assert.equal(h.node('task-comment-text').value, 'unsaved comment');
});

test('saving progress from a stopped segment returns to its origin and preserves an existing task draft', async () => {
  for (const closeEditor of [false, true]) {
    const h = harness([local('t')]); h.context.openTaskEditor('t');
    const page = h.node('task-comments-fold');
    let closedPages = 0, focused = 0;
    h.context.closeSecondaryPage = () => { closedPages++; delete page._effortReturn; };
    page.classList.contains = name => name === 'is-navigation-open';
    page._effortReturn = { taskId: 't', closeEditor, returnFocus: { isConnected: true, disabled: false, closest: () => null, focus: () => { focused++; } } };
    h.node('edit-notes').value = 'Unsubmitted task draft';
    h.node('task-comment-text').value = 'Finished a useful first step';
    await h.context.saveTaskComment({ preventDefault() {} });
    assert.equal(closedPages, 1);
    assert.equal(h.node('task-editor').open, !closeEditor);
    assert.equal(h.node('edit-notes').value, 'Unsubmitted task draft');
    assert.equal(focused, Number(closeEditor));
    assert.equal(page._effortReturn, undefined);
    assert.deepEqual(h.calls.map(call => call.path), ['/api/tasks/comments/add']);
  }
});

test('manual progress, failed saves and a changed destination never close the task editor', async () => {
  for (const mode of ['manual', 'failed', 'uncertain', 'left-while-saving']) {
    const h = harness([local('t')]); h.context.openTaskEditor('t');
    const page = h.node('task-comments-fold'); let closedPages = 0;
    h.context.closeSecondaryPage = () => { closedPages++; };
    page.classList.contains = () => true;
    if (mode !== 'manual') page._effortReturn = { taskId: 't', closeEditor: true };
    h.node('task-comment-text').value = 'Keep this progress';
    h.context.mutate = async () => {
      if (mode === 'uncertain') h.context.pendingMutation = { body: { requestId: 'same-comment' } };
      if (mode === 'left-while-saving') delete page._effortReturn;
      return mode === 'manual' || mode === 'left-while-saving';
    };
    await h.context.saveTaskComment({ preventDefault() {} });
    assert.equal(h.node('task-editor').open, true, mode);
    assert.equal(closedPages, 0, mode);
    if (mode === 'failed' || mode === 'uncertain') assert.equal(h.node('task-comment-text').value, 'Keep this progress');
  }
  assert.ok(html.indexOf('id="task-comment-form"') < html.indexOf('id="task-comment-list"'), 'writing progress precedes the full history');
});

test('uncertain comment writes preserve the draft and expose same-request recovery', async () => {
  const h = harness([local('t')]); h.context.openTaskEditor('t');
  h.node('task-comment-text').value = 'Do not lose this';
  h.context.mutate = async () => { h.context.pendingMutation = { body: { requestId: 'stable' } }; return false; };
  await h.context.saveTaskComment({ preventDefault() {} });
  assert.equal(h.node('task-comment-text').value, 'Do not lose this');
  assert.match(h.node('task-comment-error').textContent, /同一次操作/);
  assert.equal(h.context.pendingMutation.body.requestId, 'stable');
});

test('markup keeps valid independent forms and no automatic notification permission request', () => {
  const start = html.indexOf('id="task-editor"'), end = html.indexOf('id="reschedule-editor"');
  const editor = html.slice(start, end);
  assert.ok(editor.indexOf('</form>') < editor.indexOf('id="task-comment-form"'));
  assert.doesNotMatch(html, /id="task-change-list"/); assert.match(html, /data-page-title="进展记录"/);
  for (const removed of ['edit-estimate', 'edit-priority', 'edit-labels', 'edit-section', 'edit-parent', 'add-subtask', 'edit-deadline', 'add-task-reminder', 'project-section-settings']) {
    assert.equal(html.includes(`id="${removed}"`), false);
  }
  assert.match(html, /id="edit-reschedule"/); assert.doesNotMatch(html, /id="batch-task-bar"/);
  assert.equal(section('  function taskTimingPayload(', '  function recurrenceFromFields(').includes('requestPermission'), false);
});

test('adding a task from Today preselects today and keeps the user on the same list', async () => {
  const h = harness([]);
  h.context.activePanel = 'today';
  h.context.openTaskEditor(null, { today: true });
  assert.equal(h.node('edit-date').value, day);
  h.node('edit-title').value = 'One small thing';
  await submit(h);
  assert.equal(h.calls[0].path, '/api/tasks');
  assert.equal(h.calls[0].body.plannedDate, day);
  assert.equal(h.context.activePanel, 'today');
  assert.equal(h.node('task-editor').open, false);
});

test('new tasks saved from Today identify their destination, including tomorrow across months', async () => {
  for (const [date, notice] of [[day, '已加入今日待办。'], ['2026-11-01', '已安排到明天，可在任务库查看。'],
    ['2026-11-05', '已安排到 2026-11-05，可在任务库查看。']]) {
    const h = harness();
    h.context.openTaskEditor(null, { today: true });
    h.node('edit-title').value = 'Write a short note';
    h.node('edit-date').value = date;
    await submit(h);
    assert.equal(h.calls[0].body.plannedDate, date);
    assert.equal(h.messages.at(-1), notice);
    assert.equal(h.context.activePanel, 'today');
  }
});

test('a running shared budget counts down to the second and never announces completion early', () => {
  const task = local('write', { categoryId: 'writing' });
  const entry = { id: 'entry', taskId: task.id, categoryId: 'writing', end: null };
  const h = harness([task], { activeSessionId: entry.id, sessions: [entry],
    categories: [{ id: 'writing', name: '写作', quotaSeconds: 900 }] });
  h.set(section('  function durationText(', '  function dailySeconds('));
  h.context.renderTodayEncouragement = () => {};
  for (const [elapsed, caption] of [[0, '距达标还差 15 分钟'], [3100, '距达标还差 14 分钟 57 秒'],
    [60230, '距达标还差 14 分钟'], [899999, '距达标还差 1 秒'], [900000, '写作的预算已达标。']]) {
    entry.start = timestamp - elapsed;
    h.context.renderTimer();
    assert.equal(h.node('timer-caption').textContent, caption);
  }
});

test('explicit rule change uses one update while date-only dialog stays separate', async () => {
  const h = harness([local('repeat', { scheduleMode: 'recurring', recurrence: { frequency: 'year', interval: 1, basis: 'schedule', anchorDate: day, endDate: null } })]);
  h.context.openTaskEditor('repeat');
  assert.equal(h.node('edit-schedule').value, 'yearly', 'a one-year rule opens with its readable preset');
  h.node('edit-schedule').value = 'custom'; h.context.taskScheduleDirty = true;
  h.context.updateScheduleFields('edit'); h.node('edit-interval').value = '3';
  await submit(h);
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].path, '/api/tasks/update');
  assert.equal(h.calls[0].body.recurrence.interval, 3);
  assert.equal(h.calls[0].body.plannedDate, day);
});

test('uncertain rescheduling keeps the date draft for an undated task', async () => {
  const h = harness([local('undated', { plannedDate: null })]); h.context.openTaskEditor('undated');
  h.context.openReschedule(['undated']); h.node('reschedule-date').value = '2026-11-02';
  h.context.mutate = async () => { h.context.pendingMutation = { body: { requestId: 'same-reschedule' } }; return false; };
  await h.context.submitReschedule({ preventDefault() {} });
  assert.equal(h.node('reschedule-editor').open, true);
  assert.equal(h.node('reschedule-date').value, '2026-11-02');
  assert.match(h.node('reschedule-error').textContent, /同一次操作/);
  h.node('close-reschedule').handlers.click(); assert.equal(h.node('reschedule-editor').open, false);
});

test('task drafts reject refreshed field changes but permit unrelated revisions and own date adjustments', async () => {
  const h = harness([local('draft', { notes: 'Original', scheduleMode: 'recurring', recurrence: { frequency: 'month', interval: 1, basis: 'schedule', anchorDate: day, endDate: null } })]);
  h.context.openTaskEditor('draft'); h.node('edit-notes').value = 'My draft';
  h.context.state.tasks[0].notes = 'Another device'; h.context.state.revision++;
  await submit(h);
  assert.equal(h.calls.length, 0); assert.equal(h.node('edit-notes').value, 'My draft');
  assert.match(h.node('edit-error').textContent, /已在别处更新/);
  h.context.discardTaskEditorDraft();
  assert.equal(h.node('edit-notes').value, 'Another device', 'explicit discard reloads the latest task before reconciling');
  h.node('edit-notes').value = 'Reconciled draft';
  h.context.mutate = async (path, body) => {
    h.calls.push({ path, body: plain(body) }); h.context.state.revision++;
    if (path === '/api/tasks/reschedule') Object.assign(h.context.state.tasks[0], { plannedDate: body.plannedDate, recurrenceOverride: { date: body.plannedDate, fromDate: day } });
    return true;
  };
  h.node('task-comment-text').value = 'A separate progress comment';
  await h.context.saveTaskComment({ preventDefault() {} });
  await h.context.rescheduleTasks(['draft'], '2026-11-02');
  assert.equal(h.node('edit-notes').value, 'Reconciled draft');
  await submit(h);
  assert.deepEqual(h.calls.map(call => call.path), ['/api/tasks/comments/add', '/api/tasks/reschedule', '/api/tasks/update']);
  assert.equal(h.calls[2].body.notes, 'Reconciled draft');
  assert.equal(Object.hasOwn(h.calls[2].body, 'plannedDate'), false);
  assert.equal(Object.hasOwn(h.calls[2].body, 'recurrence'), false);
});

test('comment edit baseline rejects changed or deleted text while unrelated updates remain saveable', async () => {
  for (const change of ['text', 'deletedAt', 'unrelated']) {
    const h = harness([local('t')], { taskComments: [{ id: 'c', taskId: 't', source: 'local', text: 'Original comment', createdAt: timestamp }] });
    h.context.openTaskEditor('t');
    h.node('task-comment-list').handlers.click({ target: { closest: selector => selector === '[data-comment-edit]' ? { dataset: { commentEdit: 'c' } } : null } });
    h.node('task-comment-text').value = 'My edited draft';
    h.context.state.revision++;
    if (change === 'text') h.context.state.taskComments[0].text = 'Elsewhere';
    if (change === 'deletedAt') h.context.state.taskComments[0].deletedAt = timestamp;
    if (change === 'unrelated') h.context.state.taskComments[0].updatedAt = timestamp + 1000;
    await h.context.saveTaskComment({ preventDefault() {} });
    if (change === 'unrelated') {
      assert.equal(h.calls.length, 1); assert.equal(h.calls[0].path, '/api/tasks/comments/update');
      assert.equal(h.calls[0].body.text, 'My edited draft');
    } else {
      assert.equal(h.calls.length, 0); assert.equal(h.node('task-comment-text').value, 'My edited draft');
      assert.match(h.node('task-comment-error').textContent, /修改或删除/);
    }
  }
});

test('the simplified save preserves metadata and prevents losing an existing section', async () => {
  const item = local('metadata', { projectId: 'p1', sectionId: 's1', sectionName: '阅读', labels: ['读书'], deadlineDate: '2026-11-15', estimateMinutes: 45, priority: 2, quotaSeconds: 31 });
  const h = harness([item], { projects: [{ id: 'p1', name: '学习', sections: [{ id: 's1', name: '阅读', order: 0 }] }] });
  h.context.openTaskEditor(item.id);
  assert.equal(h.node('edit-project').disabled, true);
  assert.match(h.node('edit-project-note').textContent, /阅读/);
  assert.doesNotMatch(h.node('edit-reminder-note').textContent, /2026-11-15/);
  h.node('edit-project').value = '';
  await submit(h);
  assert.equal(h.calls.length, 0);
  h.node('edit-project').value = 'p1';
  h.node('edit-notes').value = 'Updated';
  await submit(h);
  const body = h.calls[0].body;
  assert.equal(Object.hasOwn(body, 'quotaSeconds'), false);
  assert.equal(Object.hasOwn(body, 'categoryId'), false);
  for (const key of ['labels', 'deadlineDate', 'sectionId', 'priority', 'estimateMinutes', 'parentId', 'projectId']) {
    assert.equal(Object.hasOwn(body, key), false);
  }
});

test('project renaming leaves existing sections out of the update', async () => {
  const project = { id: 'p1', name: '学习', sections: [{ id: 's1', name: '阅读', order: 0 }] };
  const h = harness([], { projects: [project] });
  h.context.openProjectEditor('p1');
  h.node('project-name').value = '长期学习';
  await h.node('project-form').handlers.submit({ preventDefault() {} });
  assert.deepEqual(h.calls[0], { path: '/api/projects/update', body: { name: '长期学习', projectId: 'p1', quotaMinutes: 0, expectedRevision: 7 } });
});

test('comment attachments use only the authenticated local download route', () => {
  const h=harness([local('t')],{taskComments:[{id:'comment-file',taskId:'t',source:'local',text:'A file',createdAt:timestamp,attachment:{id:'file-safe',name:'笔记.pdf'}}]});
  h.context.openTaskEditor('t');
  assert.match(h.node('task-comment-list').innerHTML,/href="\/api\/attachments\/file-safe" download>笔记.pdf/);
  assert.equal(h.node('task-comment-list').innerHTML.includes('https://'),false);
});

test('existing multi-reminders are readable and saved without resending their rules', async () => {
  const reminderRules = [{ id: 'before', type: 'relative', minuteOffset: 15 }, { id: 'fixed', type: 'absolute', at: timestamp + 60000, forDate: day }];
  const h = harness([local('many', { dueTime: '12:00', reminderRules })]);
  h.context.openTaskEditor('many');
  assert.match(h.node('edit-time-summary').textContent, /2 条提醒/);
  assert.match(h.node('edit-reminder-note').textContent, /提前 15 分钟/);
  h.node('edit-notes').value = 'Just a note';
  await submit(h);
  for (const key of ['dueTime', 'reminderRules', 'reminderMinutes', 'replaceReminders']) {
    assert.equal(Object.hasOwn(h.calls[0].body, key), false);
  }
});


test('project budget is optional on creation and updates alongside name without editing task quotas', async () => {
  const h = harness([], { projects: [{ id: 'p1', name: 'Research', quotaMinutes: 30 }] });
  h.context.openProjectEditor('p1');
  assert.equal(h.node('project-quota').value, '30');
  h.node('project-quota').value = '45';
  await h.node('project-form').handlers.submit({ preventDefault() {} });
  assert.deepEqual(h.calls[0], { path: '/api/projects/update', body: { name: 'Research', quotaMinutes: 45, expectedRevision: 7, projectId: 'p1' } });
  h.context.openProjectEditor(); h.node('project-name').value = 'Writing';
  await h.node('project-form').handlers.submit({ preventDefault() {} });
  assert.deepEqual(h.calls[1], { path: '/api/projects', body: { name: 'Writing', quotaMinutes: 0, expectedRevision: 7 } });
  assert.doesNotMatch(html, /id="edit-quota"|id="edit-category"|id="category-editor"/);
});

test('project budget validation and revision guard preserve the draft without a write', async () => {
  const h = harness([], { projects: [{ id: 'p1', name: 'Research', quotaMinutes: 30 }] });
  for (const value of ['-1', '0.1', '1441', 'abc']) {
    h.context.openProjectEditor(); h.node('project-name').value = 'Draft'; h.node('project-quota').value = value;
    await h.node('project-form').handlers.submit({ preventDefault() {} });
    assert.equal(h.calls.length, 0); assert.equal(h.node('project-quota').value, value);
  }
  h.context.openProjectEditor('p1'); h.node('project-quota').value = '60';
  h.context.state.projects[0].quotaMinutes = 90;
  await h.node('project-form').handlers.submit({ preventDefault() {} });
  assert.equal(h.calls.length, 0); assert.equal(h.node('project-quota').value, '60');
  assert.match(h.node('project-error').textContent, /别处更新/);
});

test('library has only tasks and projects while history is secondary and recurrence stays in task editing', () => {
  assert.deepEqual([...html.matchAll(/data-library-view="([^"]+)"/g)].map(match => match[1]), ['tasks', 'projects']);
  assert.match(html, /<details id="library-history"[^>]*data-page-title="完成记录"/);
  assert.doesNotMatch(html, /data-task-filter="daily"/);
  assert.match(html, /id="edit-schedule"/); assert.match(html, /id="edit-rule-details"/);
  assert.match(html, /id="edit-notes"[^>]*>/);
  assert.doesNotMatch(html, /id="edit-notes"[^>]*readonly/);
});


test('common repeat choices expose only relevant fields without a secondary page', () => {
  const h = harness(); h.context.openTaskEditor();
  assert.equal(h.node('edit-project').hidden, false);
  h.node('quick-weekdays').handlers.click();
  assert.equal(h.node('edit-schedule').value, 'weekdays');
  assert.equal(h.node('edit-weekdays').hidden, true);
  assert.deepEqual(plain(h.context.taskSchedulePayload().recurrence.weekdays), [1,2,3,4,5]);
  h.node('quick-weekly').handlers.click();
  assert.equal(h.node('edit-weekdays').hidden, false);
  assert.equal(h.node('edit-rule-details').open, false);
  assert.equal(h.node('edit-repeat-select-field').hidden, true);
  h.selectors.set('[data-weekday]:checked', [{value:'1'},{value:'3'}]);
  assert.deepEqual(plain(h.context.taskSchedulePayload().recurrence.weekdays),[1,3]);
  h.node('quick-monthly').handlers.click();
  assert.equal(h.node('edit-month-fields').hidden, false);
  h.node('edit-month-pattern').value = 'last-day';
  assert.equal(h.context.taskSchedulePayload().recurrence.monthPattern,'last-day');
  assert.equal(h.calls.length,0,'choosing a rule is a draft, not a write');
});

test('opening more repeat choices does not change the draft rule or erase advanced settings', () => {
  const h = harness([local('kept', {recurrence:{frequency:'year',interval:2,basis:'completion',anchorDate:day,endDate:'2030-01-01'},scheduleMode:'recurring'})]);
  h.context.openTaskEditor('kept');
  const before = plain(h.context.taskSchedulePayload(h.context.state.tasks[0]));
  h.node('quick-other').handlers.click();
  assert.equal(h.context.taskScheduleDirty,false);
  assert.deepEqual(plain(h.context.taskSchedulePayload(h.context.state.tasks[0])), before);
  h.node('quick-yearly').handlers.click();
  assert.equal(h.node('edit-basis').value,'completion');
  assert.equal(h.node('edit-end-date').value,'2030-01-01');
  assert.equal(h.context.taskSchedulePayload().recurrence.interval,1);
  h.node('quick-custom').handlers.click();
  assert.equal(h.node('edit-interval-fields').hidden,false);
  assert.equal(h.context.taskSchedulePayload().recurrence.interval,2);
});


test('existing task details expand progress below notes and expose trash without a submenu', async () => {
  const h = harness([local('active'), local('archived', { archived: true })]);
  h.context.openTaskEditor('active');
  assert.equal(h.node('task-comments-fold').open, true);
  assert.equal(h.node('task-discussion').hidden, false);
  assert.equal(h.node('archive-task').hidden, true);
  assert.equal(h.node('task-editor-actions').hidden, false);
  assert.ok(html.indexOf('id="edit-notes-fold"') < html.indexOf('id="task-discussion"'));
  assert.ok(html.indexOf('id="task-discussion"') < html.indexOf('id="edit-time-details"'));
  assert.match(html, /id="task-comments-fold"[^>]*data-form-inline[^>]*open/);
  assert.doesNotMatch(html, /id="task-actions-dialog"|id="edit-actions-fold"/);
  assert.match(html, /id="edit-due-time"[^>]*form="task-edit-form"/);
  await h.node('delete-task').handlers.click();
  assert.equal(h.calls.at(-1).path, '/api/tasks/delete');
  assert.equal(h.node('task-editor').open, false);
  h.context.openTaskEditor('archived');
  assert.equal(h.node('archive-task').hidden, false);
  await h.node('archive-task').handlers.click();
  assert.deepEqual(h.calls.at(-1).body, { taskId: 'archived', archived: false, expectedRevision: 7 });
  h.context.openTaskEditor(null);
  assert.equal(h.node('task-discussion').hidden, true);
  assert.equal(h.node('task-editor-actions').hidden, true);
});
