/**
 * What the deduplicated backup store needs from the backup bucket (S3 implementation:
 * upload/s3.ts `backupStoreIo`; tests use a Map), and encryption of whole buffers with the
 * backup key (the same CMBK frames as every stored backup).
 */
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { encryptReadable, openDecryptedStream, type BackupKey, type BackupKeyring } from '../crypto/backup-crypto.js';
import { decodeObject, objectNamer } from './object-codec.js';

export interface StoreIo {
  /** Stored size in bytes; null = no such object. */
  head(key: string): Promise<number | null>;
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  list(prefix: string): AsyncIterable<{ key: string; size: number }>;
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
