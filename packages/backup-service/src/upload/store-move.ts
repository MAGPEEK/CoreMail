/**
 * Moves all backups to another storage (docs/backup.md 5g): from the bucket of the configuration to the external
 * storage, or back. Backups keep running on the storage they are on until everything is on the other one:
 *
 *   1. Copy. Every object is copied, read back from the new place and compared with what was read at the old one
 *      (SHA-256). The first pass reads back whatever it finds; later passes take what was written meanwhile. The
 *      place in a pass is stored page by page, so a restart goes on where it stopped.
 *   2. Switch, once a pass found nothing new and nothing runs: the store is taken for this alone (as the collector
 *      takes it), writes are refused (upload/s3.ts: `fenced`), a last pass copies the rest, and one update of the
 *      settings makes the new storage the one in use. Writes are refused for PAUSE_MS at most: a last pass that
 *      takes longer is broken off, backups run on, and the switch is tried again after the next pass.
 *   3. Nothing is deleted at the old storage. An admin may clear it afterwards. That starts only when the storage in
 *      use holds every backup the database knows. Objects of the deduplicated store go when the storage in use
 *      holds them with the same size; archives and indexes go in any case (one that is missing at the storage in
 *      use has expired or was deleted since the switch, and must not come back with a later move).
 */
import { createHash, randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { GetObjectCommand, ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3';
import { createLogger } from '@coremail/core';
import { prisma } from '@coremail/storage';
import { claimOne, claimStore, type Lease } from '../store/lease.js';
import { foreignObjects, isSnapshotKey, isStoreKey, OBJECTS_PREFIX, STORE_LISTS_PREFIX } from '../store/object-codec.js';
import { HEADER_LENGTH, isEncrypted } from '../crypto/backup-crypto.js';
import { lastProgress, RUNNING_STATUSES } from '../scheduler/job-progress.js';
import { jobObjectKeys } from '../scheduler/backup-runs.js';
import { detectCapacity } from '../scheduler/storage-detect.js';
import { storageRoom } from '../scheduler/storage-budget.js';
import { checkTarget, isExternalKey, loadCheck, loadTarget, STORE_KINDS, withIdleLimit, type TargetDeps } from './copy-target.js';
import {
  backupKeyring, clientAt, fixedByConfig, objectSize, place, putRaw, removeFrom, resetPlace, storeIdOf, storeLeft, storePlace, storeSwitched, type Where,
} from './s3.js';

const log = createLogger('backup:store-move');

export interface MoveState {
  id: string;
  to: Where;
  /** copying = backups still run on the old storage; pausing = the switch: nothing is written; done = switched. */
  state: 'copying' | 'pausing' | 'done' | 'failed';
  /** 1 = everything found at the new place is read back; later passes only take what is new. */
  pass: number;
  /** The last key of this pass that is done, and the last one of the page in work. */
  cursor: string | null;
  until: string | null;
  /** Objects looked at in this pass; copied objects and their bytes since the start. */
  seen: number;
  copied: number;
  bytes: number;
  /** A pass found nothing new, but a backup, a check or the collector still runs. */
  waiting?: boolean;
  startedAt: string;
  updatedAt: string;
  by: string;
  error?: string;
  doneAt?: string;
  /** When this pass and the one before it began: what changed since the one before is compared again. */
  passAt?: string;
  prevAt?: string;
  /** Identify the storage the move began to copy to, and the one it reads from. */
  dst?: string;
  src?: string;
  /**
   * Every key id of this installation the move knows: the configured ones (BACKUP_ENCRYPTION_KEY may be replaced
   * later) and earlier ones that listed backups name. Objects under them move like all others. Kept when a move is
   * stopped. `was`: the other key ids below objects/ at the storage the backups leave, as last seen; they are
   * not ours, stay there, block its clearing and do not stand in the way of the way back.
   */
  ids?: string[];
  was?: string[];
  /** Key ids of others known to lie at the destination (a way back to a shared storage); kept when the move is stopped. */
  tol?: string[];
  /** How often the switch was broken off because it took too long. */
  pauses?: number;
  /** What lies at the top of the storage the backups leave and is no backup of this service: it stays there. */
  others?: string[];
  /** The storages the backups left and went to, as they were at the switch: the clean-up works on these two only. */
  left?: string;
  reached?: string;
  /** Clearing the old storage after the switch. `kept` = objects of the store that the new storage does not hold with the same size. */
  cleanup?: { state: 'running' | 'done' | 'failed'; deleted: number; kept: number; by: string; at: string; error?: string };
}

/** An error whose text is ours and names no address or key: it may be shown as it is. */
class MoveError extends Error {}
/** What the card shows of an error: our own text, or only the kind of what a storage or the system said. */
const shown = (err: unknown): string => (err instanceof MoveError ? err.message
  : `Der Speicher hat einen Fehler gemeldet (${String((err as { code?: unknown } | null)?.code ?? (err as { name?: unknown } | null)?.name ?? 'unbekannt').slice(0, 60)}). Einzelheiten stehen im Protokoll des Sicherungsdienstes.`);

export interface MoveDeps {
  /** how long a pass that was broken off may take to stop before the move gives up */
  hangMs?: number; settleMs?: number; waitMs?: number; retryMs?: number; pageSize?: number; pauseMs?: number; target?: TargetDeps }

/** Longer than an answer of `place()` may be old (upload/s3.ts), with room for a slow clock. */
const SETTLE_MS = 5_000;
const IDLE_MS = 5 * 60_000;
const COPIES = 6;
/** The longest time writes are refused for a switch, however large the store is. */
export const PAUSE_MS = 5 * 60_000;
const PAUSES = 3;

/** How long a running backup or store run keeps the external storage from being given up. */
export const BUSY_MS = 60 * 60_000;
export const SHARED = 'Am vorherigen Speicher liegen auch Daten einer anderen Installation. Er wird nicht geleert, und es wurde nichts gelöscht.';
class Cancelled extends Error {}
/** The last pass did not end within PAUSE_MS. */
class PauseOver extends Error {}
class Hung extends Error {}
/** The switch is stored already (its answer never came). */
class Switched extends Error {}

const sleep = (ms: number): Promise<void> => new Promise((go) => { setTimeout(go, ms); });
const other = (w: Where): Where => (w === 'target' ? 'default' : 'target');
const gone = (err: unknown): boolean => (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 404 || (err as { name?: string })?.name === 'NoSuchKey';

export async function loadMove(): Promise<MoveState | null> {
  const row = await prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { storeMove: true } as never }) as { storeMove?: unknown } | null;
  const m = row?.storeMove as Partial<MoveState> | null | undefined;
  return m && typeof m.id === 'string' ? structuredClone(m) as MoveState : null;
}

/** false = this move was cancelled or replaced meanwhile: whoever still works on it stops. */
async function save(m: MoveState, also: Record<string, unknown> = {}): Promise<boolean> {
  m.updatedAt = new Date().toISOString();
  const { count } = await prisma.backupSettings.updateMany({ where: { id: 'singleton', storeMove: { path: ['id'], equals: m.id } } as never, data: { ...also, storeMove: structuredClone(m) } as never });
  return count > 0;
}

// ── What the settings show, and whether a move may start ──

export interface MainView {
  where: Where;
  /** BACKUP_S3_ENDPOINT decides: nothing can be chosen here. */
  fixed: boolean;
  /** May all backups go to the external storage now? `why` says what is in the way. */
  can: boolean;
  why?: 'config' | 'kind' | 'place' | 'check';
  move: MoveState | null;
}

export async function mainView(): Promise<MainView> {
  if (fixedByConfig()) return { where: 'default', fixed: true, can: false, why: 'config', move: null };
  const [{ main }, target, move, check] = await Promise.all([place(true), loadTarget(), loadMove(), loadCheck()]);
  const why = !target || !STORE_KINDS.includes(target.kind) ? 'kind' as const
    : await storePlace() !== 'same' ? 'place' as const
      : !check?.ok ? 'check' as const : null;
  return { where: main, fixed: false, can: !why, ...(why ? { why } : {}), move };
}

export type MoveRefusal = 'STORE_MOVE_FOREIGN' | 'STORE_MOVE_ONE_PLACE' | 'STORE_MOVE_FIXED' | 'STORE_MOVE_KIND' | 'STORE_MOVE_PLACE' | 'STORE_MOVE_CHECK' | 'STORE_MOVE_SPACE' | 'STORE_MOVE_RUNNING' | 'STORE_MOVE_SAME' | 'STORE_MOVE_NO_LIST';
const REFUSAL: Record<NonNullable<MainView['why']>, MoveRefusal> = { config: 'STORE_MOVE_FIXED', kind: 'STORE_MOVE_KIND', place: 'STORE_MOVE_PLACE', check: 'STORE_MOVE_CHECK' };

/**
 * Are the external storage and the storage of the configuration one and the same place (the same bucket under
 * another name or address)? Something written to the one then shows at the other. A move between them would copy
 * nothing, and clearing "the old one" would delete every backup.
 */
export async function onePlace(at: Where = 'target'): Promise<boolean> {
  const key = `check/${randomUUID()}.same`;
  // written where the backups go (or lie), so the way back needs no write to a storage that is full or read-only
  const [here, there] = [clientAt(other(at), { maxAttempts: 1 }), clientAt(at, { maxAttempts: 1 })];
  await putRaw(at, key, Readable.from([Buffer.from('coremail')]));
  try {
    return await objectSize(key, here, { abortSignal: AbortSignal.timeout(20_000) }) !== null;
  } finally {
    // a storage that does not let go of the check object would not let go of an expired backup either
    await removeFrom(key, there);
  }
}

/** What lies at the top of a storage: folders with a slash at their end, and files. Also shows that it can be listed. */
async function tops(client: S3Client): Promise<string[]> {
  const page = await client.send(new ListObjectsV2Command({ Bucket: '', Delimiter: '/' }), { abortSignal: AbortSignal.timeout(20_000) });
  return [...(page.CommonPrefixes ?? []).map((p) => p.Prefix ?? ''), ...(page.Contents ?? []).map((o) => o.Key ?? '')].filter(Boolean);
}
const strangers = (names: string[]): string[] => names.filter((n) => n !== 'check/' && !OWN_ROOTS.includes(n)).slice(0, 20).map((n) => n.slice(0, 80));



/** Starts copying all backups to `to`, or goes on with a move there that failed. */
export async function startMove(to: Where, by: string, deps: MoveDeps = {}): Promise<{ ok: true } | { ok: false; code: MoveRefusal }> {
  const view = await mainView();
  const no = (code: MoveRefusal) => ({ ok: false as const, code });
  if (view.fixed) return no('STORE_MOVE_FIXED');
  const active = view.move && view.move.state !== 'done' ? view.move : null;
  if (active && active.to !== to && active.state !== 'failed') return no('STORE_MOVE_RUNNING');
  if (active?.to === to && active.state !== 'failed') { kickMove(deps); return { ok: true }; }
  if (view.where === to) return no('STORE_MOVE_SAME');
  // the way back needs no check of the external storage: the backups are read from it as they are
  if (to === 'target' ? view.why : view.why === 'kind' || view.why === 'place') return no(REFUSAL[view.why!]);
  if (to === 'target') {
    try {
      // now, not only when it was set up: write, read back, delete, and a bucket that keeps versions is refused
      await checkTarget((await loadTarget(true))!, process.env, { ...deps.target, inUse: true });
    } catch (err) {
      log.warn({ err: (err as Error).name }, 'The external storage did not pass its check before the move');
      return no('STORE_MOVE_CHECK');
    }
  }
  let there: string[];
  try {
    // all backups need a storage that says what it holds (a signature without the right to list does not)
    there = await tops(clientAt(to, { maxAttempts: 1 }));
  } catch (err) {
    log.warn({ err: (err as Error).name }, 'The storage the backups shall move to cannot be listed');
    return no('STORE_MOVE_NO_LIST');
  }
  try {
    if (await onePlace(to)) return no('STORE_MOVE_ONE_PLACE');
  } catch (err) {
    // it cannot be told apart from the storage in use, or it keeps what was written to it: then nothing moves
    log.warn({ err: (err as Error).name }, 'The check object did not come and go at the external storage');
    return no('STORE_MOVE_CHECK');
  }
  // Room, where the storage tells. Not when backups lie there already (a move that goes on, or the way back to a
  // storage that was not cleared): how much of them is there is not known without reading it all.
  const holds = async (): Promise<boolean> => {
    if (there.some((n) => OWN_ROOTS.includes(n) && n !== 'full-backup/')) return true;
    // the monthly copies lie under full-backup/ as well: they are no backups that moved there before
    if (there.includes('full-backup/')) for await (const page of pages(clientAt(to), null)) return page.some((o) => movable(o.key));
    return false;
  };
  if (!active && !(await holds().catch(() => true))) {
    const room = await storageRoom().catch((err: unknown) => { log.warn({ err }, 'Size of the backups not known: the room at the other storage is not checked'); return null; });
    const free = to === 'target' ? room?.external?.freeBytes ?? null : (await detectCapacity().catch(() => null))?.freeBytes ?? null;
    if (free !== null && room && free < room.usedBytes) return no('STORE_MOVE_SPACE');
  }
  // a bucket or folder shared with another installation: its backups are not ours to move, overwrite or clear
  // Objects under a key of this installation that is not configured any more move along (a backup is never split);
  // the ids are noted with the move, so the way back knows them even when their backups have expired since.
  let own: Set<string> | null = null;
  let was: string[] = [];
  let tol: string[] = [];
  if (!active) {
    try {
      const prev = await notes();
      ({ own, was } = await sortIds(prev.ids, other(to), await idsAt(to)));
      // what lay at the storage the backups return to and was not ours then is not ours now, and no reason to refuse
      tol = prev.left === await storeIdOf(to) ? prev.was : [];
      if (await foreignAt(to, own, tol)) return no('STORE_MOVE_FOREIGN');
    } catch (err) {
      log.warn({ err: (err as Error).name }, 'The storages could not be checked for backups of another installation');
      return no('STORE_MOVE_CHECK');
    }
  }
  const noted = own ? { ids: [...own], was, tol } : {};
  const now = new Date().toISOString();
  const move: MoveState = active?.to === to
    ? { ...active, state: 'copying', by, updatedAt: now }
    : { id: randomUUID(), to, ...noted, dst: await storeIdOf(to), src: await storeIdOf(other(to)), state: 'copying', pass: 1, cursor: null, until: null, seen: 0, copied: 0, bytes: 0, startedAt: now, updatedAt: now, by };
  delete move.error;
  delete move.pauses;
  await prisma.backupSettings.upsert({ where: { id: 'singleton' }, create: { id: 'singleton', storeMove: move } as never, update: { storeMove: move } as never });
  resetPlace();
  kickMove(deps);
  return { ok: true };
}

/**
 * Does a storage hold backups of another installation under the prefixes of this one? Looked at per prefix: the
 * first objects. An object of the store tells by the key id in its name; an archive or index no job knows by the key id
 * in its header (a file that is no encrypted backup at all proves nothing and passes). `ids` = the key ids of this
 * installation; `tolerated` = ids of others that lay there before and were never touched.
 */
const keyringIds = (): string[] => backupKeyring().keys.map((k) => k.id.toString('hex'));
/** The key ids the objects of a storage are named with (the folders below `objects/`). */
async function idsAt(where: Where): Promise<string[]> {
  const page = await clientAt(where, { maxAttempts: 1 }).send(new ListObjectsV2Command({ Bucket: '', Prefix: OBJECTS_PREFIX, Delimiter: '/' }), { abortSignal: AbortSignal.timeout(20_000) });
  return (page.CommonPrefixes ?? []).flatMap((p) => /^objects\/([0-9a-f]{16})\/$/.exec(p.Prefix ?? '')?.[1] ?? []);
}
/** The id of the key a stored file was encrypted with, from its header (readable without the key); null = no such file, or no encrypted backup. */
async function headId(client: S3Client, key: string): Promise<string | null> {
  try {
    const out = await client.send(new GetObjectCommand({ Bucket: '', Key: key, Range: `bytes=0-${HEADER_LENGTH - 1}` }), { abortSignal: AbortSignal.timeout(20_000) });
    const parts: Buffer[] = [];
    for await (const chunk of out.Body as Readable) parts.push(chunk as Buffer);
    const h = Buffer.concat(parts);
    return isEncrypted(h) && h.length >= HEADER_LENGTH ? h.subarray(HEADER_LENGTH - 8, HEADER_LENGTH).toString('hex') : null;
  } catch (err) {
    if (gone(err)) return null;
    throw err;
  }
}
/**
 * The key ids of this installation: the configured keys, the ones a move before noted, and every id that
 * `unknown` lists and the index of a listed incremental backup names in its header. BACKUP_ENCRYPTION_KEY may have
 * been replaced since such a backup was made: its objects are ours all the same, and a backup is never split.
 */
async function ownIds(noted: string[], unknown: string[]): Promise<Set<string>> {
  const ids = new Set([...keyringIds(), ...noted]);
  const open = new Set(unknown.filter((id) => !ids.has(id)));
  if (!open.size) return ids;
  // an index may lie on either storage (after the external one was given up and came back, only there)
  const both = [clientAt('default', { maxAttempts: 1 }), clientAt('target', { maxAttempts: 1 })];
  const indexes = (await prisma.backupJob.findMany({ where: { status: { not: 'EXPIRED' }, downloadUrl: { not: null } }, orderBy: { createdAt: 'asc' }, select: { downloadUrl: true } }))
    .map((j) => j.downloadUrl!).filter((k) => isSnapshotKey(k));
  await pool(COPIES, indexes, async (key) => {
    if (!open.size) return;
    const id = await headId(both[0]!, key) ?? await headId(both[1]!, key);
    if (id && open.delete(id)) ids.add(id);
  });
  return ids;
}
const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : []);
/** What the move before this one noted, whatever became of it (done, stopped, given up): our key ids, and those of others at the storage `left`. */
async function notes(): Promise<{ ids: string[]; was: string[]; left: string | null }> {
  const row = await prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { storeMove: true } as never }) as { storeMove?: { ids?: unknown; was?: unknown; left?: unknown } | null } | null;
  const m = row?.storeMove;
  return { ids: texts(m?.ids), was: texts(m?.was), left: typeof m?.left === 'string' ? m.left : null };
}
const notedIds = async (): Promise<string[]> => (await notes()).ids;
/**
 * The one rule against a split backup, asked anew for every pass and before a storage is cleared: every folder
 * below objects/ at `src` is either ours (`own`: its objects are copied, and cleared with their indexes) or not
 * (`was`: it stays, the card names it, and that storage is never cleared).
 */
