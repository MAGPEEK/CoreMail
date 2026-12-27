/**
 * Objects of the deduplicated backup store (docs/plans/backup-incremental.md, stage 1).
 *
 * One object per distinct content (a raw message, a task attachment), stored once under
 * `objects/<key id>/<aa>/<name>`. The name is HMAC-SHA-256(name secret, SHA-256 of the
 * content): the store operator cannot test whether a known message is in the backup. The
 * name secret is derived from the backup master key, so objects of another key live under
 * another prefix and are never mixed.
 *
 * Plaintext of an object (before encryption with the CMBK frames of crypto/backup-crypto.ts):
 *   byte 0     format (1)
 *   byte 1     method: 0 = stored, 1 = raw deflate (2, 3 reserved)
 *   bytes 2-9  length of the content, big endian
 *   then       the content, stored or deflated
 * Name and hash always come from the uncompressed content.
 * Pure module (no I/O).
 */
import { createHmac, hkdfSync } from 'node:crypto';
import { promisify } from 'node:util';
import { deflateRaw, inflateRaw } from 'node:zlib';
import type { BackupKeyring } from '../crypto/backup-crypto.js';

export const OBJECT_HEADER_LENGTH = 10;
export const OBJECT_FORMAT = 1;
export const METHOD_STORED = 0;
export const METHOD_DEFLATE = 1;
export const OBJECTS_PREFIX = 'objects/';
/** Index of one mailbox's snapshot: the backup itself, listed like an archive. */
export const SNAPSHOT_SUFFIX = '.snap.enc';
/** The non-mail part next to a snapshot's index. */
export const PIM_SUFFIX = '.pim.zip.enc';
/** Objects no backup lists, with the time the collector first saw them so. */
const OBJECT_KEY_RE = /^objects\/([0-9a-f]{16})\/([0-9a-f]{2})\/\2[0-9a-f]{62}$/;

/** Tells objects named with a configured key from everything else below `objects/` (a removed key, foreign files). */
export function ownObjects(keyring: Pick<BackupKeyring, 'keys'>): (objectKey: string) => boolean {
  const ids = new Set(keyring.keys.map((k) => k.id.toString('hex')));
  return (objectKey) => ids.has(OBJECT_KEY_RE.exec(objectKey)?.[1] ?? '');
}

/**
 * Tells objects another installation named with its own key (a shared bucket or folder): they are never moved or
 * deleted. `ids` = the key ids of this installation, as hex: the configured keys and the ones of earlier times
 * whose backups are still listed.
 */
export function foreignObjects(ids: ReadonlySet<string>): (objectKey: string) => boolean {
  return (objectKey) => { const id = OBJECT_KEY_RE.exec(objectKey)?.[1]; return !!id && !ids.has(id); };
}

export const STORE_LISTS_PREFIX = 'store/';
export const PENDING_KEY = `${STORE_LISTS_PREFIX}gc-pending.enc`;
/** Damaged or missing objects the next backups store again. */
export const REPAIR_KEY = `${STORE_LISTS_PREFIX}repair.enc`;
/** Keys of the deduplicated store itself. */
export const isStoreKey = (key: string): boolean => key.startsWith(OBJECTS_PREFIX) || key.startsWith(STORE_LISTS_PREFIX);
export const isSnapshotKey = (key: string): boolean => key.endsWith(SNAPSHOT_SUFFIX);
/** The pim archive of a snapshot lies next to its index. */
export const pimKeyOf = (indexKey: string): string => `${indexKey.slice(0, -SNAPSHOT_SUFFIX.length)}${PIM_SUFFIX}`;

const deflateRawAsync = promisify(deflateRaw);

export class ObjectFormatError extends Error {
  constructor(message: string) { super(message); this.name = 'ObjectFormatError'; }
}

const SHA256_RE = /^[0-9a-f]{64}$/;

/** Maps a content hash to its object key for one backup key. */
export function objectNamer(key: { key: Buffer; id: Buffer }): (sha256Hex: string) => string {
  const secret = Buffer.from(hkdfSync('sha256', key.key, Buffer.alloc(0), 'coremail-backup-v2 object name', 32));
  const prefix = `${OBJECTS_PREFIX}${key.id.toString('hex')}/`;
  return (sha256Hex) => {
    if (!SHA256_RE.test(sha256Hex)) throw new ObjectFormatError('not a SHA-256 hash');
    const name = createHmac('sha256', secret).update(Buffer.from(sha256Hex, 'hex')).digest('hex');
    return `${prefix}${name.slice(0, 2)}/${name}`;
  };
}

/** Content → object plaintext; deflated unless that saves less than 3 %. */
export async function encodeObject(raw: Buffer): Promise<Buffer> {
  const header = Buffer.alloc(OBJECT_HEADER_LENGTH);
  header[0] = OBJECT_FORMAT;
  header.writeBigUInt64BE(BigInt(raw.length), 2);
  const packed = raw.length ? await deflateRawAsync(raw, { level: 6 }) : raw;
  if (packed.length > raw.length * 0.97 || !raw.length) return Buffer.concat([header, raw]);
  header[1] = METHOD_DEFLATE;
  return Buffer.concat([header, packed]);
}

/**
 * Object plaintext → content. Refuses an unknown format or method, a declared length above
 * `maxBytes`, output that differs from the declared length and bytes after the deflate stream.
 */
export async function decodeObject(plain: Buffer, maxBytes: number): Promise<Buffer> {
  if (plain.length < OBJECT_HEADER_LENGTH || plain[0] !== OBJECT_FORMAT) throw new ObjectFormatError('unknown object format');
  const method = plain[1];
  const declared = plain.readBigUInt64BE(2);
  if (declared > BigInt(maxBytes)) throw new ObjectFormatError(`object too large (${declared} bytes, max ${maxBytes})`);
  const rawLength = Number(declared);
  const data = plain.subarray(OBJECT_HEADER_LENGTH);
  if (method === METHOD_STORED) {
    if (data.length !== rawLength) throw new ObjectFormatError('stored object length mismatch');
    return data;
  }
  if (method !== METHOD_DEFLATE) throw new ObjectFormatError(`unknown object method ${method}`);
  const out = await new Promise<{ buffer: Buffer; consumed: number }>((resolve, reject) => {
    // maxOutputLength: a deflate bomb stops at the declared length
    inflateRaw(data, { maxOutputLength: Math.max(1, rawLength), info: true } as never, (err, res) => {
      if (err) { reject(new ObjectFormatError(`object cannot be inflated: ${err.message}`)); return; }
      const r = res as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
      resolve({ buffer: r.buffer, consumed: r.engine.bytesWritten });
    });
  });
  if (out.buffer.length !== rawLength) throw new ObjectFormatError('inflated object length mismatch');
  if (out.consumed !== data.length) throw new ObjectFormatError('bytes after the end of the object');
  return out.buffer;
}
