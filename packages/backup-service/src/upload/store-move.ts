/**
 * Moves all backups to another storage (docs/backup.md 5g): from the bucket of the configuration to the external
 * storage, or back. Backups keep running on the storage they are on until everything is on the other one:
 *
 *   1. Copy. Every object is copied, read back from the new place and compared with what was read at the old one
 *      (SHA-256). The first pass reads back whatever it finds; later passes take what was written meanwhile. The
 *      place in a pass is stored page by page, so a restart goes on where it stopped.
 *   2. Switch, once a pass found nothing new and nothing runs: the store is taken for this alone (as the collector
 *      takes it), writes are refused (upload/s3.ts: `fenced`), a last pass copies the rest, and one update of the
 *      settings makes the new storage the one in use.
 *   3. Nothing is deleted at the old storage. An admin may clear it afterwards: only what lies on the new one with
 *      the same size goes, and nothing that is locked.
 */
import { createHash, randomUUID } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';
import { GetObjectCommand, ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3';
import { createLogger } from '@coremail/core';
import { prisma } from '@coremail/storage';
import { claimOne, claimStore, type Lease } from '../store/lease.js';
import { STORE_LISTS_PREFIX } from '../store/object-codec.js';
import { RUNNING_STATUSES } from '../scheduler/job-progress.js';
import { isExternalKey, loadCheck, loadTarget, STORE_KINDS, withIdleLimit } from './copy-target.js';
import { BackupObjectLockedError } from './object-lock.js';
import {
  bucketLockState, clientAt, fixedByConfig, loadObjectLockSettings, objectSize, place, putRaw, removeFrom, resetPlace, storeIdOf, storePlace, storeSwitched, type Where,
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
  /** Clearing the old storage after the switch. `kept` = not on the new storage with the same size. */
  cleanup?: { state: 'running' | 'done' | 'failed'; deleted: number; kept: number; locked: number; by: string; at: string; error?: string };
}

export interface MoveDeps { settleMs?: number; waitMs?: number; retryMs?: number; pageSize?: number }

/** Longer than an answer of `place()` may be old (upload/s3.ts), with room for a slow clock. */
const SETTLE_MS = 5_000;
const IDLE_MS = 5 * 60_000;
const COPIES = 6;

class Cancelled extends Error {}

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
  why?: 'config' | 'kind' | 'lock' | 'place' | 'check';
  /** The bucket in use locks its objects; the external storage does not. */
  lockLost: boolean;
  move: MoveState | null;
}

export async function mainView(): Promise<MainView> {
  if (fixedByConfig()) return { where: 'default', fixed: true, can: false, why: 'config', lockLost: false, move: null };
  const [{ main }, target, move, lock, check] = await Promise.all([place(true), loadTarget(), loadMove(), loadObjectLockSettings(), loadCheck()]);
  const why = !target || !STORE_KINDS.includes(target.kind) ? 'kind' as const
    : lock.enabled ? 'lock' as const
      : await storePlace() !== 'same' ? 'place' as const
        : !check?.ok ? 'check' as const : null;
  // a storage that does not answer must not hold the settings page: the start of a move asks again, without a limit
  const lockLost = main === 'default' && !why && (await Promise.race([bucketLockState().catch(() => null), sleep(5_000).then(() => null)]))?.available === true;
  return { where: main, fixed: false, can: !why, ...(why ? { why } : {}), lockLost, move };
}

export type MoveRefusal = 'STORE_MOVE_FIXED' | 'STORE_MOVE_KIND' | 'STORE_MOVE_LOCK' | 'STORE_MOVE_PLACE' | 'STORE_MOVE_CHECK' | 'STORE_MOVE_LOCK_LOST' | 'STORE_MOVE_RUNNING' | 'STORE_MOVE_SAME' | 'STORE_MOVE_NO_LIST';
const REFUSAL: Record<NonNullable<MainView['why']>, MoveRefusal> = { config: 'STORE_MOVE_FIXED', kind: 'STORE_MOVE_KIND', lock: 'STORE_MOVE_LOCK', place: 'STORE_MOVE_PLACE', check: 'STORE_MOVE_CHECK' };