async function sortIds(noted: string[], src: Where, also: string[] = []): Promise<{ own: Set<string>; was: string[] }> {
  const here = await idsAt(src);
  const own = await ownIds(noted, [...here, ...also]);
  return { own, was: here.filter((id) => !own.has(id)) };
}

async function foreignAt(where: Where, ids: ReadonlySet<string>, tolerated: string[]): Promise<boolean> {
  const client = clientAt(where, { maxAttempts: 1 });
  const foreign = foreignObjects(new Set([...ids, ...tolerated]));
  const known = new Set((await prisma.backupJob.findMany({ where: { downloadUrl: { not: null } }, select: { downloadUrl: true, progressMeta: true } })).flatMap((j) => jobObjectKeys(j)));
  for (const root of OWN_ROOTS) {
    const page = await client.send(new ListObjectsV2Command({ Bucket: '', Prefix: root, MaxKeys: 200 }), { abortSignal: AbortSignal.timeout(20_000) });
    const keys = (page.Contents ?? []).map((o) => o.Key ?? '').filter((k) => movable(k));
    if (keys.some(foreign)) return true;
    if (root === OBJECTS_PREFIX) continue;
    for (const key of keys.filter((k) => !known.has(k) && k.endsWith('.enc')).slice(0, 3)) {
      const id = await headId(client, key);
      if (id && !ids.has(id)) return true;
    }
  }
  return false;
}

