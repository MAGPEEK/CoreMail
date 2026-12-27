/**
 * Reading a snapshot of the deduplicated store: as restore items for the existing restore
 * engine, and as a ZIP archive in the layout of a classic ZIP backup (built on the fly for
 * a download). Every message is checked against its hash from the index; one that fails
 * is a failed item (restore) or aborts the download — never silently wrong bytes.
 */
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline as pipe, Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import archiver from 'archiver';
import { openDecryptedStream, type BackupKeyring } from '../crypto/backup-crypto.js';
import { ManifestBuilder, MANIFEST_NAME, MANIFEST_HASH_NAME, manifestHashLine, parseManifestContactGroups } from '../export/manifest.js';
import { IndexFormatError, readIndexHeader, readIndexRows, type IndexRow, type SnapshotHeader } from '../catalogue/index-file.js';
import type { RestoreItem } from '../restore/engine.js';
import { assertRestoreQuota, writeCapped } from '../restore/job.js';
import { TASK_FILES_PREFIX } from '../restore/tasks.js';
import { openZip } from '../restore/zip-reader.js';
import { pimKeyOf } from './object-codec.js';
import { objectReader, sha256Of, unseal, type BackupStore } from './io.js';

/** One unpacked index (about 600 bytes per message). */
export const MAX_INDEX_BYTES = 1024 ** 3;

/** Decrypts and unpacks a stored index into `path`; returns the unpacked size. */
export async function unpackIndex(stored: Readable, keyring: BackupKeyring, path: string): Promise<number> {
  const plain = pipe(await openDecryptedStream(stored, keyring), createGunzip(), () => undefined);
  return writeCapped(plain, path, MAX_INDEX_BYTES);
}

/** Header of an unpacked snapshot index; refuses one that was stored for another key. */
export async function snapshotHeader(path: string, indexKey?: string): Promise<SnapshotHeader> {
  const header = await readIndexHeader(path);
  if (header.version !== 2 || (indexKey !== undefined && header.archiveKey !== indexKey)) throw new IndexFormatError('the index does not belong to this backup');
  return header;
}

/**
 * The index of a snapshot to be restored, unpacked to `path` and checked; then the quota of the
 * target against the size of the messages it lists (the stored object is only the index).
 */
export async function openForRestore(
  stored: Readable, keyring: BackupKeyring, indexKey: string, path: string, target: { mailboxId: string; force: boolean },
): Promise<SnapshotHeader> {
  await unpackIndex(stored, keyring, path);
  const header = await snapshotHeader(path, indexKey);
  await assertRestoreQuota(target.mailboxId, header.totals.logicalBytes, target.force);
  return header;
}

/** Loads the snapshot stored under `indexKey` into the directory `dir`. */
export async function openSnapshot(indexKey: string, store: BackupStore, dir: string): Promise<{ path: string; header: SnapshotHeader }> {
  const path = join(dir, 'index.ndjson');
  await unpackIndex(Readable.from([await store.io.get(indexKey)]), store.keyring, path);
  return { path, header: await snapshotHeader(path, indexKey) };
}

/** The snapshot's pim archive (plaintext ZIP); null = the snapshot has none. */
export async function readPim(header: SnapshotHeader, store: BackupStore): Promise<Buffer | null> {
  if (!header.pim) return null;
  const pim = await unseal(await store.io.get(pimKeyOf(header.archiveKey)), store.keyring);
  if (sha256Of(pim) !== header.pim.sha256) throw new Error('pim archive of the snapshot does not match its hash');
  return pim;
}

/** Writes the snapshot's pim archive (plaintext ZIP) to `path`; false = the snapshot has none. */
export async function fetchPim(header: SnapshotHeader, store: BackupStore, path: string): Promise<boolean> {
  const pim = await readPim(header, store);
  if (!pim) return false;
  await writeFile(path, pim, { mode: 0o600 });
  return true;
}

