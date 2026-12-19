import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeNativeState, nativeTaskIsToday, applyNativeAction, nextOccurrence } from '../src/native-tasks.js';

const at = day => Date.parse(`${day}T12:00:00+08:00`);
const now = at('2026-10-30');
const DAY = 86_400_000;
const fixture = () => normalizeNativeState({ tasks: [], projects: [], sessions: [], checkins: [], categories: [], activeSessionId: null }, now);
const action = (state, kind, data, id = 'record', time = now) => applyNativeAction(state, kind, data, time, id);
const create = (state, id, extra = {}) => { action(state, 'tasks', { title: id, ...extra }, id); return state.tasks.find(task => task.id === id); };
const recurrence = (frequency, anchorDate, extra = {}) => ({ frequency, anchorDate, interval: 1, basis: 'schedule', endDate: null, ...extra });
const repeatTask = (frequency, anchorDate, extra = {}) => ({ plannedDate: anchorDate, recurrence: recurrence(frequency, anchorDate, extra) });
const rejects = (state, kind, data, pattern) => {
  const before = structuredClone(state);
  assert.throws(() => action(state, kind, data), pattern);
  assert.deepEqual(state, before, 'a rejected action must leave task, history and timer state intact');
};

test('new standalone tasks use an inbox, priority, notes, optional date and preserved metadata', () => {
  const state = fixture();
  const task = create(state, 'inbox', { title: '  买牛奶  ', notes: '脱脂\n一瓶', priority: 2, plannedDate: null });
  assert.equal(task.title, '买牛奶'); assert.equal(task.notes, '脱脂\n一瓶'); assert.equal(task.priority, 2);
  assert.equal(task.projectName, '收集箱'); assert.equal(task.parentId, null); assert.equal(task.completedAt, null);
  assert.equal(nativeTaskIsToday(task, '2026-10-30'), false);
  action(state, 'tasks/update', { taskId: task.id, plannedDate: '2026-10-30', notes: '' });
  assert.equal(nativeTaskIsToday(task, '2026-10-30'), true);
  for (const day of ['2026-10-29', '2026-10-31', '2026-02-30']) assert.equal(nativeTaskIsToday(task, day), false);
  assert.equal(task.priority, 2);
});

test('normalizing daily tasks preserves recorded timings, check-ins and quota history', () => {
  const state = { tasks: [{ id: 'old', source: 'manual', title: '原任务', scheduleMode: 'daily',
    createdAt: now - DAY, quotaSeconds: 60, quotaHistory: [{ day: '2026-10-29', quotaSeconds: 60 }] }],
    sessions: [{ id: 'old-time', taskId: 'old', start: now - 1000, end: now }],
    checkins: [{ id: 'old-completion', taskId: 'old', day: '2026-10-29', completedAt: now - DAY, source: 'manual' }] };
  const history = structuredClone({ sessions: state.sessions, checkins: state.checkins, quotaHistory: state.tasks[0].quotaHistory });
  normalizeNativeState(state, now);
  assert.equal(nativeTaskIsToday(state.tasks[0], '2026-10-30'), true);
  assert.deepEqual({ sessions: state.sessions, checkins: state.checkins, quotaHistory: state.tasks[0].quotaHistory }, history);
  const once = structuredClone(state); normalizeNativeState(state, now + DAY);
  assert.deepEqual(state, once);
});

test('all standalone task input validation happens before any mutation', () => {
  const state = fixture(); create(state, 'a');
  for (const change of [{ title: '' }, { title: 'a'.repeat(501) }, { notes: 'a'.repeat(5001) }, { notes: null },
    { priority: 0 }, { priority: 5 }, { priority: null }, { priority: 1.5 }, { quotaSeconds: 14 },
    { quotaSeconds: null }, { estimateMinutes: 0 }, { estimateMinutes: 481 }, { estimateMinutes: 1.5 },
    { plannedDate: '2026-02-30' }, { scheduleMode: null }, { archived: 'true' }, { archived: null },
    { projectId: 'missing' }, { parentId: 'missing' }, { categoryId: 'missing' }])
    rejects(state, 'tasks/update', { taskId: 'a', ...change }, /./);
});