/**
 * The external storage with all backups on it is gone for good: the storage of the configuration is used again,
 * without them. Only when the external one gives no answer. Nothing is deleted; what was made until now counts as
 * lying on another storage (it stays in the lists, marked, and never expires), exactly as after a change of the
 * storage by configuration.
 */
export async function leaveTarget(): Promise<'ok' | 'none' | 'running' | 'busy' | 'answers'> {
  if (fixedByConfig() || (await place(true)).main !== 'target') return 'none';
  const m = await loadMove();
  if (m?.state === 'copying' || m?.state === 'pausing' || m?.cleanup?.state === 'running') return 'running';
  // Not beside work on the store: a run that goes on after the change would lie on two storages. A job counts
  // while it made progress within the last hour (BUSY_MS; one of an older version: while it began then), so a
  // long run that still works is seen, and one that hangs on the dead storage does not block the way out for ever.
  const since = Date.now() - BUSY_MS;
  const jobs = await prisma.backupJob.findMany({ where: { status: { in: [...RUNNING_STATUSES] } } as never, select: { startedAt: true, createdAt: true, progressMeta: true } });
  if (jobs.some((j) => (lastProgress(j) ?? new Date(j.startedAt ?? j.createdAt).getTime()) >= since)
    || await prisma.backupStoreRun.findFirst({ where: { status: 'RUNNING', startedAt: { gte: new Date(since) } }, select: { id: true } })) return 'busy';
  try { await tops(clientAt('target', { maxAttempts: 1 })); return 'answers'; } catch { /* no answer: the way out is open */ }
  const at = new Date();
  const { count } = await prisma.backupSettings.updateMany({
    where: { id: 'singleton', mainOnTarget: true } as never,
    data: { mainOnTarget: false, storeId: await storeIdOf('default'), storeMovedAt: at, storeUnknownSince: null, storeMove: { ids: await notedIds() } } as never,
  });
  if (!count) return 'none';
  storeLeft(at);
  log.warn('The external storage with all backups was given up: the storage of the configuration is used again');
  return 'ok';
}