/** Starts copying all backups to `to`, or goes on with a move there that failed. */
export async function startMove(to: Where, by: string, opts: { acceptNoLock?: boolean } = {}, deps: MoveDeps = {}): Promise<{ ok: true } | { ok: false; code: MoveRefusal }> {
  const view = await mainView();
  const no = (code: MoveRefusal) => ({ ok: false as const, code });
  if (view.fixed) return no('STORE_MOVE_FIXED');
  const active = view.move && view.move.state !== 'done' ? view.move : null;
  if (active && active.to !== to && active.state !== 'failed') return no('STORE_MOVE_RUNNING');
  if (active?.to === to && active.state !== 'failed') { kickMove(deps); return { ok: true }; }
  if (view.where === to) return no('STORE_MOVE_SAME');
  // the way back needs no check of the external storage: the backups are read from it as they are
  if (to === 'target' ? view.why : view.why === 'kind' || view.why === 'place') return no(REFUSAL[view.why!]);
  // also when the bucket does not say whether it locks: nobody loses a lock without having been told
  if (to === 'target' && !opts.acceptNoLock) {
    const lock = await bucketLockState(true);
    if (lock.available || lock.reason === 'unreachable') return no('STORE_MOVE_LOCK_LOST');
  }
  try {
    // all backups need a storage that says what it holds (a signature without the right to list does not)
    await clientAt(to, { maxAttempts: 1 }).send(new ListObjectsV2Command({ Bucket: '', MaxKeys: 1 }), { abortSignal: AbortSignal.timeout(20_000) });
  } catch (err) {
    log.warn({ err: (err as Error).name }, 'The storage the backups shall move to cannot be listed');
    return no('STORE_MOVE_NO_LIST');
  }
  const now = new Date().toISOString();
  const move: MoveState = active?.to === to
    ? { ...active, state: 'copying', by, updatedAt: now }
    : { id: randomUUID(), to, state: 'copying', pass: 1, cursor: null, until: null, seen: 0, copied: 0, bytes: 0, startedAt: now, updatedAt: now, by };
  delete move.error;
  await prisma.backupSettings.upsert({ where: { id: 'singleton' }, create: { id: 'singleton', storeMove: move } as never, update: { storeMove: move } as never });
  resetPlace();
  kickMove(deps);
  return { ok: true };
}

/** Stops a move before its switch. What was copied stays at the other storage. */
export async function cancelMove(): Promise<'ok' | 'none' | 'late'> {
  const m = await loadMove();
  if (!m || m.state === 'done') return 'none';
  if (m.state === 'pausing') return 'late';
  // a JSON column takes no plain null; an object without an id reads as none
  await prisma.backupSettings.updateMany({ where: { id: 'singleton', storeMove: { path: ['id'], equals: m.id } } as never, data: { storeMove: {} } as never });
  resetPlace();
  return 'ok';
}

// ── Copying ──

/**
 * Everything but the copies that belong on the external storage itself (their keys name it) and what its check left
 * there. A key the other storage cannot hold is not left out: the copy fails, and with it the move.
 */
const movable = (key: string, from: Where): boolean => !isExternalKey(key) && !(from === 'target' && key.startsWith('check/'));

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
 * One object from `src` to the storage `to`. `verify` = an object of the same size there is read back and compared
 * instead of being taken as copied. true = it was copied now.
 */
async function copyOne(src: S3Client, dst: S3Client, to: Where, o: { key: string; size: number }, verify: boolean): Promise<boolean> {
  if (await objectSize(o.key, dst) === o.size) {
    // the work lists of the store are rewritten in place: their size says nothing, they are compared every time
    if (!verify && !o.key.startsWith(STORE_LISTS_PREFIX)) return false;
    const here = await digest(src, o.key);
    if (here === null || here === await digest(dst, o.key)) return false;
  }
  const from = await open(src, o.key);
  if (!from) return false; // deleted since the listing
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
    await removeFrom(o.key, dst).catch(() => undefined); // written by this very step
    throw new Error(`Die Kopie von ${o.key} stimmt nicht mit dem Original überein`);
  }
  // deleted at the old storage while it was copied: the delete could not know of this copy yet
  if (await objectSize(o.key, src) === null) { await removeFrom(o.key, dst); return false; }
  return true;
}

async function pool<T>(size: number, items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (next < items.length) await work(items[next++]!); }));
}

/** The pages of a storage, from behind `startAfter` on. Fails when the listing cannot be read to its end. */
async function* pages(client: S3Client, startAfter: string | null, pageSize?: number): AsyncGenerator<Array<{ key: string; size: number }>> {
  let token: string | undefined;
  for (;;) {
    const page = await client.send(new ListObjectsV2Command({ Bucket: '', ...(token ? { ContinuationToken: token } : startAfter ? { StartAfter: startAfter } : {}), ...(pageSize ? { MaxKeys: pageSize } : {}) }));
    yield (page.Contents ?? []).flatMap((o) => (o.Key ? [{ key: o.Key, size: o.Size ?? 0 }] : []));
    if (!page.IsTruncated) return;
    if (!page.NextContinuationToken || page.NextContinuationToken === token) throw new Error('Die Liste des Speichers ist unvollständig');
    token = page.NextContinuationToken;
  }
}

