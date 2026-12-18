/**
 * An iCalendar series (RRULE, EXDATE, RECURRENCE-ID overrides) as the
 * PidLidAppointmentRecur model, following the recurrence templates of
 * MS-OXCICAL 2.1.3.2.2 (daily, weekly, monthly, monthly Nth, yearly, yearly
 * Nth). A rule outside the templates (or a series with RDATEs) has no BLOB:
 * null, and the caller shows the master as a single appointment. Pure module.
 *
 * 10.11: rruleOfRecurrence is the way back (a client's BLOB → RRULE), following the
 * export side of the same templates.
 */
import { formatDateOnly, formatUtcDateTime, utcToWallClockMs, wallClockToUtcMs, type IcalDateValue } from '@coremail/core/calendar';
import { expandOccurrences } from '@coremail/core/recurrence';
import {
  EndType, NO_END_COUNT, NO_END_DATE, PatternType, RecurFrequency, type DecodedRecurrence, type ExceptionModel, type RecurrenceModel,
} from './recurrence-blob.js';

const DAY_MS = 86_400_000;
const MINUTES_PER_DAY = 1440;
const MINUTES_PER_WEEK = 10_080;
/** Milliseconds from 1601-01-01 to 1970-01-01. */
const EPOCH_1601_MS = 11_644_473_600_000;
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
/** MS-OXCICAL 2.1.3.2.2: COUNT is at most 999; a series ending in 4501 or later counts as endless. */
const MAX_COUNT = 999;
const LAST_YEAR = 4500;
/** Instances one UNTIL series may have (a daily series over a century stays below). */
const MAX_UNTIL_INSTANCES = 50_000;
const WEEKDAYS_MASK = 0x3e;
const WEEKEND_MASK = 0x41;
const ALL_DAYS_MASK = 0x7f;

/** One modified instance of the series (a RECURRENCE-ID component). */
export interface OverrideInput {
  /** Original start (RECURRENCE-ID). */
  recurrenceId: Date;
  start: Date;
  end: Date;
  cancelled: boolean;
  subject?: string;
  location?: string;
  busyStatus?: number;
}

export interface SeriesInput {
  start: Date;
  end: Date;
  allDay: boolean;
  rrule: string;
  exdates: readonly IcalDateValue[];
  hasRdates: boolean;
  overrides: readonly OverrideInput[];
  /** IANA zone the series is defined in ('UTC' for UTC and all-day series). */
  zone: string;
}

/** Local minutes since 1601-01-01 of an instant in `zone`. */
export function localMinutes(d: Date, zone: string): number {
  return Math.floor((utcToWallClockMs(d.getTime(), zone) + EPOCH_1601_MS) / 60_000);
}

const midnight = (minutes: number): number => minutes - (minutes % MINUTES_PER_DAY);

/** Date of an EXDATE (date-only values are their date, others the local date). */
function exdateMinutes(x: IcalDateValue, zone: string): number {
  return midnight(x.dateOnly ? Math.floor((x.date.getTime() + EPOCH_1601_MS) / 60_000) : localMinutes(x.date, zone));
}

interface Parts { [key: string]: string }

function ruleParts(rrule: string): Parts | null {
  const out: Parts = {};
  for (const kv of rrule.toUpperCase().split(';')) {
    if (!kv) continue;
    const [k, v] = kv.split('=');
    if (!k || v === undefined || k in out) return null;
    out[k] = v;
  }
  return out;
}

const ALLOWED = new Set(['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY', 'BYMONTHDAY', 'BYMONTH', 'BYSETPOS', 'WKST', 'BYHOUR', 'BYMINUTE']);

interface Weekday { n: number | null; day: number }

function weekdays(list: string | undefined): Weekday[] | null {
  if (list === undefined) return [];
  const out: Weekday[] = [];
  for (const item of list.split(',')) {
    const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(item);
    if (!m) return null;
    out.push({ n: m[1] ? Number(m[1]) : null, day: DAYS.indexOf(m[2]!) });
  }
  return out;
}