/** Stops a move before its switch. What was copied stays at the other storage. */
export async function cancelMove(): Promise<'ok' | 'none' | 'late'> {
  const m = await loadMove();
  if (!m || m.state === 'done') return 'none';
  if (m.state === 'pausing') return 'late';
  // a JSON column takes no plain null; an object without an id reads as none. What the move knew of the keys stays.
  // not when the switch came in between: its record is what the clean-up works from
  const { count } = await prisma.backupSettings.updateMany({ where: { id: 'singleton', mainOnTarget: { not: m.to === 'target' }, storeMove: { path: ['id'], equals: m.id } } as never, data: { storeMove: { ids: m.ids ?? [], was: m.tol ?? [], left: m.dst ?? null } } as never });
  resetPlace();
  return count ? 'ok' : 'late';
}

// ── Copying ──

/** Where this service keeps backups. Anything else in a bucket or folder belongs to someone else. */
/**
 * Where this service keeps backups, in key order: archives and snapshots with their indexes (`full-backup/`,
 * `mailbox/`), system backups (`system/`), the deduplicated store (`objects/`) and its work lists (`store/`).
 * Every writer of upload/s3.ts and store/ uses one of them. Anything else in a bucket or folder belongs to someone
 * else: it is never listed, copied or deleted, and `others` of the move names it.
 */
