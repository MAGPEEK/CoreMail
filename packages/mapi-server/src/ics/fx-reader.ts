/**
 * 10.11.1: incremental reader of a FastTransfer stream a client uploads
 * (RopFastTransferDestinationPutBuffer, MS-OXCFXICS 2.2.4.1). The stream comes
 * in buffers that may split it between two atoms or inside a variable-size
 * value (2.2.4.1); the reader turns each buffer into the markers and property
 * values it completes and keeps the rest:
 *  - an unfinished atom (or a whole multi-valued value) in a small pending
 *    buffer (MAX_PENDING_BYTES);
 *  - an unfinished single variable-size value in a buffer of its declared
 *    length, allocated once and only within the byte allowance of the caller.
 * Hostile input fails with FxFormatError (unknown type, missing terminator in a
 * name, counts beyond the limits) or FxMemoryError (a value larger than the allowance).
 *
 * Values: PtypBoolean is 2 bytes, PtypString / PtypString8 and code page string
 * types (0x8000 | code page, 2.2.4.1.1.1) are read as JS strings (their tag
 * becomes PtypString), terminators are dropped. Pure module.
 */
import { ALL_MARKERS } from './fx-stream.js';
import { fromFileTime, type PropValue } from '../props/values.js';
import { NameKind, type PropertyName } from '../props/named.js';
import { MULTI_VALUE_FLAG, PropType, propIdOf, tag as makeTag } from '../props/tags.js';

export type FxToken =
  | { kind: 'marker'; marker: number }
  | { kind: 'prop'; tag: number; name: PropertyName | null; value: PropValue };

export class FxFormatError extends Error {
  constructor(message: string) { super(message); this.name = 'FxFormatError'; }
}
export class FxMemoryError extends Error {
  constructor(message: string) { super(message); this.name = 'FxMemoryError'; }
}

/** An unfinished atom sequence (or multi-valued value) the reader keeps between buffers. */
export const MAX_PENDING_BYTES = 256 * 1024;
/** Values of one multi-valued property. */
export const MAX_MULTI_VALUES = 0x10000;
/** A named property's name (UTF-16 with terminator). */
const MAX_NAME_BYTES = 512;
const FIRST_NAMED_ID = 0x8000;
const CODEPAGE_FLAG = 0x8000;
const CP_UNICODE = 1200;
const CP_UTF8 = 65001;

const FIXED: Record<number, number> = {
  [PropType.Integer16]: 2, [PropType.Integer32]: 4, [PropType.Floating32]: 4, [PropType.Floating64]: 8,
  [PropType.Currency]: 8, [PropType.FloatingTime]: 8, [PropType.ErrorCode]: 4, [PropType.Boolean]: 2,
  [PropType.Integer64]: 8, [PropType.Time]: 8, [PropType.Guid]: 16,
};

const isCodePage = (type: number): boolean => (type & CODEPAGE_FLAG) !== 0;
const isVariable = (type: number): boolean =>
  isCodePage(type) || type === PropType.String || type === PropType.String8 || type === PropType.Binary
  || type === PropType.ServerId || type === PropType.Object;

function fixedValue(type: number, b: Buffer, p: number): PropValue {
  switch (type) {
    case PropType.Integer16: return b.readUInt16LE(p);
    case PropType.Integer32: case PropType.ErrorCode: return b.readUInt32LE(p);
    case PropType.Floating32: return b.readFloatLE(p);
    case PropType.Floating64: case PropType.FloatingTime: return b.readDoubleLE(p);
    case PropType.Currency: case PropType.Integer64: return b.readBigInt64LE(p);
    case PropType.Boolean: return b.readUInt16LE(p) !== 0;
    case PropType.Time: return fromFileTime(b.readBigUInt64LE(p));
    default: return Buffer.from(b.subarray(p, p + 16)); // PtypGuid
  }
}

/** A string without its terminator (a value without one is taken as it is). */
function text(bytes: Buffer, encoding: 'utf16le' | 'utf8' | 'latin1'): string {
  if (encoding === 'utf16le') {
    if (bytes.length % 2 !== 0) throw new FxFormatError('UTF-16 string value with an odd byte count');
    const end = bytes.length >= 2 && bytes.readUInt16LE(bytes.length - 2) === 0 ? bytes.length - 2 : bytes.length;
    return bytes.toString('utf16le', 0, end);
  }
  const end = bytes.length >= 1 && bytes[bytes.length - 1] === 0 ? bytes.length - 1 : bytes.length;
  return bytes.toString(encoding, 0, end);
}

function variableValue(type: number, bytes: Buffer): PropValue {
  if (type === PropType.String) return text(bytes, 'utf16le');
  if (type === PropType.String8) return text(bytes, 'latin1');
  if (isCodePage(type)) {
    const cp = type & ~CODEPAGE_FLAG;
    // shortcut: code pages other than Unicode and UTF-8 are read as Latin-1; desktop clients upload 1200 (ForUpload).
    return text(bytes, cp === CP_UNICODE ? 'utf16le' : cp === CP_UTF8 ? 'utf8' : 'latin1');
  }
  if (type === PropType.Object) return null;
  return Buffer.from(bytes);
}

/** The tag a value is kept under: strings of any encoding are PtypString. */
function storedTag(t: number): number {
  const type = t & 0xffff;
  if (isCodePage(type) || type === PropType.String8) return makeTag(propIdOf(t), PropType.String);
  if (type === PropType.MultipleString8) return makeTag(propIdOf(t), PropType.MultipleString);
  return t;
}

