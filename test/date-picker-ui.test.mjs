import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { browserHelpers } from './browser-helpers.mjs';

// Shipping calendar functions and event handlers with a small synthetic DOM.
// This verifies date/focus/selection behavior, not browser layout or iOS UI.
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const start = source.indexOf('  // DATE_PICKER_COMPONENT_START');
const end = source.indexOf('  // DATE_PICKER_COMPONENT_END', start);
assert.ok(start >= 0 && end > start);
const component = source.slice(start, end);

function harness({ today = '2026-03-08', weekStart = 1 } = {}) {
  const nodes = new Map(), selections = [];
  const document = { activeElement: null };
  function element(id, attributes = {}) {
    let markup = '';
    const result = { id, attributes, value: '', textContent: '', open: false, hidden: false, disabled: false, isConnected: true,
      handlers: new Map(), children: [], dataset: attributes['data-picker-date'] ? { pickerDate: attributes['data-picker-date'] } : {},
      getAttribute(name) { return this.attributes[name] ?? null; },
      addEventListener(type, handler) { const handlers = this.handlers.get(type) || []; handlers.push(handler); this.handlers.set(type, handlers); },
      emit(type, extras = {}) { const event = { target: this, currentTarget: this, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extras }; for (const handler of this.handlers.get(type) || []) handler(event); return event; },
      showModal() { this.open = true; }, close() { this.open = false; this.emit('close'); },
      focus() { if (!this.disabled && !this.hidden) document.activeElement = this; },
      closest(selector) { return selector === '[data-picker-date]' && this.dataset.pickerDate ? this : selector === '[hidden], [inert]' && this.hidden ? this : null; },
      getBoundingClientRect() { return { left: 10, right: 310, top: 20, bottom: 500 }; },
      querySelector(selector) { const date = selector.match(/data-picker-date="([^"]+)"/)?.[1]; return this.children.find(child => child.dataset.pickerDate === date) || null; },
      set innerHTML(value) {
        markup = value;
        this.children = [...value.matchAll(/<button\b([^>]*)>/g)].map(match => {
          const attrs = Object.fromEntries([...match[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(attr => [attr[1], attr[2]]));
          const child = element('', attrs); child.disabled = /(?:^|\s)disabled(?:\s|$)/.test(match[1]); return child;
        });
      }, get innerHTML() { return markup; },
    };
    return result;
  }
  const node = id => { if (!nodes.has(id)) nodes.set(id, element(id)); return nodes.get(id); };
  const context = vm.createContext({ ...browserHelpers,  $: node, document, state: { settings: { weekStart } }, localDate: () => today });
  vm.runInContext(component, context);
  const trigger = node('trigger'); trigger.focus();
  const open = options => context.openDatePicker({ onSelect: value => selections.push(value), ...options });
  const button = date => node('date-picker-grid').querySelector(`[data-picker-date="${date}"]`);
  const focusDate = () => document.activeElement?.dataset.pickerDate;
  const key = (key, extras = {}) => node('date-picker-grid').emit('keydown', { target: document.activeElement, key, ...extras });
  const clickDate = date => node('date-picker-grid').emit('click', { target: button(date) });
  return { context, node, open, button, key, clickDate, selections, document, trigger, focusDate };
}

test('calendar opens the selected month or Beijing today with meaningful current/selected states', () => {
  const h = harness({ today: '2026-11-13' });
  h.open();
  assert.equal(h.node('date-picker-dialog').open, true);
  assert.equal(h.focusDate(), '2026-11-13');
  assert.equal(h.button('2026-11-13').getAttribute('aria-current'), 'date');
  assert.match(h.button('2026-11-13').getAttribute('aria-label'), /今天/);
  assert.equal(h.node('date-picker-grid').children.filter(button => button.getAttribute('tabindex') === '0').length, 1);
  assert.equal(h.selections.length, 0);
  h.open({ value: '2024-02-29', title: '<script>选择日期</script>' });
  assert.equal(h.focusDate(), '2024-02-29');
  assert.equal(h.node('date-picker-month').value, 2); assert.equal(h.node('date-picker-year').value, 2024);
  assert.match(h.button('2024-02-29').getAttribute('aria-label'), /已选/);
  assert.equal(h.node('date-picker-title').textContent, '<script>选择日期</script>');
  assert.equal(h.node('date-picker-title').innerHTML, '', 'caller titles are text, never HTML');
});

test('week headers and Home/End honor the saved week start with a Monday fallback', () => {
  for (const [weekStart, first, home, last] of [[1, '一', '2026-03-02', '2026-03-08'], [7, '日', '2026-03-08', '2026-03-14'], [99, '一', '2026-03-02', '2026-03-08']]) {
    const h = harness({ weekStart }); h.open({ value: '2026-03-08' });
    assert.match(h.node('date-picker-grid').innerHTML, new RegExp(`^<thead><tr><th scope="col"><abbr title="星期${first}">${first}`));
    h.key('Home'); assert.equal(h.focusDate(), home);
    h.key('End'); assert.equal(h.focusDate(), last);
    assert.equal(h.selections.length, 0);
  }
});

test('choosing a day closes first, restores focus, and calls back exactly once', () => {
  const h = harness();
  h.open({ value: '2026-03-08', returnFocus: h.trigger, onSelect: value => {
    assert.equal(h.node('date-picker-dialog').open, false);
    assert.equal(h.document.activeElement, h.trigger);
    h.selections.push(value);
  } });
  h.clickDate('2026-03-10');
  assert.deepEqual(h.selections, ['2026-03-10']);
  h.context.chooseDatePicker('2026-03-11');
  assert.deepEqual(h.selections, ['2026-03-10']);
});

test('close, Escape, native cancel, and outside clicks never select a date', () => {
  for (const method of ['close', 'escape', 'cancel', 'outside', 'external-close']) {
    const h = harness(); h.open({ value: '2026-03-08' });
    const dialog = h.node('date-picker-dialog');
    if (method === 'close') h.node('date-picker-close').emit('click');
    if (method === 'escape') dialog.emit('keydown', { key: 'Escape' });
    if (method === 'cancel') dialog.emit('cancel');
    if (method === 'outside') dialog.emit('click', { clientX: 1, clientY: 100 });
    if (method === 'external-close') dialog.close();
    assert.equal(dialog.open, false, method); assert.deepEqual(h.selections, [], method);
    assert.equal(h.document.activeElement, h.trigger, method);
  }
  const h = harness(); h.open();
  h.node('date-picker-dialog').emit('click', { clientX: 30, clientY: 30 });
  assert.equal(h.node('date-picker-dialog').open, true, 'clicking empty space inside the calendar does not cancel');
});

test('clear is explicit and optional; Today uses the app calendar date', () => {
  const h = harness({ today: '2026-11-13' }); h.open({ value: '2026-10-01' });
  assert.equal(h.node('date-picker-clear').hidden, true);
  h.node('date-picker-clear').emit('click'); assert.equal(h.node('date-picker-dialog').open, true);
  h.node('date-picker-today').emit('click'); assert.deepEqual(h.selections, ['2026-11-13']);
  h.open({ value: '2026-10-01', allowClear: true });
  assert.equal(h.node('date-picker-clear').hidden, false);
  h.node('date-picker-clear').emit('click'); assert.deepEqual(h.selections, ['2026-11-13', '']);
});

test('arrow keys cross month and DST boundaries without changing the calendar day count', () => {
  const h = harness(); h.open({ value: '2024-02-29' });
  h.key('ArrowRight'); assert.equal(h.focusDate(), '2024-03-01');
  h.key('ArrowLeft'); assert.equal(h.focusDate(), '2024-02-29');
  h.key('ArrowDown'); assert.equal(h.focusDate(), '2024-03-07');
  h.key('ArrowUp'); assert.equal(h.focusDate(), '2024-02-29');
  h.open({ value: '2026-03-08' });
  h.key('ArrowRight'); assert.equal(h.focusDate(), '2026-03-09');
  h.key('ArrowDown'); assert.equal(h.focusDate(), '2026-03-16');
  h.key('Enter'); assert.deepEqual(h.selections, ['2026-03-16']);
});

test('Page keys clamp month ends; direct month and year controls support distant dates', () => {
  const h = harness(); h.open({ value: '2024-01-31' });
  h.key('PageDown'); assert.equal(h.focusDate(), '2024-02-29');
  h.key('PageDown', { shiftKey: true }); assert.equal(h.focusDate(), '2025-02-28');
  h.key('PageUp'); assert.equal(h.focusDate(), '2025-01-28');
  h.node('date-picker-year').value = '2036'; h.node('date-picker-year').emit('change');
  h.node('date-picker-month').value = '12'; h.node('date-picker-month').emit('change');
  assert.equal(h.node('date-picker-month-label').textContent, '2036 年 12 月');
  assert.equal(h.button('2036-12-28').getAttribute('tabindex'), '0');
  h.node('date-picker-next').emit('click'); assert.equal(h.node('date-picker-month-label').textContent, '2037 年 1 月');
  h.node('date-picker-prev').emit('click'); assert.equal(h.node('date-picker-month-label').textContent, '2036 年 12 月');
  h.node('date-picker-year').value = 'invalid'; h.node('date-picker-year').emit('change');
  assert.equal(h.node('date-picker-year').value, 2036);
  assert.deepEqual(h.selections, []);
});

test('minimum/maximum dates disable unavailable days and bound keyboard movement and Today', () => {
  const h = harness(); h.open({ value: '2026-03-01', min: '2026-03-10', max: '2026-03-20' });
  assert.equal(h.focusDate(), '2026-03-10');
  assert.equal(h.button('2026-03-09').disabled, true); assert.equal(h.button('2026-03-21').disabled, true);
  assert.equal(h.node('date-picker-prev').disabled, true); assert.equal(h.node('date-picker-next').disabled, true);
  assert.equal(h.node('date-picker-today').disabled, true);
  h.clickDate('2026-03-09'); h.node('date-picker-today').emit('click');
  assert.deepEqual(h.selections, []); assert.equal(h.node('date-picker-dialog').open, true);
  h.key('ArrowLeft'); assert.equal(h.focusDate(), '2026-03-10');
  h.key('PageDown'); assert.equal(h.focusDate(), '2026-03-20');
  h.key('ArrowRight'); assert.equal(h.focusDate(), '2026-03-20');
  h.key(' '); assert.deepEqual(h.selections, ['2026-03-20']);
  assert.equal(h.open({ min: '2026-03-20', max: '2026-03-10' }), false);
});

test('month navigation restores a date focus only when the focused arrow becomes disabled', () => {
  for (const [arrow, expected] of [['prev', '2026-01-15'], ['next', '2026-03-15']]) {
    const h = harness(); h.open({ value: '2026-02-15', min: '2026-01-01', max: '2026-03-31' });
    const button = h.node(`date-picker-${arrow}`); button.focus(); button.emit('click');
    assert.equal(button.disabled, true);
    assert.equal(h.focusDate(), expected, 'a newly disabled navigation button must not strand keyboard focus');
  }
  const h = harness(); h.open({ value: '2026-02-15', min: '2026-01-01', max: '2026-05-31' });
  const next = h.node('date-picker-next'); next.focus(); next.emit('click');
  assert.equal(next.disabled, false);
  assert.equal(h.document.activeElement, next, 'ordinary month navigation keeps focus for another click');
});

test('invalid dates fall back to today and supported year boundaries do not wrap around', () => {
  const h = harness(); h.open({ value: '2026-02-30' }); assert.equal(h.focusDate(), '2026-03-08');
  h.context.chooseDatePicker('2026-02-30'); assert.deepEqual(h.selections, []);
  h.open({ value: '0001-01-01' }); h.key('ArrowLeft'); assert.equal(h.focusDate(), '0001-01-01');
  h.open({ value: '9999-12-31' }); h.key('ArrowRight'); assert.equal(h.focusDate(), '9999-12-31');
  h.key('PageDown'); assert.equal(h.focusDate(), '9999-12-31');
});
