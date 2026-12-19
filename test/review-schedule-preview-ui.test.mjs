import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { browserHelpers } from './browser-helpers.mjs';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const from = source.indexOf('  function renderSettings()');
const to = source.indexOf('  async function observeLegacyReview(', from);
const handlerFrom = source.indexOf('  $("review-settings-form").addEventListener("input"');
const handlerTo = source.indexOf('\n', handlerFrom);

function harness(locked = false) {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', textContent: '', hidden: false, dataset: {}, handlers: {}, addEventListener(name, callback) { this.handlers[name] = callback; } });
    return nodes.get(id);
  };
  const state = { settings: { dailyReviewTime: '22:00', weeklyReviewTime: '22:00', weekStart: 1, quotaDeadline: '21:00', reminderTime: '20:00' }, reviewSchedule: { editableAt: locked ? 200 : 0, nextDailyAt: 300, nextWeeklyAt: 400 } };
  const context = vm.createContext({ ...browserHelpers, state, $: node, clearSettingsFeedback() {}, settingsDirty: false, now: () => 100, dateOf: () => '11/15', timeOf: () => '22:00' });
  vm.runInContext(source.slice(from, to) + '\n' + source.slice(handlerFrom, handlerTo), context);
  context.renderSettings();
  return { context, state, node, change() { node('review-settings-form').handlers.input(); } };
}

test('saved schedule explains the reporting range and generation weekday', () => {
  const h = harness();
  assert.equal(h.node('review-schedule-summary').textContent, '周一至周日 · 周日 22:00 生成周回顾');
  assert.equal(h.node('review-schedule-summary').hidden, false);
  assert.equal(h.node('review-schedule-next').hidden, false);
});

test('editing week start and time previews the draft without changing saved settings', () => {
  const h = harness();
  const before = JSON.stringify(h.state);
  h.node('week-start').value = '7';
  h.node('weekly-review-time').value = '21:30';
  h.change();
  assert.equal(h.node('review-schedule-summary').textContent, '保存后：周日至周六 · 周六 21:30 生成周回顾');
  assert.equal(h.node('review-schedule-next').hidden, true);
  h.context.renderSettings();
  assert.equal(h.node('weekly-review-time').value, '21:30');
  assert.equal(JSON.stringify(h.state), before);
  h.node('week-start').value = '1';
  h.node('weekly-review-time').value = '22:00';
  h.change();
  assert.equal(h.node('review-schedule-next').hidden, false);
  assert.doesNotMatch(h.node('review-schedule-summary').textContent, /保存后/);
});

test('incomplete drafts do not announce an invalid generation time', () => {
  const h = harness();
  h.node('weekly-review-time').value = '';
  h.change();
  assert.equal(h.node('review-schedule-summary').hidden, true);
  assert.equal(h.node('review-schedule-next').hidden, true);
});

test('weekly lock restores the saved values and saved preview', () => {
  const h = harness(true);
  h.node('week-start').value = '3';
  h.change();
  h.context.renderSettings();
  assert.equal(h.node('week-start').value, '1');
  assert.equal(h.node('review-settings-form').dataset.dirty, 'false');
  assert.equal(h.node('review-schedule-summary').textContent, '周一至周日 · 周日 22:00 生成周回顾');
});