interface OpenValue { tag: number; name: PropertyName | null; type: number; buf: Buffer; filled: number }

export class FxReader {
  private pending: Buffer = Buffer.alloc(0);
  private open: OpenValue | null = null;
  private allowance = 0;

  /** No unfinished atom or value: the stream ends here cleanly. */
  get atBoundary(): boolean { return this.open === null && this.pending.length === 0; }
  /** Bytes held for unfinished atoms and values. */
  get heldBytes(): number { return this.pending.length + (this.open?.buf.length ?? 0); }

  /**
   * The tokens `chunk` completes. `allowance`: bytes the values of this chunk
   * may occupy (the session's memory budget); FxMemoryError beyond it.
   */
  read(chunk: Buffer, allowance: number): FxToken[] {
    this.allowance = allowance;
    const out: FxToken[] = [];
    const data = this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk;
    let pos = 0;
    while (pos < data.length) {
      const v = this.open;
      if (v) {
        const n = Math.min(data.length - pos, v.buf.length - v.filled);
        data.copy(v.buf, v.filled, pos, pos + n);
        v.filled += n;
        pos += n;
        if (v.filled === v.buf.length) {
          out.push({ kind: 'prop', tag: storedTag(v.tag), name: v.name, value: variableValue(v.type, v.buf) });
          this.open = null;
        }
        continue;
      }
      const used = this.token(data, pos, out);
      if (used === 0) break;
      pos += used;
    }
    if (data.length - pos > MAX_PENDING_BYTES) throw new FxFormatError('unfinished atom larger than the reader keeps');
    this.pending = Buffer.from(data.subarray(pos));
    return out;
  }

  private take(bytes: number): void {
    if (bytes > this.allowance) throw new FxMemoryError(`value of ${bytes} bytes exceeds the session memory budget`);
    this.allowance -= bytes;
  }

  /** Reads one token at `pos`; 0 = not complete yet. */
  private token(b: Buffer, pos: number, out: FxToken[]): number {
    const end = b.length;
    if (end - pos < 4) return 0;
    const t = b.readUInt32LE(pos);
    let p = pos + 4;
    if (ALL_MARKERS.has(t)) {
      out.push({ kind: 'marker', marker: t });
      return 4;
    }
    let name: PropertyName | null = null;
    if (propIdOf(t) >= FIRST_NAMED_ID) {
      if (end - p < 17) return 0;
      const guid = Buffer.from(b.subarray(p, p + 16));
      const kind = b[p + 16]!;
      p += 17;
      if (kind === NameKind.Lid) {
        if (end - p < 4) return 0;
        name = { kind, guid, lid: b.readUInt32LE(p) };
        p += 4;
      } else if (kind === NameKind.Name) {
        let z = p;
        while (z + 1 < end && z - p < MAX_NAME_BYTES && b.readUInt16LE(z) !== 0) z += 2;
        if (z - p >= MAX_NAME_BYTES) throw new FxFormatError('named property name too long');
        if (z + 1 >= end) return 0;
        name = { kind, guid, name: b.toString('utf16le', p, z) };
        p = z + 2;
      } else {
        throw new FxFormatError(`unknown named property kind 0x${kind.toString(16)}`);
      }
    }
    const type = t & 0xffff;
    const size = FIXED[type];
    if (size !== undefined) {
      if (end - p < size) return 0;
      this.take(8);
      out.push({ kind: 'prop', tag: t, name, value: fixedValue(type, b, p) });
      return p + size - pos;
    }
    if (type & MULTI_VALUE_FLAG && !isCodePage(type)) {
      const used = this.multi(b, p, t, name, out);
      return used === 0 ? 0 : used - pos;
    }
    if (!isVariable(type)) throw new FxFormatError(`property type 0x${type.toString(16)} cannot be read`);
    if (end - p < 4) return 0;
    const length = b.readUInt32LE(p);
    p += 4;
    this.take(length);
    if (end - p >= length) {
      out.push({ kind: 'prop', tag: storedTag(t), name, value: variableValue(type, b.subarray(p, p + length)) });
      return p + length - pos;
    }
    // A large value: the rest of it arrives in the next buffers.
    const buf = Buffer.allocUnsafe(length);
    b.copy(buf, 0, p, end);
    this.open = { tag: t, name, type, buf, filled: end - p };
    return end - pos;
  }

  /** A whole multi-valued value (count, then fixed values or length-prefixed ones); 0 = not complete. */
  private multi(b: Buffer, start: number, t: number, name: PropertyName | null, out: FxToken[]): number {
    const end = b.length;
    const single = (t & 0xffff) & ~MULTI_VALUE_FLAG;
    const size = FIXED[single];
    if (size === undefined && !isVariable(single)) throw new FxFormatError(`property type 0x${(t & 0xffff).toString(16)} cannot be read`);
    let p = start;
    if (end - p < 4) return 0;
    const count = b.readUInt32LE(p);
    p += 4;
    if (count > MAX_MULTI_VALUES) throw new FxFormatError(`multi-valued property with ${count} values`);
    const values: PropValue[] = [];
    for (let i = 0; i < count; i++) {
      if (size !== undefined) {
        if (end - p < size) return 0;
        values.push(fixedValue(single, b, p));
        p += size;
        continue;
      }
      if (end - p < 4) return 0;
      const length = b.readUInt32LE(p);
      p += 4;
      if (end - p < length) return 0;
      values.push(variableValue(single, b.subarray(p, p + length)));
      p += length;
    }
    this.take(p - start);
    out.push({ kind: 'prop', tag: storedTag(t), name, value: values as unknown as PropValue });
    return p;
  }
}
