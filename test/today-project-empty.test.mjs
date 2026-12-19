import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { browserHelpers } from './browser-helpers.mjs';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const renderCode = source.slice(source.indexOf('  function renderToday()'), source.indexOf('  const planSlots ='));
const day = '2026-11-13';

function render(projectId, checkins) {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { textContent: '', hidden: false, innerHTML: '' });
    return nodes.get(id);
  };
  const tasks = [{ id: 'read', title: '读书', projectId: 'reading' }, { id: 'walk', title: '散步', projectId: 'exercise' }];
  const context = vm.createContext({
    ...browserHelpers,
    state: { tasks, checkins: checkins.map(taskId => ({ taskId, day })), projects: [{ id: 'reading', name: '阅读' }, { id: 'exercise', name: '运动' }, { id: 'empty', name: '学习' }] },
    todayProjectId: projectId,
    $: node, localDate: () => day, taskFor: id => tasks.find(task => task.id === id),
    taskInScope: () => true, taskIsToday: () => true,
    renderCompletionRecovery() {}, renderCategoryProgress() {}, renderTaskList() {}, renderTodayPlan() {},
    renderProjectGroups: () => '', taskCard: () => '', escape: String,
  });
  vm.runInContext(renderCode, context);
  context.renderToday();
  return node;
}

test('finishing the selected project does not claim the entire day is complete', () => {
  const node = render('reading', ['read']);
  assert.equal(node('today-empty').hidden, false);
  assert.equal(node('today-empty-title').textContent, '这个项目的今日待办已完成');
  assert.equal(node('today-empty-copy').textContent, '今天为「阅读」安排的事，都做到了。');
  assert.equal(node('today-checkin-total').textContent, '/ 2 件');
  assert.equal(node('today-all-projects').hidden, false);
});

test('global completion retains the whole-day celebration', () => {
  const node = render(null, ['read', 'walk']);
  assert.equal(node('today-empty-title').textContent, '今天的待办已完成');
  assert.equal(node('today-empty-copy').textContent, '今天答应自己的事，都一件件做到了。');
});

test('an empty project describes its own scope even while other projects have tasks', () => {
  const node = render('empty', []);
  assert.equal(node('today-empty-title').textContent, '这个项目今天还没有待办');
  assert.equal(node('today-task-number').textContent, '0 件');
});
