import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { browserHelpers } from './browser-helpers.mjs';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const section = (start, end) => {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `shipping code section exists: ${start}`);
  return source.slice(a, b);
};
const DAY = 86400000, OFFSET = 28800000;
const stamp = text => Date.parse(`${text}+08:00`);
const initialNow = stamp('2026-10-31T12:00:00.789');
const task = (id, fields = {}) => ({ id, source: 'manual', title: `Task ${id}`, categoryId: null, ...fields });
const record = (id, start, end, fields = {}) => ({ id, taskId: 't', categoryId: 'old', start: stamp(start), end: end === null ? null : stamp(end), ...fields });
const plain = value => JSON.parse(JSON.stringify(value));
function harness(extra = {}) {
  const nodes = new Map(), calls = [], messages = [];
  let current = initialNow;
  function node(id) {
    if (!nodes.has(id)) {
      let value = '';
      nodes.set(id, {
        set value(next) { value = String(next); }, get value() { return value; }, hidden: false, disabled: false,
        textContent: '', innerHTML: '', checked: false, required: false, handlers: {}, open: false, dataset: {},
        contains() { return false; }, querySelector(selector) { return node(`${id}:${selector}`); },
        addEventListener(name, fn) { this.handlers[name] = fn; }, showModal() { this.open = true; }, close() { this.open = false; },
      });
    }
    return nodes.get(id);
  }
  const context = vm.createContext({
    ...browserHelpers,
    state: { tasks: [task('t')], sessions: [], categories: [{ id: 'old', name: 'Archived category', archived: true }], sessionChanges: [], activeSessionId: null, revision: 5, ...extra },
    $: node, document: { activeElement: null }, DAY, ZONE_OFFSET: OFFSET, now: () => current, busy: false, pendingMutation: null, editingTaskId: null,
    localDate: (time = current) => new Date(time + OFFSET).toISOString().slice(0, 10),
    dayStart: time => Math.floor((time + OFFSET) / DAY) * DAY - OFFSET,
    dateOf: time => new Date(time + OFFSET).toISOString().slice(0, 10),
    timeOf: time => new Date(time + OFFSET).toISOString().slice(11, 16), durationText: seconds => `${seconds} seconds`,
    escape: value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]),
    taskFor: id => context.state.tasks.find(item => item.id === id),
    categoryFor: id => context.state.categories.find(item => item.id === id),
    renderControls() {}, feedback: message => messages.push(message),
    mutate: async (path, body) => { calls.push({ path, body: plain(body) }); return true; },
  });
  vm.runInContext(section('  let editingSessionId =', '  function fillProjectSelect(') + section('  function reviewHasTimeCorrections(', '  function renderReview(') + section('  $("add-time-record").addEventListener(', '  $("records-details").addEventListener('), context);
  return { context, node, calls, messages, advance: ms => { current += ms; } };
}
const setClock = (h, field, value) => {
  h.node(`session-${field}-date`).value = value.slice(0, 10);
  h.node(`session-${field}-hour`).value = value.slice(11, 13);
  h.node(`session-${field}-minute`).value = value.slice(14, 16);
};
const fill = (h, start, end) => { setClock(h, 'start', start); setClock(h, 'end', end); };
const save = h => h.context.saveSession({ preventDefault() {} });

test('a timer edit preserves the original repeated clock and rejects new ambiguous times', () => {
  const h = harness();
  h.context.accountTimezone = () => 'America/New_York';
  const repeated = '2026-11-01T01:30';
  const first = Date.parse('2026-11-01T05:30Z');
  const second = Date.parse('2026-11-01T06:30Z');
  assert.equal(h.context.parseLocalDateTime(repeated), null);
  assert.equal(h.context.parseLocalDateTime(repeated, first), first);
  assert.equal(h.context.parseLocalDateTime(repeated, second), second);
  h.context.setSessionClock('start', second);
  assert.equal(h.context.sessionClockValue('start'), repeated);
  assert.equal(h.context.readSessionClock('start', second), second);
  h.node('session-start-minute').value = '35';
  assert.equal(h.context.readSessionClock('start', second), null);
  assert.equal(h.context.parseLocalDateTime('2026-03-08T02:30'), null);
  assert.equal(h.context.parseLocalDateTime('2026-03-08T03:30'), Date.parse('2026-03-08T07:30Z'));
});