test('recurrence supports fixed schedule, completion intervals, weekly day selection and strict rules', () => {
  const state = fixture(); create(state, 'a');
  for (const rule of [null, {}, recurrence('hour', '2026-10-30'), recurrence('day', '2026-10-30', { interval: 0 }),
    recurrence('day', '2026-10-30', { interval: 366 }), recurrence('day', '2026-10-30', { basis: 'random' }),
    recurrence('day', '2026-10-30', { weekdays: [5] }), recurrence('week', '2026-10-30', { weekdays: [] }),
    recurrence('week', '2026-10-30', { weekdays: [1, 1] }), recurrence('week', '2026-10-30', { weekdays: [8] }),
    recurrence('week', '2026-10-30', { weekdays: [1], basis: 'completion' }),
    recurrence('day', '2026-10-30', { endDate: '2026-10-29' }), recurrence('day', '2026-10-30', { surprise: true })])
    rejects(state, 'tasks/update', { taskId: 'a', scheduleMode: 'recurring', recurrence: rule }, /循环|星期/);
  action(state, 'tasks/update', { taskId: 'a', scheduleMode: 'recurring', recurrence: recurrence('week', '2026-10-30', { weekdays: [5, 1] }) });
  assert.deepEqual(state.tasks[0].recurrence.weekdays, [1, 5]);
});

test('fixed day schedules keep the next future occurrence after an off-schedule check-in', () => {
  const task = repeatTask('day', '2026-10-01', { interval: 3 });
  assert.equal(nextOccurrence(task, '2026-10-30'), '2026-10-31');
  task.plannedDate = '2026-11-03';
  assert.equal(nextOccurrence(task, '2026-10-30'), '2026-10-31');
});

test('a Saturday check-in belongs to the missed Friday and preserves Monday and the next Friday', () => {
  const state = fixture();
  const task = create(state, 'weekly', { plannedDate: '2026-12-07', scheduleMode: 'recurring',
    recurrence: recurrence('week', '2026-11-06', { weekdays: [1, 5] }) });
  action(state, 'tasks/reschedule', { taskIds: [task.id], plannedDate: '2026-12-05' }, 'move', at('2026-12-05'));
  action(state, 'checkin', { taskId: task.id }, 'saturday', at('2026-12-05'));
  assert.deepEqual([state.checkins.at(-1).day, state.checkins.at(-1).occurrenceDate, task.plannedDate],
    ['2026-12-05', '2026-12-04', '2026-12-07']);
  assert.equal(nativeTaskIsToday(task, '2026-12-07'), true);
  action(state, 'checkin', { taskId: task.id }, 'monday', at('2026-12-07'));
  assert.deepEqual([state.checkins.at(-1).occurrenceDate, task.plannedDate], ['2026-12-07', '2026-12-11']);
});

test('an extra check-in cannot consume a future slot or count the same planned slot twice', () => {
  const state = fixture();
  const task = create(state, 'weekly', { plannedDate: '2026-12-04', scheduleMode: 'recurring',
    recurrence: recurrence('week', '2026-12-04', { weekdays: [1, 5] }) });
  action(state, 'checkin', { taskId: task.id }, 'supplement', at('2026-12-03'));
  assert.deepEqual([state.checkins.at(-1).occurrenceDate, task.plannedDate], [null, '2026-12-04']);
  action(state, 'checkin', { taskId: task.id }, 'friday', at('2026-12-04'));
  action(state, 'checkin', { taskId: task.id }, 'saturday', at('2026-12-05'));
  assert.deepEqual(state.checkins.map(row => row.occurrenceDate), [null, '2026-12-04', null]);
  assert.equal(task.plannedDate, '2026-12-07');
});

test('an off-day monthly check-in attaches to the latest fifth weekday, skipping months without one', () => {
  const state = fixture();
  const task = create(state, 'fifth-monday', { plannedDate: '2026-08-31', scheduleMode: 'recurring',
    recurrence: recurrence('month', '2026-03-01', { monthPattern: 'nth-weekday', ordinal: 5, weekday: 1 }) });
  action(state, 'checkin', { taskId: task.id }, 'off-cycle', at('2026-07-01'));
  assert.equal(state.checkins.at(-1).occurrenceDate, '2026-06-29');
  assert.equal(task.plannedDate, '2026-08-31');
});