export const OWN_ROOTS: readonly string[] = ['full-backup/', 'mailbox/', OBJECTS_PREFIX, STORE_LISTS_PREFIX, 'system/'];
/**
 * Only the backups of this service, without the copies that belong on the external storage itself (their keys
 * name it). A key the other storage cannot hold is not left out: the copy fails, and with it the move.
 */
export const movable = (key: string): boolean => OWN_ROOTS.some((root) => key.startsWith(root)) && !isExternalKey(key);

async function open(client: S3Client, key: string): Promise<{ body: Readable; contentType: string | undefined; metadata: Record<string, string> | undefined } | null> {
  try {
    const out = await client.send(new GetObjectCommand({ Bucket: '', Key: key }));
    return { body: withIdleLimit(out.Body as Readable, IDLE_MS), contentType: out.ContentType, metadata: out.Metadata };
  } catch (err) {
    if (gone(err)) return null;
    throw err;
  }
}

/** SHA-256 of an object as it is stored; null = it is not there. */
async function digest(client: S3Client, key: string): Promise<string | null> {
  const o = await open(client, key);
  if (!o) return null;
  const hash = createHash('sha256');
  for await (const chunk of o.body) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * One object from `src` to the storage `to`. `known` = its size there as the listing told it (undefined = the
 * listing did not show it: asked now). `verify` = an object of the same size there is read back and compared
 * instead of being taken as copied. true = it was copied now.
 */
async function copyOne(src: S3Client, dst: S3Client, to: Where, o: Listed, known: number | undefined, verify: boolean, since: number, mine: () => void): Promise<boolean> {
  if ((known ?? await objectSize(o.key, dst)) === o.size) {
    // The work lists of the store are rewritten in place, and so is an object that a backup repairs (same key, same
    // size): the size says nothing about them. What changed since the pass before this one began is compared (that
    // pass may have read it before the change); an object whose date the storage does not tell counts as changed.
    const rewritten = o.key.startsWith(STORE_LISTS_PREFIX) || !o.modified || o.modified.getTime() >= since;
    if (!verify && !rewritten) return false;
    const here = await digest(src, o.key);
    if (here !== null && here === await digest(dst, o.key)) return false;
  }
  const from = await open(src, o.key);
  if (!from) {
    // deleted since the listing; an object that is still listed but cannot be read must not be passed over
    if (await objectSize(o.key, src) !== null) { log.warn({ key: o.key }, 'Listed, but not readable'); throw new MoveError('Ein Objekt ist am Speicher gelistet, lässt sich aber nicht lesen. Welches, steht im Protokoll des Sicherungsdienstes.'); }
    return false;
  }
  mine(); // a process that stood still and lost the move writes and deletes nothing more
  const hash = createHash('sha256');
  const meter = new Transform({ transform(chunk: Buffer, _enc, done) { hash.update(chunk); done(null, chunk); } });
  from.body.on('error', (err) => meter.destroy(err));
  from.body.pipe(meter);
  try {
    await putRaw(to, o.key, meter, { contentType: from.contentType, metadata: from.metadata });
  } finally {
    from.body.destroy();
    meter.destroy();
  }
  if (await digest(dst, o.key) !== hash.digest('hex')) {
    mine();
    await removeFrom(o.key, dst).catch(() => undefined); // written by this very step
    log.warn({ key: o.key }, 'The copy does not read back as the original');
    throw new MoveError('Eine Kopie stimmt nicht mit dem Original überein. Welche, steht im Protokoll des Sicherungsdienstes.');
  }
  // deleted at the old storage while it was copied: the delete could not know of this copy yet
  if (await objectSize(o.key, src) === null) {
    mine();
    // never at the storage in use: after a switch a missing object at the old one says nothing
    if ((await place(true)).main === to) throw new Switched();
    await removeFrom(o.key, dst);
    return false;
  }
  return true;
}

interface Listed { key: string; size: number; modified?: Date | undefined }
// shortcut: the clock of a storage may differ from ours by up to an hour (S3 itself refuses requests beyond 15
// minutes), ask the storage for its own time if a mounted folder with a clock further off must be supported.
const CLOCK_SLACK_MS = 3_600_000;

/** Stops at the first failure and waits for what is under way: nothing goes on copying behind a pass that ended. */
async function pool<T>(size: number, items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed: { err: unknown } | null = null;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (!failed && next < items.length) {
      try { await work(items[next++]!); } catch (err) { failed ??= { err }; }
    }
  }));
  if (failed) throw (failed as { err: unknown }).err;
}

/**
 * The backups of a storage, page by page, from behind `startAfter` on: root by root, so nothing of others is ever
 * read. Fails when a listing cannot be read to its end.
 */