test('the review record entry retains the selected period and all-records remains available', () => {
  const h = harness({ sessions: [
    record('outside', '2026-10-30T09:00', '2026-10-30T10:00'),
    record('crossing', '2026-10-30T23:30', '2026-10-31T00:30'),
  ] });
  const period = { start: stamp('2026-10-31T00:00'), end: stamp('2026-11-01T00:00') };
  h.context.selectedReviewBundle = () => ({ analytics: period });
  h.context.openSecondaryPage = () => {};
  h.node('records-details:summary').handlers.click();
  assert.equal(h.node('records-details').dataset.from, String(period.start));
  assert.match(h.node('record-list').innerHTML, /1800 seconds/);
  assert.doesNotMatch(h.node('record-list').innerHTML, /data-edit-session="outside"/);
  assert.equal(h.node('records-show-all').hidden, false);
  h.context.showAllRecords();
  assert.match(h.node('record-list').innerHTML, /data-edit-session="outside"/);
  assert.equal(h.node('records-show-all').hidden, true);
  h.node('records-details:summary').handlers.click();
  assert.doesNotMatch(h.node('record-list').innerHTML, /data-edit-session="outside"/);
  assert.deepEqual(period, { start: stamp('2026-10-31T00:00'), end: stamp('2026-11-01T00:00') });
  h.context.selectedReviewBundle = () => null;
  h.context.reviewKind = 'week'; h.context.reviewDate = '2026-10-31';
  h.context.reviewPeriod = (kind, date) => {
    assert.equal(kind, 'week'); assert.equal(date, '2026-10-31');
    return { start: stamp('2026-10-26T00:00'), end: stamp('2026-11-02T00:00') };
  };
  h.node('records-details:summary').handlers.click();
  assert.match(h.node('records-scope').textContent, /2026-10-26 至 2026-11-01/);
  assert.match(h.node('record-list').innerHTML, /data-edit-session="outside"/);
  assert.equal(h.calls.length, 0);
});

test('Beijing local input round-trips milliseconds and validates real calendar dates', () => {
  const h = harness();
  for (const text of ['2026-10-31T10:01:02.123', '2026-10-31T10:01:00.001', '2026-10-30T23:59:59.999']) {
    assert.equal(h.context.parseLocalDateTime(text), stamp(text));
    assert.equal(h.context.localDateTime(stamp(text)), text);
  }
  assert.equal(h.context.parseLocalDateTime('2026-10-31T10:01'), stamp('2026-10-31T10:01:00.000'));
  assert.equal(h.context.parseLocalDateTime('2026-10-31T10:01:02.1'), stamp('2026-10-31T10:01:02.100'));
  for (const text of ['2026-02-30T10:00', '2026-10-31T24:00', '2026-10-31T10:61', 'bad', '2026-10-31T10:01:02.1234']) assert.equal(h.context.parseLocalDateTime(text), null);
});

test('manual entry requires explicit ended times and derives budget attribution from its task', async () => {
  const h = harness({ tasks: [task('t', { categoryId: 'old' })] }); h.context.openSessionEditor({ taskId: 't' });
  assert.equal(h.context.sessionClockValue('start'), ''); assert.equal(h.context.sessionClockValue('end'), '');
  assert.equal(h.node('session-category').value, 'old'); assert.match(h.node('session-category').innerHTML, /（已归档）/);
  assert.equal(h.node('session-category').disabled, true);
  assert.equal(h.node('session-task-field').hidden, false); assert.equal(h.node('session-attribution').hidden, true);
  await save(h); assert.equal(h.calls.length, 0); assert.match(h.node('session-error').textContent, /明确填写/);
  fill(h, '2026-10-30T23:30', '2026-10-31T00:15'); h.node('session-category').value = ''; h.node('session-reason').value = 'Forgot start';
  await save(h);
  assert.deepEqual(h.calls, [{ path: '/api/sessions/add', body: { taskId: 't', start: stamp('2026-10-30T23:30'), end: stamp('2026-10-31T00:15'), categoryId: 'old', note: 'Forgot start', expectedRevision: 5 } }]);
});