/** One pass over the old storage, from the stored place on; returns how many objects it copied. */
async function pass(m: MoveState, lease: Lease, resumed: boolean, deps: MoveDeps): Promise<number> {
  // the switch was stored although its answer never came: nothing of the old storage may be copied over the new one
  if ((await place(true)).main === m.to) throw new Error('Die Sicherungen liegen bereits auf diesem Speicher');
  const [src, dst] = [clientAt(other(m.to)), clientAt(m.to)];
  let copied = 0;
  // a page that was in work when the process ended may hold objects that were written but not read back
  const inWork = resumed ? m.until : null;
  let unsure = inWork !== null;
  if (!resumed) m.seen = 0;
  for await (const items of pages(src, m.cursor, deps.pageSize)) {
    if (!items.length) continue;
    m.until = items.at(-1)!.key;
    await lease.assertHeld();
    if (!(await save(m))) throw new Cancelled();
    const verify = m.pass === 1 || unsure;
    await pool(COPIES, items.filter((o) => movable(o.key, other(m.to))), async (o) => {
      if (await copyOne(src, dst, m.to, o, verify)) { copied++; m.copied++; m.bytes += o.size; }
      m.seen++;
    });
    if (items.some((o) => o.key === inWork)) unsure = false;
    m.cursor = m.until;
  }
  return copied;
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
    let resumed = m.cursor !== null || m.until !== null;
    // the process ended in the middle of the switch: writes are let in again, and the switch is prepared anew
    if (m.state === 'pausing') { m.state = 'copying'; if (!(await save(m))) return; resetPlace(); }
    for (let failures = 0; ;) {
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
          // every write that was answered "done" before now is on the old storage when the last pass reads it
          await sleep(deps.settleMs ?? SETTLE_MS);
          await pass(m, lease, false, deps);
          await quiet.assertHeld();
          // one update: the storage in use, its id (so nothing reads as "stayed behind") and the end of the move
          const done: MoveState = { ...m, state: 'done', doneAt: new Date().toISOString(), cursor: null, until: null };
          if (!(await save(done, { mainOnTarget: m.to === 'target', storeId: await storeIdOf(m.to), storeMovedAt: null, storeUnknownSince: null }))) return;
          storeSwitched();
          log.info({ to: m.to, copied: m.copied, bytes: m.bytes }, 'All backups lie on the other storage now');
          return;
        } finally {
          await quiet.release();
        }
      } catch (err) {
        if (err instanceof Cancelled) return;
        log.warn({ err, pass: m.pass }, 'Copying the backups to the other storage failed');
        if (m.state === 'pausing') m.state = 'copying'; // writes are let in again
        if (++failures >= 3) {
          m.state = 'failed';
          m.error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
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
      if ((await place(true)).main !== m.to) throw new Error('Die Sicherungen liegen nicht mehr auf dem Speicher, auf den sie umgezogen sind');
      const [old, main] = [clientAt(other(m.to), { maxAttempts: 1 }), clientAt(m.to)];
      for await (const items of pages(old, null, deps.pageSize)) {
        await lease.assertHeld();
        await pool(COPIES, items.filter((o) => movable(o.key, other(m.to))), async (o) => {
          // only what the storage in use holds as well: nothing that exists here alone is ever removed
          if (await objectSize(o.key, main) !== o.size) { c.kept++; return; }
          try {
            await removeFrom(o.key, old);
            c.deleted++;
          } catch (err) {
            if (!(err instanceof BackupObjectLockedError)) throw err;
            c.locked++;
          }
        });
        if (!(await save(m))) return;
      }
      c.state = 'done';
    } catch (err) {
      log.warn({ err }, 'Clearing the old backup storage failed');
      c.state = 'failed';
      c.error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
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
export async function startCleanup(by: string, deps: MoveDeps = {}): Promise<'ok' | 'none' | 'running'> {
  const m = await loadMove();
  if (!m || m.state !== 'done') return 'none';
  if (m.cleanup?.state === 'running') { void kickCleanup(deps); return 'running'; }
  m.cleanup = { state: 'running', deleted: 0, kept: 0, locked: 0, by, at: new Date().toISOString() };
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
