// Share the calendar between the Worker and the browser. Stored intervals stay
// in UTC milliseconds. Task dates and recurring clocks are civil values.
(() => {
  'use strict';

  const DEFAULT_TIMEZONE = 'Asia/Shanghai';
  const DAY = 86_400_000;
  const HOUR = 3_600_000;
  const zones = new Map();
  const formatters = new Map();
  const midnightCache = new Map();
  const pad = (value, width = 2) => String(value).padStart(width, '0');

  function boundedSet(map, key, value, limit) {
    if (map.size >= limit) map.delete(map.keys().next().value);
    map.set(key, value);
    return value;
  }

  function canonicalTimezone(value) {
    if (typeof value !== 'string' || !/^[a-z][a-z0-9_+/-]{0,79}$/i.test(value)) return null;
    if (zones.has(value)) return zones.get(value);
    try {
      const zone = new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
      return boundedSet(zones, value, zone, 256);
    } catch {
      return null;
    }
  }

  function clockParts(at, timezone) {
    if (!formatters.has(timezone)) {
      boundedSet(formatters, timezone, new Intl.DateTimeFormat('en-CA-u-ca-iso8601-nu-latn', {
        timeZone: timezone, era: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
      }), 128);
    }
    const parts = Object.fromEntries(formatters.get(timezone).formatToParts(at)
      .filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
    if (parts.era === 'BC') parts.year = 1 - Number(parts.year);
    return parts;
  }

  function dateKey(at, timezone = DEFAULT_TIMEZONE) {
    if (!Number.isFinite(new Date(at).getTime())) return '';
    const { year, month, day } = clockParts(at, timezone);
    return `${pad(year, 4)}-${month}-${day}`;
  }

  function zonedIso(at, timezone = DEFAULT_TIMEZONE) {
    if (!Number.isFinite(new Date(at).getTime())) return '';
    const { year, month, day, hour, minute, second } = clockParts(at, timezone);
    const ms = (Math.trunc(at) % 1000 + 1000) % 1000;
    return `${pad(year, 4)}-${month}-${day}T${hour}:${minute}:${second}.${pad(ms, 3)}`;
  }

  function calendarDateValue(day) {
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return NaN;
    const value = Date.parse(`${day}T00:00:00Z`);
    return Number.isFinite(value) && new Date(value).toISOString().slice(0, 10) === day ? value : NaN;
  }

  function addCalendarDays(day, count) {
    const at = calendarDateValue(day) + count * DAY;
    return Number.isFinite(new Date(at).getTime()) ? new Date(at).toISOString().slice(0, 10) : '';
  }

  function calendarWeekday(day) {
    const weekday = new Date(calendarDateValue(day)).getUTCDay();
    return weekday === 0 ? 7 : weekday;
  }

  function weekStartDay(day, firstDay = 1) {
    return addCalendarDays(day, -((calendarWeekday(day) - firstDay + 7) % 7));
  }

  function timezoneOffset(at, timezone) {
    return Date.parse(`${zonedIso(at, timezone)}Z`) - at;
  }

  // Match Temporal's "compatible" behavior: pick the first of two repeated
  // clocks and move a skipped clock forward by the size of the offset change.
  // Manual entries can instead use "reject" for either ambiguous clock.
  function zonedDateTime(day, time, timezone = DEFAULT_TIMEZONE, disambiguation = 'compatible') {
    if (!Number.isFinite(calendarDateValue(day)) || typeof time !== 'string'
      || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/.test(time)) return NaN;
    const local = Date.parse(`${day}T${time}Z`);
    const offsets = new Set([-36, 0, 36].map(hours => timezoneOffset(local + hours * HOUR, timezone)));
    const candidates = [...offsets].map(offset => local - offset).sort((a, b) => a - b);
    const exact = candidates.filter(at => at + timezoneOffset(at, timezone) === local);
    if (exact.length) return disambiguation === 'reject' && exact.length !== 1 ? NaN : exact[0];
    if (disambiguation === 'reject') return NaN;
    return candidates.find(at => at + timezoneOffset(at, timezone) > local) ?? NaN;
  }

  function calendarDateStart(day, timezone = DEFAULT_TIMEZONE) {
    const key = `${timezone}:${day}`;
    if (midnightCache.has(key)) return midnightCache.get(key);
    let start = zonedDateTime(day, '00:00', timezone);
    if (!Number.isFinite(start)) return NaN;
    if (zonedIso(start, timezone) !== `${day}T00:00:00.000`) {
      // A midnight transition can skip midnight, or even the whole civil day.
      // Find the first valid instant of the date (or next date if skipped).
      let before = start - 2 * DAY;
      while (start - before > 1) {
        const mid = before + Math.floor((start - before) / 2);
        if (dateKey(mid, timezone) < day) before = mid;
        else start = mid;
      }
    }
    return boundedSet(midnightCache, key, start, 768);
  }

  function dayBounds(at, timezone = DEFAULT_TIMEZONE) {
    const day = dateKey(at, timezone);
    return { day, start: calendarDateStart(day, timezone),
      end: calendarDateStart(addCalendarDays(day, 1), timezone) };
  }

  // Partition actual elapsed time into wall-clock buckets, including partial
  // buckets when an offset changes by half an hour.
  function nextClockBoundary(at, width, timezone = DEFAULT_TIMEZONE) {
    const offset = timezoneOffset(at, timezone);
    let next = Math.floor((at + offset) / width) * width - offset + width;
    if (timezoneOffset(next - 1, timezone) === offset) return next;
    let before = at;
    while (next - before > 1) {
      const mid = before + Math.floor((next - before) / 2);
      if (timezoneOffset(mid, timezone) === offset) before = mid;
      else next = mid;
    }
    return next;
  }

  globalThis.ThisMomentCalendar = Object.freeze({ DEFAULT_TIMEZONE, canonicalTimezone, dateKey,
    zonedIso, calendarDateValue, addCalendarDays, calendarWeekday, weekStartDay,
    zonedDateTime, calendarDateStart, dayBounds, nextClockBoundary });
})();
