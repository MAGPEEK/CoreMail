/**
 * The request time zone of the availability service (MS-OXWAVLS 3.1.4.1.3.19 / .20
 * SerializableTimeZone): every time in the request and the response is local time
 * of this rule. UTC = local time + Bias + (StandardTime | DaylightTime).Bias.
 * A change rule names its month, weekday and week of the month (DayOrder 1–5,
 * 5 = last); with a Year element DayOrder is the day of the month. Month 0 (or
 * equal biases) = no daylight saving time. Evaluated directly (pure): a client's
 * rule need not match any IANA zone.
 */

export interface ZoneChange {
  /** Minutes added to the zone Bias while this period is in force. */
  bias: number;
  /** Local time of the change, minutes after midnight. */
  minute: number;
  dayOrder: number;
  /** 1–12; 0 = no change. */
  month: number;
  /** 0 = Sunday … 6 = Saturday. */
  dayOfWeek: number;
  year: number | null;
}

export interface RequestTimeZone {
  bias: number;
  standard: ZoneChange;
  daylight: ZoneChange;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

export const UTC_ZONE: RequestTimeZone = {
  bias: 0,
  standard: { bias: 0, minute: 0, dayOrder: 0, month: 0, dayOfWeek: 0, year: null },
  daylight: { bias: 0, minute: 0, dayOrder: 0, month: 0, dayOfWeek: 0, year: null },
};

const hasDaylight = (tz: RequestTimeZone): boolean =>
  tz.standard.month !== 0 && tz.daylight.month !== 0 && tz.standard.bias !== tz.daylight.bias;

/** Local midnight (as a UTC-based ms value) plus the change time, of the change in `year`. */
function localChange(c: ZoneChange, year: number): number {
  const first = Date.UTC(year, c.month - 1, 1);
  const daysInMonth = new Date(Date.UTC(year, c.month, 0)).getUTCDate();
  let day: number;
  if (c.year !== null) {
    day = Math.min(Math.max(c.dayOrder, 1), daysInMonth);
  } else {
    day = 1 + ((c.dayOfWeek - new Date(first).getUTCDay() + 7) % 7) + 7 * (Math.min(Math.max(c.dayOrder, 1), 5) - 1);
    while (day > daysInMonth) day -= 7; // DayOrder 5 (or a short month): the last such weekday
  }
  return first + (day - 1) * DAY_MS + c.minute * MINUTE_MS;
}

/** Whether daylight time is in force at `utcMs`. */
function inDaylight(tz: RequestTimeZone, utcMs: number): boolean {
  if (!hasDaylight(tz)) return false;
  const year = new Date(utcMs - tz.bias * MINUTE_MS).getUTCFullYear();
  // the change to daylight time happens in standard time, the change back in daylight time
  const toDaylight = localChange(tz.daylight, year) + (tz.bias + tz.standard.bias) * MINUTE_MS;
  const toStandard = localChange(tz.standard, year) + (tz.bias + tz.daylight.bias) * MINUTE_MS;
  return toDaylight < toStandard
    ? utcMs >= toDaylight && utcMs < toStandard
    : utcMs >= toDaylight || utcMs < toStandard; // southern hemisphere
}

/** Minutes to subtract from local time to get UTC at `utcMs`. */
function utcBias(tz: RequestTimeZone, utcMs: number): number {
  return tz.bias + (inDaylight(tz, utcMs) ? tz.daylight.bias : tz.standard.bias);
}

export function toLocalMs(tz: RequestTimeZone, utcMs: number): number {
  return utcMs - utcBias(tz, utcMs) * MINUTE_MS;
}

/** Local time → UTC; a local time in the skipped hour is read as standard time. */
export function toUtcMs(tz: RequestTimeZone, localMs: number): number {
  const standard = localMs + (tz.bias + tz.standard.bias) * MINUTE_MS;
  if (!inDaylight(tz, standard)) return standard;
  const daylight = localMs + (tz.bias + tz.daylight.bias) * MINUTE_MS;
  return inDaylight(tz, daylight) ? daylight : standard;
}

/** xs:dateTime without offset, in the request zone (as the MS-OXWAVLS examples answer). */
export function formatLocal(tz: RequestTimeZone, utcMs: number): string {
  return new Date(toLocalMs(tz, utcMs)).toISOString().slice(0, 19);
}

const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(Z|[+-]\d{2}:\d{2})?$/;

/**
 * An xs:dateTime of the request: with Z / an offset it is absolute, without one it is
 * local time of the request zone. Null when it is not a valid date-time.
 */
export function parseRequestDateTime(text: string, tz: RequestTimeZone): number | null {
  const m = DATE_TIME.exec(text.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4] ?? '0', m[5] ?? '0', m[6] ?? '0'].map(Number) as [number, number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return null;
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  if (new Date(wall).getUTCDate() !== d) return null; // 31 February
  const zone = m[7];
  if (!zone) return toUtcMs(tz, wall);
  if (zone === 'Z') return wall;
  const sign = zone.startsWith('-') ? -1 : 1;
  return wall - sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6))) * MINUTE_MS;
}
