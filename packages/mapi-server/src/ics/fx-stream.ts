/**
 * FastTransfer stream lexical layer (MS-OXCFXICS 2.2.4.1): markers and
 * propValue elements as a list of atoms. An atom is a marker, a property
 * definition (type + id), a fixed-size value or a length; a variable-size
 * value may be split anywhere, an atom never (2.2.4.1, the split rules of
 * RopFastTransferSourceGetBuffer).
 *
 * Serialization as in MS-OXCDATA except (2.2.4.1.3): PtypBoolean is 2 bytes,
 * strings carry their terminating null (counted in the length), PtypBinary /
 * PtypString lengths and multi-value counts are 32 bits. A named property
 * (ID ≥ 0x8000) is written only by a writer that can name it (10.11:
 * appointments, FAI messages): its propDef carries the property set and the
 * dispid or name (2.2.4.1.1 namedPropInfo) in the same atom; otherwise it is
 * skipped. Pure module.
 */
import { BufferWriter } from '../wire/writer.js';
import { PropType, propIdOf, propTypeOf, MULTI_VALUE_FLAG } from '../props/tags.js';
import { isPropError, toFileTime, toLatin1, type PropError, type PropValue } from '../props/values.js';
import { NameKind, type PropertyName } from '../props/named.js';
import { MAX_NAMED_PROP_DEF } from './transfer.js';

/** A piece of the stream; `splittable` = the inside of a variable-size value. */
export interface FxPiece { bytes: Buffer; splittable: boolean }

/** Markers (MS-OXCFXICS 2.2.4.1.4). */
export const Marker = {
  StartRecip: 0x40030003,
  EndToRecip: 0x40040003,
  NewAttach: 0x40000003,
  EndAttach: 0x400e0003,
  StartEmbed: 0x40010003,
  EndEmbed: 0x40020003,
  IncrSyncChg: 0x40120003,
  IncrSyncDel: 0x40130003,
  IncrSyncEnd: 0x40140003,
  IncrSyncMessage: 0x40150003,
  IncrSyncRead: 0x402f0003,
  IncrSyncStateBegin: 0x403a0003,
  IncrSyncStateEnd: 0x403b0003,
  // 10.11.1: folders and messages of the FastTransfer copy operations
  StartTopFld: 0x40090003,
  StartSubFld: 0x400a0003,
  EndFolder: 0x400b0003,
  StartMessage: 0x400c0003,
  EndMessage: 0x400d0003,
  StartFAIMsg: 0x40100003,
} as const;

/** 10.11.1: every marker of 2.2.4.1.4 (a reader must not take one for a property). */
export const ALL_MARKERS: ReadonlySet<number> = new Set<number>([
  ...Object.values(Marker),
  0x407d0003, // IncrSyncChgPartial
  0x4074000b, // IncrSyncProgressMode
  0x4075000b, // IncrSyncProgressPerMsg
  0x407b0102, // IncrSyncGroupInfo
  0x40180003, // FXErrorInfo
]);

/**
 * 10.11.1: code page property type of a Unicode (1200) string (2.2.4.1.1.1): a string
 * property in a stream configured with UseCpid; the value is UTF-16LE like PtypString.
 */
export const CODEPAGE_UNICODE_TYPE = 0x84b0;

const FIRST_NAMED_ID = 0x8000;

function u32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v >>> 0);
  return b;
}

function fixedValue(type: number, v: unknown): Buffer | null {
  const w = new BufferWriter(16);
  switch (type) {
    case PropType.Integer16: w.u16(Number(v)); break;
    case PropType.Integer32: case PropType.ErrorCode: w.u32(Number(v)); break;
    case PropType.Floating32: w.f32(Number(v)); break;
    case PropType.Floating64: case PropType.FloatingTime: w.f64(Number(v)); break;
    case PropType.Currency: case PropType.Integer64: w.i64(BigInt(v as bigint)); break;
    case PropType.Boolean: w.u16(v ? 1 : 0); break;
    case PropType.Time: w.u64(toFileTime(v as Date)); break;
    case PropType.Guid: w.bytes(v as Buffer); break;
    default: return null;
  }
  return w.toBuffer();
}