test('new entry accepts completed and archived tasks, but not deleted tasks', () => {
  const h = harness({ tasks: [task('archived', { archived: true }), task('done', { completedAt: initialNow }), task('deleted', { deletedAt: initialNow }), task('open')] });
  h.context.openSessionEditor(); const options = h.node('session-task').innerHTML;
  for (const id of ['archived', 'done', 'open']) assert.ok(options.includes(`value="${id}"`));
  assert.equal(options.includes('value="deleted"'), false);
});

test('editing an ended record preserves milliseconds and original deleted task/category, with adjacent interval allowed', async () => {
  const first = record('a', '2026-10-31T10:00:00.123', '2026-10-31T11:00:00.314', { taskId: 'outside' });
  const next = record('b', '2026-10-31T11:00:00.314', '2026-10-31T12:00:00.000');
  const h = harness({ tasks: [task('outside', { deletedAt: initialNow })], sessions: [first, next] });
  h.context.openSessionEditor({ sessionId: 'a' });
  assert.equal(h.node('session-task').value, 'outside'); assert.equal(h.node('session-task').disabled, true); assert.equal(h.node('session-category').disabled, true);
  assert.equal(h.node('session-task-field').hidden, true); assert.equal(h.node('session-attribution').hidden, false);
  assert.match(h.node('session-attribution').textContent, /Task outside · Archived category/);
  assert.equal(h.node('session-more').open, false);
  assert.equal(h.context.sessionClockValue('start'), '2026-10-31T10:00'); assert.equal(h.context.sessionClockValue('end'), '2026-10-31T11:00');
  h.node('session-task').value = 'fake'; h.node('session-category').value = 'fake';
  await save(h);
  assert.deepEqual(h.calls[0], { path: '/api/sessions/update', body: { sessionId: 'a', start: first.start, end: first.end, expectedRevision: 5 } });
  assert.equal(h.calls[0].body.end - h.calls[0].body.start, first.end - first.start);
});

test('time validation rejects overlap, future endpoints, inverted intervals and over-seven-day new entry', async () => {
  const h = harness({ sessions: [record('existing', '2026-10-31T10:00:00.000', '2026-10-31T11:00:00.000')] });
  h.context.openSessionEditor({ taskId: 't' });
  for (const [start, end, error] of [
    ['2026-10-31T10:30', '2026-10-31T11:30', /重叠/],
    ['2026-10-31T11:30', '2026-10-31T12:30', /不能晚于/],
    ['2026-10-31T09:00', '2026-10-31T08:00', /晚于开始/],
    ['2026-10-20T09:00', '2026-10-29T09:00', /7 天/],
  ]) { fill(h, start, end); await save(h); assert.match(h.node('session-error').textContent, error); }
  assert.equal(h.calls.length, 0);
  fill(h, '2026-10-31T11:00', '2026-10-31T11:30'); await save(h); assert.equal(h.calls.length, 1);
});

test('a historical off-grid minute is kept until a date or hour changes, then the new minute must use the grid', async () => {
  const before = record('a', '2026-10-31T08:03:52.123', '2026-10-31T09:52:40.314');
  const h = harness({ sessions: [before] });
  h.context.openSessionEditor({ sessionId: 'a' });
  const minutes = h.node('session-start-minute').innerHTML;
  assert.deepEqual([...minutes.matchAll(/<option value="(\d\d)">/g)].map(option => option[1]),
    ['00', '05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55']);
  assert.match(minutes, /<option value="03" disabled>/);
  h.node('session-reason').value = 'Time noted';
  await save(h);
  assert.equal(h.calls[0].body.start, before.start);
  assert.equal(h.calls[0].body.end, before.end);

  h.context.openSessionEditor({ sessionId: 'a' });
  h.node('session-start-hour').value = '09';
  h.node('session-start-hour').handlers.change();
  assert.equal(h.node('session-start-minute').value, '');
  h.node('session-start-minute').value = '03';
  await save(h);
  assert.equal(h.calls.length, 1);
  assert.match(h.node('session-error').textContent, /5 分钟为间隔/);
  h.node('session-start-minute').value = '05';
  await save(h);
  assert.equal(h.calls[1].body.start, stamp('2026-10-31T09:05:00.000'));
  assert.equal(h.calls[1].body.end, before.end);
});

