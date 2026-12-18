/**
 * PidLidGlobalObjectId / PidLidCleanGlobalObjectId (MS-OXOCAL 2.2.1.27,
 * 2.2.1.28) from an iCalendar UID (MS-OXCICAL 2.1.3.1.1.20.26):
 *
 *   Byte Array ID (16) | YH YL M D (instance date, year big-endian) |
 *   Creation Time (8) | X (8) | Size (4, LE) | Data
 *
 * A UID that is the hex form of such a BLOB (EncodedGlobalId) is decoded; any
 * other UID (ThirdPartyGlobalId) becomes Data = "vCal-Uid" 01 00 00 00 + its
 * UTF-8 bytes, with zero Creation Time and X. The clean variant has a zero
 * instance date. Pure module.
 */
const BYTE_ARRAY_ID = Buffer.from('040000008200e00074c5b7101a82e008', 'hex');
const THIRD_PARTY_PREFIX = Buffer.from('7643616c2d55696401000000', 'hex');
const HEADER_BYTES = 40;

export interface InstanceDate { year: number; month: number; day: number }

function encodedGlobalId(uid: string): Buffer | null {
  if (uid.length < 82 || uid.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(uid)) return null;
  const b = Buffer.from(uid, 'hex');
  return b.subarray(0, 16).equals(BYTE_ARRAY_ID) ? b : null;
}

/** The instance date stored in an encoded UID, if it is a date from 1601 to 4500. */
function dateOf(b: Buffer): InstanceDate | null {
  const year = b.readUInt16BE(16);
  const month = b[18]!;
  const day = b[19]!;
  if (year < 1601 || year > 4500 || month < 1 || month > 12 || day < 1) return null;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate() ? { year, month, day } : null;
}

/**
 * The Global Object ID of `uid`; `instance` is the original date of an exception
 * (null: the series or a single appointment, unless an encoded UID carries one).
 */
export function globalObjectId(uid: string, instance: InstanceDate | null): Buffer {
  const encoded = encodedGlobalId(uid);
  const date = (encoded ? dateOf(encoded) : null) ?? instance;
  const head = Buffer.alloc(HEADER_BYTES);
  BYTE_ARRAY_ID.copy(head, 0);
  if (date) {
    head.writeUInt16BE(date.year, 16);
    head[18] = date.month;
    head[19] = date.day;
  }
  if (encoded) {
    encoded.copy(head, 20, 20, HEADER_BYTES); // Creation Time, X, Size
    return Buffer.concat([head, encoded.subarray(HEADER_BYTES)]);
  }
  const data = Buffer.concat([THIRD_PARTY_PREFIX, Buffer.from(uid, 'utf8')]);
  head.writeUInt32LE(data.length, 36);
  return Buffer.concat([head, data]);
}

/** 10.11: the instance date of a PidLidGlobalObjectId (null: none, the series or a single appointment). */
export function instanceDateOf(b: Buffer): InstanceDate | null {
  return b.length >= HEADER_BYTES && b.subarray(0, 16).equals(BYTE_ARRAY_ID) ? dateOf(b) : null;
}

/** PidLidCleanGlobalObjectId: the same BLOB with a zero instance date. */
export function cleanGlobalObjectId(uid: string): Buffer {
  const b = globalObjectId(uid, null);
  b.fill(0, 16, 20);
  return b;
}

/**
 * The iCalendar UID of a client's PidLidGlobalObjectId / PidLidCleanGlobalObjectId
 * (MS-OXCICAL 2.1.3.1.1.20.26, export): the UTF-8 text after a "vCal-Uid" prefix,
 * else the BLOB with a zero instance date as upper-case hex. Null for a BLOB that is
 * not a Global Object ID.
 */
export function uidOfGlobalObjectId(b: Buffer): string | null {
  if (b.length < HEADER_BYTES || !b.subarray(0, 16).equals(BYTE_ARRAY_ID)) return null;
  const size = b.readUInt32LE(36);
  if (HEADER_BYTES + size > b.length) return null;
  const data = b.subarray(HEADER_BYTES, HEADER_BYTES + size);
  if (data.length > THIRD_PARTY_PREFIX.length && data.subarray(0, THIRD_PARTY_PREFIX.length).equals(THIRD_PARTY_PREFIX)) {
    return data.subarray(THIRD_PARTY_PREFIX.length).toString('utf8') || null;
  }
  const clean = Buffer.from(b.subarray(0, HEADER_BYTES + size));
  clean.fill(0, 16, 20);
  return clean.toString('hex').toUpperCase();
}