test('month-end recurrence retains its original day across February, leap years and year boundaries', () => {
  const task = repeatTask('month', '2026-01-31');
  assert.equal(nextOccurrence(task, '2026-01-31'), '2026-02-28');
  task.plannedDate = '2026-02-28';
  assert.equal(nextOccurrence(task, '2026-02-28'), '2026-03-31');
  assert.equal(nextOccurrence(task, '2026-12-31'), '2027-01-31');
  assert.equal(nextOccurrence(repeatTask('month', '2028-01-31'), '2028-01-31'), '2028-02-29');
  assert.equal(nextOccurrence(repeatTask('month', '2026-01-31', { interval: 3 }), '2026-01-31'), '2026-04-30');
  assert.equal(nextOccurrence(repeatTask('month', '0099-12-31'), '0099-12-31'), '0100-01-31');
});

test('weekly selected days retain an anchored week interval instead of drifting after late completion', () => {
  const task = repeatTask('week', '2026-10-26', { weekdays: [1, 5], interval: 2 });
  assert.equal(nextOccurrence(task, '2026-10-26'), '2026-10-30');
  task.plannedDate = '2026-10-30';
  assert.equal(nextOccurrence(task, '2026-10-30'), '2026-11-09');
  assert.equal(nextOccurrence(task, '2026-11-10'), '2026-11-13');
  assert.equal(nextOccurrence(repeatTask('week', '2026-12-28'), '2026-12-28'), '2027-01-04');
});

test('weekly first dates align to the first selected day in an eligible interval week', () => {
  const state = fixture();
  const task = create(state, 'weekly', { plannedDate: '2026-10-30', scheduleMode: 'recurring',
    recurrence: recurrence('week', '2026-10-30', { weekdays: [1], interval: 2 }) });
  assert.equal(task.plannedDate, '2026-11-09', 'a Monday before the minimum start date is not an occurrence');
  assert.equal(task.recurrence.anchorDate, '2026-10-30');
  assert.equal(nextOccurrence(task, '2026-11-09'), '2026-11-23');
  action(state, 'tasks/update', { taskId: task.id, plannedDate: '2026-11-02' });
  assert.equal(task.plannedDate, '2026-11-09', 'off-cycle weeks are skipped');
  action(state, 'tasks/update', { taskId: task.id, plannedDate: '2026-11-10' });
  assert.equal(task.plannedDate, '2026-11-23', 'changing the earliest date preserves the anchored interval');
  rejects(state, 'tasks/update', { taskId: task.id, plannedDate: '2026-10-30',
    recurrence: recurrence('week', '2026-10-30', { weekdays: [1], interval: 2, endDate: '2026-11-08' }) }, /没有符合星期/);
  const nextWeek = create(state, 'next-week', { plannedDate: '2026-10-30', scheduleMode: 'recurring',
    recurrence: recurrence('week', '2026-10-30', { weekdays: [1] }) });
  assert.equal(nextWeek.plannedDate, '2026-11-02');
});

test('completion-based rules use actual completion day and end dates can finish the series', () => {
  for (const [frequency, expected] of [['day', '2026-11-02'], ['week', '2026-11-20'], ['month', '2027-01-30']])
    assert.equal(nextOccurrence(repeatTask(frequency, '2026-01-01', { interval: 3, basis: 'completion' }), '2026-10-30'), expected);
  assert.equal(nextOccurrence(repeatTask('day', '2026-10-30', { endDate: '2026-10-30' }), '2026-10-30'), null);
});

