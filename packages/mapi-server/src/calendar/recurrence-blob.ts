/**
 * PidLidAppointmentRecur (MS-OXOCAL 2.2.1.44): the AppointmentRecurrencePattern
 * BLOB — a RecurrencePattern (2.2.1.44.1) followed by the exception data
 * (ExceptionInfo 2.2.1.44.2, ExtendedException 2.2.1.44.4). All fields
 * little-endian. Dates are minutes since midnight 1601-01-01 in the series'
 * time zone (the one PidLidTimeZoneStruct describes). Pure module.
 *
 * 10.11: decodeAppointmentRecur reads a client's BLOB back (every ExceptionInfo field and
 * the reserved blocks of 2.2.1.44.2–5 are honoured, every length is bounds-checked); it
 * throws WireFormatError for a malformed BLOB.
 */
import { BufferReader, WireFormatError } from '../wire/reader.js';
import { BufferWriter } from '../wire/writer.js';
import { toLatin1 } from '../props/values.js';

export const RecurFrequency = { Daily: 0x200a, Weekly: 0x200b, Monthly: 0x200c, Yearly: 0x200d } as const;
export const PatternType = { Day: 0x0000, Week: 0x0001, Month: 0x0002, MonthNth: 0x0003, MonthEnd: 0x0004 } as const;
export const EndType = { EndDate: 0x2021, Count: 0x2022, Never: 0x2023 } as const;

/** EndDate of a series without end (2.2.1.44.1). */
export const NO_END_DATE = 0x5ae980df;
/** OccurrenceCount of a series without end (2.2.1.44.1 OccurrenceCount). */
export const NO_END_COUNT = 0x0a;

const READER_VERSION = 0x3004;
const WRITER_VERSION = 0x3004;
const READER_VERSION_2 = 0x3006;
/** 0x3009: every ExtendedException carries a ChangeHighlight (2.2.1.44.3). */
const WRITER_VERSION_2 = 0x3009;

/** OverrideFlags of an ExceptionInfo (2.2.1.44.2), in the order of their fields. */
const ARO_SUBJECT = 0x0001;
const ARO_MEETINGTYPE = 0x0002;
const ARO_REMINDERDELTA = 0x0004;
const ARO_REMINDER = 0x0008;
const ARO_LOCATION = 0x0010;
const ARO_BUSYSTATUS = 0x0020;
const ARO_ATTACHMENT = 0x0040;
const ARO_SUBTYPE = 0x0080;
const ARO_APPTCOLOR = 0x0100;
/** A BLOB larger than this is refused (a series with every instance an exception stays far below). */
const MAX_BLOB_BYTES = 4 * 1024 * 1024;

/** One modified instance (ExceptionInfo + ExtendedException); times in local minutes since 1601. */
export interface ExceptionModel {
  startMin: number;
  endMin: number;
  originalStartMin: number;
  /** Only when it differs from the series (ARO_SUBJECT). */
  subject?: string;
  /** Only when it differs from the series (ARO_LOCATION). */
  location?: string;
  /** Only when it differs from the series (ARO_BUSYSTATUS). */
  busyStatus?: number;
  /** Decoded only (ARO_REMINDERDELTA / ARO_REMINDER / ARO_SUBTYPE): PidLidReminderDelta, PidLidReminderSet, PidLidAppointmentSubType. */
  reminderDelta?: number;
  reminderSet?: boolean;
  subType?: boolean;
}

export interface RecurrenceModel {
  recurFrequency: number;
  patternType: number;
  firstDateTime: number;
  period: number;
  /** PatternTypeSpecific: Week → [day mask]; Month/MonthEnd → [day]; MonthNth → [day mask, N]; Day → []. */
  patternSpecific: number[];
  endType: number;
  occurrenceCount: number;
  firstDow: number;
  /** Original dates (local midnight) of deleted and of modified instances. */
  deletedInstanceDates: number[];
  /** New dates (local midnight) of modified instances. */
  modifiedInstanceDates: number[];
  startDate: number;
  endDate: number;
  startTimeOffset: number;
  endTimeOffset: number;
  exceptions: ExceptionModel[];
}