async function* pages(client: S3Client, startAfter: string | null, pageSize?: number): AsyncGenerator<Listed[]> {
  for (const root of OWN_ROOTS) {
    const within = startAfter?.startsWith(root);
    if (startAfter && !within && startAfter > root) continue; // done already
    let token: string | undefined;
    for (;;) {
      const page = await client.send(new ListObjectsV2Command({ Bucket: '', Prefix: root, ...(token ? { ContinuationToken: token } : within ? { StartAfter: startAfter! } : {}), ...(pageSize ? { MaxKeys: pageSize } : {}) }));
      yield (page.Contents ?? []).flatMap((o) => (o.Key ? [{ key: o.Key, size: o.Size ?? 0, modified: o.LastModified }] : []));
      if (!page.IsTruncated) break;
      if (!page.NextContinuationToken || page.NextContinuationToken === token) throw new MoveError('Die Liste des Speichers ist unvollständig');
      token = page.NextContinuationToken;
    }
  }
}

/**
 * What the storage the backups go to holds, read along with the listing of the other one: one request per page
 * instead of one per object. Returns the sizes of what it lists up to `last`. Where the two storages order their
 * keys differently (a folder does) a key may be missed: it then counts as not seen, never as there.
 */
function along(client: S3Client, startAfter: string | null, pageSize?: number): (last: string) => Promise<Map<string, number>> {
  const it = pages(client, startAfter, pageSize);
  let page: Listed[] = [];
  let i = 0;
  let end = false;
  return async (last) => {
    const sizes = new Map<string, number>();
    for (;;) {
      for (; i < page.length && page[i]!.key <= last; i++) sizes.set(page[i]!.key, page[i]!.size);
      if (i < page.length || end) return sizes;
      const next = await it.next();
      if (next.done) end = true; else { page = next.value; i = 0; }
    }
  };
}

/** One pass over the old storage, from the stored place on; returns how many objects it copied. */
async function pass(m: MoveState, lease: Lease, resumed: boolean, deps: MoveDeps, until?: number): Promise<number> {
  // the switch was stored although its answer never came: nothing of the old storage may be copied over the new one
  if ((await place(true)).main === m.to) throw new Switched();
  const [src, dst] = [clientAt(other(m.to)), clientAt(m.to)];
  let copied = 0;
  // a page that was in work when the process ended may hold objects that were written but not read back
  const inWork = resumed ? m.until : null;
  let unsure = inWork !== null;
  await sameDst(m);
  // the keys are asked again in every pass: one may have been replaced while the move stood still
  const { own, was } = await sortIds(m.ids ?? await notedIds(), other(m.to));
  m.ids = [...own];
  m.was = was;
  if (!resumed) {
    m.seen = 0;
    m.passAt = new Date().toISOString();
    // also what lies below objects/ under a key of another installation: it stays where it is
    m.others = [...strangers(await tops(src)), ...(m.was ?? []).map((id) => `${OBJECTS_PREFIX}${id}/`)].slice(0, 20);
  }
  // from the start of the last pass that ran to its end: one that was broken off has not seen everything
  const since = new Date(m.prevAt ?? m.startedAt).getTime() - CLOCK_SLACK_MS;
  const late = (): void => { if (until && Date.now() > until) throw new PauseOver(); };
  const there = along(dst, m.cursor, deps.pageSize);
  const foreign = foreignObjects(own);
  for await (const items of pages(src, m.cursor, deps.pageSize)) {
    if (!items.length) continue;
    late();
    m.until = items.at(-1)!.key;
    await lease.assertHeld();
    if (!(await save(m))) throw new Cancelled();
    const verify = m.pass === 1 || unsure;
    const sizes = await there(m.until);
    await pool(COPIES, items.filter((o) => movable(o.key) && !foreign(o.key)), async (o) => {
      late();
      if (await copyOne(src, dst, m.to, o, sizes.get(o.key), verify, since, () => lease.assertRecent())) { copied++; m.copied++; m.bytes += o.size; }
      m.seen++;
    });
    if (items.some((o) => o.key === inWork)) unsure = false;
    m.cursor = m.until;
  }
  if (m.passAt) m.prevAt = m.passAt;
  return copied;
}

/** Both storages are still the ones the move began with: a changed address or bucket is another storage, whatever lies there. */
async function sameDst(m: MoveState): Promise<void> {
  if (!m.dst && !m.src) return;
  await loadTarget(true);
  if ((m.dst && await storeIdOf(m.to) !== m.dst) || (m.src && await storeIdOf(other(m.to)) !== m.src)) throw new MoveError('Ein Speicher des Umzugs wurde währenddessen geändert. Es wurde nicht umgeschaltet.');
}

/** How many backups the database knows are not on a storage. */
async function missingAt(client: S3Client): Promise<number> {
  const known = (await prisma.backupJob.findMany({ where: { status: 'COMPLETED', downloadUrl: { not: null } }, select: { downloadUrl: true } })).map((j) => j.downloadUrl!).filter((k) => !isExternalKey(k));
  const missing: string[] = [];
  await pool(COPIES, known, async (key) => { if (await objectSize(key, client) === null) missing.push(key); });
  // which ones: an admin deletes their entries, or looks for the files (keys only, never content)
  if (missing.length) log.warn({ count: missing.length, keys: missing.slice(0, 50) }, 'Listed backups whose file is not on the storage');
  return missing.length;
}

/** Is a backup, a restore or an import at work? They are not all behind the lease of the store. */
const busy = async (): Promise<boolean> => !!(await prisma.backupJob.findFirst({ where: { status: { in: [...RUNNING_STATUSES] } } as never, select: { id: true } }));