test('project rename and archive change active metadata while leaving sessions and membership intact', () => {
  const state = fixture();
  action(state, 'projects', { name: '01 工作' }, 'work');
  const task = create(state, 'a', { projectId: 'work' });
  state.sessions.push({ id: 'old', taskId: task.id, categoryId: 'old-category', start: now - 5000, end: now });
  const sessions = structuredClone(state.sessions);
  action(state, 'projects/update', { projectId: 'work', name: '01 创作', order: 2, archived: true });
  assert.equal(task.projectName, '01 创作'); assert.equal(task.projectOrder, 2); assert.equal(task.projectArchived, true);
  assert.equal(task.archived, false); assert.equal(task.projectId, 'work'); assert.deepEqual(state.sessions, sessions);
  assert.equal(nativeTaskIsToday(task, '2026-10-30'), false);
  rejects(state, 'tasks', { title: '新成员', projectId: 'work' }, /有效项目/);
  action(state, 'tasks/update', { taskId: 'a', notes: '归档项目仍可整理备注' });
  action(state, 'projects/update', { projectId: 'work', archived: false });
  assert.equal(nativeTaskIsToday(task, '2026-10-30'), true);
});

test('subtask parenthood requires same project and rejects cycles or inconsistent project moves', () => {
  const state = fixture();
  action(state, 'projects', { name: 'A' }, 'pa'); action(state, 'projects', { name: 'B' }, 'pb');
  create(state, 'parent', { projectId: 'pa' }); create(state, 'child', { projectId: 'pa', parentId: 'parent' });
  create(state, 'grandchild', { projectId: 'pa', parentId: 'child' });
  rejects(state, 'tasks/update', { taskId: 'parent', parentId: 'grandchild' }, /循环/);
  rejects(state, 'tasks/update', { taskId: 'child', parentId: 'child' }, /父任务/);
  rejects(state, 'tasks/update', { taskId: 'parent', projectId: 'pb' }, /子任务/);
  rejects(state, 'tasks/update', { taskId: 'grandchild', projectId: 'pb' }, /同一项目/);
  rejects(state, 'tasks/delete', { taskId: 'parent' }, /子任务/);
  rejects(state, 'tasks/update', { taskId: 'parent', archived: true }, /子任务/);
  action(state, 'tasks/update', { taskId: 'grandchild', parentId: null, projectId: 'pb' });
  assert.equal(state.tasks.find(task => task.id === 'grandchild').projectId, 'pb');
});

test('parent completion does not complete children and soft delete remains reversible without deleting time', () => {
  const state = fixture(); create(state, 'parent'); create(state, 'child', { parentId: 'parent' });
  action(state, 'checkin', { taskId: 'parent' }, 'parent-complete');
  assert.equal(state.tasks[0].completedAt, now); assert.equal(state.tasks[1].completedAt, null);
  rejects(state, 'tasks/delete', { taskId: 'parent' }, /子任务/);
  action(state, 'checkin', { taskId: 'child' }, 'child-complete');
  state.sessions.push({ id: 'time', taskId: 'parent', start: now - 1000, end: now });
  action(state, 'tasks/delete', { taskId: 'parent' });
  assert.equal(state.tasks[0].deletedAt, now); assert.equal(state.sessions.length, 1); assert.equal(state.checkins.length, 2);
  assert.equal(nativeTaskIsToday(state.tasks[0], '2026-10-30'), false);
  action(state, 'tasks/restore', { taskId: 'parent' });
  assert.equal(state.tasks[0].deletedAt, null); assert.equal(state.tasks[0].completedAt, now);
});

test('completion allows undated or overdue local tasks, stops only its own timer and freezes title/history', () => {
  const state = fixture(); create(state, 'undated', { plannedDate: null }); create(state, 'overdue', { plannedDate: '2026-10-29' });
  state.sessions.push({ id: 'timer', taskId: 'undated', start: now - 5000, end: null }); state.activeSessionId = 'timer';
  action(state, 'checkin', { taskId: 'overdue' }, 'late-complete');
  assert.equal(state.activeSessionId, 'timer'); assert.equal(state.checkins[0].occurrenceDate, '2026-10-29');
  action(state, 'checkin', { taskId: 'undated' }, 'undated-complete');
  assert.equal(state.activeSessionId, null); assert.equal(state.sessions[0].end, now);
  const historical = structuredClone(state.checkins);
  action(state, 'tasks/update', { taskId: 'undated', title: '改名' });
  assert.deepEqual(state.checkins, historical); assert.equal(state.checkins[1].title, 'undated');
});

