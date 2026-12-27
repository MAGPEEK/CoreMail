/**
 * Contacts, notes and tasks of a stored backup: listing them and restoring picked ones or
 * all of a kind. They are read straight from the archive (ZIP backup: ranges of it;
 * incremental backup: its pim archive), so the index of a backup does not know them. The
 * restore writes through the functions of the whole-archive restore (address-book.ts,
 * notes.ts, tasks.ts). Nothing is overwritten: an entry the target already has is skipped.
 */
import { contactColumnsFromVcard, contactGroupColumnsFromVcard, isGroupVcard } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import type { OpenIndex } from '../catalogue/open-index.js';
import { BackupDecryptError, BackupKeyConfigError } from '../crypto/backup-crypto.js';
import { MANIFEST_NAME, maxManifestBytes } from '../export/manifest.js';
import { objectReader } from '../store/io.js';
import { readPim } from '../store/snapshot-read.js';
import { backupStore, openPlainRange } from '../upload/s3.js';
import { isAddressBookEntry, namedMembers, readVcard, restoreAddressBook } from './address-book.js';
import { emptyCounts, RestoreAbortedError, type RestoreCounts } from './engine.js';
import { MESSAGES_PAGE, READ_AHEAD, type Selection } from './items.js';
import { RestoreHttpError, type ArchiveRef } from './job.js';
import { isNoteEntry, readNote, readNotebooks, restoreNotes, type ItemRestore } from './notes.js';
import { isTaskEntry, readTask, readTaskLists, restoreTasks } from './tasks.js';
import { openZipSource, SourceReadError, type ZipEntry, type ZipFile } from './zip-reader.js';

const log = createLogger('backup:pim-items');

export const PIM_KINDS = ['contacts', 'notes', 'tasks'] as const;
export type PimKind = (typeof PIM_KINDS)[number];

/** Most bytes of one kind (task attachments not counted) that are listed or restored this way. */
export const pimLimits = { maxBytes: 256 * 1024 * 1024, waitMs: 20_000 };

let lastSlot: Promise<void> = Promise.resolve();

/** Only one backup part is in memory at a time: waits for the others, then answers "busy". Returns the release. */
async function takeSlot(): Promise<() => void> {
  const before = lastSlot;
  let release!: () => void;
  const mine = new Promise<void>((r) => { release = r; });
  lastSlot = before.then(() => mine);
  let timer: NodeJS.Timeout | undefined;
  const free = await Promise.race([before.then(() => true), new Promise<boolean>((r) => { timer = setTimeout(() => r(false), pimLimits.waitMs); })]);
  clearTimeout(timer);
  if (free) return release;
  release();
  throw new RestoreHttpError(409, 'Es läuft bereits eine Wiederherstellung — bitte warten, bis sie beendet ist', { code: 'RESTORE_BUSY' });
}

const IS_ENTRY: Record<PimKind, (name: string) => boolean> = { contacts: isAddressBookEntry, notes: isNoteEntry, tasks: isTaskEntry };

/** `kind` of a query or body: undefined = messages, null = unknown. */
export function parseKind(v: unknown): PimKind | undefined | null {
  return v === undefined ? undefined : PIM_KINDS.find((k) => k === v) ?? null;
}

/** The part of a backup that holds the kind; null = the backup has none. The caller closes it: until then no other one is opened. */
export async function openPim(archive: ArchiveRef, index: OpenIndex, kind: PimKind): Promise<ZipFile | null> {
  const release = await takeSlot();
  try {
    const zip = await loadPim(archive, index, kind);
    if (!zip) { release(); return null; }
    return { ...zip, close: async () => { release(); } }; // nothing else to close, the storage is read by requests
  } catch (err) {
    release();
    throw err;
  }
}