const single = (v: string | undefined): number | null => (v !== undefined && /^[+-]?\d{1,2}$/.test(v) ? Number(v) : null);

/** MonthNth N: 1–4, -1 (last) → 5. */
const nthOf = (n: number): number | null => (n >= 1 && n <= 4 ? n : n === -1 ? 5 : null);

/** PatternTypeSpecific of MonthNth: the template allows one day, the weekdays, the weekend or every day. */
function monthNth(days: Weekday[], setpos: string | undefined): number[] | null {
  if (days.length === 0) return null;
  let n: number | null;
  if (days.length === 1 && days[0]!.n !== null && setpos === undefined) n = nthOf(days[0]!.n);
  else if (days.every((d) => d.n === null) && single(setpos) !== null) n = nthOf(single(setpos)!);
  else return null;
  const mask = days.reduce((m, d) => m | (1 << d.day), 0);
  const allowed = days.length === 1 || mask === WEEKDAYS_MASK || mask === WEEKEND_MASK || mask === ALL_DAYS_MASK;
  return n !== null && allowed ? [mask, n] : null;
}

/** Minutes from 1601-01-01 to the first day of the month `index` months after January 1601. */
const monthStartMinutes = (index: number): number => (Date.UTC(1601, index, 1) - Date.UTC(1601, 0, 1)) / 60_000;