test('recurring completion advances one occurrence and a same-day duplicate cannot stop a later timer', () => {
  const state = fixture(); const task = create(state, 'daily', { scheduleMode: 'recurring', recurrence: recurrence('day', '2026-10-30') });
  action(state, 'checkin', { taskId: task.id }, 'first-completion');
  assert.equal(task.plannedDate, '2026-10-31'); assert.equal(task.completedAt, null);
  state.sessions.push({ id: 'new-timer', taskId: task.id, start: now, end: null }); state.activeSessionId = 'new-timer';
  action(state, 'checkin', { taskId: task.id }, 'duplicate-completion', now + 1000);
  assert.equal(state.checkins.length, 1); assert.equal(state.activeSessionId, 'new-timer'); assert.equal(task.plannedDate, '2026-10-31');
});

test('undo restores only the latest compatible occurrence, retains audit history and never restarts a timer', () => {
  const state = fixture(); const task = create(state, 'daily', { scheduleMode: 'recurring', recurrence: recurrence('day', '2026-10-30') });
  state.sessions.push({ id: 'timer', taskId: task.id, start: now - 5000, end: null }); state.activeSessionId = 'timer';
  action(state, 'checkin', { taskId: task.id }, 'completion');
  const stopped = structuredClone(state.sessions);
  rejects(state, 'tasks/reopen', { taskId: task.id, checkinId: 'different' }, /最近一次/);
  action(state, 'tasks/reopen', { taskId: task.id, checkinId: 'completion' }, 'undo', now + 1000);
  assert.equal(task.plannedDate, '2026-10-30'); assert.equal(task.completedAt, null); assert.equal(state.activeSessionId, null);
  assert.deepEqual(state.sessions, stopped); assert.equal(state.checkins[0].undoneAt, now + 1000);
  action(state, 'checkin', { taskId: task.id }, 'second-completion', now + 2000);
  assert.equal(state.checkins.length, 2); assert.equal(state.checkins.filter(item => !item.undoneAt).length, 1);
  action(state, 'tasks/update', { taskId: task.id, plannedDate: '2026-11-02' });
  rejects(state, 'tasks/reopen', { taskId: task.id, checkinId: 'second-completion' }, /安排已变化/);
});

test('the final occurrence can be undone and old legacy daily tasks keep midnight reset semantics', () => {
  const state = fixture(); const ending = create(state, 'ending', { scheduleMode: 'recurring', recurrence: recurrence('day', '2026-10-30', { endDate: '2026-10-30' }) });
  action(state, 'checkin', { taskId: ending.id }, 'last-completion');
  assert.equal(ending.completedAt, now); assert.equal(nativeTaskIsToday(ending, '2026-10-31'), false);
  action(state, 'tasks/reopen', { taskId: ending.id, checkinId: 'last-completion' });
  assert.equal(ending.completedAt, null);
  const legacy = create(state, 'legacy', { scheduleMode: 'daily' });
  action(state, 'checkin', { taskId: legacy.id }, 'legacy-today');
  action(state, 'checkin', { taskId: legacy.id }, 'legacy-tomorrow', at('2026-10-31'));
  assert.equal(legacy.completedAt, null); assert.equal(legacy.plannedDate, null);
  assert.equal(nativeTaskIsToday(legacy, '2026-10-31'), true);
  assert.equal(state.checkins.filter(item => item.taskId === legacy.id).length, 2);
});

test('unknown task types cannot be edited or checked in and unrelated actions remain untouched', () => {
  const state = fixture();
  state.tasks.push({ id: 'unsupported', source: 'unknown' });
  for (const kind of ['tasks/update', 'checkin', 'tasks/delete'])
    rejects(state, kind, { taskId: 'unsupported' }, /本地任务/);
  assert.equal(action(state, 'feedback', {}), false);
});

test('deleting then filling the library cannot bypass the task limit through restore', () => {
  const state = fixture();
  create(state, 'recover');
  action(state, 'tasks/delete', { taskId: 'recover' });
  const prototype = { ...state.tasks[0], deletedAt: null };
  state.tasks.push(...Array.from({ length: 4000 }, (_, index) => ({ ...prototype, id: `live-${index}` })));
  rejects(state, 'tasks/restore', { taskId: 'recover' }, /4000/);
  state.tasks.pop();
  action(state, 'tasks/restore', { taskId: 'recover' });
  assert.equal(state.tasks[0].deletedAt, null);
});