/** The messages of a snapshot as items of the restore engine (restore/engine.ts restoreItems). */
export async function* snapshotItems(path: string, header: SnapshotHeader, read: (sha256: string) => Promise<Buffer>): AsyncGenerator<RestoreItem> {
  for await (const m of readIndexRows(path)) {
    const item = { folder: folderOf(header, m), flags: m.flags, ref: m.path, internalDate: m.internalDate ? new Date(m.internalDate) : null };
    try {
      yield { ...item, raw: await read(m.sha256) };
    } catch (err) {
      yield { ...item, raw: null, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

const folderOf = (header: SnapshotHeader, row: IndexRow): string => {
  const f = header.folders[row.folder];
  if (!f) throw new IndexFormatError('invalid folder in the index');
  return f.name;
};

/**
 * Streams the snapshot in `dir` (openSnapshot) as a ZIP archive like exportZip writes it:
 * mail/<folder>/<uid>.eml, the pim entries, tasks/files/<sha256>, coremail-manifest.json
 * version 1 and its hash. A missing or damaged object breaks the download off: the client
 * must never take an incomplete file for a complete one. The size limit of a restore
 * does not apply: the content was in memory once, when it was backed up.
 */
export async function sendSnapshotZip(
  snap: { path: string; header: SnapshotHeader }, pimPath: string | null, store: BackupStore, out: Writable,
): Promise<void> {
  if (out.destroyed) return; // the client left while index and pim archive were loading
  const { header } = snap;
  const read = objectReader(store.io, store.keyring, header.keyId, Number.MAX_SAFE_INTEGER);
  const archive = archiver('zip', { zlib: { level: 6 } });
  archive.on('error', () => undefined); // destroy(err) below: without a listener that ends the process
  const ended = new AbortController();
  const sent = pipeline(archive, out).finally(() => ended.abort());
  // one entry at a time: the next object is read when the client took the last one
  const append = async (data: Buffer | string, name: string): Promise<void> => {
    const written = once(archive, 'entry', { signal: ended.signal });
    archive.append(data, { name });
    await written;
  };
  const fill = async (): Promise<void> => {
    const manifest = new ManifestBuilder(header.userId ?? '', new Date(header.created), header.caseReference);
    for await (const m of readIndexRows(snap.path)) {
      const raw = await read(m.sha256);
      await append(raw, m.path);
      // an old backup without these facts is restored the same way from this file: read, dated by its header
      manifest.add(m.path, folderOf(header, m), m.flags ?? ['\\Seen'], new Date(m.date ?? 0), raw.length, m.internalDate ? new Date(m.internalDate) : undefined, m.sha256);
    }
    if (pimPath) {
      const zip = await openZip(pimPath);
      try {
        for (const entry of zip.entries) {
          if (entry.name.endsWith('/') || entry.name === MANIFEST_HASH_NAME) continue;
          const bytes = await zip.read(entry, entry.uncompressedSize);
          if (entry.name === MANIFEST_NAME) {
            for (const [path, members] of parseManifestContactGroups(bytes.toString('utf8'))) manifest.addContactGroup(path, members);
            continue;
          }
          await append(bytes, entry.name);
          manifest.addFile(entry.name, bytes);
        }
      } finally {
        await zip.close();
      }
    }
    for (const sha256 of header.files) {
      const bytes = await read(sha256);
      await append(bytes, `${TASK_FILES_PREFIX}${sha256}`);
      manifest.addFile(`${TASK_FILES_PREFIX}${sha256}`, bytes);
    }
    const manifestJson = JSON.stringify(manifest.build());
    await append(manifestJson, MANIFEST_NAME);
    await append(manifestHashLine(manifestJson), MANIFEST_HASH_NAME);
    await archive.finalize();
  };
  await Promise.all([sent, fill().catch((err: unknown) => { archive.destroy(err as Error); throw err; })]);
}