test('active record defaults to continuing with end:null, and current time is never written into its end field', async () => {
  const h = harness({ sessions: [record('active', '2026-10-31T11:00:00.321', null)], activeSessionId: 'active' });
  h.context.openSessionEditor({ sessionId: 'active' });
  assert.equal(h.node('session-running').checked, true); assert.equal(h.context.sessionClockValue('end'), '');
  assert.equal(h.node('session-end-field').disabled, true); assert.equal(h.node('save-session').textContent, '保存并继续计时');
  h.advance(30000); h.context.renderSessionAudit();
  assert.equal(h.context.sessionClockValue('end'), '');
  setClock(h, 'start', '2026-10-31T10:45'); await save(h);
  assert.equal(h.calls[0].body.end, null); assert.equal(h.calls[0].body.start, stamp('2026-10-31T10:45'));
  assert.equal(h.calls[0].path, '/api/sessions/update');
});

test('ending active record requires explicit actual end and never calls stop for an unrelated timer', async () => {
  const h = harness({ sessions: [record('active', '2026-10-31T11:00:00.321', null)], activeSessionId: 'active' });
  h.context.openSessionEditor({ sessionId: 'active' });
  h.node('session-running').checked = false; h.context.updateSessionEndField();
  assert.equal(h.node('save-session').textContent, '保存并结束计时');
  await save(h); assert.equal(h.calls.length, 0);
  setClock(h, 'end', '2026-10-31T11:30'); await save(h);
  assert.deepEqual(h.calls.map(call => call.path), ['/api/sessions/update']);
  assert.equal(h.calls[0].body.end, stamp('2026-10-31T11:30'));
});

test('an ended record cannot be reopened even if the hidden checkbox is toggled', async () => {
  const h = harness({ sessions: [record('ended', '2026-10-31T08:00:00.000', '2026-10-31T09:00:00.000'), record('active', '2026-10-31T11:00:00.000', null)], activeSessionId: 'active' });
  h.context.openSessionEditor({ sessionId: 'ended' });
  assert.equal(h.node('session-running-field').hidden, true);
  h.node('session-running').checked = true; setClock(h, 'end', '');
  await save(h); assert.equal(h.calls.length, 0); assert.equal(h.context.state.activeSessionId, 'active');
});

test('background record correction blocks stale save, but unrelated revision changes do not', async () => {
  const h = harness({ sessions: [record('s', '2026-10-31T08:00:00.000', '2026-10-31T09:00:00.000')] });
  h.context.openSessionEditor({ sessionId: 's' }); setClock(h, 'start', '2026-10-31T08:15');
  h.context.state.sessions[0].end = stamp('2026-10-31T09:15:00.000'); h.context.state.revision++;
  h.context.renderSessionAudit(); await save(h);
  assert.equal(h.calls.length, 0); assert.match(h.node('session-error').textContent, /已在别处更新/);
  assert.equal(h.context.sessionClockValue('start'), '2026-10-31T08:15');
  h.context.openSessionEditor({ sessionId: 's' }); h.context.state.revision++; await save(h);
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].body.expectedRevision, 7);
});

test('unknown save remains open with original draft and close is available for same-request recovery', async () => {
  const h = harness(); h.context.openSessionEditor({ taskId: 't' }); fill(h, '2026-10-31T08:00', '2026-10-31T09:00');
  let resolve; h.context.mutate = () => new Promise(done => { resolve = done; });
  const pending = save(h); assert.equal(h.node('session-editor').open, true);
  h.context.pendingMutation = { body: { requestId: 'stable-original' } }; resolve(false); await pending;
  assert.equal(h.context.sessionClockValue('start'), '2026-10-31T08:00'); assert.equal(h.node('session-editor').open, true);
  assert.match(h.node('session-error').textContent, /重试确认/);
  h.node('close-session-editor').handlers.click(); assert.equal(h.node('session-editor').open, false);
  assert.equal(h.context.pendingMutation.body.requestId, 'stable-original');
});

test('legacy record longer than seven days can be shortened but not extended', async () => {
  const h = harness({ sessions: [record('long', '2026-10-10T08:00:00.123', '2026-10-25T09:00:00.456')] });
  h.context.openSessionEditor({ sessionId: 'long' }); assert.match(h.node('session-time-note').textContent, /逐步缩短/);
  setClock(h, 'start', '2026-10-09T08:00'); await save(h); assert.equal(h.calls.length, 0);
  setClock(h, 'start', '2026-10-11T08:00'); await save(h); assert.equal(h.calls.length, 1);
});

