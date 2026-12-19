import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { browserHelpers } from './browser-helpers.mjs';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function section(from, to) { return source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from))); }
const context = vm.createContext({
    ...browserHelpers,
  escape: value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
  durationText: value => `${value}s`, quotaDuration: value => `${value}s`, dateOf: () => 'date',
  renderReviewTimeline: () => '',
});
vm.runInContext(section('  function renderReviewQuotas(', '  function renderReviewTimeline(')
  + section('  function renderReviewProjects(', '  function renderAnalytics('), context);
const budget = (id, actual, goal, days, met) => ({ kind: 'category', id, title: 'Same name', actualSeconds: actual, goalSeconds: goal, days, metDays: met });
const group = (key, seconds, budgets = []) => ({ key, name: 'Same name', seconds, budgets, completedTasks: [], progressRecords: [] });

test('a migration week displays one project and one combined budget without mutating its frozen parts', () => {
  const stats = { kind: 'week', projectDetails: [
    group('category:budget', 1200, [budget('budget', 900, 1800, 3, 1)]),
    group('project:stable', 2400, [budget('budget', 2700, 1200, 2, 2)]),
  ] };
  const before = structuredClone(stats);
  const html = context.renderReviewProjects(stats);
  assert.equal((html.match(/class="review-project"/g) || []).length, 1);
  assert.equal((html.match(/class="review-quota-row/g) || []).length, 1);
  assert.match(html, /3600s \/ 3000s/);
  assert.match(html, /达标 3 \/ 5 天 · 120%/);
  assert.equal((html.match(/<h3>Same name<\/h3>/g) || []).length, 1);
  assert.deepEqual(stats, before, 'presentation may not rewrite historical identities or frozen numbers');
});

test('a migration-day historical segment without a budget joins the explicit preserved budget identity', () => {
  const stats = { kind: 'day', projectDetails: [
    group('category:budget', 300), group('project:stable', 300, [budget('budget', 600, 1800, 1, 0)]),
  ] };
  const html = context.renderReviewProjects(stats);
  assert.equal((html.match(/class="review-project"/g) || []).length, 1);
  assert.match(html, /600s \/ 1800s/);
  assert.match(html, /已投入 · 33%/);
});

test('same-name projects and ambiguous category lineage stay separate rather than merging by label', () => {
  for (const projectDetails of [
    [group('project:a', 60, [budget('a', 60, 600, 1, 0)]), group('project:b', 120, [budget('b', 120, 600, 1, 0)])],
    [group('category:c', 60), group('project:a', 60, [budget('c', 60, 600, 1, 0)]), group('project:b', 120, [budget('c', 120, 600, 1, 0)])],
  ]) {
    const html = context.renderReviewProjects({ kind: 'week', projectDetails });
    assert.equal((html.match(/class="review-project"/g) || []).length, projectDetails.length);
  }
});

test('legacy quota rendering includes uncapped actual-to-goal percentage and skips missing goals', () => {
  const html = context.renderReviewQuotas({ kind: 'week', categories: [{ id: 'c', name: 'Reading' }], quotaDays: [
    { categories: [{ id: 'c', seconds: 3000, quotaSeconds: 1800, met: true }] },
    { categories: [{ id: 'c', seconds: 600, quotaSeconds: 1800, met: false }, { id: 'zero', seconds: 100, quotaSeconds: 0 }] },
  ] });
  assert.match(html, /达标 1 \/ 2 天 · 100%/);
  assert.match(html, /3600s \/ 3600s/);
  assert.doesNotMatch(html, /Infinity|NaN|zero/);
});