test('native edits use supplied category split and quota history helpers after validation', () => {
  const state = fixture(); state.categories.push({ id: 'learning', archived: false });
  const calls = [];
  const helpers = { checkedCategory: (_state, value) => calls.push(['validate', value]),
    moveTaskCategory: (_state, task, value) => { calls.push(['move', value]); task.categoryId = value; },
    setTaskQuotaHistory: (task, day) => calls.push(['quota', task.id, day]) };
  applyNativeAction(state, 'tasks', { title: 'a', categoryId: 'learning' }, now, 'a', helpers);
  applyNativeAction(state, 'tasks/update', { taskId: 'a', categoryId: null }, now, 'update', helpers);
  assert.deepEqual(calls, [['validate', 'learning'], ['quota', 'a', '2026-10-30'], ['move', null], ['quota', 'a', '2026-10-30']]);
});

test('labels and deadlines can be edited, cleared and validated without touching task history', () => {
  const state = fixture(); const task = create(state,'metadata',{labels:['学习','读书'],deadlineDate:'2026-11-03'});
  action(state,'tasks/update',{taskId:task.id,labels:['  学习  ','读书','学习'],deadlineDate:'2026-11-05'});
  assert.deepEqual(task.labels,['学习','读书']); assert.equal(task.deadlineDate,'2026-11-05');
  action(state,'tasks/update',{taskId:task.id,notes:'A separate note'});
  assert.deepEqual(task.labels,['学习','读书']); assert.equal(task.deadlineDate,'2026-11-05');
  for(const change of [{labels:null},{labels:['']},{labels:['a'.repeat(101)]},{labels:Array(31).fill('a')},{deadlineDate:'2026-02-30'}])
    rejects(state,'tasks/update',{taskId:task.id,...change},/标签|截止/);
  action(state,'tasks/update',{taskId:task.id,labels:[],deadlineDate:null});
  assert.deepEqual(task.labels,[]); assert.equal(task.deadlineDate,null);
});

test('project sections retain IDs, follow task edits and reject cross-project placement', () => {
  const state=fixture(); const sections=[{id:'imported-section:s1',name:'阅读',order:0,archived:false},{id:'s2',name:'练习',order:1}];
  action(state,'projects',{name:'学习',sections},'p1'); action(state,'projects',{name:'生活',sections:[{id:'s3',name:'采购',order:0}]},'p2');
  const task=create(state,'section-task',{projectId:'p1',sectionId:'imported-section:s1'});
  assert.equal(task.sectionName,'阅读');
  action(state,'projects/update',{projectId:'p1',sections:[{...sections[0],name:'每周阅读'},sections[1]]});
  assert.equal(task.sectionId,'imported-section:s1'); assert.equal(task.sectionName,'每周阅读');
  rejects(state,'tasks/update',{taskId:task.id,sectionId:'s3'},/分区/);
  rejects(state,'projects/update',{projectId:'p1',sections:[sections[1]]},/仍有任务/);
  action(state,'projects/update',{projectId:'p1',sections:[{...sections[0],archived:true},sections[1]]});
  action(state,'tasks/update',{taskId:task.id,notes:'Archive keeps prior membership'});
  assert.equal(task.sectionId,'imported-section:s1');
  action(state,'tasks/update',{taskId:task.id,projectId:'p2'});
  assert.equal(task.sectionId,null); assert.equal(task.sectionName,null);
});

test('ordinary edits preserve imported reminders and explicit replacement clears them', () => {
  const state=fixture(); const task=create(state,'reminders',{plannedDate:'2026-10-30',dueTime:'12:00'});
  task.reminderRules=[{id:'source-one',type:'relative',minuteOffset:5},{id:'source-two',type:'absolute',at:now+60000}];
  action(state,'tasks/update',{taskId:task.id,labels:['work'],reminderMinutes:null});
  assert.equal(task.reminderRules.length,2);
  action(state,'tasks/update',{taskId:task.id,reminderMinutes:null,replaceReminders:true});
  assert.deepEqual(task.reminderRules,[]);
  task.reminderRules=[{id:'source-one',type:'relative',minuteOffset:5}];
  action(state,'tasks/update',{taskId:task.id,reminderMinutes:10});
  assert.deepEqual(task.reminderRules,[]); assert.equal(task.reminderMinutes,10);
});