async function runMove(deps: MoveDeps): Promise<void> {
  const lease = await claimOne('store-move');
  if (!lease) return; // another process of the service copies
  let m: MoveState | null = null;
  try {
    m = await loadMove();
    if (!m || (m.state !== 'copying' && m.state !== 'pausing')) return;
    // A process that worked on this move before and lost its lease without noticing can store nothing for it any
    // more: every update names the id, and the id is new from here on.
    const taken = m.id;
    m.id = randomUUID();
    if (!(await prisma.backupSettings.updateMany({ where: { id: 'singleton', storeMove: { path: ['id'], equals: taken } } as never, data: { storeMove: structuredClone(m) } as never })).count) return;
    let resumed = m.cursor !== null || m.until !== null;
    // the process ended in the middle of the switch: writes are let in again, and the switch is prepared anew
    if (m.state === 'pausing') { m.state = 'copying'; if (!(await save(m))) return; resetPlace(); }
    for (let failures = 0, switches = 0; ;) {
      try {
        const copied = await pass(m, lease, resumed, deps);
        resumed = false;
        failures = 0;
        const first = m.pass === 1;
        m.pass++;
        m.cursor = m.until = null;
        if (!(await save(m))) return;
        if (first || copied) continue;
        const quiet = await claimStore();
        if (!quiet || await busy()) {
          await quiet?.release();
          m.waiting = true;
          if (!(await save(m))) return;
          await sleep(deps.waitMs ?? 30_000);
          continue;
        }
        try {
          delete m.waiting;
          m.state = 'pausing';
          if (!(await save(m))) return;
          resetPlace();
          const until = Date.now() + (deps.pauseMs ?? PAUSE_MS);
          const last = (async () => {
            // every write that was answered "done" before now is on the old storage when the last pass reads it
            await sleep(deps.settleMs ?? SETTLE_MS);
            await pass(m, lease, false, deps, until);
            // a storage that came back empty, or was read wrongly, lists nothing to copy: the backups must be there all the same
            const missing = await missingAt(clientAt(m.to));
            if (missing) throw new MoveError(`Am neuen Speicher fehlen ${missing} Sicherungen, die verzeichnet sind. Es wurde nicht umgeschaltet. Fehlt eine Sicherung schon am bisherigen Speicher, löschen Sie ihren Eintrag in der Liste der Sicherungen.`);
          })();
          let timer: NodeJS.Timeout | undefined;
          const over = new Promise<'over'>((go) => { timer = setTimeout(() => go('over'), Math.max(0, until - Date.now())); });
          const how = await Promise.race([last.then(() => 'through' as const), over]).finally(() => clearTimeout(timer));
          if (how === 'over') {
            // writes are let in again now, whatever the copy under way still needs to end
            m.state = 'copying';
            if (!(await save(m))) return;
            resetPlace();
            // the store is free for backups before the broken-off pass has ended: a request that hangs must not hold it
            await quiet.release();
            const hangs = await Promise.race([last.then(() => false, () => false), sleep(deps.hangMs ?? 60_000).then(() => true)]);
            if (hangs) throw new Hung();
            throw new PauseOver();
          }
          await quiet.assertHeld();
          await sameDst(m);
          // one update: the storage in use, its id (so nothing reads as "stayed behind") and the end of the move
          const done: MoveState = { ...m, state: 'done', doneAt: new Date().toISOString(), cursor: null, until: null, left: await storeIdOf(other(m.to)), reached: await storeIdOf(m.to) };
          if (!(await save(done, { mainOnTarget: m.to === 'target', storeId: await storeIdOf(m.to), storeMovedAt: null, storeUnknownSince: null }))) return;
          storeSwitched();
          log.info({ to: m.to, copied: m.copied, bytes: m.bytes }, 'All backups lie on the other storage now');
          return;
        } finally {
          await quiet.release();
        }
      } catch (err) {
        if (err instanceof Cancelled) return;
        if (err instanceof Hung) {
          // the pass still runs somewhere inside a request: no second one beside it. It can write nothing more once the
          // lease is released (it asks before every put and delete).
          m.state = 'failed';
          m.error = 'Der Speicher antwortet nicht mehr. Der Umzug wurde angehalten, die Sicherungen laufen weiter wie bisher.';
          await save(m).catch(() => true);
          resetPlace();
          return;
        }
        if (err instanceof Switched) {
          const done: MoveState = { ...m, state: 'done', doneAt: m.doneAt ?? new Date().toISOString(), cursor: null, until: null, left: await storeIdOf(other(m.to)), reached: await storeIdOf(m.to) };
          delete done.error;
          if (await save(done)) storeSwitched();
          return;
        }
        const switching = m.state === 'pausing' || err instanceof PauseOver;
        m.state = 'copying'; // writes are let in again
        if (err instanceof PauseOver) {
          m.pauses = (m.pauses ?? 0) + 1;
          log.warn({ pauses: m.pauses }, 'The switch of the backups took too long and was broken off; backups run on');
          if (m.pauses < PAUSES) {
            if (!(await save(m).catch(() => true))) return;
            resetPlace();
            await sleep(deps.waitMs ?? 30_000);
            resumed = false;
            m.cursor = m.until = null;
            continue;
          }
          err = new MoveError(`Das Umschalten hat ${PAUSES}-mal länger gedauert als erlaubt und wurde abgebrochen. Die Sicherungen laufen weiter wie bisher.`);
        } else log.warn({ err, pass: m.pass }, 'Copying the backups to the other storage failed');
        // a switch that fails again and again must not refuse writes for ever: its failures are never forgotten
        if (switching) switches++;
        if (++failures >= 3 || switches >= 3 || err instanceof Error && m.pauses === PAUSES) {
          m.state = 'failed';
          m.error = shown(err).slice(0, 300);
        }
        if (!(await save(m).catch(() => true))) return;
        resetPlace();
        if (m.state === 'failed') return;
        await sleep(deps.retryMs ?? 30_000);
        resumed = true;
      }
    }
  } finally {
    await lease.release();
  }
}

