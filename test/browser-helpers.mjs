import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import '../public/calendar.js';

const calendar = globalThis.ThisMomentCalendar;
const accountTimezone = (snapshot) => snapshot?.settings?.timezone || calendar.DEFAULT_TIMEZONE;
const interpolate = (pattern, ...values) => pattern.replace(/\{(\d+)\}/g,
  (match, index) => index < values.length ? String(values[index] ?? '') : match);

// Fixtures extract individual browser functions and therefore provide their
// shared locale and calendar helpers without running the DOM boot sequence.
export const browserHelpers = {
  t: interpolate,
  languageTag: () => 'zh-CN',
  calendar,
  accountTimezone,
  dayAfter: calendar.addCalendarDays,
  dayEnd: (timestamp, timezone) => calendar.dayBounds(timestamp, timezone).end,
  dayStart: (timestamp, timezone) => calendar.dayBounds(timestamp, timezone).start,
  startOfLocalDate: calendar.calendarDateStart,
  weekdayOf: calendar.calendarWeekday,
  dateOnCalendar: day => new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', month: 'long', day: 'numeric' }).format(calendar.calendarDateValue(day)),
  localizedDate: day => day,
  authenticationReady: true,
};

// Extracted UI functions must evaluate availability inside the same realm
// as their simulated navigator (including changes during a test).
const connectivity = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8')
  .match(/^  const isOffline = .*;$/m)[0];
export function browserContext(globals) {
  const context = vm.createContext(globals);
  vm.runInContext(connectivity, context);
  return context;
}