test('completion undo guards imported reminder changes and accepts older snapshots without reminderRules', () => {
  const state=fixture(); const task=create(state,'snapshot-reminder',{plannedDate:'2026-10-30',dueTime:'12:00'});
  task.reminderRules=[{id:'r1',type:'relative',minuteOffset:5}];
  action(state,'checkin',{taskId:task.id},'done-reminder');
  assert.deepEqual(state.checkins[0].before.reminderRules,[{id:'r1',type:'relative',minuteOffset:5}]);
  action(state,'tasks/update',{taskId:task.id,reminderMinutes:null,replaceReminders:true});
  rejects(state,'tasks/reopen',{taskId:task.id,checkinId:'done-reminder'},/安排已变化/);
  const oldState=fixture();const oldTask=create(oldState,'older',{plannedDate:'2026-10-30'});
  action(oldState,'checkin',{taskId:oldTask.id},'old-done');
  delete oldState.checkins[0].before.reminderRules;delete oldState.checkins[0].after.reminderRules;delete oldTask.reminderRules;
  action(oldState,'tasks/reopen',{taskId:oldTask.id,checkinId:'old-done'});
  assert.equal(oldTask.completedAt,null);assert.deepEqual(oldTask.reminderRules,[]);
});

test('native reminder list edits validate all rules before committing and preserve stable identities', () => {
  const state=fixture();const task=create(state,'many-reminders',{plannedDate:'2026-10-30',dueTime:'12:00'});
  const rules=[{id:'existing-relative',type:'relative',minuteOffset:5},{id:'existing-absolute',type:'absolute',at:now+60000,forDate:'2026-10-30'}];
  action(state,'tasks/update',{taskId:task.id,reminderRules:rules});assert.deepEqual(task.reminderRules,rules);
  action(state,'tasks/update',{taskId:task.id,reminderRules:[{...rules[0],minuteOffset:30},rules[1]]});assert.equal(task.reminderRules[0].id,'existing-relative');assert.equal(task.reminderRules[0].minuteOffset,30);
  for(const change of [null,Array.from({length:21},(_,i)=>({id:`r${i}`,type:'relative',minuteOffset:i})),[rules[0],rules[0]],[{id:'x',type:'relative',minuteOffset:-1}],[{id:'x',type:'relative',minuteOffset:10081}],[{id:'x',type:'location'}],[{id:'x',type:'absolute',at:NaN}],[{id:'x',type:'absolute',at:now,forDate:'2027-02-30'}],[{id:'x',type:'absolute',at:now,forDate:'2026-11-01'}],[{id:'x',type:'absolute',at:now,forDate:null}],[{...rules[0],unknown:'bad'}]])
    rejects(state,'tasks/update',{taskId:task.id,reminderRules:change},/提醒/);
  action(state,'tasks/update',{taskId:task.id,reminderRules:[rules[1]]});assert.deepEqual(task.reminderRules,[rules[1]]);
  action(state,'tasks/update',{taskId:task.id,reminderRules:[]});assert.deepEqual(task.reminderRules,[]);
});

test('new absolute reminders anchor to task occurrence and relative lists require an actual task time', () => {
  const state=fixture();const task=create(state,'undated-reminder',{plannedDate:null});
  action(state,'tasks/update',{taskId:task.id,reminderRules:[{id:'fixed',type:'absolute',at:now+3600000}]});assert.equal(task.reminderRules[0].forDate,null);
  rejects(state,'tasks/update',{taskId:task.id,reminderRules:[{id:'relative',type:'relative',minuteOffset:15}]},/日期|时刻/);
  action(state,'tasks/update',{taskId:task.id,plannedDate:'2026-10-30',dueTime:'12:00',reminderRules:[{id:'new-fixed',type:'absolute',at:now+3600000}]});
  assert.equal(task.reminderRules[0].forDate,'2026-10-30');
});