async function loadPim(archive: ArchiveRef, index: OpenIndex, kind: PimKind): Promise<ZipFile | null> {
  const assertSize = (bytes: number): void => {
    if (bytes > pimLimits.maxBytes) {
      throw new RestoreHttpError(413, 'Die Einträge dieser Sicherung sind zu umfangreich für die Einzelauswahl — bitte das ganze Archiv wiederherstellen', { code: 'ITEM_LIST_TOO_LARGE' });
    }
  };
  const close = async (): Promise<void> => undefined;
  const failed = (err: unknown): never => {
    const e = err as Error;
    // damaged or missing: another try reads the same
    if (e instanceof BackupDecryptError || e.name === 'NoSuchKey') throw e;
    throw new SourceReadError(`Backup storage: ${e.message}`, { cause: e });
  };
  try {
    let zip: ZipFile;
    if (index.header.version === 1) {
      const src = await openPlainRange(archive.key, READ_AHEAD).catch(failed);
      zip = await openZipSource({ size: src.size, read: (o, n) => src.read(o, n).catch(failed), close });
    } else {
      assertSize(index.header.pim?.size ?? 0);
      const store = backupStore();
      const pim = await readPim(index.header, { ...store, io: { ...store.io, get: (key: string) => store.io.get(key).catch(failed) } });
      if (!pim) return null;
      zip = await openZipSource({ size: pim.length, read: async (o, n) => pim.subarray(o, o + n), close });
    }
    // contacts: the manifest is read as well (names of list members), unless it is too large for that
    const manifest = kind === 'contacts' ? zip.entries.find((e) => e.name === MANIFEST_NAME && e.uncompressedSize <= maxManifestBytes(zip.entries.length)) : undefined;
    assertSize([...entriesOf(zip, kind), ...(manifest ? [manifest] : [])].reduce((n, e) => n + e.uncompressedSize, 0));
    return zip;
  } catch (err) {
    if (err instanceof RestoreHttpError || err instanceof BackupDecryptError || err instanceof BackupKeyConfigError || err instanceof SourceReadError) throw err;
    log.error({ err, key: archive.key }, 'Contacts, notes and tasks of a backup not readable');
    throw new RestoreHttpError(422, 'Die Kontakte, Notizen und Aufgaben dieser Sicherung sind nicht lesbar', { code: 'ITEM_LIST_UNREADABLE' });
  }
}

/** Entries of the kind in archive order: reading them in turn needs few requests. */
const entriesOf = (zip: ZipFile, kind: PimKind): ZipEntry[] =>
  zip.entries.filter((e) => IS_ENTRY[kind](e.name)).sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);

// ── list ─────────────────────────────────────────────────────────────────────

export interface PimItem {
  path: string;
  type: 'contact' | 'group' | 'note' | 'task';
  title: string;
  /** Address or company of a contact, notebook of a note, list (and parent task) of a task; never any text. */
  detail: string;
  /** Last change of a note, due date of a task. */
  date: string | null;
  /** A note that was in the trash. */
  trashed: boolean;
  size: number;
}
/** `parent` = entry of the task a subtask belongs to. */
type Summary = Omit<PimItem, 'path' | 'size'> & { parent?: string };
interface Listing { items: PimItem[]; /** Entries that cannot be read. */ skipped: number }

const short = (s: string): string => [...s.replace(/\s+/g, ' ').trim()].slice(0, 200).join('');
const parts = (...s: Array<string | null | undefined>): string => s.filter(Boolean).join(' · ');

/** A damaged entry is left out; a listing the storage did not deliver completely must not be kept. */
const orIfDamaged = <T>(value: T) => (err: unknown): T => { if (err instanceof SourceReadError) throw err; return value; };

/** Describes one entry; rejects (or null) when a restore could not read it either. */
async function describer(zip: ZipFile, kind: PimKind): Promise<(e: ZipEntry) => Promise<Summary | null>> {
  if (kind === 'contacts') {
    const members = await namedMembers(zip);
    return async (e) => {
      const vcard = await readVcard(zip, e);
      if (vcard === null) return null;
      const base = { date: null, trashed: false };
      if (isGroupVcard(vcard)) {
        const g = contactGroupColumnsFromVcard(vcard, members.get(e.name) ?? []);
        return g && { ...base, type: 'group', title: g.name, detail: g.members.flatMap((m) => (m.kind === 'address' ? [m.name || m.address] : [])).join(', ') };
      }
      const c = contactColumnsFromVcard(vcard);
      return { ...base, type: 'contact', title: c.displayName || c.company || c.email || '', detail: parts(c.email, c.company, c.phone || c.mobile) };
    };
  }
  if (kind === 'notes') {
    const books = new Map((await readNotebooks(zip).catch(orIfDamaged([]))).map((b) => [b['id'], typeof b['name'] === 'string' ? b['name'] : '']));
    return async (e) => {
      const n = await readNote(zip, e);
      return { type: 'note', title: n.subject, detail: books.get(n.notebookId) ?? '', date: (n.updatedAt ?? n.createdAt)?.toISOString() ?? null, trashed: n.trashed };
    };
  }
  const lists = new Map((await readTaskLists(zip).catch(orIfDamaged([]))).map((l) => [l?.id, l?.name]));
  return async (e) => {
    const t = await readTask(zip, e);
    return {
      type: 'task', title: t.subject, detail: lists.get(t.listId ?? '') ?? '', date: t.dueDate?.toISOString() ?? null, trashed: false,
      ...(t.parentId ? { parent: `tasks/${t.parentId}.json` } : {}),
    };
  };
}

