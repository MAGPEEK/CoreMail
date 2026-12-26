/**
 * Listing the messages of a stored backup and picking some of them: for a restore
 * into a mailbox or for a download as .eml. Every message comes from the archive (or the
 * deduplicated store) and is compared with the SHA-256 in the index. Restores write through
 * restoreItems() (engine.ts) like the restore of a whole archive.
 */
import { once } from 'node:events';
import type { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import archiver from 'archiver';
import { sha256Hex } from '../export/manifest.js';
import { folderPathSegment } from '../export/mbox.js';
import type { PlainRangeReader } from '../crypto/backup-crypto.js';
import { readIndexRows, type IndexRow } from '../catalogue/index-file.js';
import type { OpenIndex } from '../catalogue/open-index.js';
import { utcRange } from '../scheduler/run-list.js';
import { zipItems, type RestoreCounts, type RestoreItem, type RestoreLimits } from './engine.js';
import { RestoreHttpError } from './job.js';
import { folderSegments } from './source.js';
import { readEntryAt } from './zip-reader.js';

/** Up to this many messages are read one by one; more use one download of the archive. */
export const RANGED_MAX = 100;
export const MAX_PATHS = 1000;
export const MESSAGES_PAGE = 100;
/** Bytes fetched at once when many messages are read in archive order. */
export const READ_AHEAD = 4 * 1024 * 1024;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Exactly one of `job` (job id) or `key` (archive key) of a query or body. */
export function parseSource(src: Record<string, unknown>): Parsed<{ jobId: string | null; key: string | null }> {
  const { job, key } = src;
  if ((job === undefined) === (key === undefined)) return { ok: false, error: 'exactly one of job or key is required' };
  if (job !== undefined && (typeof job !== 'string' || !ID_RE.test(job))) return { ok: false, error: 'invalid job' };
  if (key !== undefined && (typeof key !== 'string' || !key || key.length > 1024)) return { ok: false, error: 'invalid key' };
  return { ok: true, value: { jobId: (job as string | undefined) ?? null, key: (key as string | undefined) ?? null } };
}

// ── list ─────────────────────────────────────────────────────────────────────

export interface MessageQuery { folder: number | null; q: string; from: number | null; to: number | null; cursor: number }

export function parseMessageQuery(src: Record<string, unknown>): Parsed<MessageQuery> {
  const { folder, q, from, to, cursor } = src;
  const int = (v: unknown): number | null => (typeof v === 'string' && /^\d{1,7}$/.test(v) ? Number(v) : null);
  if (folder !== undefined && int(folder) === null) return { ok: false, error: 'invalid folder' };
  if (cursor !== undefined && int(cursor) === null) return { ok: false, error: 'invalid cursor' };
  if (q !== undefined && (typeof q !== 'string' || q.length > 200)) return { ok: false, error: 'q must be a string of at most 200 characters' };
  const day = (v: unknown) => (typeof v === 'string' && v.length === 10 ? utcRange(v) : null);
  if ((from !== undefined && !day(from)) || (to !== undefined && !day(to))) return { ok: false, error: 'from and to must be YYYY-MM-DD' };
  return {
    ok: true,
    value: {
      folder: int(folder), q: ((q as string | undefined) ?? '').trim().toLowerCase(), cursor: int(cursor) ?? 0,
      from: day(from)?.gte.getTime() ?? null, to: day(to)?.lt.getTime() ?? null,
    },
  };
}

export interface MessageItem {
  path: string;
  folder: number;
  /** When it arrived in the mailbox (for very old backups the Date header); null = unknown. */
  received: string | null;
  from: { name: string; address: string };
  subject: string;
  size: number;
  attachments: boolean;
}

const receivedOf = (r: IndexRow): string | null => r.internalDate ?? r.date;

/** One page of messages, newest first. Never any message text. */
export async function listMessages(index: OpenIndex, q: MessageQuery): Promise<{ items: MessageItem[]; total: number; totalBytes: number; nextCursor: string | null }> {
  const hits: MessageItem[] = [];
  let totalBytes = 0;
  // shortcut: every page reads the whole index file (30 MB for 100,000 messages), a sorted copy per folder if that gets slow
  for await (const r of readIndexRows(index.path)) {
    if (q.folder !== null && r.folder !== q.folder) continue;
    if (q.q && ![r.subject, r.from, r.fromName, ...r.to].some((v) => v.toLowerCase().includes(q.q))) continue;
    const received = receivedOf(r);
    const at = received ? Date.parse(received) : NaN;
    if ((q.from !== null && !(at >= q.from)) || (q.to !== null && !(at < q.to))) continue;
    totalBytes += r.size;
    hits.push({ path: r.path, folder: r.folder, received, from: { name: r.fromName, address: r.from }, subject: r.subject, size: r.size, attachments: r.attachments });
  }
  hits.sort((a, b) => (b.received ?? '').localeCompare(a.received ?? '') || a.path.localeCompare(b.path));
  const end = q.cursor + MESSAGES_PAGE;
  return { items: hits.slice(q.cursor, end), total: hits.length, totalBytes, nextCursor: hits.length > end ? String(end) : null };
}

// ── selection ────────────────────────────────────────────────────────────────

export type Selection = { paths: string[] } | { folder: number } | { all: true };

/** Exactly one of `paths`, `folder` (folder id of the index) or `all: true`. */
export function parseSelection(body: Record<string, unknown>): Parsed<Selection> {
  const { paths, folder, all } = body;
  if ([paths, folder, all].filter((v) => v !== undefined).length !== 1) return { ok: false, error: 'exactly one of paths, folder or all is required' };
  if (all !== undefined) return all === true ? { ok: true, value: { all } } : { ok: false, error: 'all must be true' };
  if (folder !== undefined) return Number.isSafeInteger(folder) && (folder as number) >= 0 ? { ok: true, value: { folder: folder as number } } : { ok: false, error: 'invalid folder' };
  if (!Array.isArray(paths) || !paths.length || paths.length > MAX_PATHS || !paths.every((p) => typeof p === 'string' && p.length <= 1024)) {
    return { ok: false, error: `paths must be 1 to ${MAX_PATHS} strings` };
  }
  return { ok: true, value: { paths: [...new Set(paths as string[])] } };
}

export interface Picked { row: IndexRow; folder: string }

/** The selected messages in archive order. Everything asked for must be in the index (400 otherwise). */
export async function pickRows(index: OpenIndex, sel: Selection, maxBytes: number): Promise<Picked[]> {
  const wanted = 'paths' in sel ? new Set(sel.paths) : null;
  const found = new Set<string>();
  const out: Picked[] = [];
  let bytes = 0;
  for await (const row of readIndexRows(index.path)) {
    if (wanted ? !wanted.has(row.path) : 'folder' in sel && row.folder !== sel.folder) continue;
    found.add(row.path);
    bytes += row.size;
    out.push({ row, folder: index.header.folders[row.folder]!.name });
  }
  if (!out.length || (wanted && found.size !== wanted.size)) {
    throw new RestoreHttpError(400, 'Die Auswahl enthält Nachrichten, die nicht in dieser Sicherung sind', { code: 'ITEMS_NOT_FOUND' });
  }
  if (bytes > maxBytes) throw new RestoreHttpError(413, `Auswahl zu groß (max. ${maxBytes} Bytes, BACKUP_RESTORE_MAX_BYTES)`, { code: 'SELECTION_TOO_LARGE' });
  return out.sort((a, b) => (a.row.offset ?? 0) - (b.row.offset ?? 0));
}

export const bytesOf = (picked: readonly Picked[]): number => picked.reduce((n, p) => n + p.row.size, 0);

// ── content ──────────────────────────────────────────────────────────────────

/** Original octets of one message; rejects when they are not the ones the index names. */
export type ReadMessage = (row: IndexRow) => Promise<Buffer>;

/** Reads messages out of a stored ZIP archive. */
export const zipReader = (reader: PlainRangeReader, maxBytes: number): ReadMessage => async (row) => {
  if (row.offset === undefined || row.compressedSize === undefined || row.method === undefined) throw new Error(`no position in the archive: ${row.path}`);
  const raw = await readEntryAt((o, n) => reader.read(o, n), {
    name: row.path, method: row.method, compressedSize: row.compressedSize, uncompressedSize: row.size, localHeaderOffset: row.offset,
  }, maxBytes);
  if (sha256Hex(raw) !== row.sha256) throw new Error(`checksum mismatch: ${row.path}`);
  return raw;
};

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Messages read one by one from the backup. */
export async function* rangedItems(read: ReadMessage, picked: readonly Picked[]): AsyncGenerator<RestoreItem> {
  for (const { row, folder } of picked) {
    const item = { folder, flags: row.flags, ref: row.path, internalDate: row.internalDate ? new Date(row.internalDate) : null };
    let raw: Buffer | null = null;
    let error = '';
    try { raw = await read(row); } catch (err) { error = message(err); }
    yield raw ? { ...item, raw } : { ...item, raw, error };
  }
}

/** Many messages, from the downloaded archive. */
export async function* archiveItems(path: string, picked: readonly Picked[], limits: RestoreLimits, counts: RestoreCounts): AsyncGenerator<RestoreItem> {
  const known = new Set(picked.map(({ row }) => `${row.path}\n${row.sha256}`));
  const missing = new Map(picked.map((p) => [p.row.path, p]));
  for await (const item of zipItems(path, limits, counts, new Set(picked.map((p) => p.row.path)))) {
    missing.delete(item.ref);
    yield item.raw && !known.has(`${item.ref}\n${sha256Hex(item.raw)}`) ? { ...item, raw: null, error: 'checksum mismatch' } : item;
  }
  for (const { row, folder } of missing.values()) yield { raw: null, folder, flags: null, ref: row.path, internalDate: null, error: 'not in the archive' };
}

// ── download ─────────────────────────────────────────────────────────────────

/** `<date>-<subject>` for a file name: no separators, control or invisible characters, at most 80 characters of the subject. */
export function emlBaseName(row: Pick<IndexRow, 'subject' | 'internalDate' | 'date'>): string {
  const subject = [...row.subject.replace(/[\p{C}\\/:*?"<>|]/gu, '_').replace(/\s+/g, ' ')].slice(0, 80).join('').replace(/^[. ]+|[. ]+$/g, '');
  return `${(row.internalDate ?? row.date)?.slice(0, 10) ?? 'ohne-datum'}-${subject || 'ohne-betreff'}`;
}

/** Content-Disposition of an attachment: an ASCII name plus the exact one (RFC 6266). */
export function attachmentDisposition(name: string): string {
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\%]/g, '_')}"; filename*=UTF-8''${encoded}`;
}

/** Entry names in the download: the folder path, then a name that is unique there. */
export function zipEntryNames(picked: readonly Picked[]): string[] {
  const used = new Set<string>();
  const next = new Map<string, number>(); // first number to try per name: thousands of equal subjects stay fast
  return picked.map(({ row, folder }) => {
    const base = [...folderSegments(folder).map(folderPathSegment), emlBaseName(row)].join('/');
    let name = base;
    let n = next.get(base.toLowerCase()) ?? 2;
    while (used.has(name.toLowerCase())) name = `${base} (${n++})`;
    next.set(base.toLowerCase(), n);
    used.add(name.toLowerCase());
    return `${name}.eml`;
  });
}

/**
 * Streams the messages as a ZIP of .eml files, one message in memory at a time.
 * A message that fails its check breaks the download off: the client must never
 * take an incomplete file for a complete one. `first` = already read message 0.
 */
export async function zipMessages(read: ReadMessage, picked: readonly Picked[], first: Buffer, out: Writable): Promise<void> {
  if (out.destroyed) return; // the client is gone already
  const zip = archiver('zip', { zlib: { level: 6 } });
  zip.on('error', () => undefined); // destroy(err) below: without a listener that ends the process
  const ended = new AbortController();
  const sent = pipeline(zip, out).finally(() => ended.abort());
  const names = zipEntryNames(picked);
  const fill = async (): Promise<void> => {
    for (const [i, { row }] of picked.entries()) {
      const raw = i === 0 ? first : await read(row);
      const written = once(zip, 'entry', { signal: ended.signal });
      zip.append(raw, { name: names[i]!, ...(receivedOf(row) ? { date: new Date(receivedOf(row)!) } : {}) });
      await written; // the client takes it before the next one is read
    }
    await zip.finalize();
  };
  await Promise.all([sent, fill().catch((err: unknown) => { zip.destroy(err as Error); throw err; })]);
}
