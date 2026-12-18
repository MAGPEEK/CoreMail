/**
 * [MS-ASDTYPE] 2.7.4 TimeZone of a calendar item (pure): base64 of a 172-byte structure
 *
 *   Bias          int32 LE   minutes, UTC = local time + Bias (Berlin: -60)
 *   StandardName  32 WCHAR   UTF-16LE, NUL padded
 *   StandardDate  SYSTEMTIME change to standard time
 *   StandardBias  int32      added to Bias during standard time (0)
 *   DaylightName  32 WCHAR
 *   DaylightDate  SYSTEMTIME change to daylight saving time
 *   DaylightBias  int32      added to Bias during daylight saving time (-60)
 *
 * SYSTEMTIME = 8 × uint16: wYear, wMonth, wDayOfWeek (0 = Sunday), wDay, wHour, wMinute,
 * wSecond, wMilliseconds. wYear 0 is a yearly rule: wDay is the week of the month (1–4,
 * 5 = last), wHour:wMinute the local time of the change (before the change). wMonth 0 =
 * no daylight saving time.
 *
 * The rule logic (IANA zone ↔ rule) is shared with MAPI in @coremail/storage/calendar.
 */
import { isValidTimeZone } from '@coremail/core/calendar';
import { ianaForZoneRule, zoneRuleOf, type SystemTime, type ZoneRule } from '@coremail/storage/calendar';

export type { SystemTime } from '@coremail/storage/calendar';

export interface EasTimeZone extends ZoneRule {
  standardName: string;
  daylightName: string;
}

const SIZE = 172;
const NAME_CHARS = 32;

// ─── Binary form ─────────────────────────────────────────────────────────────

function writeName(buf: Buffer, at: number, name: string): void {
  buf.write(Array.from(name).slice(0, NAME_CHARS - 1).join(''), at, NAME_CHARS * 2, 'utf16le');
}

function readName(buf: Buffer, at: number): string {
  const s = buf.toString('utf16le', at, at + NAME_CHARS * 2);
  const nul = s.indexOf('\0');
  return (nul < 0 ? s : s.slice(0, nul)).trim();
}

function writeSystemTime(buf: Buffer, at: number, t: SystemTime): void {
  [t.year, t.month, t.dayOfWeek, t.day, t.hour, t.minute, t.second, t.milliseconds]
    .forEach((v, i) => buf.writeUInt16LE(v, at + i * 2));
}

function readSystemTime(buf: Buffer, at: number): SystemTime {
  const v = (i: number) => buf.readUInt16LE(at + i * 2);
  return { year: v(0), month: v(1), dayOfWeek: v(2), day: v(3), hour: v(4), minute: v(5), second: v(6), milliseconds: v(7) };
}

export function encodeTimeZone(tz: EasTimeZone): string {
  const buf = Buffer.alloc(SIZE);
  buf.writeInt32LE(tz.bias, 0);
  writeName(buf, 4, tz.standardName);
  writeSystemTime(buf, 68, tz.standardDate);
  buf.writeInt32LE(tz.standardBias, 84);
  writeName(buf, 88, tz.daylightName);
  writeSystemTime(buf, 152, tz.daylightDate);
  buf.writeInt32LE(tz.daylightBias, 168);
  return buf.toString('base64');
}

/** Null when the value is not a 172-byte structure. */
export function decodeTimeZone(b64: string): EasTimeZone | null {
  const buf = Buffer.from(b64.trim(), 'base64');
  if (buf.length !== SIZE) return null;
  return {
    bias: buf.readInt32LE(0),
    standardName: readName(buf, 4),
    standardDate: readSystemTime(buf, 68),
    standardBias: buf.readInt32LE(84),
    daylightName: readName(buf, 88),
    daylightDate: readSystemTime(buf, 152),
    daylightBias: buf.readInt32LE(168),
  };
}

// ─── IANA zone ↔ structure ───────────────────────────────────────────────────

/** The structure of IANA `zone` (or UTC for an unknown one) with the rules in effect in `year`. */
export function timeZoneOf(zone: string, year: number): EasTimeZone {
  const name = isValidTimeZone(zone) ? zone : 'UTC';
  return { ...zoneRuleOf(name, year), standardName: name, daylightName: name };
}

/**
 * The IANA zone with the offsets and change rules of `device` in `year`; candidates in
 * order: `hints` (e.g. the user's zone), the structure's names (IANA or Windows names),
 * a fixed `Etc/GMT±h` zone, every zone of the runtime. Null when none matches.
 */
export function ianaForTimeZone(device: EasTimeZone, year: number, hints: ReadonlyArray<string | null> = []): string | null {
  return ianaForZoneRule(device, year, [device.standardName, device.daylightName], hints);
}

/** The standard-time UTC offset of a structure in minutes (local = UTC + offset). */
export function standardOffsetMinutes(device: EasTimeZone): number {
  return -(device.bias + device.standardBias);
}
