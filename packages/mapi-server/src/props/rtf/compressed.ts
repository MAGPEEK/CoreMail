/**
 * 10.11.1: PidTagRtfCompressed (MS-OXRTFCP). Reads both forms: COMPRESSED (LZFu with the
 * pre-loaded 4096-byte dictionary, CRC over every CONTENTS byte) and UNCOMPRESSED ("MELA",
 * the contents as they are, no CRC). Hostile input is safe: no allocation by the header's
 * sizes, the output stops at a fixed limit, every truncation or CRC mismatch is corrupt (null).
 * Pure module.
 */

/** MS-OXRTFCP 2.1.2.1: the dictionary every reader and writer starts with (207 bytes). */
const DICTIONARY_INIT = Buffer.from(
  '{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss \\fmodern \\fscript '
  + '\\fdecor MS Sans SerifSymbolArialTimes New RomanCourier{\\colortbl\\red0\\green0\\blue0\r\n'
  + '\\par \\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx',
  'latin1',
);

const HEADER_BYTES = 16;
const COMPRESSED = 0x75465a4c; // "LZFu"
const UNCOMPRESSED = 0x414c454d; // "MELA"
const DICTIONARY_MASK = 0xfff;

/** Largest decompressed body accepted (a larger one is treated as corrupt). */
export const MAX_RTF_BYTES = 8 * 1024 * 1024;

/** MS-OXRTFCP 2.1.2.2.1: the CRC lookup table (the reflected 0xEDB88320 polynomial). */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** MS-OXRTFCP 2.1.3.2: the CRC of `bytes`, starting from `crc` (0 for a new header). */
export function rtfCrc(bytes: Uint8Array, crc = 0): number {
  let value = crc >>> 0;
  for (const b of bytes) value = (CRC_TABLE[(value ^ b) & 0xff]! ^ (value >>> 8)) >>> 0;
  return value;
}

/** The RTF of a PidTagRtfCompressed value; null when it is corrupt (MS-OXRTFCP 2.2). */
export function decompressRtf(input: Uint8Array, maxBytes = MAX_RTF_BYTES): Buffer | null {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.length < HEADER_BYTES) return null;
  const compSize = buf.readUInt32LE(0);
  const compType = buf.readUInt32LE(8);
  const crc = buf.readUInt32LE(12);
  // 2.2.3.1: UNCOMPRESSED is read to the end of the stream, its CRC is not checked
  if (compType === UNCOMPRESSED) return buf.length - HEADER_BYTES <= maxBytes ? Buffer.from(buf.subarray(HEADER_BYTES)) : null;
  if (compType !== COMPRESSED || compSize < 12 || compSize + 4 > buf.length) return null;
  const contents = buf.subarray(HEADER_BYTES, compSize + 4);
  if (rtfCrc(contents) !== crc) return null;

  const dictionary = Buffer.alloc(DICTIONARY_MASK + 1);
  DICTIONARY_INIT.copy(dictionary);
  let write = DICTIONARY_INIT.length;
  let out = Buffer.alloc(Math.min(maxBytes, Math.max(256, contents.length * 2)));
  let length = 0;
  const put = (b: number): boolean => {
    if (length === out.length) {
      if (length >= maxBytes) return false;
      const grown = Buffer.alloc(Math.min(maxBytes, length * 2));
      out.copy(grown, 0, 0, length);
      out = grown;
    }
    out[length++] = b;
    dictionary[write] = b;
    write = (write + 1) & DICTIONARY_MASK;
    return true;
  };

  let pos = 0;
  for (;;) {
    if (pos >= contents.length) return null; // input ended before the completion reference
    const control = contents[pos++]!;
    for (let bit = 0; bit < 8; bit++) {
      if ((control & (1 << bit)) === 0) {
        if (pos >= contents.length) return null;
        if (!put(contents[pos++]!)) return null;
        continue;
      }
      if (pos + 2 > contents.length) return null;
      const reference = contents.readUInt16BE(pos);
      pos += 2;
      const offset = reference >> 4;
      if (offset === write) return Buffer.from(out.subarray(0, length)); // completion (2.1.3.1.5)
      let read = offset;
      for (let n = (reference & 0xf) + 2; n > 0; n--) {
        // read before put: a match may run into the bytes it is writing (spec example 3.1.2)
        const b = dictionary[read]!;
        read = (read + 1) & DICTIONARY_MASK;
        if (!put(b)) return null;
      }
    }
  }
}

/** Test seam: the dictionary as initialised. */
export const RTF_DICTIONARY_INIT: Buffer = DICTIONARY_INIT;
