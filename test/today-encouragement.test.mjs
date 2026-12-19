import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { browserHelpers } from './browser-helpers.mjs';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('  function renderTodayEncouragement('), source.indexOf('  function renderTimer('));
const day = '2026-11-16';
function message(checkins, { total = 0, reached = 0, targets = 0, progress = 0 } = {}) {
  const note = { textContent: '', hidden: true };
  const state = { checkins, sessions: [] }, before = JSON.stringify(state);
  const context = vm.createContext({ ...browserHelpers, state, $: () => note,
    localDate: () => day, taskFor: id => id === 'removed' ? null : { id }, taskInScope: task => !!task });
  vm.runInContext(code, context);
  context.renderTodayEncouragement(total, reached, targets, progress);
  assert.equal(JSON.stringify(state), before, 'encouragement cannot create time or completion records');
  return note.textContent;
}

test('untimed completions are recognized once, without revoked or past completions', () => {
  const checks = [
    { taskId: 'a', day }, { taskId: 'a', day }, { taskId: 'b', day },
    { taskId: 'undone', day, undoneAt: 123 }, { taskId: 'old', day: '2026-11-15' }, { taskId: 'removed', day },
  ];
  assert.equal(message(checks), '今天已做成 2 件事。每一步推进，都算数。');
  assert.doesNotMatch(message(checks), /分钟|小时|预算.*达到/);
});

test('budget milestones and genuine recorded time keep their existing priority', () => {
  const checks = [{ taskId: 'a', day }];
  assert.match(message(checks, { total: 900, reached: 1, targets: 1, progress: 1 }), /预算都达到了/);
  assert.match(message(checks, { total: 90 }), /已经留出了一段时间/);
  assert.match(message([]), /从小处开始/);
});
