/**
 * The index of a mailbox backup: one row per message, so a backup can be
 * listed and single messages read without downloading the archive.
 *
 * Version 1 belongs to a ZIP archive. Version 2 (kind "snapshot") IS the backup
 * of an incremental run: its rows name objects of the deduplicated store by
 * SHA-256 (store/snapshot.ts) and have no position in a ZIP.
 *
 * Version 1 is stored next to the archive as `<archive key without .enc>.index.enc`: gzip
 * NDJSON, encrypted like the archive. First line = header, then one line per
 * message with its folder, header fields, SHA-256 and position in the ZIP.
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import type { ZipEntry } from '../restore/zip-reader.js';

export const INDEX_FORMAT = 'coremail-backup-index';
export const INDEX_SUFFIX = '.index.enc';

/** Object key of an archive's index. */
export const indexKeyOf = (archiveKey: string): string => `${archiveKey.replace(/\.enc$/, '')}${INDEX_SUFFIX}`;

/** A message as the export (or the index job of an older archive) knows it. */
export interface CatalogueRow {
  /** Entry name in the archive. */
  path: string;
  /** Exact folder name. */
  folder: string;
  uid: number | null;
  /** null = the archive does not say (restored as \Seen). */
  flags: string[] | null;
  /** null = the archive does not say (the restore reads it from the message). */
  internalDate: Date | null;
  date: Date | null;
  size: number;
  sha256: string;
  messageId: string | null;
  subject: string;
  from: string;
  fromName: string;
  to: string[];
  attachments: boolean;
}

export interface Catalogue {
  /** The creation time in the archive's manifest (names the restore folder). */
  createdAt: Date;
  rows: CatalogueRow[];
  /** Messages that could not be read and are not in the archive. */
  skipped: number;
}

/** Position of the entry in the ZIP. */
interface Position { offset: number; compressedSize: number; method: number }
export type PlacedRow = CatalogueRow & Position;

export interface IndexMeta {
  archiveKey: string;
  /** SHA-256 of the plaintext archive the positions belong to. */
  archiveSha256: string;
  /** Creation time of the backup. */
  created: string;
  /** Owner, as far as it is known exactly. */
  mailboxId: string | null;
  userId: string | null;
  owner: string | null;
  /** Messages of the archive that could not be read and are therefore not listed. */
  skipped: number;
}

/** What an incremental backup knows besides its messages. */
export interface SnapshotMeta extends Omit<IndexMeta, 'archiveSha256'> {
  /** Id of the backup key the objects are named and encrypted with. */
  keyId: string;
  /** The archive with everything that is not mail; null = shared mailbox. */
  pim: { sha256: string; size: number } | null;
  /** Task attachments in the store (named by the tasks in the pim archive). */
  files: string[];
  totals: { messages: number; logicalBytes: number; newObjects: number; newBytes: number };
  caseReference: string | null;
  warnings: string[];
  /** Object Lock every listed object had when the index was written; missing = none was asked for. */
  lock?: { mode: string; until: string };
  /** The ZIP archive this backup was taken over from, and its SHA-256. */
  importedFrom?: { key: string; sha256: string };
}

export interface SnapshotHeader extends SnapshotMeta {
  format: typeof INDEX_FORMAT;
  version: 2;
  kind: 'snapshot';
  folders: Array<{ name: string; messages: number }>;
}

export interface IndexHeader extends IndexMeta {
  format: typeof INDEX_FORMAT;
  version: 1;
  folders: Array<{ name: string; messages: number }>;
}

/** The position is there in version 1 only. */
export interface IndexRow extends Omit<CatalogueRow, 'folder' | 'internalDate' | 'date'>, Partial<Position> {
  /** Index into the header's `folders`. */
  folder: number;
  internalDate: string | null;
  date: string | null;
}

export class IndexFormatError extends Error {
  constructor(message: string) { super(message); this.name = 'IndexFormatError'; }
}

const MAX_RECIPIENTS = 5;
const clip = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s);
const iso = (d: Date | null): string | null => (d && !Number.isNaN(d.getTime()) ? d.toISOString() : null);

