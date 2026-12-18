/**
 * Windows-style time zone rules ↔ IANA zones (pure; 10.11: moved here from the ActiveSync
 * time zone module so ActiveSync [MS-ASDTYPE] TimeZone and MAPI [MS-OXOCAL] TZRule /
 * PidLidTimeZoneStruct share it).
 *
 * A rule: Bias in minutes (UTC = local time + Bias), StandardBias / DaylightBias added to it
 * during standard / daylight time, and the SYSTEMTIME of each change. wYear 0 is a yearly
 * rule: wDay is the week of the month (1–4, 5 = last), wHour:wMinute the local time of the
 * change (before the change). wMonth 0 = no daylight saving time.
 *
 * zoneRuleOf derives the rule of an IANA zone from its offsets in a given year;
 * ianaForZoneRule maps a client's rule back to the IANA zone with the same rule (hints
 * first, then the rule's names — IANA or Windows names —, then every zone the runtime knows).
 */
import { resolveTzid, utcToWallClockMs, isValidTimeZone } from '@coremail/core/calendar';

export interface SystemTime {
  year: number; month: number; dayOfWeek: number; day: number;
  hour: number; minute: number; second: number; milliseconds: number;
}

export interface ZoneRule {
  bias: number;
  standardBias: number;
  daylightBias: number;
  standardDate: SystemTime;
  daylightDate: SystemTime;
}

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
export const NO_SYSTEM_TIME: SystemTime = { year: 0, month: 0, dayOfWeek: 0, day: 0, hour: 0, minute: 0, second: 0, milliseconds: 0 };

const offsetMinutes = (utcMs: number, zone: string): number => Math.round((utcToWallClockMs(utcMs, zone) - utcMs) / MINUTE_MS);

interface Transition { at: number; before: number; after: number }

/** Offset changes of `zone` in `year` (to the minute). */
function transitions(zone: string, year: number): Transition[] {
  const out: Transition[] = [];
  const end = Date.UTC(year + 1, 0, 1);
  for (let t = Date.UTC(year, 0, 1); t < end; t += DAY_MS) {
    const before = offsetMinutes(t, zone);
    if (before === offsetMinutes(t + DAY_MS, zone)) continue;
    let lo = t / MINUTE_MS, hi = (t + DAY_MS) / MINUTE_MS;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (offsetMinutes(mid * MINUTE_MS, zone) === before) lo = mid; else hi = mid;
    }
    out.push({ at: hi * MINUTE_MS, before, after: offsetMinutes(hi * MINUTE_MS, zone) });
  }
  return out;
}

/** Yearly rule of a change: month, weekday, week of the month (5 = last) and local time before it. */
function ruleOf(tr: Transition): SystemTime {
  const wall = new Date(tr.at + tr.before * MINUTE_MS);
  const day = wall.getUTCDate();
  const daysInMonth = new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth() + 1, 0)).getUTCDate();
  return {
    ...NO_SYSTEM_TIME,
    month: wall.getUTCMonth() + 1,
    dayOfWeek: wall.getUTCDay(),
    day: day + 7 > daysInMonth ? 5 : Math.ceil(day / 7),
    hour: wall.getUTCHours(),
    minute: wall.getUTCMinutes(),
  };
}

/** -n without a negative zero (Bias of UTC is 0). */
const minus = (n: number): number => (n === 0 ? 0 : -n);

/** The rule of IANA `zone` (UTC for an unknown one) in effect in `year`. */
export function zoneRuleOf(zone: string, year: number): ZoneRule {
  const name = isValidTimeZone(zone) ? zone : 'UTC';
  const changes = transitions(name, year);
  const toDaylight = changes.find((c) => c.after > c.before);
  const toStandard = changes.find((c) => c.after < c.before);
  if (!toDaylight || !toStandard) {
    const offset = offsetMinutes(Date.UTC(year, 11, 31), name);
    return { bias: minus(offset), standardDate: NO_SYSTEM_TIME, standardBias: 0, daylightDate: NO_SYSTEM_TIME, daylightBias: 0 };
  }
  return {
    bias: minus(toStandard.after),
    standardDate: ruleOf(toStandard),
    standardBias: 0,
    daylightDate: ruleOf(toDaylight),
    daylightBias: minus(toDaylight.after - toDaylight.before),
  };
}

const sameRule = (a: SystemTime, b: SystemTime, withTime: boolean): boolean =>
  a.month === b.month && a.dayOfWeek === b.dayOfWeek && a.day === b.day && (!withTime || (a.hour === b.hour && a.minute === b.minute));

function hasDaylight(r: ZoneRule): boolean {
  return r.daylightDate.month !== 0 && r.standardDate.month !== 0 && r.daylightBias !== r.standardBias;
}

function matches(rule: ZoneRule, zone: string, year: number, withTime: boolean): boolean {
  // cheap pre-check on two offsets before the per-day scan
  const winter = offsetMinutes(Date.UTC(year, 0, 15), zone);
  const summer = offsetMinutes(Date.UTC(year, 6, 15), zone);
  const std = -(rule.bias + rule.standardBias);
  const dst = -(rule.bias + rule.daylightBias);
  if (!hasDaylight(rule)) return winter === std && summer === std;
  if (!((winter === std && summer === dst) || (winter === dst && summer === std))) return false;
  const own = zoneRuleOf(zone, year);
  return own.bias === rule.bias + rule.standardBias && own.daylightBias === rule.daylightBias - rule.standardBias
    && sameRule(own.standardDate, rule.standardDate, withTime) && sameRule(own.daylightDate, rule.daylightDate, withTime);
}

let allZones: string[] | null = null;
function knownZones(): string[] {
  allZones ??= Intl.supportedValuesOf('timeZone');
  return allZones;
}

const cache = new Map<string, string | null>();
const MAX_CACHE = 500;

/**
 * The IANA zone with the offsets and change rules of `rule` in `year`; candidates in order:
 * `hints` (e.g. the user's zone), the rule's `names` (IANA or Windows names), a fixed
 * `Etc/GMT±h` zone, every zone of the runtime. Null when none matches.
 */
export function ianaForZoneRule(rule: ZoneRule, year: number, names: ReadonlyArray<string>, hints: ReadonlyArray<string | null> = []): string | null {
  const key = JSON.stringify([rule, year, names, hints]);
  if (cache.has(key)) return cache.get(key)!;
  const named = names.map((n) => (n ? resolveTzid(n) : null));
  const offsetHours = -(rule.bias + rule.standardBias) / 60;
  const etc = !hasDaylight(rule) && Number.isInteger(offsetHours) && Math.abs(offsetHours) <= 14
    ? [offsetHours === 0 ? 'UTC' : `Etc/GMT${offsetHours > 0 ? '-' : '+'}${Math.abs(offsetHours)}`]
    : [];
  const preferred = [...hints, ...named, ...etc].filter((z): z is string => !!z && isValidTimeZone(z));
  let found: string | null = null;
  for (const withTime of [true, false]) {
    found = [...preferred, ...knownZones()].find((z) => matches(rule, z, year, withTime)) ?? null;
    if (found) break;
  }
  if (cache.size >= MAX_CACHE) cache.clear();
  cache.set(key, found);
  return found;
}
