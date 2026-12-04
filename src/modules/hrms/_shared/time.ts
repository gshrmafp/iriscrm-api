import { env } from '../../../config/env';

// All HR "dates" (work dates, joining dates…) are calendar dates in
// HR_TIMEZONE, stored as UTC-midnight Dates — the form Prisma expects for
// @db.Date columns. Times of day (shift start/end) are minutes after local
// midnight.

const MINUTE_MS = 60_000;
export const DAY_MS = 24 * 60 * MINUTE_MS;

function zonedParts(instant: Date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: env.HR_TIMEZONE,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

// Local calendar date of an instant, as a UTC-midnight Date.
export function localDateOf(instant: Date): Date {
  const p = zonedParts(instant);
  return new Date(Date.UTC(p.year, p.month - 1, p.day));
}

// Today's calendar date in the HR timezone. Using the server's local date
// instead would roll over at the wrong moment on a UTC server.
export function todayInHrTimezone(now: Date = new Date()): Date {
  return localDateOf(now);
}

// Minutes after local midnight for an instant.
export function localMinuteOfDay(instant: Date): number {
  const p = zonedParts(instant);
  return p.hour * 60 + p.minute;
}

// Offset of HR_TIMEZONE from UTC at an instant, in minutes (IST = +330).
function offsetMinutes(instant: Date): number {
  const p = zonedParts(instant);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / MINUTE_MS);
}

// The UTC instant of local wall time `minute` minutes after midnight on
// `date`. minute may exceed 1440 (overnight shifts end on the next day).
export function localDateTimeToUtc(date: Date, minute: number): Date {
  const naive = date.getTime() + minute * MINUTE_MS; // wall time read as UTC
  const first = naive - offsetMinutes(new Date(naive)) * MINUTE_MS;
  // Re-check at the result so a DST change between the two points is handled.
  const second = naive - offsetMinutes(new Date(first)) * MINUTE_MS;
  return new Date(second);
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

// "YYYY-MM-DD" for a UTC-midnight date.
export function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}
