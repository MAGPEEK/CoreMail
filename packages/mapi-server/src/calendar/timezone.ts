/**
 * Time zone properties of appointments (MS-OXOCAL):
 *  - PidLidTimeZoneStruct (2.2.1.39): lBias, lStandardBias, lDaylightBias,
 *    wStandardYear, stStandardDate, wDaylightYear, stDaylightDate (48 bytes);
 *  - PidLidAppointmentTimeZoneDefinitionRecur / StartDisplay / EndDisplay
 *    (2.2.1.41–2.2.1.43): a header with the key name and TZRule structures; the
 *    effective rule carries TZRULE_FLAG_EFFECTIVE_TZREG, in the Recur variant
 *    also TZRULE_FLAG_RECUR_CURRENT_TZREG.
 * Biases follow the Windows convention: UTC = local time + bias. A rule's
 * SYSTEMTIME with wYear 0 is relative: wDay is the week of the month (5 = last),
 * wHour:wMinute the local time of the change.
 *
 * The rule of an IANA zone is derived from its offsets in a given year, and a client's
 * rule is mapped back to the IANA zone with the same rule — the logic the ActiveSync
 * TimeZone shares (@coremail/storage/calendar). Pure module.
 */
import { resolveTzid, type IcalComponent } from '@coremail/core/calendar';
import { ianaForZoneRule, zoneRuleOf, type SystemTime, type ZoneRule } from '@coremail/storage/calendar';
import { BufferReader, WireFormatError } from '../wire/reader.js';
import { BufferWriter } from '../wire/writer.js';

export interface TzRule extends ZoneRule {
  /** wYear of a TZRule: the rule applies from January 1 of this year. */
  year: number;
}
const TZ_MAJOR = 0x02;
const TZ_MINOR = 0x01;
const HEADER_RESERVED = 0x0002;
const RULE_RESERVED = 0x003e;
const FLAG_RECUR_CURRENT = 0x0001;
const FLAG_EFFECTIVE = 0x0002;

function writeSystemTime(w: BufferWriter, t: SystemTime): void {
  for (const v of [t.year, t.month, t.dayOfWeek, t.day, t.hour, t.minute, t.second, t.milliseconds]) w.u16(v);
}

/** PidLidTimeZoneStruct of a rule. */
export function encodeTimeZoneStruct(r: TzRule): Buffer {
  const w = new BufferWriter(48);
  w.i32(r.bias).i32(r.standardBias).i32(r.daylightBias);
  w.u16(r.standardDate.year);
  writeSystemTime(w, r.standardDate);
  w.u16(r.daylightDate.year);
  writeSystemTime(w, r.daylightDate);
  return w.toBuffer();
}

/**
 * PidLidAppointmentTimeZoneDefinition* BLOB: `rules` in ascending wYear order;
 * the one at `effective` is marked (with the recurring-series flag for the Recur property).
 */
export function encodeTimeZoneDefinition(keyName: string, rules: readonly TzRule[], effective: number, recur: boolean): Buffer {
  const w = new BufferWriter(64 + rules.length * 66);
  w.u8(TZ_MAJOR).u8(TZ_MINOR).u16(6 + keyName.length * 2); // cbHeader: Reserved, cchKeyName, KeyName, cRules
  w.u16(HEADER_RESERVED).u16(keyName.length).bytes(Buffer.from(keyName, 'utf16le')).u16(rules.length);
  rules.forEach((r, i) => {
    const flags = i === effective ? FLAG_EFFECTIVE | (recur ? FLAG_RECUR_CURRENT : 0) : 0;
    w.u8(TZ_MAJOR).u8(TZ_MINOR).u16(RULE_RESERVED).u16(flags).u16(r.year);
    w.bytes(Buffer.alloc(14)); // X
    w.i32(r.bias).i32(r.standardBias).i32(r.daylightBias);
    writeSystemTime(w, r.standardDate);
    writeSystemTime(w, r.daylightDate);
  });
  return w.toBuffer();
}

/** The rule of IANA `zone` (UTC for an unknown one) in effect in `year`. */
export function zoneRule(zone: string, year: number): TzRule {
  return { year, ...zoneRuleOf(zone, year) };
}

/**
 * 10.11: whether two IANA zones keep the same rules (offsets and changes) in every year from
 * `fromYear` to `toYear` — equivalent zones under other names (Europe/Berlin, Europe/Paris) are the same.
 */
export function sameZoneRules(a: string, b: string, fromYear: number, toYear: number): boolean {
  if (a === b) return true;
  for (let year = fromYear; year <= toYear; year++) {
    if (JSON.stringify(zoneRuleOf(a, year)) !== JSON.stringify(zoneRuleOf(b, year))) return false;
  }
  return true;
}

// ── Client BLOB → IANA zone (10.11) ─────────────────────────────────────────

function readSystemTime(r: BufferReader): SystemTime {
  const v = Array.from({ length: 8 }, () => r.u16());
  return { year: v[0]!, month: v[1]!, dayOfWeek: v[2]!, day: v[3]!, hour: v[4]!, minute: v[5]!, second: v[6]!, milliseconds: v[7]! };
}

