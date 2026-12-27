/** Writes the index of a backup: right after the export, or later from the archive itself. */
import { rm, unlink } from 'node:fs/promises';
import { parseRawMessage, findBodyStart } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { MANIFEST_NAME, maxManifestBytes, parseManifest, sha256Hex, type ManifestLookup } from '../export/manifest.js';
import { entryPathFolder, isMailEntry } from '../restore/engine.js';
import { headerDates } from '../restore/internal-date.js';
import { fileSha256 } from '../restore/job.js';
import { openZip } from '../restore/zip-reader.js';
import { archiveKeyInfo } from '../restore/source.js';
import { isSnapshotKey, pimKeyOf } from '../store/object-codec.js';
import { deleteObject, uploadToS3 } from '../upload/s3.js';
import { indexKeyOf, placeRows, positionOf, writeIndexFile, type Catalogue, type CatalogueRow, type IndexMeta, type PlacedRow } from './index-file.js';

const log = createLogger('backup:index');

/** Uploads a written index next to its archive; returns the stored key. */
export async function uploadIndex(file: string, archiveKey: string, lock: Awaited<ReturnType<typeof uploadToS3>>['lock']): Promise<string> {
  return (await uploadToS3(file, `${archiveKey.replace(/\.enc$/, '')}.index`, 'application/gzip', { lock })).key;
}

/**
 * Deletes a stored archive by its key, then its index (which names senders and subjects), whether or
 * not a job knows them. An incremental backup loses its index and pim archive; the messages stay in the store.
 */
export async function deleteArchive(key: string): Promise<void> {
  for (const k of archiveKeys(key)) await deleteObject(k);
}

/** An archive and the companion that is stored with it, whether or not its job names that one. */
export function archiveKeys(key: string): string[] {
  if (isSnapshotKey(key)) return [key, pimKeyOf(key)];
  return archiveKeyInfo(key).format === 'zip' ? [key, indexKeyOf(key)] : [key];
}

/**
 * Uploads a finished export and, for a ZIP, its index with the same Object Lock
 * date; removes the plaintext file. An index that cannot be written never fails
 * the backup: it is built when the backup is opened for the first time.
 */
export async function storeArchive(
  path: string, s3Key: string, contentType: string, catalogue: Catalogue | null,
  owner: () => Promise<Pick<IndexMeta, 'mailboxId' | 'userId' | 'owner'>>,
): Promise<{ key: string; sha256: string; extraKeys: string[] }> {
  try {
    const sha256 = await fileSha256(path);
    const stored = await uploadToS3(path, s3Key, contentType);
    if (!catalogue) return { key: stored.key, sha256, extraKeys: [] };
    const file = `${path}.index`;
    try {
      const zip = await openZip(path);
      await zip.close(); // only the directory is needed
      const rows = placeRows(catalogue.rows, zip.entries);
      await writeIndexFile(file, { archiveKey: stored.key, archiveSha256: sha256, created: catalogue.createdAt.toISOString(), skipped: catalogue.skipped, ...await owner() }, rows);
      return { key: stored.key, sha256, extraKeys: [await uploadIndex(file, stored.key, stored.lock)] };
    } catch (err) {
      log.warn({ err, key: stored.key }, 'Backup index not stored — built when the backup is opened');
      return { key: stored.key, sha256, extraKeys: [] };
    } finally {
      await rm(file, { force: true }).catch(() => undefined);
    }
  } finally {
    await unlink(path).catch(() => undefined);
  }
}

/** Row of a message in an archive; `row` = its line in the manifest (none: folder from the path, flags unknown). */
export async function rowOfEntry(name: string, raw: Buffer, sha256: string, row: ManifestLookup | undefined): Promise<CatalogueRow> {
  const text = raw.toString('latin1');
  const head = await parseRawMessage(raw.subarray(0, findBodyStart(text, 0, text.length)));
  const uid = Number(/(\d+)\.eml$/i.exec(name)?.[1] ?? NaN);
  return {
    path: name, folder: row?.folder ?? entryPathFolder(name) ?? 'INBOX', uid: Number.isSafeInteger(uid) ? uid : null,
    flags: row?.flags ?? null, internalDate: row?.internalDate ?? null, date: headerDates(raw).date,
    size: raw.length, sha256, messageId: head.messageId, subject: head.subject, from: head.fromAddr, fromName: head.fromName, to: head.toAddrs,
    // shortcut: attachments without a disposition are not marked, a full MIME parse if admins miss them
    attachments: /^content-disposition:[ \t]*attachment/im.test(text),
  };
}

/**
 * Rows of an archive without index: ZIP directory, manifest (when there is one;
 * otherwise folders from the paths) and the header section of every message. An
 * entry a restore could not read either is left out and counted in `skipped`.
 */
export async function rowsFromArchive(path: string, maxMessageBytes: number, onProgress: (done: number, total: number) => void = () => undefined): Promise<{ rows: PlacedRow[]; skipped: number }> {
  const zip = await openZip(path);
  try {
    const m = zip.entries.find((e) => e.name === MANIFEST_NAME);
    const manifest = m ? await zip.read(m, maxManifestBytes(zip.entries.length)).then((b) => parseManifest(b.toString('utf8')), (err: unknown) => {
      log.warn({ err }, 'Backup manifest unreadable — folders from paths');
      return null;
    }) : null;
    const mails = zip.entries.filter((e) => isMailEntry(e.name));
    const rows: PlacedRow[] = [];
    for (const [i, entry] of mails.entries()) {
      try {
        const raw = await zip.read(entry, maxMessageBytes);
        const sha256 = sha256Hex(raw);
        const row = manifest?.get(entry.name);
        if (row?.sha256 && row.sha256 !== sha256) throw new Error('content differs from the manifest');
        rows.push({ ...await rowOfEntry(entry.name, raw, sha256, row), ...positionOf(entry) });
      } catch (err) {
        log.warn({ err, entry: entry.name }, 'Message of an old backup not readable — left out of its index');
      }
      onProgress(i + 1, mails.length);
    }
    return { rows, skipped: mails.length - rows.length };
  } finally {
    await zip.close();
  }
}