export function recurrenceModel(s: SeriesInput): RecurrenceModel | null {
  if (s.hasRdates) return null;
  const p = ruleParts(s.rrule);
  if (!p || Object.keys(p).some((k) => !ALLOWED.has(k)) || (p['COUNT'] && p['UNTIL'])) return null;
  const interval = p['INTERVAL'] === undefined ? 1 : Number(p['INTERVAL']);
  if (!Number.isInteger(interval) || interval < 1 || interval > 999) return null;
  const startLocal = localMinutes(s.start, s.zone);
  const timeOffset = startLocal % MINUTES_PER_DAY;
  // BYHOUR / BYMINUTE are allowed only as the time of DTSTART (one instance per day).
  if ((p['BYHOUR'] !== undefined && single(p['BYHOUR']) !== Math.floor(timeOffset / 60))
    || (p['BYMINUTE'] !== undefined && single(p['BYMINUTE']) !== timeOffset % 60)) return null;
  const firstDow = p['WKST'] === undefined ? 0 : DAYS.indexOf(p['WKST']);
  if (firstDow < 0) return null;
  const days = weekdays(p['BYDAY']);
  if (!days) return null;
  const wall = new Date(utcToWallClockMs(s.start.getTime(), s.zone));

  let recurFrequency: number;
  let patternType: number;
  let period: number;
  let patternSpecific: number[];
  switch (p['FREQ']) {
    case 'DAILY':
      if (days.length > 0 || p['BYMONTHDAY'] || p['BYMONTH'] || p['BYSETPOS']) return null;
      [recurFrequency, patternType, period, patternSpecific] = [RecurFrequency.Daily, PatternType.Day, MINUTES_PER_DAY * interval, []];
      break;
    case 'WEEKLY': {
      if (days.some((d) => d.n !== null) || p['BYMONTHDAY'] || p['BYMONTH'] || p['BYSETPOS']) return null;
      const mask = days.length > 0 ? days.reduce((m, d) => m | (1 << d.day), 0) : 1 << wall.getUTCDay();
      [recurFrequency, patternType, period, patternSpecific] = [RecurFrequency.Weekly, PatternType.Week, interval, [mask]];
      break;
    }
    case 'MONTHLY':
    case 'YEARLY': {
      const yearly = p['FREQ'] === 'YEARLY';
      if (yearly ? (p['BYMONTH'] !== undefined && single(p['BYMONTH']) !== wall.getUTCMonth() + 1) : p['BYMONTH'] !== undefined) return null;
      period = yearly ? 12 * interval : interval;
      recurFrequency = yearly && interval === 1 ? RecurFrequency.Yearly : RecurFrequency.Monthly;
      if (days.length > 0) {
        if (p['BYMONTHDAY']) return null;
        const nth = monthNth(days, p['BYSETPOS']);
        if (!nth) return null;
        [patternType, patternSpecific] = [PatternType.MonthNth, nth];
      } else {
        if (p['BYSETPOS']) return null;
        const day = p['BYMONTHDAY'] === undefined ? wall.getUTCDate() : single(p['BYMONTHDAY']);
        if (day === null || !(day === -1 || (day >= 1 && day <= 31))) return null;
        [patternType, patternSpecific] = [PatternType.Month, [day === -1 ? 31 : day]];
      }
      break;
    }
    default:
      return null;
  }

  // Instances of the rule alone (deleted ones count too: OccurrenceCount, EndDate).
  const expand = (until: Date, max: number) => expandOccurrences(
    { start: s.start, end: s.end, allDay: s.allDay, tzid: s.zone === 'UTC' ? null : s.zone, rrule: s.rrule },
    s.start, until, { max },
  );
  let endType: number;
  let occurrenceCount: number;
  let endDate: number;
  let first: Date;
  const count = p['COUNT'] === undefined ? null : Number(p['COUNT']);
  const untilValue = p['UNTIL'];
  const farEnd = new Date(Date.UTC(LAST_YEAR + 1, 0, 1));
  if (count !== null || untilValue !== undefined) {
    if (count !== null && !(Number.isInteger(count) && count >= 1 && count <= MAX_COUNT)) return null;
    const list = expand(count !== null ? farEnd : untilEnd(untilValue!, s.end.getTime() - s.start.getTime()), count ?? MAX_UNTIL_INSTANCES);
    if (list.length === 0 || (count === null && list.length >= MAX_UNTIL_INSTANCES)) return null;
    first = list[0]!.start;
    const last = list[list.length - 1]!.start;
    endType = count !== null ? EndType.Count : EndType.EndDate;
    occurrenceCount = list.length;
    endDate = midnight(localMinutes(last, s.zone));
  } else {
    first = expand(new Date(s.start.getTime() + 11 * 366 * DAY_MS), 1)[0]?.start ?? s.start;
    [endType, occurrenceCount, endDate] = [EndType.Never, NO_END_COUNT, NO_END_DATE];
  }

  const startDate = midnight(localMinutes(first, s.zone));
  const firstDay = new Date((startDate * 60_000) - EPOCH_1601_MS);
  let firstDateTime: number;
  if (patternType === PatternType.Day) firstDateTime = startDate % period;
  else if (patternType === PatternType.Week) {
    const weekStart = startDate - ((firstDay.getUTCDay() - firstDow + 7) % 7) * MINUTES_PER_DAY;
    firstDateTime = weekStart % (period * MINUTES_PER_WEEK);
  } else {
    const months = (firstDay.getUTCFullYear() - 1601) * 12 + firstDay.getUTCMonth();
    firstDateTime = monthStartMinutes(months % period);
  }

  const duration = Math.round((s.end.getTime() - s.start.getTime()) / 60_000);
  const deleted: number[] = s.exdates.map((x) => exdateMinutes(x, s.zone));
  const modified: number[] = [];
  const exceptions: ExceptionModel[] = [];
  const originals = new Set<number>();
  for (const o of s.overrides) {
    const original = localMinutes(o.recurrenceId, s.zone);
    // one exception per instance (a repeated RECURRENCE-ID would break ModifiedInstanceCount ≤ DeletedInstanceCount)
    if (originals.has(original)) continue;
    originals.add(original);
    deleted.push(midnight(original));
    if (o.cancelled) continue;
    const startMin = localMinutes(o.start, s.zone);
    modified.push(midnight(startMin));
    exceptions.push({
      startMin, endMin: localMinutes(o.end, s.zone), originalStartMin: original,
      ...(o.subject !== undefined ? { subject: o.subject } : {}),
      ...(o.location !== undefined ? { location: o.location } : {}),
      ...(o.busyStatus !== undefined ? { busyStatus: o.busyStatus } : {}),
    });
  }

  return {
    recurFrequency, patternType, firstDateTime, period, patternSpecific, endType, occurrenceCount, firstDow,
    deletedInstanceDates: deleted, modifiedInstanceDates: modified, startDate, endDate,
    startTimeOffset: timeOffset, endTimeOffset: timeOffset + duration, exceptions,
  };
}