const MAX_RULES = 1024;

/**
 * A PidLidAppointmentTimeZoneDefinition* BLOB (MS-OXOCAL 2.2.1.41.1): the key name and the
 * rule marked effective (the last rule when none is). Throws WireFormatError when malformed.
 */
export function decodeTimeZoneDefinition(buf: Buffer): { keyName: string; rule: TzRule } {
  const r = new BufferReader(buf);
  if (r.u8() !== TZ_MAJOR) throw new WireFormatError('unknown TimeZoneDefinition version');
  r.u8(); // minor version
  const header = r.slice(r.u16());
  header.u16(); // reserved
  const keyName = header.bytes(header.u16() * 2).toString('utf16le');
  const count = header.u16();
  if (count === 0 || count > MAX_RULES) throw new WireFormatError('TimeZoneDefinition without rules');
  let effective: TzRule | null = null;
  let last: TzRule | null = null;
  for (let i = 0; i < count; i++) {
    if (r.u8() !== TZ_MAJOR) throw new WireFormatError('unknown TZRule version');
    r.u8(); r.u16(); // minor version, reserved
    const flags = r.u16();
    const year = r.u16();
    r.bytes(14); // X
    const bias = r.i32();
    const standardBias = r.i32();
    const daylightBias = r.i32();
    const standardDate = readSystemTime(r);
    const daylightDate = readSystemTime(r);
    last = { year, bias, standardBias, daylightBias, standardDate, daylightDate };
    if (flags & FLAG_EFFECTIVE) effective = last;
  }
  return { keyName, rule: (effective ?? last)! };
}

/** The IANA zone of a client's time zone definition (its key name — IANA or Windows —, else its rule in `year`). */
export function ianaOfTimeZoneDefinition(buf: Buffer, year: number, hints: ReadonlyArray<string | null> = []): string | null {
  const { keyName, rule } = decodeTimeZoneDefinition(buf);
  const named = keyName ? resolveTzid(keyName) : null;
  return ianaForZoneRule(rule, year, named ? [named] : [], [...hints, named]);
}

// ── VTIMEZONE (10.11 meetings) ───────────────────────────────────────────────

const WEEKDAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const pad = (n: number, w = 2): string => String(Math.abs(n)).padStart(w, '0');
/** A UTC offset in minutes as ±HHMM. */
const offset = (min: number): string => `${min < 0 ? '-' : '+'}${pad(Math.trunc(Math.abs(min) / 60))}${pad(Math.abs(min) % 60)}`;

/** The day of month of a relative SYSTEMTIME (wDay = week, 5 = last) in `year`. */
function onsetDay(t: SystemTime, year: number): number {
  const first = new Date(Date.UTC(year, t.month - 1, 1)).getUTCDay();
  let day = 1 + ((t.dayOfWeek - first + 7) % 7) + (t.day - 1) * 7;
  const last = new Date(Date.UTC(year, t.month, 0)).getUTCDate();
  while (day > last) day -= 7;
  return day;
}

/** STANDARD / DAYLIGHT of a rule: DTSTART in 1601, a yearly RRULE (MS-OXCICAL VTIMEZONE export of PidLidTimeZoneStruct). */
function observance(name: string, t: SystemTime, from: number, to: number): IcalComponent {
  const week = t.day >= 5 ? -1 : t.day;
  return {
    name,
    properties: [
      { name: 'DTSTART', params: {}, value: `1601${pad(t.month)}${pad(onsetDay(t, 1601))}T${pad(t.hour)}${pad(t.minute)}00` },
      { name: 'RRULE', params: {}, value: `FREQ=YEARLY;BYDAY=${week}${WEEKDAY[t.dayOfWeek]};BYMONTH=${t.month}` },
      { name: 'TZOFFSETFROM', params: {}, value: offset(from) },
      { name: 'TZOFFSETTO', params: {}, value: offset(to) },
    ],
    components: [],
  };
}

/**
 * The VTIMEZONE of IANA `zone` (its rule in `year`; TZID = the zone name) for a calendar
 * object sent to other systems (RFC 5545 3.6.5: every TZID needs one).
 */
export function vtimezoneOf(zone: string, year: number): IcalComponent {
  const r = zoneRule(zone, year);
  // Windows biases: UTC = local + bias
  const std = -(r.bias + r.standardBias);
  const dst = -(r.bias + r.daylightBias);
  const tzid = { name: 'TZID', params: {}, value: zone };
  if (!r.daylightDate.month || !r.standardDate.month) {
    const fixed: IcalComponent = {
      name: 'STANDARD',
      properties: [
        { name: 'DTSTART', params: {}, value: '16010101T000000' },
        { name: 'TZOFFSETFROM', params: {}, value: offset(std) }, { name: 'TZOFFSETTO', params: {}, value: offset(std) },
      ],
      components: [],
    };
    return { name: 'VTIMEZONE', properties: [tzid], components: [fixed] };
  }
  return {
    name: 'VTIMEZONE', properties: [tzid],
    components: [observance('STANDARD', r.standardDate, dst, std), observance('DAYLIGHT', r.daylightDate, std, dst)],
  };
}