const ascending = (v: Iterable<number>): number[] => [...v].sort((a, b) => a - b);

/**
 * 2.2.1.44.1 / 2.2.1.44.5: DeletedInstanceDates holds each original date once (an EXDATE and an
 * override of the same day are one entry); ModifiedInstanceDates holds exactly one new date per
 * exception — two exceptions moved onto the same day are two entries (ExceptionCount MUST equal
 * ModifiedInstanceCount; "no duplicates" is only a SHOULD).
 */
export function encodeAppointmentRecur(m: RecurrenceModel): Buffer {
  const w = new BufferWriter(256);
  w.u16(READER_VERSION).u16(WRITER_VERSION).u16(m.recurFrequency).u16(m.patternType).u16(0); // CalendarType Gregorian
  w.u32(m.firstDateTime).u32(m.period).u32(0); // SlidingFlag
  for (const v of m.patternSpecific) w.u32(v);
  w.u32(m.endType).u32(m.occurrenceCount).u32(m.firstDow);
  const deleted = ascending(new Set(m.deletedInstanceDates));
  const modified = ascending(m.modifiedInstanceDates);
  w.u32(deleted.length);
  for (const d of deleted) w.u32(d);
  w.u32(modified.length);
  for (const d of modified) w.u32(d);
  w.u32(m.startDate).u32(m.endDate);

  w.u32(READER_VERSION_2).u32(WRITER_VERSION_2).u32(m.startTimeOffset).u32(m.endTimeOffset);
  const exceptions = [...m.exceptions].sort((a, b) => a.startMin - b.startMin);
  w.u16(exceptions.length);
  for (const e of exceptions) {
    const flags = (e.subject !== undefined ? ARO_SUBJECT : 0) | (e.location !== undefined ? ARO_LOCATION : 0)
      | (e.busyStatus !== undefined ? ARO_BUSYSTATUS : 0);
    w.u32(e.startMin).u32(e.endMin).u32(e.originalStartMin).u16(flags);
    if (e.subject !== undefined) writeAnsi(w, e.subject);
    if (e.location !== undefined) writeAnsi(w, e.location);
    if (e.busyStatus !== undefined) w.u32(e.busyStatus);
  }
  w.u32(0); // ReservedBlock1Size
  for (const e of exceptions) {
    w.u32(4).u32(0); // ChangeHighlight: size, PidLidChangeHighlight 0
    w.u32(0); // ReservedBlockEE1Size
    if (e.subject === undefined && e.location === undefined) continue;
    w.u32(e.startMin).u32(e.endMin).u32(e.originalStartMin);
    if (e.subject !== undefined) writeWide(w, e.subject);
    if (e.location !== undefined) writeWide(w, e.location);
    w.u32(0); // ReservedBlockEE2Size
  }
  w.u32(0); // ReservedBlock2Size
  return w.toBuffer();
}

/** SubjectLength (bytes + 1), SubjectLength2 (bytes), the 8-bit string without terminator. */
function writeAnsi(w: BufferWriter, s: string): void {
  const b = Buffer.from(toLatin1(s), 'latin1');
  w.u16(b.length + 1).u16(b.length).bytes(b);
}

/** Character count, then the UTF-16 string without terminator. */
function writeWide(w: BufferWriter, s: string): void {
  w.u16(s.length).bytes(Buffer.from(s, 'utf16le'));
}

/** A decoded BLOB: the model plus the fields the encoder fixes. */
export interface DecodedRecurrence extends RecurrenceModel {
  calendarType: number;
  slidingFlag: number;
}

/** Bytes of a length-prefixed reserved block, skipped. */
function skipBlock(r: BufferReader): void {
  const n = r.u32();
  if (n > r.remaining) throw new WireFormatError(`reserved block of ${n} bytes past end`);
  r.bytes(n);
}

function readAnsi(r: BufferReader): string {
  const length = r.u16();
  const length2 = r.u16();
  if (length !== length2 + 1) throw new WireFormatError('ExceptionInfo string lengths disagree');
  return r.bytes(length2).toString('latin1');
}

const readWide = (r: BufferReader): string => r.bytes(r.u16() * 2).toString('utf16le');