let moving: Promise<void> | null = null;
/** Runs the move in this process unless it runs already (here or in another one). */
export function kickMove(deps: MoveDeps = {}): Promise<void> {
  return moving ??= runMove(deps).catch((err: unknown) => { log.error({ err }, 'The move of the backups ended unexpectedly'); }).finally(() => { moving = null; });
}

// ── Clearing the old storage, only when an admin says so ──

async function runCleanup(deps: MoveDeps): Promise<void> {
  const lease = await claimOne('store-move');
  if (!lease) return;
  try {
    const m = await loadMove();
    const c = m?.cleanup;
    if (!m || m.state !== 'done' || c?.state !== 'running') return;
    try {
      // The two storages must still be the ones of the switch: an external storage that was set up anew since is
      // not "the old one", whatever lies on it. Asked again for every page, with the target read fresh.
      const sameTwo = async (): Promise<void> => {
        await loadTarget(true);
        if ((await place(true)).main !== m.to || !m.left || !m.reached || await storeIdOf(other(m.to)).catch(() => null) !== m.left || await storeIdOf(m.to).catch(() => null) !== m.reached) {
          throw new MoveError('Die Speicher sind nicht mehr die des Umzugs. Es wurde nichts weiter gelöscht.');
        }
      };
      await sameTwo();
      if (await onePlace(m.to)) throw new MoveError('Der externe Speicher und der Speicher der Konfiguration sind derselbe Ort. Es wurde nichts gelöscht.');
      const [old, main] = [clientAt(other(m.to), { maxAttempts: 1 }), clientAt(m.to)];
      // Everything was read back before the switch; what the storage in use lost since would have its last copy
      // here. So first every backup the database knows must be there.
      const jobs = await prisma.backupJob.findMany({ where: { status: { not: 'EXPIRED' }, downloadUrl: { not: null } }, select: { status: true, downloadUrl: true, progressMeta: true } });
      // with the files beside an archive (address book, manifest), which a job names before it uploads them
      const wanted = new Set(jobs.flatMap((j) => jobObjectKeys(j)));
      const missing = await missingAt(main);
      if (missing) throw new MoveError(`Am jetzigen Speicher fehlen ${missing} Sicherungen. Am vorherigen Speicher wurde nichts gelöscht.`);
      const { own, was } = await sortIds(m.ids ?? [], other(m.to));
      if (was.length) throw new MoveError(SHARED);
      const foreign = foreignObjects(own);
      const there = along(main, null, deps.pageSize);
      for await (const items of pages(old, null, deps.pageSize)) {
        if (!items.length) continue;
        await lease.assertHeld();
        await sameTwo();
        const sizes = await there(items.at(-1)!.key);
        await pool(COPIES, items.filter((o) => movable(o.key) && !foreign(o.key)), async (o) => {
          // What the storage in use holds with the same size goes. An object of the store stays otherwise. An archive
          // or index stays when the storage in use holds it with another size, or lacks it although a job names it;
          // one that no job names has expired or was deleted since the switch and goes, or a later move brings it back.
          const size = sizes.get(o.key) ?? await objectSize(o.key, main);
          if (size !== o.size && (isStoreKey(o.key) || size !== null || wanted.has(o.key))) { c.kept++; return; }
          lease.assertRecent(); // a process that stood still deletes nothing: the backups may have moved back since
          await removeFrom(o.key, old);
          c.deleted++;
        });
        if (!(await save(m))) return;
      }
      c.state = 'done';
    } catch (err) {
      log.warn({ err }, 'Clearing the old backup storage failed');
      c.state = 'failed';
      c.error = shown(err).slice(0, 300);
    }
    c.at = new Date().toISOString();
    await save(m);
  } finally {
    await lease.release();
  }
}

let clearing: Promise<void> | null = null;
function kickCleanup(deps: MoveDeps = {}): Promise<void> {
  return clearing ??= runCleanup(deps).catch((err: unknown) => { log.error({ err }, 'Clearing the old backup storage ended unexpectedly'); }).finally(() => { clearing = null; });
}

/** Deletes at the storage the backups moved away from what the one in use holds as well. */
export async function startCleanup(by: string, deps: MoveDeps = {}): Promise<'ok' | 'none' | 'running' | 'shared'> {
  const m = await loadMove();
  if (!m || m.state !== 'done') return 'none';
  if (m.cleanup?.state === 'running') { void kickCleanup(deps); return 'running'; }
  // Another installation keeps data there: its archives and indexes cannot be told from expired ones of ours and
  // would be deleted. Asked again when the clearing runs.
  if ((await sortIds(m.ids ?? [], other(m.to)).catch(() => ({ was: [] as string[] }))).was.length) return 'shared';
  m.cleanup = { state: 'running', deleted: 0, kept: 0, by, at: new Date().toISOString() };
  if (!(await save(m))) return 'none';
  void kickCleanup(deps);
  return 'ok';
}

/** On service start and every minute: goes on with a move or a clean-up whose process ended. */
export async function resumeMove(): Promise<void> {
  if (fixedByConfig()) return;
  const m = await loadMove().catch(() => null);
  if (m?.state === 'copying' || m?.state === 'pausing') void kickMove();
  else if (m?.cleanup?.state === 'running') void kickCleanup();
}

/** For tests: waits for what runs in this process. */
export const moveIdle = async (): Promise<void> => { await moving; await clearing; };
