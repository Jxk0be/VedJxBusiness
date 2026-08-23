import type { BusinessProfile } from './types.js';

/**
 * Business hours in the tenant's own timezone.
 *
 * Only the forward direction lives here — an instant, rendered in a zone.
 * Intl does that exactly, with the system tz database, and it is the only
 * direction the report needs per lead. The inverse (a local Monday 7am turned
 * back into an instant) is done in SQL with `at time zone`, where Postgres
 * owns the DST edge cases instead of us.
 */

export const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type DayKey = (typeof DAY_KEYS)[number];

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday, matching Date#getDay. */
  weekday: number;
  dayKey: DayKey;
  /** Minutes since local midnight. */
  minutesOfDay: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let fmt = formatters.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    formatters.set(timezone, fmt);
  }
  return fmt;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

/** An instant, broken into the wall-clock parts a person in `timezone` sees. */
export function localParts(at: Date, timezone: string): LocalParts {
  const parts: Record<string, string> = {};
  for (const p of formatterFor(timezone).formatToParts(at)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const weekday = WEEKDAY_INDEX[parts.weekday ?? 'Sun'] ?? 0;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour,
    minute,
    weekday,
    dayKey: DAY_KEYS[weekday]!,
    minutesOfDay: hour * 60 + minute,
  };
}

/** '07:30' -> 450. Returns null for anything that is not HH:MM. */
export function parseClock(value: string | null | undefined): number | null {
  if (!value) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export type BusinessHours = BusinessProfile['business_hours'];

/**
 * Was this instant outside the tenant's opening hours?
 *
 * A day missing from the map, or explicitly null, is closed — which is the
 * safe default: counting an in-hours lead as after-hours slightly overstates
 * the product, so an unconfigured profile must not be the thing that does it.
 * Hence the guard below: with no hours configured at all, nothing is counted.
 */
export function isAfterHours(
  at: Date,
  timezone: string,
  hours: BusinessHours | null | undefined,
  holidays: string[] = [],
): boolean {
  if (!hours || Object.keys(hours).length === 0) return false;

  const local = localParts(at, timezone);

  // Checked before the weekly pattern: the one lead that arrives on Christmas
  // must not get a cheerful "we are open until five".
  if (holidays.includes(isoDate(local))) return true;

  const today = hours[local.dayKey];
  if (!today) return true;

  const open = parseClock(today.open);
  const close = parseClock(today.close);
  if (open === null || close === null) return false;

  return local.minutesOfDay < open || local.minutesOfDay >= close;
}

/** 'YYYY-MM-DD' for a set of local parts. */
function isoDate(p: Pick<LocalParts, 'year' | 'month' | 'day'>): string {
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export interface NextOpening {
  /** The instant they next open. */
  at: Date;
  /** 'tomorrow morning', 'Monday morning' - how a person would say it. */
  phrase: string;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * When someone will actually pick this up.
 *
 * The after-hours reply has to set an honest expectation, and "we'll get back
 * to you soon" is not one. Walks forward day by day - at most a fortnight, so
 * a profile with every day closed cannot spin - and returns the first opening
 * that is genuinely in the future.
 */
export function nextOpening(
  at: Date,
  timezone: string,
  hours: BusinessHours | null | undefined,
  holidays: string[] = [],
): NextOpening | null {
  if (!hours || Object.keys(hours).length === 0) return null;

  const start = localParts(at, timezone);

  for (let offset = 0; offset <= 14; offset++) {
    // Step a day at a time in UTC, then re-read the local parts, so a DST
    // change inside the window cannot shift the answer by an hour.
    const probe = new Date(at.getTime() + offset * 86_400_000);
    const local = localParts(probe, timezone);
    if (holidays.includes(isoDate(local))) continue;

    const day = hours[local.dayKey];
    if (!day) continue;
    const open = parseClock(day.open);
    if (open === null) continue;

    // Today only counts if they have not already opened.
    if (offset === 0 && start.minutesOfDay >= open) continue;

    const openAt = new Date(probe.getTime() + (open - local.minutesOfDay) * 60_000);
    if (openAt.getTime() <= at.getTime()) continue;

    const hour = Math.floor(open / 60);
    const partOfDay = hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening';
    const phrase =
      offset === 0
        ? `later this ${partOfDay}`
        : offset === 1
          ? `tomorrow ${partOfDay}`
          : `${DAY_NAMES[local.weekday]} ${partOfDay}`;

    return { at: openAt, phrase };
  }

  return null;
}

/** True when the profile has enough configured for isAfterHours to mean anything. */
export function hasBusinessHours(hours: BusinessHours | null | undefined): boolean {
  return Boolean(hours && Object.keys(hours).length > 0);
}

/** "Sat 9:14pm" — how a lead's arrival time reads in the owner's own timezone. */
export function formatLocal(at: Date, timezone: string): string {
  const p = localParts(at, timezone);
  const suffix = p.hour < 12 ? 'am' : 'pm';
  const hour12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  const label = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][p.weekday];
  return `${label} ${hour12}:${String(p.minute).padStart(2, '0')}${suffix}`;
}