/** PidLidAppointmentRecur of a client (MS-OXOCAL 2.2.1.44.5). Throws WireFormatError when malformed. */
export function decodeAppointmentRecur(buf: Buffer): DecodedRecurrence {
  if (buf.length > MAX_BLOB_BYTES) throw new WireFormatError('PidLidAppointmentRecur too large');
  const r = new BufferReader(buf);
  if (r.u16() !== READER_VERSION || r.u16() !== WRITER_VERSION) throw new WireFormatError('unknown RecurrencePattern version');
  const recurFrequency = r.u16();
  const patternType = r.u16();
  const calendarType = r.u16();
  const firstDateTime = r.u32();
  const period = r.u32();
  const slidingFlag = r.u32();
  let patternSpecific: number[];
  switch (patternType) {
    case PatternType.Day: patternSpecific = []; break;
    case PatternType.Week: case PatternType.Month: case PatternType.MonthEnd: case 0x000a: case 0x000c: patternSpecific = [r.u32()]; break;
    case PatternType.MonthNth: case 0x000b: patternSpecific = [r.u32(), r.u32()]; break;
    default: throw new WireFormatError(`unknown PatternType ${patternType}`);
  }
  const endType = r.u32();
  const occurrenceCount = r.u32();
  const firstDow = r.u32();
  const list = (): number[] => {
    const n = r.u32();
    if (n * 4 > r.remaining) throw new WireFormatError('instance date list past end');
    return Array.from({ length: n }, () => r.u32());
  };
  const deletedInstanceDates = list();
  const modifiedInstanceDates = list();
  const startDate = r.u32();
  const endDate = r.u32();
  if (r.u32() !== READER_VERSION_2) throw new WireFormatError('unknown ReaderVersion2');
  const writerVersion2 = r.u32();
  const startTimeOffset = r.u32();
  const endTimeOffset = r.u32();
  const count = r.u16();
  if (count !== modifiedInstanceDates.length) throw new WireFormatError('ExceptionCount differs from ModifiedInstanceCount');
  const exceptions: Array<ExceptionModel & { flags: number }> = [];
  for (let i = 0; i < count; i++) {
    const e: ExceptionModel & { flags: number } = { startMin: r.u32(), endMin: r.u32(), originalStartMin: r.u32(), flags: r.u16() };
    if (e.flags & ARO_SUBJECT) e.subject = readAnsi(r);
    if (e.flags & ARO_MEETINGTYPE) r.u32();
    if (e.flags & ARO_REMINDERDELTA) e.reminderDelta = r.i32();
    if (e.flags & ARO_REMINDER) e.reminderSet = r.u32() !== 0;
    if (e.flags & ARO_LOCATION) e.location = readAnsi(r);
    if (e.flags & ARO_BUSYSTATUS) e.busyStatus = r.u32();
    if (e.flags & ARO_ATTACHMENT) r.u32();
    if (e.flags & ARO_SUBTYPE) e.subType = r.u32() !== 0;
    if (e.flags & ARO_APPTCOLOR) r.u32();
    exceptions.push(e);
  }
  skipBlock(r); // ReservedBlock1
  for (const e of exceptions) {
    if (writerVersion2 >= 0x3009) skipBlock(r); // ChangeHighlight (size, value, reserved)
    skipBlock(r); // ReservedBlockEE1
    if (e.flags & (ARO_SUBJECT | ARO_LOCATION)) {
      r.u32(); r.u32(); r.u32(); // StartDateTime, EndDateTime, OriginalStartDate (as in the ExceptionInfo)
      if (e.flags & ARO_SUBJECT) e.subject = readWide(r);
      if (e.flags & ARO_LOCATION) e.location = readWide(r);
      skipBlock(r); // ReservedBlockEE2
    }
  }
  skipBlock(r); // ReservedBlock2
  return {
    recurFrequency, patternType, calendarType, firstDateTime, period, slidingFlag, patternSpecific, endType, occurrenceCount, firstDow,
    deletedInstanceDates, modifiedInstanceDates, startDate, endDate, startTimeOffset, endTimeOffset,
    exceptions: exceptions.map(({ flags: _f, ...e }) => e),
  };
}