/** Window end for an UNTIL series: the UNTIL instant (a date means the whole day) plus the event duration. */
function untilEnd(until: string, durationMs: number): Date {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(until);
  if (!m) return new Date(NaN);
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? '23'), Number(m[5] ?? '59'), Number(m[6] ?? '59'));
  return new Date(t + Math.max(durationMs, 0) + DAY_MS);
}

/** UTC instant of local minutes since 1601 in `zone`. */
export function utcOfLocalMinutes(minutes: number, zone: string): Date {
  return new Date(wallClockToUtcMs(minutes * 60_000 - EPOCH_1601_MS, zone));
}

const byday = (mask: number): string => DAYS.filter((_, i) => mask & (1 << i)).join(',');

/**
 * RRULE (without `RRULE:`) of a client's BLOB, by the export templates of MS-OXCICAL
 * 2.1.3.2.2. Null for what the templates do not cover (non-Gregorian calendars, Hijri
 * patterns, an empty weekday mask).
 */
export function rruleOfRecurrence(m: DecodedRecurrence, zone: string, allDay: boolean): string | null {
  if (m.calendarType !== 0 || m.period < 1) return null;
  const out: string[] = [];
  const interval = (n: number): void => { if (n > 1) out.push(`INTERVAL=${n}`); };
  // a Month / MonthNth pattern with a Period of whole years is a yearly rule in the month of StartDate
  const monthly = (): void => {
    if (m.period % 12 !== 0) { out.push('FREQ=MONTHLY'); interval(m.period); return; }
    out.push('FREQ=YEARLY', `BYMONTH=${new Date(m.startDate * 60_000 - EPOCH_1601_MS).getUTCMonth() + 1}`);
    interval(m.period / 12);
  };
  switch (m.patternType) {
    case PatternType.Day:
      if (m.period % MINUTES_PER_DAY !== 0) return null;
      out.push('FREQ=DAILY');
      interval(m.period / MINUTES_PER_DAY);
      break;
    case PatternType.Week: {
      const mask = (m.patternSpecific[0] ?? 0) & ALL_DAYS_MASK;
      if (mask === 0) return null;
      out.push('FREQ=WEEKLY', `BYDAY=${byday(mask)}`);
      interval(m.period);
      if (m.period > 1) out.push(`WKST=${DAYS[m.firstDow] ?? 'SU'}`);
      break;
    }
    case PatternType.Month:
    case PatternType.MonthEnd: {
      const day = m.patternType === PatternType.MonthEnd ? 31 : m.patternSpecific[0] ?? 0;
      if (day < 1 || day > 31) return null;
      monthly();
      out.push(`BYMONTHDAY=${day === 31 ? -1 : day}`);
      break;
    }
    case PatternType.MonthNth: {
      const mask = (m.patternSpecific[0] ?? 0) & ALL_DAYS_MASK;
      const n = m.patternSpecific[1] ?? 0;
      if (mask === 0 || n < 1 || n > 5) return null;
      monthly();
      out.push(`BYDAY=${byday(mask)}`, `BYSETPOS=${n === 5 ? -1 : n}`);
      break;
    }
    default:
      return null;
  }
  if (m.endType === EndType.Count) out.push(`COUNT=${Math.min(Math.max(m.occurrenceCount, 1), MAX_COUNT)}`);
  else if (m.endType === EndType.EndDate && m.endDate !== NO_END_DATE) {
    out.push(`UNTIL=${allDay
      ? formatDateOnly(new Date(m.endDate * 60_000 - EPOCH_1601_MS))
      : formatUtcDateTime(utcOfLocalMinutes(m.endDate + m.startTimeOffset, zone))}`);
  }
  return out.join(';');
}