async function readListing(archive: ArchiveRef, index: OpenIndex, kind: PimKind): Promise<Listing> {
  const zip = await openPim(archive, index, kind);
  const out: Listing = { items: [], skipped: 0 };
  if (!zip) return out;
  const parents = new Map<PimItem, string>();
  try {
    const describe = await describer(zip, kind);
    for (const e of entriesOf(zip, kind)) {
      const s = await describe(e).catch((err: unknown) => { log.warn({ err, ref: e.name }, 'Entry of a backup not readable'); return orIfDamaged(null)(err); });
      if (!s) { out.skipped++; continue; }
      const { parent, ...rest } = s;
      const item = { ...rest, path: e.name, title: short(s.title), detail: short(s.detail), size: e.uncompressedSize };
      out.items.push(item);
      if (parent) parents.set(item, parent);
    }
  } finally {
    await zip.close();
  }
  if (parents.size) {
    const titles = new Map(out.items.map((i) => [i.path, i.title]));
    for (const [item, parent] of parents) item.detail = parts(item.detail, titles.get(parent));
  }
  out.items.sort((a, b) => a.title.localeCompare(b.title, 'de') || a.path.localeCompare(b.path));
  return out;
}

/** The last listings: a search or the next page does not read the archive again. */
const listings = new Map<string, Promise<Listing>>();
const LISTINGS_KEPT = 4;

function listingOf(archive: ArchiveRef, index: OpenIndex, kind: PimKind): Promise<Listing> {
  const id = `${kind}\n${index.header.created}\n${archive.key}`;
  const hit = listings.get(id) ?? readListing(archive, index, kind);
  listings.delete(id);
  listings.set(id, hit); // newest last
  hit.catch(() => listings.delete(id));
  if (listings.size > LISTINGS_KEPT) listings.delete(listings.keys().next().value!);
  return hit;
}

/** One page of the entries of a kind, by title. */
export async function listPimItems(
  archive: ArchiveRef, index: OpenIndex, kind: PimKind, q: { q: string; cursor: number },
): Promise<{ items: PimItem[]; total: number; totalBytes: number; nextCursor: string | null; skipped: number }> {
  const { items, skipped } = await listingOf(archive, index, kind);
  const hits = q.q ? items.filter((i) => `${i.title}\n${i.detail}`.toLowerCase().includes(q.q)) : items;
  const end = q.cursor + MESSAGES_PAGE;
  return {
    items: hits.slice(q.cursor, end), total: hits.length, totalBytes: hits.reduce((n, i) => n + i.size, 0),
    nextCursor: hits.length > end ? String(end) : null, skipped,
  };
}

// ── restore ──────────────────────────────────────────────────────────────────

/** Number and size of the selected entries. Everything asked for must be in the backup (400 otherwise). */
export function pickPimItems(zip: ZipFile | null, kind: PimKind, sel: Selection): { only: ReadonlySet<string> | null; count: number; bytes: number } {
  const only = 'paths' in sel ? new Set(sel.paths) : null;
  const picked = zip ? entriesOf(zip, kind).filter((e) => !only || only.has(e.name)) : [];
  if (!picked.length || (only && new Set(picked.map((e) => e.name)).size !== only.size)) {
    throw new RestoreHttpError(400, 'Die Auswahl enthält Einträge, die nicht in dieser Sicherung sind', { code: 'ITEMS_NOT_FOUND' });
  }
  return { only, count: picked.length, bytes: picked.reduce((n, e) => n + e.uncompressedSize, 0) };
}

/** Restores the picked entries of an opened backup (closed here) for the user `userId`. */
export async function restorePimItems(
  zip: ZipFile, index: OpenIndex, kind: PimKind, items: ItemRestore, userId: string, maxFileBytes: number, signal?: AbortSignal,
): Promise<RestoreCounts> {
  const counts = emptyCounts();
  const aborted = (): boolean => signal?.aborted === true;
  if (kind === 'contacts') await restoreAddressBook(zip, userId, counts, aborted, items.only);
  else if (kind === 'notes') await restoreNotes(zip, userId, counts, aborted, items);
  else {
    let loadFile: ((sha256: string) => Promise<Buffer>) | undefined;
    if (index.header.version === 2) { // its attachments lie in the deduplicated store
      const { io, keyring } = backupStore();
      loadFile = objectReader(io, keyring, index.header.keyId, maxFileBytes);
    }
    await restoreTasks(zip, userId, counts, maxFileBytes, aborted, loadFile, items);
  }
  if (aborted()) throw new RestoreAbortedError();
  return counts;
}