test('cross-midnight split rows edit one complete session and retain manual/edited labels', () => {
  const h = harness({ sessions: [record('whole', '2026-10-30T23:30:00.123', '2026-10-31T00:30:00.456', { entryType: 'manual', editedAt: initialNow })] });
  h.context.renderRecords(); const list = h.node('record-list').innerHTML;
  assert.equal((list.match(/data-edit-session="whole"/g) || []).length, 2);
  assert.match(list, /从前一天继续/); assert.match(list, /补录/); assert.match(list, /已修正/);
  h.node('record-list').handlers.click({ target: { closest: () => ({ dataset: { editSession: 'whole' } }) } });
  assert.equal(h.context.sessionClockValue('start'), '2026-10-30T23:30'); assert.equal(h.context.sessionClockValue('end'), '2026-10-31T00:30');
});

test('audit renders escaped reasons and exact before/after instants without replacing the draft', () => {
  const session = record('s', '2026-10-31T08:00:00.123', '2026-10-31T09:00:00.456');
  const h = harness({ sessions: [session], sessionChanges: [{ id: 'change', sessionId: 's', kind: 'update', at: initialNow, before: session, after: { ...session, end: stamp('2026-10-31T09:01:00.789') }, note: '<script>unsafe()</script>\nA reason' }] });
  h.context.openSessionEditor({ sessionId: 's' }); h.node('session-reason').value = 'Draft'; h.context.renderSessionAudit();
  const output = h.node('session-audit-list').innerHTML;
  assert.equal(output.includes('<script>'), false); assert.match(output, /&lt;script&gt;/); assert.match(output, /09:01:00.789/);
  assert.equal(h.node('session-reason').value, 'Draft');
});

test('fixed review notice detects later before/after overlap without mutating the frozen report', () => {
  const h = harness(); const periodStart = stamp('2026-10-30T00:00:00.000'), periodEnd = periodStart + DAY;
  const bundle = { asOf: periodEnd, analytics: { start: periodStart, end: periodEnd, totalSeconds: 123 } }, original = plain(bundle);
  h.context.state.sessionChanges = [{ at: periodEnd + 1000, before: { start: periodStart + 1000, end: periodStart + 2000 }, after: { start: periodEnd, end: periodEnd + 500 } }];
  assert.equal(h.context.reviewHasTimeCorrections(bundle), true); assert.deepEqual(bundle, original);
  h.context.state.sessionChanges = [{ at: periodEnd + 1000, before: null, after: { start: periodStart + 1000, end: null } }];
  assert.equal(h.context.reviewHasTimeCorrections(bundle), true);
  h.context.state.sessionChanges = [{ at: periodEnd - 1000, before: null, after: { start: periodStart + 1000, end: periodEnd } }];
  assert.equal(h.context.reviewHasTimeCorrections(bundle), false);
  h.context.state.sessionChanges = [{ at: periodEnd + 1000, before: null, after: { start: periodEnd, end: periodEnd + 500 } }];
  assert.equal(h.context.reviewHasTimeCorrections(bundle), false);
  assert.equal(h.context.reviewHasTimeCorrections({ analytics: bundle.analytics }), false);
});

test('all entry points and date/hour/minute inputs exist with no nested form', () => {
  for (const id of ['add-time-record', 'task-add-time', 'correct-active-time', 'session-editor', 'close-session-editor']) assert.ok(html.includes(`id="${id}"`));
  for (const field of ['start', 'end']) {
    assert.match(html, new RegExp(`id="session-${field}-date" type="date" required`));
    assert.match(html, new RegExp(`<select id="session-${field}-hour" required`));
    assert.match(html, new RegExp(`<select id="session-${field}-minute" required`));
  }
  assert.match(html, /补录或修正会更新实际投入与预算进度/); assert.match(html, /已保存复盘保持原样/);
  const start = html.indexOf('<dialog id="session-editor"'), end = html.indexOf('<dialog id="reschedule-editor"');
  assert.doesNotMatch(html.slice(start, end), /datetime-local/);
  assert.equal((html.slice(start, end).match(/<form /g) || []).length, 1);
});