export const positionOf = (e: ZipEntry): Position => ({ offset: e.localHeaderOffset, compressedSize: e.compressedSize, method: e.method });

/** Adds the ZIP positions to the rows of an export (every path is unique there). */
export function placeRows(rows: readonly CatalogueRow[], entries: readonly ZipEntry[]): PlacedRow[] {
  const byName = new Map(entries.map((e) => [e.name, e]));
  return rows.map((r) => {
    const e = byName.get(r.path);
    if (!e || e.uncompressedSize !== r.size) throw new IndexFormatError(`no matching ZIP entry for ${r.path}`);
    return { ...r, ...positionOf(e) };
  });
}

/** Writes the (plaintext, gzipped) index file of a ZIP archive. */
export function writeIndexFile(path: string, meta: IndexMeta, rows: readonly PlacedRow[]): Promise<void> {
  return writeRows(path, { format: INDEX_FORMAT, version: 1, ...meta }, [], rows);
}

/** Writes the (plaintext, gzipped) index of an incremental backup. `folderNames` = every folder, also the empty ones. */
export function writeSnapshotIndex(path: string, meta: SnapshotMeta, folderNames: readonly string[], rows: readonly CatalogueRow[]): Promise<void> {
  return writeRows(path, { format: INDEX_FORMAT, version: 2, kind: 'snapshot', ...meta }, folderNames, rows);
}

async function writeRows(
  path: string, head: Omit<IndexHeader, 'folders'> | Omit<SnapshotHeader, 'folders'>, folderNames: readonly string[], rows: readonly CatalogueRow[],
): Promise<void> {
  const folders = new Map(folderNames.map((name, index) => [name, { index, messages: 0 }]));
  for (const r of rows) {
    const f = folders.get(r.folder);
    if (f) f.messages++; else folders.set(r.folder, { index: folders.size, messages: 1 });
  }
  const header = { ...head, folders: [...folders].map(([name, f]) => ({ name, messages: f.messages })) };
  function* lines(): Generator<string> {
    yield `${JSON.stringify(header)}\n`;
    for (const r of rows) {
      const row: IndexRow = {
        ...r, folder: folders.get(r.folder)!.index, internalDate: iso(r.internalDate), date: iso(r.date),
        subject: clip(r.subject, 300), from: clip(r.from, 320), fromName: clip(r.fromName, 200),
        to: r.to.slice(0, MAX_RECIPIENTS).map((t) => clip(t, 320)), messageId: r.messageId === null ? null : clip(r.messageId, 300),
      };
      yield `${JSON.stringify(row)}\n`;
    }
  }
  await pipeline(Readable.from(lines()), createGzip(), createWriteStream(path, { mode: 0o600 }));
}

/** Lines of a file (readline would also split at U+2028 / U+2029 inside a subject). */
async function* linesOf(path: string): AsyncGenerator<string> {
  let rest = '';
  for await (const chunk of createReadStream(path, 'utf8')) {
    const lines = (rest + (chunk as string)).split('\n');
    rest = lines.pop()!;
    yield* lines;
  }
  if (rest) yield rest;
}

/** Header of an unpacked index file; IndexFormatError when it is none of a known version. */
export async function readIndexHeader(path: string): Promise<IndexHeader | SnapshotHeader> {
  for await (const line of linesOf(path)) {
    let h: Partial<IndexHeader | SnapshotHeader> | null = null;
    try { h = JSON.parse(line) as Partial<IndexHeader | SnapshotHeader> | null; } catch { /* reported below */ }
    if (h?.format !== INDEX_FORMAT || (h.version !== 1 && h.version !== 2) || !Array.isArray(h.folders)) break;
    return h as IndexHeader | SnapshotHeader;
  }
  throw new IndexFormatError('not a backup index of a known version');
}

/** Message rows of an unpacked index file. */
export async function* readIndexRows(path: string): AsyncGenerator<IndexRow> {
  let header = true;
  for await (const line of linesOf(path)) {
    if (header) { header = false; continue; }
    yield JSON.parse(line) as IndexRow;
  }
}