function varValue(type: number, v: unknown): Buffer | null {
  switch (type) {
    case PropType.String: case CODEPAGE_UNICODE_TYPE: return Buffer.from(`${String(v)}\u0000`, 'utf16le');
    case PropType.String8: return Buffer.from(`${toLatin1(String(v))}\u0000`, 'latin1');
    case PropType.Binary: case PropType.ServerId: return v as Buffer;
    default: return null;
  }
}

export class FxWriter {
  readonly pieces: FxPiece[] = [];

  /** `names`: the name of a named property ID (the logon's registry); without it named properties are skipped. */
  constructor(private readonly names?: (id: number) => PropertyName | undefined) {}

  private atom(bytes: Buffer): void { this.pieces.push({ bytes, splittable: false }); }

  marker(m: number): this {
    this.atom(u32(m));
    return this;
  }

  /**
   * propDef: the tag, for a named property followed by namedPropInfo (property set GUID,
   * then 0x00 + dispid or 0x01 + null-terminated UTF-16 name); null = cannot be named.
   */
  private propDef(tag: number): Buffer | null {
    if (propIdOf(tag) < FIRST_NAMED_ID) return u32(tag);
    const n = this.names?.(propIdOf(tag));
    if (!n || n.kind === NameKind.None) return null;
    const w = new BufferWriter(32).u32(tag).bytes(n.guid).u8(n.kind);
    if (n.kind === NameKind.Lid) w.u32(n.lid ?? 0);
    else w.bytes(Buffer.from(`${n.name ?? ''}\u0000`, 'utf16le'));
    const def = w.toBuffer();
    // shortcut: a name longer than 127 UTF-16 units is skipped (one atom that large); none of ours is.
    return def.length <= MAX_NAMED_PROP_DEF ? def : null;
  }

  /**
   * A propValue; values of unsupported types and named properties without a
   * name are skipped, a property error becomes a PtypErrorCode value. Returns
   * whether something was written.
   */
  prop(tag: number, value: PropValue | PropError): boolean {
    if (isPropError(value)) {
      const def = this.propDef(((propIdOf(tag) << 16) | PropType.ErrorCode) >>> 0);
      if (!def) return false;
      this.atom(def);
      this.atom(u32(value.error));
      return true;
    }
    const def = this.propDef(tag);
    if (!def) return false;
    const type = propTypeOf(tag);
    if (type & MULTI_VALUE_FLAG) return this.multi(def, type, value as readonly unknown[]);
    const fixed = fixedValue(type, value);
    if (fixed) {
      this.atom(def);
      this.atom(fixed);
      return true;
    }
    const bytes = varValue(type, value);
    if (!bytes) return false;
    this.variable(def, bytes);
    return true;
  }

  /** propDef + length + bytes for any tag (also MetaTagIdsetGiven, which has an Integer32 tag). */
  binaryAs(tag: number, bytes: Buffer): this {
    this.variable(u32(tag), bytes);
    return this;
  }

  private variable(def: Buffer, bytes: Buffer): void {
    this.atom(def);
    this.atom(u32(bytes.length));
    if (bytes.length > 0) this.pieces.push({ bytes, splittable: true });
  }

  private multi(def: Buffer, type: number, list: readonly unknown[]): boolean {
    const single = type & ~MULTI_VALUE_FLAG;
    const encoded = list.map((v) => ({ fixed: fixedValue(single, v), bytes: varValue(single, v) }));
    if (encoded.some((e) => !e.fixed && !e.bytes)) return false;
    this.atom(def);
    this.atom(u32(list.length));
    for (const e of encoded) {
      if (e.fixed) { this.atom(e.fixed); continue; }
      this.atom(u32(e.bytes!.length));
      if (e.bytes!.length > 0) this.pieces.push({ bytes: e.bytes!, splittable: true });
    }
    return true;
  }

  /** The stream as one buffer (tests). */
  toBuffer(): Buffer {
    return Buffer.concat(this.pieces.map((p) => p.bytes));
  }
}
