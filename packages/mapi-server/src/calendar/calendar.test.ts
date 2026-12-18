/**
 * Appointment BLOBs byte for byte against the examples of MS-OXOCAL section 4:
 * recurrence BLOBs (4.1.1.1–4.1.1.5), Global Object IDs (4.1.2, 4.2.1),
 * time zone structures (4.1.4, 4.1.5, 4.2.2.1) — and the same recurrence BLOBs
 * produced from the equivalent iCalendar series (MS-OXCICAL 2.1.3.2.2).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeAppointmentRecur, encodeAppointmentRecur, EndType, NO_END_COUNT, NO_END_DATE, PatternType, RecurFrequency, type RecurrenceModel,
} from './recurrence-blob.js';
import { recurrenceModel, rruleOfRecurrence, utcOfLocalMinutes, type SeriesInput } from './recurrence.js';
import { cleanGlobalObjectId, globalObjectId, uidOfGlobalObjectId } from './goid.js';
import { decodeTimeZoneDefinition, encodeTimeZoneDefinition, encodeTimeZoneStruct, ianaOfTimeZoneDefinition, zoneRule, type TzRule } from './timezone.js';
import { WireFormatError } from '../wire/reader.js';

const hex = (s: string): string => s.replace(/\s+/g, '').toLowerCase();

// ── 4.1.1 recurrence BLOBs ───────────────────────────────────────────────────

const WEEKLY = hex(`043004300B2001000000C0210000010000000000000032000000222000000C0000000000000000000000000000008
  020BC0C20ADBC0C0630000009300000580200007602000000000000000000000000`);

const WEEKLY_EXCEPTION = hex(`043004300B2001000000C0210000010000000000000032000000222000000C0000000000000001000000A096BC0C0
  1000000A096BC0C8020BC0C20ADBC0C0630000009300000580200007602000001003499BC0C5299BC0CF898BC0C11
  002200210053696D706C6520526563757272656E6365207769746820657863657074696F6E730800070033342F343
  13431000000000400000000000000000000003499BC0C5299BC0CF898BC0C2100530069006D0070006C0065002000
  52006500630075007200720065006E006300650020007700690074006800200065007800630065007000740069006
  F006E0073000700330034002F0034003100340031000000000000000000`);

const DAILY = hex(`043004300A2000000000A0050000E010000000000000212000000A0000000000000002000000A0C1DC0C80D2DC0C0
  0000000207EDC0C0016DD0C0630000009300000E0010000FE01000000000000000000000000`);

const MONTH_NTH = hex(`043004300C200300000060AE000003000000000000004100000003000000222000000A00000000000000020000006
  028C50C4028C70C02000000002EC50C4028C70C8028C30C6027D50C063000000930000048030000FC030000020048
  31C50CFC31C50CA82BC50C0000882BC70C3C2CC70C882BC70C10000D000C006E6577206C6F636174696F6E0000000
  0040000000000000000000000040000000000000000000000882BC70C3C2CC70C882BC70C0C006E00650077002000
  6C006F0063006100740069006F006E000000000000000000`);

const YEARLY = hex(`043004300D200200000040FA01000C0000000000000013000000232000000A000000000000000100000060CCE40C0
  1000000A0D7E40CA0C1DC0CDF80E95A0630000009300000E0010000FE010000010080D9E40C9ED9E40C40CEE40C00
  000000000004000000000000000000000000000000`);

test('4.1.1.1 weekly recurrence BLOB without exceptions', () => {
  const m: RecurrenceModel = {
    recurFrequency: RecurFrequency.Weekly, patternType: PatternType.Week, firstDateTime: 0x21c0, period: 1,
    patternSpecific: [0x32], endType: EndType.Count, occurrenceCount: 12, firstDow: 0,
    deletedInstanceDates: [], modifiedInstanceDates: [], startDate: 0x0cbc2080, endDate: 0x0cbcad20,
    startTimeOffset: 600, endTimeOffset: 630, exceptions: [],
  };
  assert.equal(encodeAppointmentRecur(m).toString('hex'), WEEKLY);
});

test('4.1.1.2 weekly recurrence BLOB with an exception (subject and location)', () => {
  const m: RecurrenceModel = {
    recurFrequency: RecurFrequency.Weekly, patternType: PatternType.Week, firstDateTime: 0x21c0, period: 1,
    patternSpecific: [0x32], endType: EndType.Count, occurrenceCount: 12, firstDow: 0,
    deletedInstanceDates: [0x0cbc96a0], modifiedInstanceDates: [0x0cbc96a0], startDate: 0x0cbc2080, endDate: 0x0cbcad20,
    startTimeOffset: 600, endTimeOffset: 630,
    exceptions: [{ startMin: 0x0cbc9934, endMin: 0x0cbc9952, originalStartMin: 0x0cbc98f8, subject: 'Simple Recurrence with exceptions', location: '34/4141' }],
  };
  const blob = encodeAppointmentRecur(m);
  assert.equal(blob.length, 0x106);
  assert.equal(blob.toString('hex'), WEEKLY_EXCEPTION);
});

// ── the same BLOBs from iCalendar series ─────────────────────────────────────

const base = (fields: Partial<SeriesInput> & Pick<SeriesInput, 'start' | 'end' | 'rrule'>): SeriesInput => ({
  allDay: false, exdates: [], hasRdates: false, overrides: [], zone: 'UTC', ...fields,
});
const utc = (s: string): Date => new Date(s);
const blobOf = (s: SeriesInput): string => {
  const m = recurrenceModel(s);
  assert.ok(m, 'series maps to a recurrence pattern');
  return encodeAppointmentRecur(m).toString('hex');
};

test('RRULE → 4.1.1.1: FREQ=WEEKLY;BYDAY=MO,TH,FR;COUNT=12', () => {
  assert.equal(blobOf(base({ start: utc('2007-03-26T10:00:00Z'), end: utc('2007-03-26T10:30:00Z'), rrule: 'FREQ=WEEKLY;BYDAY=MO,TH,FR;COUNT=12' })), WEEKLY);
});

test('RRULE → 4.1.1.2: the moved instance with its own subject and location', () => {
  const s = base({
    start: utc('2007-03-26T10:00:00Z'), end: utc('2007-03-26T10:30:00Z'), rrule: 'FREQ=WEEKLY;BYDAY=MO,TH,FR;COUNT=12',
    overrides: [{
      recurrenceId: utc('2007-04-16T10:00:00Z'), start: utc('2007-04-16T11:00:00Z'), end: utc('2007-04-16T11:30:00Z'), cancelled: false,
      subject: 'Simple Recurrence with exceptions', location: '34/4141',
    }],
  });
  assert.equal(blobOf(s), WEEKLY_EXCEPTION);
});

test('RRULE → 4.1.1.3: every 3 days until a date, two instances deleted', () => {
  const s = base({
    start: utc('2011-04-07T08:00:00Z'), end: utc('2011-04-07T08:30:00Z'), rrule: 'FREQ=DAILY;INTERVAL=3;UNTIL=20110504T080000Z',
    exdates: [
      { date: utc('2011-04-19T08:00:00Z'), dateOnly: false, tzid: null },
      { date: utc('2011-04-22T08:00:00Z'), dateOnly: false, tzid: null },
    ],
  });
  assert.equal(blobOf(s), DAILY);
});

test('RRULE → 4.1.1.4: third weekend day every 3 months, one instance moved, one with a new location', () => {
  const s = base({
    start: utc('2008-02-09T14:00:00Z'), end: utc('2008-02-09T17:00:00Z'), rrule: 'FREQ=MONTHLY;INTERVAL=3;BYDAY=SA,SU;BYSETPOS=3;COUNT=10',
    overrides: [
      { recurrenceId: utc('2008-05-10T14:00:00Z'), start: utc('2008-05-11T14:00:00Z'), end: utc('2008-05-11T17:00:00Z'), cancelled: false },
      { recurrenceId: utc('2008-08-09T14:00:00Z'), start: utc('2008-08-09T14:00:00Z'), end: utc('2008-08-09T17:00:00Z'), cancelled: false, location: 'new location' },
    ],
  });
  assert.equal(blobOf(s), MONTH_NTH);
});

test('RRULE → 4.1.1.5: every April 19 without end, one instance moved', () => {
  const s = base({
    start: utc('2011-04-19T08:00:00Z'), end: utc('2011-04-19T08:30:00Z'), rrule: 'FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=19',
    overrides: [{ recurrenceId: utc('2012-04-19T08:00:00Z'), start: utc('2012-04-21T08:00:00Z'), end: utc('2012-04-21T08:30:00Z'), cancelled: false }],
  });
  const m = recurrenceModel(s)!;
  assert.deepEqual([m.endType, m.occurrenceCount, m.endDate], [EndType.Never, NO_END_COUNT, NO_END_DATE]);
  assert.equal(blobOf(s), YEARLY);
});

test('RRULE: last day of the month is Month.Day 31; a cancelled override is only deleted', () => {
  const m = recurrenceModel(base({
    start: utc('2026-01-31T09:00:00Z'), end: utc('2026-01-31T10:00:00Z'), rrule: 'FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3',
    overrides: [{ recurrenceId: utc('2026-02-28T09:00:00Z'), start: utc('2026-02-28T09:00:00Z'), end: utc('2026-02-28T10:00:00Z'), cancelled: true }],
  }))!;
  assert.deepEqual([m.patternType, m.patternSpecific], [PatternType.Month, [31]]);
  assert.equal(m.deletedInstanceDates.length, 1);
  assert.equal(m.modifiedInstanceDates.length, 0);
  assert.equal(m.exceptions.length, 0);
});

test('RRULE outside the MS-OXCICAL templates has no BLOB', () => {
  const start = utc('2026-01-05T09:00:00Z');
  const end = utc('2026-01-05T10:00:00Z');
  for (const rrule of ['FREQ=HOURLY', 'FREQ=DAILY;BYDAY=MO,TU', 'FREQ=MONTHLY;BYMONTHDAY=1,15', 'FREQ=WEEKLY;BYDAY=1MO', 'FREQ=YEARLY;BYWEEKNO=2', 'FREQ=MONTHLY;BYDAY=MO,WE;BYSETPOS=2']) {
    assert.equal(recurrenceModel(base({ start, end, rrule })), null, rrule);
  }
  assert.equal(recurrenceModel(base({ start, end, rrule: 'FREQ=DAILY', hasRdates: true })), null, 'RDATE');
});

test('RRULE in a time zone: dates and offsets are local, weekly FirstDateTime follows WKST', () => {
  // Every Monday 09:00 Berlin (summer time: 07:00 UTC), weeks start on Monday.
  const m = recurrenceModel(base({
    start: utc('2026-06-01T07:00:00Z'), end: utc('2026-06-01T08:00:00Z'), rrule: 'FREQ=WEEKLY;WKST=MO;COUNT=2', zone: 'Europe/Berlin',
  }))!;
  assert.equal(m.startTimeOffset, 9 * 60);
  assert.equal(m.firstDow, 1);
  assert.equal(m.startDate % 1440, 0);
  assert.equal(m.firstDateTime, m.startDate % 10080, 'the series starts on the first day of a week');
  assert.equal(m.endDate - m.startDate, 7 * 1440);
});

// ── 4.1.2 / 4.2.1 Global Object IDs ──────────────────────────────────────────

const GOID_EXCEPTION = hex(`040000008200E00074C5B7101A82E00807D803195025D461E473C8010000000000000000100000002A5844B3A444F
  74A9C246C60886F116B`);
const GOID_CLEAN = hex(`040000008200E00074C5B7101A82E008000000005025D461E473C8010000000000000000100000002A5844B3A444F
  74A9C246C60886F116B`);
const GOID_SINGLE = hex(`040000008200E00074C5B7101A82E0080000000020631F30F072C801000000000000000010000000D97737CAB6762
  A43BFF793851D08DB16`);

test('4.1.2: an encoded UID gives the exception GOID with the original instance date and the clean GOID without', () => {
  const uid = GOID_CLEAN.toUpperCase();
  assert.equal(globalObjectId(uid, { year: 2008, month: 3, day: 25 }).toString('hex'), GOID_EXCEPTION);
  assert.equal(cleanGlobalObjectId(uid).toString('hex'), GOID_CLEAN);
  assert.equal(globalObjectId(uid, null).toString('hex'), GOID_CLEAN, 'the series itself');
});

test('4.2.1: a single appointment: GlobalObjectId and CleanGlobalObjectId are equal', () => {
  assert.equal(globalObjectId(GOID_SINGLE, null).toString('hex'), GOID_SINGLE);
  assert.equal(cleanGlobalObjectId(GOID_SINGLE).toString('hex'), GOID_SINGLE);
});

test('third-party UID (built from the MS-OXCICAL text, no published example): vCal-Uid data, Size = length + 12', () => {
  const uid = 'abc-123@example.test';
  const b = globalObjectId(uid, { year: 2026, month: 12, day: 24 });
  assert.equal(b.subarray(0, 16).toString('hex'), '040000008200e00074c5b7101a82e008');
  assert.equal(b.subarray(16, 20).toString('hex'), '07ea0c18');
  assert.equal(b.subarray(20, 36).toString('hex'), '0'.repeat(32), 'Creation Time and X are zero');
  assert.equal(b.readUInt32LE(36), uid.length + 12);
  assert.equal(b.subarray(40).toString('hex'), `7643616c2d55696401000000${Buffer.from(uid).toString('hex')}`);
  assert.equal(cleanGlobalObjectId(uid).subarray(16, 20).toString('hex'), '00000000');
});

// ── 4.1.4 / 4.1.5 / 4.2.2.1 time zones ───────────────────────────────────────

const st = (month: number, dayOfWeek: number, day: number, hour: number) => ({ year: 0, month, dayOfWeek, day, hour, minute: 0, second: 0, milliseconds: 0 });
const PACIFIC_2006: TzRule = { year: 2006, bias: 480, standardBias: 0, daylightBias: -60, standardDate: st(10, 0, 5, 2), daylightDate: st(4, 0, 1, 2) };
const PACIFIC_2007: TzRule = { year: 2007, bias: 480, standardBias: 0, daylightBias: -60, standardDate: st(11, 0, 1, 2), daylightDate: st(3, 0, 2, 2) };
const TZ_DISPLAY = hex(`0201300002001500500061006300690066006900630020005300740061006E0064006100720064002000540069006
  D006500020002013E000000D6070000000000000000000000000000E001000000000000C4FFFFFF00000A00000005
  0002000000000000000000040000000100020000000000000002013E000200D707000000000000000000000000000
  0E001000000000000C4FFFFFF00000B0000000100020000000000000000000300000002000200000000000000`);
const TZ_RECUR = hex(`0201300002001500500061006300690066006900630020005300740061006E0064006100720064002000540069006
  D006500020002013E000000D6070000000000000000000000000000E001000000000000C4FFFFFF00000A00000005
  0002000000000000000000040000000100020000000000000002013E000300D707000000000000000000000000000
  0E001000000000000C4FFFFFF00000B0000000100020000000000000000000300000002000200000000000000`);

test('4.1.4 / 4.2.2.1: time zone definitions (display: effective flag; recur: also the recurring flag)', () => {
  assert.equal(encodeTimeZoneDefinition('Pacific Standard Time', [PACIFIC_2006, PACIFIC_2007], 1, false).toString('hex'), TZ_DISPLAY);
  assert.equal(encodeTimeZoneDefinition('Pacific Standard Time', [PACIFIC_2006, PACIFIC_2007], 1, true).toString('hex'), TZ_RECUR);
});

test('4.1.5: PidLidTimeZoneStruct derived from America/Los_Angeles', () => {
  const expected = hex('E001000000000000C4FFFFFF000000000B00000001000200000000000000000000000300000002000200000000000000');
  const rule = zoneRule('America/Los_Angeles', 2009);
  assert.deepEqual({ ...rule, year: 2007 }, PACIFIC_2007);
  assert.equal(encodeTimeZoneStruct(rule).toString('hex'), expected);
});

test('zones without daylight saving time and UTC', () => {
  const utcRule = zoneRule('UTC', 2026);
  assert.deepEqual([utcRule.bias, utcRule.daylightBias, utcRule.standardDate.month], [0, 0, 0]);
  assert.equal(zoneRule('Asia/Kolkata', 2026).bias, -330);
  const berlin = zoneRule('Europe/Berlin', 2026);
  assert.deepEqual([berlin.bias, berlin.daylightBias, berlin.daylightDate.month, berlin.daylightDate.day, berlin.standardDate.month], [-60, -60, 3, 5, 10]);
});

// ── 10.11 write side: what a client sends, read back ─────────────────────────

test('10.11 recurrence BLOBs decode to the model they were encoded from and re-encode byte for byte (4.1.1.1–4.1.1.5)', () => {
  for (const [name, blob] of Object.entries({ WEEKLY, WEEKLY_EXCEPTION, DAILY, MONTH_NTH, YEARLY })) {
    const m = decodeAppointmentRecur(Buffer.from(blob, 'hex'));
    assert.equal(m.calendarType, 0, name);
    assert.equal(encodeAppointmentRecur(m).toString('hex'), blob, name);
  }
  const m = decodeAppointmentRecur(Buffer.from(WEEKLY_EXCEPTION, 'hex'));
  assert.deepEqual([m.deletedInstanceDates, m.modifiedInstanceDates], [[0x0cbc96a0], [0x0cbc96a0]]);
  assert.deepEqual(m.exceptions.map((e) => [e.startMin, e.endMin, e.originalStartMin, e.subject, e.location]),
    [[0x0cbc9934, 0x0cbc9952, 0x0cbc98f8, 'Simple Recurrence with exceptions', '34/4141']]);
  const nth = decodeAppointmentRecur(Buffer.from(MONTH_NTH, 'hex'));
  assert.deepEqual(nth.exceptions.map((e) => e.location ?? null), [null, 'new location'], 'an exception with only a new location');
});

test('10.11 a series built from iCalendar decodes back to the same model (exceptions with subject, location, busy status)', () => {
  const m = recurrenceModel(base({
    start: utc('2026-03-02T08:00:00Z'), end: utc('2026-03-02T08:30:00Z'), rrule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=5', zone: 'Europe/Berlin',
    exdates: [{ date: utc('2026-03-16T08:00:00Z'), dateOnly: false, tzid: 'Europe/Berlin' }],
    overrides: [{ recurrenceId: utc('2026-03-09T08:00:00Z'), start: utc('2026-03-09T10:00:00Z'), end: utc('2026-03-09T10:30:00Z'), cancelled: false, subject: 'Moved', location: 'B 2' }],
  }))!;
  const withMore: RecurrenceModel = { ...m, exceptions: m.exceptions.map((e) => ({ ...e, busyStatus: 3 })) };
  const back = decodeAppointmentRecur(encodeAppointmentRecur(withMore));
  const { calendarType, slidingFlag, ...model } = back;
  assert.deepEqual([calendarType, slidingFlag], [0, 0]);
  assert.deepEqual(model, { ...withMore, deletedInstanceDates: [...withMore.deletedInstanceDates].sort((a, b) => a - b) }, 'instance dates in ascending order');
});

test('10.11 two instances moved onto the same day: ModifiedInstanceCount = ExceptionCount = 2 (MS-OXOCAL 2.2.1.44.5); a repeated RECURRENCE-ID is one exception', () => {
  const m = recurrenceModel(base({
    start: utc('2026-03-02T08:00:00Z'), end: utc('2026-03-02T08:30:00Z'), rrule: 'FREQ=DAILY;COUNT=5', zone: 'Europe/Berlin',
    overrides: [
      { recurrenceId: utc('2026-03-03T08:00:00Z'), start: utc('2026-03-04T10:00:00Z'), end: utc('2026-03-04T10:30:00Z'), cancelled: false },
      { recurrenceId: utc('2026-03-04T08:00:00Z'), start: utc('2026-03-04T14:00:00Z'), end: utc('2026-03-04T14:30:00Z'), cancelled: false },
      { recurrenceId: utc('2026-03-04T08:00:00Z'), start: utc('2026-03-04T15:00:00Z'), end: utc('2026-03-04T15:30:00Z'), cancelled: false },
    ],
  }))!;
  const back = decodeAppointmentRecur(encodeAppointmentRecur(m));
  assert.equal(back.deletedInstanceDates.length, 2, 'two original days');
  assert.equal(back.modifiedInstanceDates.length, 2, 'one new date per exception, also on the same day');
  assert.equal(back.modifiedInstanceDates[0], back.modifiedInstanceDates[1]);
  assert.equal(back.exceptions.length, 2);
  assert.ok(back.modifiedInstanceDates.length <= back.deletedInstanceDates.length);
});

test('10.11 a malformed BLOB is a WireFormatError', () => {
  const blob = Buffer.from(WEEKLY_EXCEPTION, 'hex');
  assert.throws(() => decodeAppointmentRecur(blob.subarray(0, 40)), WireFormatError);
  assert.throws(() => decodeAppointmentRecur(Buffer.concat([Buffer.from([0x05, 0x30]), blob.subarray(2)])), WireFormatError, 'reader version');
});

test('10.11 BLOB → RRULE by the MS-OXCICAL export templates (the 4.1.1 examples give back their rules)', () => {
  const rule = (blob: string): string | null => rruleOfRecurrence(decodeAppointmentRecur(Buffer.from(blob, 'hex')), 'UTC', false);
  assert.equal(rule(WEEKLY), 'FREQ=WEEKLY;BYDAY=MO,TH,FR;COUNT=12');
  assert.equal(rule(DAILY), 'FREQ=DAILY;INTERVAL=3;UNTIL=20110504T080000Z');
  assert.equal(rule(MONTH_NTH), 'FREQ=MONTHLY;INTERVAL=3;BYDAY=SU,SA;BYSETPOS=3;COUNT=10');
  assert.equal(rule(YEARLY), 'FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=19');
  const monthEnd = recurrenceModel(base({ start: utc('2026-01-31T09:00:00Z'), end: utc('2026-01-31T10:00:00Z'), rrule: 'FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3' }))!;
  assert.equal(rruleOfRecurrence({ ...monthEnd, calendarType: 0, slidingFlag: 0 }, 'UTC', false), 'FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3', 'day 31 = the last day');
  assert.equal(rruleOfRecurrence({ ...monthEnd, calendarType: 6, slidingFlag: 0 }, 'UTC', false), null, 'a Hijri calendar has no template');
  // local end date and start offset in the series zone
  const berlin = recurrenceModel(base({ start: utc('2026-06-01T07:00:00Z'), end: utc('2026-06-01T08:00:00Z'), rrule: 'FREQ=DAILY;UNTIL=20260603T070000Z', zone: 'Europe/Berlin' }))!;
  assert.equal(rruleOfRecurrence({ ...berlin, calendarType: 0, slidingFlag: 0 }, 'Europe/Berlin', false), 'FREQ=DAILY;UNTIL=20260603T070000Z');
  assert.equal(utcOfLocalMinutes(berlin.startDate + berlin.startTimeOffset, 'Europe/Berlin').toISOString(), '2026-06-01T07:00:00.000Z');
});

test('10.11 time zone definitions decode to their effective rule; the IANA zone comes from the key name or the rule', () => {
  const display = decodeTimeZoneDefinition(Buffer.from(TZ_DISPLAY, 'hex'));
  assert.equal(display.keyName, 'Pacific Standard Time');
  assert.deepEqual(display.rule, PACIFIC_2007);
  assert.equal(ianaOfTimeZoneDefinition(Buffer.from(TZ_DISPLAY, 'hex'), 2026), 'America/Los_Angeles');
  const berlin = encodeTimeZoneDefinition('Unknown Zone Name', [zoneRule('Europe/Berlin', 2026)], 0, false);
  assert.equal(ianaOfTimeZoneDefinition(berlin, 2026, ['Europe/Berlin']), 'Europe/Berlin', 'by its rule, the stored zone as the hint');
  assert.throws(() => decodeTimeZoneDefinition(Buffer.from(TZ_DISPLAY, 'hex').subarray(0, 20)), WireFormatError);
});

test('10.11 the UID of a client GlobalObjectId: vCal-Uid data as text, an encoded one as upper-case hex without the instance date', () => {
  assert.equal(uidOfGlobalObjectId(globalObjectId('abc-123@example.test', { year: 2026, month: 12, day: 24 })), 'abc-123@example.test');
  assert.equal(uidOfGlobalObjectId(Buffer.from(GOID_EXCEPTION, 'hex')), GOID_CLEAN.toUpperCase());
  assert.equal(uidOfGlobalObjectId(Buffer.from(GOID_SINGLE, 'hex')), GOID_SINGLE.toUpperCase());
  assert.equal(uidOfGlobalObjectId(Buffer.alloc(40)), null, 'not a Global Object ID');
  assert.equal(uidOfGlobalObjectId(Buffer.from(GOID_SINGLE, 'hex').subarray(0, 50)), null, 'Size beyond the BLOB');
});
