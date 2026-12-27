/**
 * What the deduplicated backup store needs from the backup bucket (S3 implementation:
 * upload/s3.ts `backupStoreIo`; tests use a Map), and encryption of whole buffers with the
 * backup key (the same CMBK frames as every stored backup).
 */
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { encryptReadable, openDecryptedStream, type BackupKey, type BackupKeyring } from '../crypto/backup-crypto.js';
import { decodeObject, objectNamer } from './object-codec.js';
import type { ObjectLock } from '../upload/object-lock.js';

export interface StoreIo {
  /** Stored size in bytes; null = no such object. */
  head(key: string): Promise<number | null>;
  /**
   * Stores `data`, locked from the first moment on. A lock the key already has is carried over when it is longer
   * or stricter. `ifAbsent` = the caller found no such object: one stored meanwhile is kept and locked instead.
   */
  put(key: string, data: Buffer, opts?: { lock?: ObjectLock | undefined; ifAbsent?: boolean }): Promise<void>;
  /**
   * Like `head`, and the object is locked at least like `lock` afterwards. 'store-again' = the storage does not
   * let its lock be changed (another mode): only a new copy can have the lock. Anything else that fails is thrown.
   */
  extendLock(key: string, lock: ObjectLock): Promise<number | null | 'store-again'>;
  get(key: string): Promise<Buffer>;
  /** Fails when the listing cannot be read to its end. `modified` missing = the store did not say. */
  list(prefix: string): AsyncIterable<{ key: string; size: number; modified?: Date }>;
  /** Every snapshot index in the bucket, also of backups no job knows. Fails like `list`. */
  indexKeys(): Promise<string[]>;
}

/** A delete was sent but not answered: the store may still carry it out. */
export class DeleteUnansweredError extends Error {
  constructor(key: string, options?: ErrorOptions) { super(`no answer to the delete of ${key}`, options); this.name = 'DeleteUnansweredError'; }
}

export interface BackupStore { io: StoreIo; keyring: BackupKeyring }

async function collect(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) parts.push(chunk as Buffer);
  return Buffer.concat(parts);
}

export function seal(plain: Buffer, key: BackupKey): Promise<Buffer> {
  return collect(encryptReadable(Readable.from([plain]), key));
}

export async function unseal(sealed: Buffer, keyring: Pick<BackupKeyring, 'keys'>): Promise<Buffer> {
  return collect(await openDecryptedStream(Readable.from([sealed]), keyring));
}

/** Reads a sealed JSON work list of the store; null = there is none, or it is damaged (both only cost time). Any other error is thrown. */
export async function readWorkList(store: BackupStore, key: string): Promise<Record<string, unknown> | null> {
  if ((await store.io.head(key)) === null) return null;
  const sealed = await store.io.get(key);
  try {
    const v = JSON.parse((await unseal(sealed, store.keyring)).toString('utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export async function writeWorkList(store: BackupStore, key: string, list: Record<string, unknown>): Promise<void> {
  await store.io.put(key, await seal(Buffer.from(JSON.stringify(list)), store.keyring.current));
}

export const sha256Of = (data: Buffer): string => createHash('sha256').update(data).digest('hex');


/**
 * Reads objects by content hash: decrypt, unpack (capped at `maxBytes`), then the SHA-256
 * of the content against the hash asked for — a wrong object is an error, never returned.
 */
export function objectReader(io: StoreIo, keyring: BackupKeyring, keyIdHex: string, maxBytes: number): (sha256: string) => Promise<Buffer> {
  const key = keyring.keys.find((k) => k.id.toString('hex') === keyIdHex);
  if (!key) throw new Error('Der Schlüssel dieser Sicherung fehlt (BACKUP_ENCRYPTION_KEY)');
  const nameOf = objectNamer(key);
  return async (sha256) => {
    const content = await decodeObject(await unseal(await io.get(nameOf(sha256)), keyring), maxBytes);
    if (sha256Of(content) !== sha256) throw new Error('backup object does not match its hash');
    return content;
  };
}
