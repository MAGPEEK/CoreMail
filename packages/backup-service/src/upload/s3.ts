import {
  S3Client, ListObjectsV2Command, HeadBucketCommand, CreateBucketCommand, DeleteObjectCommand, GetObjectCommand,
  GetBucketVersioningCommand, HeadObjectCommand, ListObjectVersionsCommand, PutObjectCommand,
  type HeadObjectCommandOutput, type ListObjectsV2CommandOutput,
} from '@aws-sdk/client-s3';
import type { Readable } from 'node:stream';
import { Upload } from '@aws-sdk/lib-storage';
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createLogger } from '@coremail/core';
import {
  createEncryptedFileStream, downloadDescriptor, ENCRYPTED_SUFFIX, ENCRYPTION_METADATA, loadKeyring, openDecryptedStream, openEncryptedRange,
  type BackupKeyring, type PlainRangeReader,
} from '../crypto/backup-crypto.js';
import { backupS3Options } from './config.js';
import { INDEX_SUFFIX } from '../catalogue/index-file.js';
import { DeleteUnansweredError, type BackupStore, type StoreIo } from '../store/io.js';
import type { GcAccess, StoredObject } from '../store/gc.js';
import { copyTarget, isExternalKey, loadTarget, STORE_KINDS, targetBucket, targetId, targetOf, type CopyTarget, type StoreTarget } from './copy-target.js';
import { commandClient } from './target-store.js';
import { isSnapshotKey, isStoreKey, OBJECTS_PREFIX, PIM_SUFFIX, STORE_LISTS_PREFIX } from '../store/object-codec.js';
import { prisma } from '@coremail/storage';

const log = createLogger('backup:s3');

const BUCKET = process.env['BACKUP_BUCKET'] ?? 'coremail-backups';

// ── Which storage holds the backups (docs/backup.md 5g) ──

/** The bucket of the configuration, or the external storage an admin put all backups on. */
export type Where = 'default' | 'target';
/** `real` = a bucket; false = a blob container or a folder that answers like one (upload/target-store.ts), then `target` is set. */
export interface Store { id: string; where: Where; bucket: string; client: S3Client; real: boolean; target: StoreTarget | null }
/** `dest` = where the backups are being copied to now; `pausing` = they are being switched over: nothing may be written. */
export interface Place { main: Where; dest: Where | null; pausing: boolean; failed?: boolean }

/** BACKUP_S3_ENDPOINT names the storage of all backups: that wins, and nothing in the settings changes it. */
export const fixedByConfig = (env: Record<string, string | undefined> = process.env): boolean => !!(env['BACKUP_S3_ENDPOINT'] ?? '').trim();

const PLACE_MS = 1_000;
let _place: { at: number; value: Place } | null = null;
/** Forgets what was read (after a change, and in tests). */
export function resetPlace(): void { _place = null; }

/**
 * Where the backups lie now, at most a second old (`fresh` = asked now). Every request to the storage asks, so a
 * second process of the service follows a switch without a restart. Not readable = an error: no guess is written to.
 */
export async function place(fresh = false): Promise<Place> {
  if (fixedByConfig()) return { main: 'default', dest: null, pausing: false };
  if (!fresh && _place && Date.now() - _place.at < PLACE_MS) return _place.value;
  const at = Date.now(); // before the question: an answer that took long is as old as its question
  const row = await prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { mainOnTarget: true, storeMove: true } as never }) as { mainOnTarget?: boolean; storeMove?: unknown } | null;
  const move = row?.storeMove as { to?: Where; state?: string } | null | undefined;
  // a move that stopped with an error may go on: what is deleted meanwhile is deleted at its destination too
  const failed = move?.state === 'failed';
  const moving = move?.state === 'copying' || move?.state === 'pausing' || failed;
  const value: Place = { main: row?.mainOnTarget ? 'target' : 'default', dest: moving && (move.to === 'target' || move.to === 'default') ? move.to : null, pausing: move?.state === 'pausing', ...(failed ? { failed } : {}) };
  // the storage in use changed: whether older backups stayed behind is asked anew, not in a minute
  if (_place && _place.value.main !== value.main) _asked = 0;
  _place = { at, value };
  return value;
}

/** Identifies a storage (not its keys): what `storeId` of the settings holds for the one the backups lie on. */
export async function storeIdOf(where: Where, env: Record<string, string | undefined> = process.env): Promise<string> {
  if (where === 'default') return createHash('sha256').update(`${backupS3Options(env).endpoint}\n${BUCKET}`).digest('hex').slice(0, 16);
  const config = await loadTarget();
  if (!config || !STORE_KINDS.includes(config.kind)) throw new Error('Der externe Speicher, auf dem alle Sicherungen liegen, ist nicht mehr eingerichtet');
  return createHash('sha256').update(`target\n${targetId(config, env)}`).digest('hex').slice(0, 16);
}

const _targetStores = new WeakMap<object, Map<number, Store>>();
/** The external storage as a storage of all backups; one client per set-up and number of tries. */
async function targetStore(maxAttempts = 0): Promise<Store> {
  const id = await storeIdOf('target');
  const config = (await loadTarget())!;
  let known = _targetStores.get(config);
  if (!known) _targetStores.set(config, known = new Map());
  let store = known.get(maxAttempts);
  if (!store) {
    if (config.kind === 's3') {
      store = { id, where: 'target', real: true, target: null, ...targetBucket(config, process.env, {}, maxAttempts || undefined) };
    } else {
      const target = await copyTarget();
      if (!target?.head || !target.list) throw new Error('Der externe Speicher kann nicht alle Sicherungen aufnehmen');
      store = { id, where: 'target', real: false, target: target as StoreTarget, bucket: '', client: commandClient(target as StoreTarget) };
    }
    known.set(maxAttempts, store);
  }
  return store;
}

const STORE = Symbol('store');
type StoreClient = S3Client & { [STORE]?: () => Promise<Store> };

/**
 * A client for one storage, or (`where` null) for the one the backups lie on at the moment of each request. The
 * requests in this file are written for the bucket of the configuration; the bucket they go to is set here.
 */
export function clientAt(where: Where | null, options: { maxAttempts?: number } = {}): S3Client {
  const config = backupS3Options(); // throws here, not at the first request, when the storage is not configured
  let own: Store | null = null;
  const store = async (): Promise<Store> => {
    if ((where ?? (await place()).main) === 'target') return targetStore(options.maxAttempts);
    return own ??= { id: await storeIdOf('default'), where: 'default', bucket: BUCKET, real: true, target: null, client: new S3Client({ ...config, ...options }) };
  };
  const send = async (cmd: { input: { Bucket?: string } }, o?: unknown): Promise<unknown> => {
    const s = await store();
    cmd.input.Bucket = s.bucket;
    try {
      return await (s.client.send as (c: unknown, o?: unknown) => Promise<unknown>)(cmd, o);
    } catch (err) {
      // The external storage with all backups on it gave no answer (not reachable, not mounted): said as that, and
      // nothing is ever written to the other storage instead.
      throw s.where === 'target' && noAnswer(err) ? new ExternalStorageError(err) : err;
    }
  };
  return { send, [STORE]: store } as unknown as S3Client;
}

function getClient(options: { maxAttempts?: number } = {}): S3Client {
  return clientAt(null, options);
}

/** The storage a client of this file talks to; a client from elsewhere (tests) stands for the bucket of the configuration. */
export async function storeOf(client: S3Client): Promise<Store> {
  return await (client as StoreClient)[STORE]?.() ?? { id: 'other', where: 'default', bucket: BUCKET, client, real: true, target: null };
}

const noAnswer = (err: unknown): boolean => httpStatusOf(err) === undefined && !['NoSuchKey', 'NotFound', 'AbortError', 'TimeoutError'].includes((err as { name?: string } | null)?.name ?? '');

/** A write that met the switch of the backups to another storage: what it wrote may lie on the former one. */
export class StoreMovingError extends Error {
  constructor() { super('Der Sicherungsspeicher wird gerade umgestellt — bitte in einigen Minuten erneut versuchen'); this.name = 'StoreMovingError'; }
}

/**
 * A write to the storage of the backups. It fails while the backups are being switched over, and when they were
 * switched before it ended: only what was written and confirmed before the switch began is sure to be copied
 * (upload/store-move.ts waits longer than the answer here may be old before it reads the storage for the last time).
 */
async function fenced<T>(write: () => Promise<T>): Promise<T> {
  let before = await place();
  // the switch is over within minutes (store-move.ts PAUSE_MS): a backup that starts meanwhile waits for it
  for (const end = Date.now() + switchLimits.waitMs; before.pausing && Date.now() < end;) {
    await new Promise((go) => { setTimeout(go, switchLimits.pollMs); });
    before = await place(true);
  }
  if (before.pausing) throw new StoreMovingError();
  const out = await write();
  const after = await placeAfter();
  if (after.pausing || after.main !== before.main) throw new StoreMovingError();
  return out;
}
/** Waiting times around a switch; tests shorten them. */
export const switchLimits = { waitMs: 6 * 60_000, pollMs: 2_000, mirrorMs: 60_000 };

/** The place after a write or delete was done: a database that is away for a moment must not turn it into a failure. */
async function placeAfter(fresh = false): Promise<Place> {
  for (let i = 0; ; i++) {
    try { return await place(fresh); } catch (err) {
      if (i >= 4) throw err;
      await new Promise((go) => { setTimeout(go, switchLimits.pollMs / 2); });
    }
  }
}

/**
 * A delete on the storage of the backups (`own`: over this client). While the backups are copied to another storage
 * the same is deleted there, so what was copied already does not stay behind as a backup nobody knows.
 */
async function mirrored(remove: (client: S3Client) => Promise<unknown>, own?: S3Client): Promise<void> {
  const before = await place();
  if (before.pausing) throw new StoreMovingError();
  await remove(own ?? clientAt(before.main));
  const after = await placeAfter(true);
  const other = after.main !== before.main ? after.main : after.dest;
  if (!other) return;
  // a storage that hangs must not hold the caller (and the lock of the store it may have) for longer than a delete may take
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error('Der andere Speicher des Umzugs antwortet nicht')), switchLimits.mirrorMs); });
  // the destination of a move that stopped may be the very thing that is broken: it must not stop an expiry
  await Promise.race([remove(clientAt(other)), late])
    .catch((err: unknown) => { if (!after.failed) throw err; log.warn({ err: (err as Error).name }, 'Not deleted at the storage of the stopped move'); })
    .finally(() => clearTimeout(timer));
}

let _keyring: BackupKeyring | null = null;
/** Backup encryption keyring (BACKUP_ENCRYPTION_KEY; fallback derived from JWT_SECRET + PEPPER). */
export function backupKeyring(): BackupKeyring {
  _keyring ??= loadKeyring(process.env, (msg) => log.warn(msg));
  return _keyring;
}

const externalOf = targetOf;

const httpStatusOf = (err: unknown): number | undefined => (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;

/** The storage answered and refused (no right, or a lock set in the storage); without an answer the outcome is open. */
export function isRefusal(err: unknown): boolean {
  const status = httpStatusOf(err) ?? 0;
  return status >= 400 && status < 500 && status !== 408;
}

/** The storage does not let a version go: 403, some stores answer 400 for a lock. Not 401 or 429: those are failures. */
export const isLockedOrForbidden = (err: unknown): boolean => [400, 403].includes(httpStatusOf(err) ?? 0);

const _versioning = new Map<string, { at: number; keeps: boolean }>();
const VERSIONING_TTL_MS = 5 * 60_000;
let _versioningUnreadable = false; // logged once, not once per deleted key

/** Does the bucket of the backups (of `client`) keep versions (also: did it once)? Cached for 5 minutes; null = the storage does not say. */
export async function bucketKeepsVersions(force = false, client: S3Client = getClient()): Promise<boolean | null> {
  const store = await storeOf(client);
  if (!store.real) return false; // a blob container or a folder as the storage of all backups
  const known = _versioning.get(store.id);
  if (!force && known && Date.now() - known.at < VERSIONING_TTL_MS) return known.keeps;
  let keeps: boolean;
  try {
    keeps = !!(await client.send(new GetBucketVersioningCommand({ Bucket: BUCKET }), shortLimit())).Status;
  } catch (err) {
    // a storage without versioning
    if ((err as { name?: string } | null)?.name !== 'NotImplemented' && ![404, 501].includes(httpStatusOf(err) ?? 0)) {
      if (!_versioningUnreadable) log.warn({ err }, 'Versioning state of the backup bucket not readable');
      _versioningUnreadable = true;
      _versioning.delete(store.id);
      return null;
    }
    keeps = false;
  }
  _versioningUnreadable = false;
  _versioning.set(store.id, { at: Date.now(), keeps });
  return keeps;
}

/** Far shorter than the collector's lock (LEASE_TTL_MS). */
export const DELETE_TIMEOUT_MS = 60_000;
const shortLimit = () => ({ abortSignal: AbortSignal.timeout(DELETE_TIMEOUT_MS) });

/** One key of a versioned bucket. */
interface KeyVersions {
  key: string;
  /** Newest first. */
  data: Array<{ id: string; size: number; modified: Date | undefined }>;
  markers: string[];
}

/** Every key below `prefix` (after the key `after`) with all its versions. Fails when the listing cannot be read to its end. */
async function* versionsBelow(prefix: string, client: S3Client, after?: string | null): AsyncGenerator<KeyVersions> {
  const open = new Map<string, KeyVersions>();
  const of = (key: string): KeyVersions => {
    let k = open.get(key);
    if (!k) open.set(key, k = { key, data: [], markers: [] });
    return k;
  };
  let at: { KeyMarker?: string; VersionIdMarker?: string } = after ? { KeyMarker: after } : {};
  for (;;) {
    const page = await client.send(new ListObjectVersionsCommand({ Bucket: BUCKET, Prefix: prefix, ...at }), shortLimit());
    for (const v of page.Versions ?? []) if (v.Key && v.VersionId) of(v.Key).data.push({ id: v.VersionId, size: v.Size ?? 0, modified: v.LastModified });
    for (const m of page.DeleteMarkers ?? []) if (m.Key && m.VersionId) of(m.Key).markers.push(m.VersionId);
    if (!page.IsTruncated) break;
    const { NextKeyMarker: KeyMarker, NextVersionIdMarker: VersionIdMarker } = page;
    if (!KeyMarker || (KeyMarker === at.KeyMarker && VersionIdMarker === at.VersionIdMarker)) throw new Error('Die Liste des Backup-Speichers ist unvollständig');
    at = { KeyMarker, ...(VersionIdMarker ? { VersionIdMarker } : {}) };
    // the last key of a page may go on in the next one
    for (const [key, k] of open) if (key !== KeyMarker) { open.delete(key); yield k; }
  }
  yield* open.values();
}

async function versionsOfKey(key: string, client: S3Client): Promise<KeyVersions> {
  // the prefix also finds longer keys
  for await (const k of versionsBelow(key, client)) if (k.key === key) return k;
  return { key, data: [], markers: [] };
}

/** HeadObject (of one version); 'gone' = there is none. */
async function headOf(key: string, client: S3Client, versionId?: string): Promise<HeadObjectCommandOutput | 'gone'> {
  try {
    return await client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key, ...(versionId ? { VersionId: versionId } : {}) }), shortLimit());
  } catch (err) {
    if (httpStatusOf(err) === 404) return 'gone';
    throw err;
  }
}

/**
 * The versions a delete must remove; null = the bucket keeps none, a plain delete does. On a bucket with versions a
 * plain delete would only hide the object behind a delete marker, so a listing that cannot be read is an error.
 */
async function versionsToDelete(key: string, client: S3Client): Promise<KeyVersions | null> {
  const keeps = await bucketKeepsVersions(false, client);
  if (keeps === false) return null;
  if (keeps === null) {
    // the object itself tells: it has a version id only on a bucket with versions
    const head = await headOf(key, client);
    if (head === 'gone' || !head.VersionId) return null;
  }
  return versionsOfKey(key, client);
}

/**
 * Deletes a key for good. With versions: the older ones first and the current one after them, so a delete that
 * breaks off or is refused never brings an old version back; delete markers last. `send` deletes one of them (undefined = the key).
 */
async function removeKey(versions: KeyVersions | null, send: (versionId?: string) => Promise<unknown>): Promise<void> {
  if (!versions) { await send(); return; }
  for (const id of [...versions.data.map((v) => v.id).reverse(), ...versions.markers]) await send(id);
}

let _moved: Date | null = null;
let _unknown: Date | null = null;
let _asked = 0;

/** Since when the backups lie on another storage than before (address or bucket changed); null = never, or not known. */
export const storeMovedAt = (): Date | null => _moved;

/**
 * Where the existing backups lie: on this storage ('same'), on a former one since storeMovedAt() ('moved'), or not
 * known yet ('unknown': the storage has not answered since the first start with this version). While it is not known
 * nothing is deleted and nothing is taken as "lies elsewhere"; the question is asked again, at most once a minute.
 */
export async function storePlace(env: Record<string, string | undefined> = process.env, probe?: StoreProbe, now = Date.now()): Promise<'same' | 'moved' | 'unknown'> {
  if (_unknown && now - _asked >= 60_000) await recordStorePlace(env, probe).catch((err: unknown) => log.warn({ err }, 'Place of the backup storage not recorded'));
  else if (now - _asked >= 60_000) {
    // another process of the service may have taken the note back: what is stored decides, not what this one remembers
    _asked = now;
    const row = await prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { storeMovedAt: true } }).catch(() => undefined);
    if (row !== undefined) _moved = row?.storeMovedAt ?? null;
  }
  return _unknown ? 'unknown' : _moved ? 'moved' : 'same';
}

/** Since when the place is not known; null = it is known. */
export const storeUnknownSince = (): Date | null => _unknown;

/** Per key: its size, null = not there, undefined = the storage did not say (no answer, or refused). */
type StoreProbe = (keys: string[]) => Promise<Array<number | null | undefined>>;
const headAll: StoreProbe = (keys) => {
  const client = getClient({ maxAttempts: 1 });
  return Promise.all(keys.map((k) => objectSize(k, client, { abortSignal: AbortSignal.timeout(10_000) }).catch(() => undefined)));
};

/**
 * Called on service start (and again while the answer is open): remembers where the backups lie and notes when that
 * changes. Older backups stay on the previous storage unless they were copied over — the storage tab says so, and
 * nothing expires them unseen. Every result is stored: a restart never forgets a question that was not answered.
 */
export async function recordStorePlace(env: Record<string, string | undefined> = process.env, probe: StoreProbe = headAll): Promise<void> {
  try { backupS3Options(env); } catch { return; }
  _asked = Date.now();
  // not known until this call has an answer AND has stored it: a failed read or write never ends as "the same storage"
  const before = _unknown;
  _unknown ??= new Date();
  const id = await storeIdOf((await place(true)).main, env);
  const row = await prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { storeId: true, storeMovedAt: true, storeUnknownSince: true } });
  let moved = row?.storeMovedAt ?? null;
  if (row?.storeId === id) { _moved = moved; _unknown = null; return; }
  let changed = !!row?.storeId;
  // also a first question this process could not store (the database was gone): what was written since does not count
  const since = row?.storeUnknownSince ?? before;
  if (!changed) {
    // No place noted yet (first start with this version). The address or bucket may have been changed together
    // with the upgrade, so the newest backups are looked for: none of them here = they stayed somewhere else.
    // Only backups from before the first unanswered start are asked for: what was written since is here anyway.
    const newest = (await prisma.backupJob.findMany({
      where: { status: 'COMPLETED', downloadUrl: { not: null }, ...(since ? { createdAt: { lt: since } } : {}) }, orderBy: { createdAt: 'desc' }, take: 30, select: { downloadUrl: true },
    })).map((j) => j.downloadUrl!).filter((k) => !isExternalKey(k)).slice(0, 3);
    try {
      const found = newest.length ? await probe(newest) : [];
      // one backup that is there settles it, whatever the storage says about the others (a key without the right to
      // list gets "forbidden" for an object that is missing)
      if (!found.some((size) => typeof size === 'number')) {
        if (found.some((size) => size === undefined)) throw new Error('the storage did not say whether the backups are there');
        changed = newest.length > 0;
      }
    } catch (err) {
      log.warn({ err }, 'Could not check whether the existing backups lie on this storage — nothing is deleted until it answers');
      _unknown = since ?? _unknown;
      _moved = moved;
      if (!row?.storeUnknownSince) await prisma.backupSettings.upsert({ where: { id: 'singleton' }, create: { id: 'singleton', storeUnknownSince: _unknown }, update: { storeUnknownSince: _unknown } });
      return;
    }
  }
  // judged late: only what was there before the question could be asked stayed behind
  if (changed) moved = since ?? new Date();
  const data = { storeId: id, storeMovedAt: moved, storeUnknownSince: null };
  await prisma.backupSettings.upsert({ where: { id: 'singleton' }, create: { id: 'singleton', ...data }, update: data });
  _moved = moved;
  _unknown = null;
}

/** An admin says the backups do lie on this storage (a change was noted by mistake): they expire and are checked as usual again. */
export async function clearStoreMoved(): Promise<void> {
  await prisma.backupSettings.update({ where: { id: 'singleton' }, data: { storeMovedAt: null } });
  _moved = null;
}

/** The backups were copied to another storage and switched over (upload/store-move.ts): they all lie there, nothing stayed behind. */
/** The storage with all backups is given up (upload/store-move.ts): what was made before `at` lies on another storage. */
export function storeLeft(at: Date): void {
  _moved = at;
  _unknown = null;
  resetPlace();
}

export function storeSwitched(): void {
  _moved = null;
  _unknown = null;
  _onStore.clear();
  resetPlace();
}

export const EXTERNAL_STALL_MS = 10 * 60_000;

/** An upload to the external storage failed: every further one of this run would fail the same way. */
export class ExternalStorageError extends Error {
  constructor(cause: unknown) {
    super(`Externer Speicher: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'ExternalStorageError';
  }
}

let _look: S3Client | null = null;
const _onStore = new Map<string, { at: number; on: boolean }>();
/**
 * Is the object on the backup storage? For lists that are loaded again every few seconds: one client, five seconds
 * at most, and an answer is kept for a minute. null = not known.
 */
export async function objectOnStore(s3Key: string, now = Date.now()): Promise<boolean | null> {
  const known = _onStore.get(s3Key);
  if (known && now - known.at < 60_000) return known.on;
  try {
    const on = await objectSize(s3Key, _look ??= getClient({ maxAttempts: 1 }), { abortSignal: AbortSignal.timeout(5_000) }) !== null;
    if (_onStore.size > 5_000) _onStore.clear();
    _onStore.set(s3Key, { at: now, on });
    return on;
  } catch {
    return null;
  }
}

/** Does the backup bucket answer? (listBackups() and ensureBackupBucket() swallow errors.) */
export async function backupStoreReachable(): Promise<boolean> {
  try {
    await getClient().send(new HeadBucketCommand({ Bucket: BUCKET }), { abortSignal: AbortSignal.timeout(5_000) });
    return true;
  } catch (err) {
    log.warn({ err, bucket: BUCKET }, 'Backup bucket not reachable');
    return false;
  }
}

/**
 * v3.18.26 bugfix: called on service start. Prevents
 * listBackups() from crashing because the bucket does not exist (the NoSuchBucket error
 * killed the whole backup-service container).
 *
 * Idempotent — if the bucket already exists (200 OK from HeadBucket): do nothing.
 */
export async function ensureBackupBucket(): Promise<void> {
  let client: S3Client;
  try {
    client = getClient();
  } catch (err) {
    // Missing credentials must not crash the backup-service (mail keeps working);
    // every backup run then fails with the same clear message.
    log.error({ err }, 'Backup storage is not configured — backups will fail');
    return;
  }
  // nothing is ever created at an external storage: it was checked when it was set up
  if ((await place().catch(() => null))?.main === 'target') { log.info('All backups lie on the external storage'); return; }
  try {
    await client.send(new HeadBucketCommand({ Bucket: BUCKET }));
    log.info({ bucket: BUCKET }, 'Backup bucket exists');
  } catch (err) {
    // 404 NoSuchBucket → create. Other errors → throw.
    const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    if (status === 404 || status === 301) {
      log.warn({ bucket: BUCKET }, 'Backup bucket missing — creating');
      try {
        await client.send(new CreateBucketCommand({ Bucket: BUCKET }));
        log.info({ bucket: BUCKET }, 'Backup bucket created');
      } catch (createErr) {
        log.error({ err: createErr, bucket: BUCKET }, 'Failed to create backup bucket');
      }
    } else {
      log.error({ err, bucket: BUCKET }, 'HeadBucket failed with unexpected error');
    }
  }
}

/**
 * Uploads a backup archive ENCRYPTED (AES-256-GCM frames, see
 * crypto/backup-crypto.ts) under `<s3Key>.enc` and returns the stored key —
 * callers persist that key (BackupJob.downloadUrl). The archive never leaves
 * the container in plaintext.
 *
 * 9.3 review: `opts.timeoutMs` aborts an upload that does not finish (hung
 * connection) so the job fails instead of staying RUNNING; `opts.onProgress`
 * reports uploaded bytes (job heartbeat progress).
 */
export async function uploadToS3(
  localPath: string,
  s3Key: string,
  contentType = 'application/octet-stream',
  opts: { timeoutMs?: number; onProgress?: (loaded: number) => void } = {},
): Promise<{ key: string; uri: string }> {
  const client = getClient();
  const keyring = backupKeyring();
  const fileSize = (await stat(localPath)).size;
  const storedKey = `${s3Key}${ENCRYPTED_SUFFIX}`;
  /** The encrypted file as a stream to an external target (a copy, or every backup where the storage is no bucket). */
  const toTarget = async (target: () => Promise<CopyTarget>): Promise<{ key: string; uri: string }> => {
    log.info({ s3Key: storedKey, fileSize }, 'Storing encrypted backup on the external storage');
    const body = createEncryptedFileStream(localPath, keyring.current);
    // A storage that takes no byte for ten minutes ends the upload: the run fails instead of standing still
    // with a live heartbeat (and the storage could not be changed until a restart).
    let stall: NodeJS.Timeout | undefined;
    let loaded = 0;
    try {
      const t = await target();
      // An SFTP server or a folder takes what is read, so reading shows sending. The others buffer whole parts and
      // end a connection that stands still themselves: a slow but moving upload must not fail here.
      const stalled = new Promise<never>((_, fail) => {
        const arm = (): void => { clearTimeout(stall); if (!t.ownLimits) stall = setTimeout(() => fail(new Error('Der externe Speicher hat 10 Minuten lang keine Daten angenommen')), EXTERNAL_STALL_MS); };
        arm();
        body.on('data', (chunk: Buffer) => { loaded += chunk.length; opts.onProgress?.(loaded); arm(); });
        body.pause(); // the listener must not start the flow: the target reads at its own pace
      });
      stalled.catch(() => undefined);
      await Promise.race([t.put(storedKey, body), stalled]);
    } catch (err) {
      // the storage, not this mailbox: the caller stops the run instead of trying every other mailbox against it
      throw new ExternalStorageError(err);
    } finally {
      clearTimeout(stall);
      body.destroy(); // also when the target failed before it read anything: the file must not stay open
    }
    return { key: storedKey, uri: `external:${storedKey}` };
  };
  if (isExternalKey(s3Key)) return toTarget(() => externalOf(storedKey));
  return fenced(async () => {
  const store = await storeOf(client);
  if (!store.real) return toTarget(async () => store.target!);

  log.info({ s3Key: storedKey, fileSize }, 'Uploading encrypted backup to S3');

  const upload = new Upload({
    client: store.client,
    params: {
      Bucket: store.bucket,
      Key: storedKey,
      // pipeline-based: a read error aborts the upload (`.pipe()` would hang / truncate)
      Body: createEncryptedFileStream(localPath, keyring.current),
      ContentType: 'application/octet-stream',
      Metadata: {
        'uploaded-at': new Date().toISOString(),
        'file-size': String(fileSize),
        'encryption': ENCRYPTION_METADATA,
        'plain-content-type': contentType,
      },
    },
    partSize: 10 * 1024 * 1024, // 10 MB parts
    leavePartsOnError: false,
  });

  // the multi-part upload goes past clientAt: an external storage that gives no answer is said as that here too
  const done = (): Promise<unknown> => upload.done().catch((err: unknown) => { throw store.where === 'target' && noAnswer(err) ? new ExternalStorageError(err) : err; });
  upload.on('httpUploadProgress', (progress) => {
    log.debug({ s3Key, loaded: progress.loaded, total: progress.total }, 'Upload progress');
    if (progress.loaded !== undefined) opts.onProgress?.(progress.loaded);
  });

  if (opts.timeoutMs && opts.timeoutMs > 0) {
    const limitMs = opts.timeoutMs;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void upload.abort().catch(() => undefined);
        reject(Object.assign(
          new Error(`Upload nach ${Math.round(limitMs / 60_000) || '<1'} Min. abgebrochen (Zeitlimit BACKUP_UPLOAD_TIMEOUT_MIN)`),
          { code: 'ETIMEDOUT' },
        ));
      }, limitMs);
      timer.unref();
    });
    try {
      await Promise.race([done(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  } else {
    await done();
  }

  const s3Uri = `s3://${store.bucket}/${storedKey}`;
  log.info({ s3Uri }, 'Upload complete');
  return { key: storedKey, uri: s3Uri };
  });
}

/** Stores a stream as it is on one of the storages: what upload/store-move.ts copies is encrypted already. */
export async function putRaw(where: Where, key: string, body: Readable, meta: { contentType?: string | undefined; metadata?: Record<string, string> | undefined } = {}): Promise<void> {
  const store = await storeOf(clientAt(where));
  if (!store.real) { await store.target!.put(key, body); return; }
  await new Upload({
    client: store.client, partSize: 10 * 1024 * 1024, leavePartsOnError: false,
    params: { Bucket: store.bucket, Key: key, Body: body, ContentType: meta.contentType ?? 'application/octet-stream', ...(meta.metadata ? { Metadata: meta.metadata } : {}) },
  }).done();
}

/**
 * Max. objects returned. Every page of ListObjectsV2 is read first (one call returns
 * at most 1000, in key order), then sorted and cut — cutting while paging dropped the
 * newest archives and every `mailbox/` and `system/` key (they sort after `full-backup/`).
 */
export const LIST_MAX = 10_000;

export async function listBackups(prefix: string, client: Pick<S3Client, 'send'> = getClient()): Promise<{ key: string; size: number; lastModified: Date }[]> {
  try {
    const out: { key: string; size: number; lastModified: Date }[] = [];
    /** Lists `p`; with a delimiter only its own level, returning the prefixes below it. */
    const list = async (p: string, delimiter: boolean): Promise<string[]> => {
      const below: string[] = [];
      let token: string | undefined;
      do {
        const result = await client.send(new ListObjectsV2Command({
          Bucket: BUCKET, Prefix: p, ...(delimiter ? { Delimiter: '/' } : {}), ...(token ? { ContinuationToken: token } : {}),
        }));
        for (const c of result.CommonPrefixes ?? []) if (c.Prefix) below.push(c.Prefix);
        for (const obj of result.Contents ?? []) {
          // the index of an archive and the pim archive of a snapshot are no backups of their own
          if (!obj.Key || obj.Key.endsWith(INDEX_SUFFIX) || obj.Key.endsWith(PIM_SUFFIX)) continue;
          out.push({ key: obj.Key, size: obj.Size ?? 0, lastModified: obj.LastModified ?? new Date() });
        }
        token = result.IsTruncated ? result.NextContinuationToken : undefined;
      } while (token);
      return below;
    };
    if (isStoreKey(prefix)) return [];
    // the objects of the deduplicated store (possibly millions) are never paged through
    if (prefix.includes('/')) await list(prefix, false);
    else for (const p of await list(prefix, true)) if (!isStoreKey(p)) await list(p, false);
    // newest first (the BCP shows the list as it comes)
    return out.sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime()).slice(0, LIST_MAX);
  } catch (err) {
    // v3.18.26 bugfix: NoSuchBucket must not crash the service.
    // We try to create the bucket and then return an empty list.
    const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    if (status === 404) {
      log.warn({ bucket: BUCKET }, 'listBackups: bucket missing — triggering ensureBackupBucket');
      await ensureBackupBucket();
      return [];
    }
    log.error({ err, bucket: BUCKET, prefix }, 'listBackups failed');
    return [];
  }
}

/**
 * v3.18.28: return an object from S3 as a stream — piped to the client in the
 * Express handler. Works without a presigned URL.
 */
export async function streamObject(s3Key: string): Promise<{ stream: Readable; contentLength?: number; contentType?: string; plainContentType?: string }> {
  if (isExternalKey(s3Key)) {
    const target = await externalOf(s3Key);
    const size = await target.size(s3Key);
    if (size === null) throw Object.assign(new Error(`NoSuchKey: object ${s3Key} not found`), { name: 'NoSuchKey' });
    return { stream: await target.get(s3Key), contentLength: size };
  }
  const client = getClient();
  const result = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: s3Key }));
  const plain = result.Metadata?.['plain-content-type'];
  return {
    stream: result.Body as Readable,
    ...(typeof result.ContentLength === 'number' ? { contentLength: result.ContentLength } : {}),
    ...(typeof result.ContentType === 'string' ? { contentType: result.ContentType } : {}),
    ...(typeof plain === 'string' && plain ? { plainContentType: plain } : {}),
  };
}

/**
 * Opens a stored backup for download: encrypted objects (`.enc`) are
 * decrypted on the fly, legacy plaintext objects are passed through. Rejects
 * (before anything is sent) when the key does not match or the object is not
 * a valid encrypted backup.
 */
export async function openBackupDownload(s3Key: string): Promise<{ stream: Readable; filename: string; contentType: string; contentLength?: number }> {
  const obj = await streamObject(s3Key);
  const d = downloadDescriptor(s3Key, obj.contentType, obj.plainContentType);
  if (!d.encrypted) {
    return { stream: obj.stream, filename: d.filename, contentType: d.contentType, ...(obj.contentLength ? { contentLength: obj.contentLength } : {}) };
  }
  const stream = await openDecryptedStream(obj.stream, backupKeyring());
  return { stream, filename: d.filename, contentType: d.contentType };
}

/** The backup bucket as the deduplicated store sees it (store/io.ts). */
export function backupStoreIo(): StoreIo {
  const client = getClient();
  // small objects: a request without an answer must not hold the run (and its schedule lock) forever
  const limit = () => ({ abortSignal: AbortSignal.timeout(10 * 60_000) });
  /** One listing to its end; with a delimiter also the prefixes below. A listing cut off without a way to go on is an error. */
  async function* pages(prefix: string, delimiter = false): AsyncGenerator<ListObjectsV2CommandOutput> {
    let token: string | undefined;
    do {
      const page = await client.send(new ListObjectsV2Command({
        Bucket: BUCKET, Prefix: prefix, ...(delimiter ? { Delimiter: '/' } : {}), ...(token ? { ContinuationToken: token } : {}),
      }), limit());
      yield page;
      if (page.IsTruncated && (!page.NextContinuationToken || page.NextContinuationToken === token)) throw new Error('Die Liste des Backup-Speichers ist unvollständig');
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }
  return {
    // one client for the run: a new one per message would open a connection each time
    head: (key) => objectSize(key, client, limit()),
    put: (key, data) => fenced(async () => {
      await client.send(new PutObjectCommand({
        Bucket: BUCKET, Key: key, Body: data, ContentType: 'application/octet-stream', Metadata: { encryption: ENCRYPTION_METADATA },
      }), limit());
    }),
    async get(key) {
      const out = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }), limit());
      return Buffer.from(await out.Body!.transformToByteArray());
    },
    async* list(prefix) {
      for await (const page of pages(prefix)) {
        for (const obj of page.Contents ?? []) if (obj.Key) yield { key: obj.Key, size: obj.Size ?? 0, ...(obj.LastModified ? { modified: obj.LastModified } : {}) };
      }
    },
    async indexKeys() {
      const keys: string[] = [];
      const below: string[] = [];
      const add = (page: ListObjectsV2CommandOutput): void => { for (const o of page.Contents ?? []) if (o.Key && isSnapshotKey(o.Key)) keys.push(o.Key); };
      for await (const page of pages('', true)) {
        add(page);
        for (const p of page.CommonPrefixes ?? []) if (p.Prefix && !isStoreKey(p.Prefix)) below.push(p.Prefix);
      }
      for (const p of below) for await (const page of pages(p)) add(page);
      return keys;
    },
  };
}

/** One delete of the collector; `client` must not retry: an attempt without an answer may still be carried out, whatever the next one says. */
async function sendStoreDelete(key: string, versionId: string | undefined, mayDelete: () => void, client: S3Client): Promise<void> {
  mayDelete();
  try {
    await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key, ...(versionId ? { VersionId: versionId } : {}) }), shortLimit());
  } catch (err) {
    if (isRefusal(err)) throw err;
    throw new DeleteUnansweredError(key, { cause: err });
  }
}

/**
 * Deletes one object of the deduplicated store — for its collector (GcAccess.remove in store/gc.ts) only,
 * which knows that no backup lists it — with all its versions. false = stored again or gone since the listing.
 * `client`: see sendStoreDelete.
 */
export async function deleteStoreObject(o: StoredObject, mayDelete: () => void, client: S3Client): Promise<boolean> {
  const { key } = o;
  if (!key.startsWith(OBJECTS_PREFIX)) throw new Error(`not an object of the backup store: ${key}`);
  const versions = await versionsToDelete(key, client);
  const head = await headOf(key, client);
  if (head === 'gone') return false;
  // HEAD has whole seconds, the listing may have milliseconds; what is due is at least a day old
  if (!head.LastModified || !o.modified || Math.abs(head.LastModified.getTime() - o.modified.getTime()) >= 2_000) return false;
  let first = true;
  // what the collector removes here is removed from a storage the backups are being copied to as well
  await mirrored((c) => (first ? (first = false, removeKey(versions, (id) => sendStoreDelete(key, id, mayDelete, client))) : removeFrom(key, c)), client);
  return true;
}

/** What the collector needs besides the store: deletes over one client. */
export function collectorAccess(): GcAccess {
  const client = getClient({ maxAttempts: 1 });
  return {
    remove: (o, mayDelete) => deleteStoreObject(o, mayDelete, client),
    async* superseded(before, after) {
      if (!(await bucketKeepsVersions(false, client))) return;
      // the few work lists first and always, `after` is the place among the objects
      for (const prefix of [STORE_LISTS_PREFIX, OBJECTS_PREFIX]) {
        for await (const { key, data } of versionsBelow(prefix, client, prefix === OBJECTS_PREFIX ? after : null)) {
          const old = data.filter((_, i) => i > 0 && (data[i - 1]!.modified?.getTime() ?? Infinity) <= before);
          if (old.length) yield { key, versions: old };
        }
      }
    },
    removeVersion: (key, id, mayDelete) => sendStoreDelete(key, id, mayDelete, client),
  };
}

/** Bucket and keys of the deduplicated store. */
export const backupStore = (): BackupStore => ({ io: backupStoreIo(), keyring: backupKeyring() });

/** Stored size of an object; null = it does not exist. */
export async function objectSize(s3Key: string, client: S3Client = getClient(), options: { abortSignal?: AbortSignal } = {}): Promise<number | null> {
  if (isExternalKey(s3Key)) return (await externalOf(s3Key)).size(s3Key);
  try {
    return (await client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: s3Key }), options)).ContentLength ?? 0;
  } catch (err) {
    if (httpStatusOf(err) === 404) return null;
    throw err;
  }
}

/**
 * Random access to the plaintext of a stored backup with ranged GETs; rejects when
 * the key does not match. `readAhead` fetches at least that many bytes at once and
 * keeps them, for many small reads in ascending order.
 */
export async function openPlainRange(s3Key: string, readAhead = 0): Promise<PlainRangeReader> {
  const client = getClient();
  const size = await objectSize(s3Key);
  if (size === null) throw Object.assign(new Error(`NoSuchKey: object ${s3Key} not found`), { name: 'NoSuchKey' });
  const external = isExternalKey(s3Key) ? await externalOf(s3Key) : null;
  const fetchBytes = async (start: number, end: number): Promise<Buffer> => {
    if (external) {
      const parts: Buffer[] = [];
      for await (const chunk of await external.get(s3Key, { start, end })) parts.push(chunk as Buffer);
      return Buffer.concat(parts);
    }
    const out = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: s3Key, Range: `bytes=${start}-${end - 1}` }));
    return Buffer.from(await out.Body!.transformToByteArray());
  };
  const reader: PlainRangeReader = s3Key.endsWith(ENCRYPTED_SUFFIX)
    ? await openEncryptedRange(size, backupKeyring(), fetchBytes)
    : { size, read: async (offset, length) => (length ? fetchBytes(offset, offset + length) : Buffer.alloc(0)) };
  if (!readAhead) return reader;
  let at = 0;
  let buf = Buffer.alloc(0);
  return {
    size: reader.size,
    async read(offset, length) {
      if (offset < at || offset + length > at + buf.length) {
        buf = await reader.read(offset, Math.max(length, Math.min(readAhead, reader.size - offset))) as typeof buf;
        at = offset;
      }
      return buf.subarray(offset - at, offset - at + length);
    },
  };
}

/** `length` plaintext bytes at `offset` of a stored backup, without downloading the rest. */
export async function readPlainRange(s3Key: string, offset: number, length: number): Promise<Buffer> {
  return (await openPlainRange(s3Key)).read(offset, length);
}

/** Deletes a key on one storage, with all its versions. */
export async function removeFrom(s3Key: string, client: S3Client): Promise<void> {
  await removeKey(await versionsToDelete(s3Key, client), (id) => client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: s3Key, ...(id ? { VersionId: id } : {}) })));
}

/**
 * v3.18.28: delete an object from S3.
 */
export async function deleteObject(s3Key: string): Promise<void> {
  // objects of the deduplicated store belong to many backups: only its collector may remove them
  if (isStoreKey(s3Key)) throw new Error(`refused to delete an object of the backup store: ${s3Key}`);
  if (isExternalKey(s3Key)) {
    // throws when the copy lies on a storage that was removed or replaced: its job keeps naming it
    await (await externalOf(s3Key)).delete(s3Key);
    return;
  }
  await mirrored((client) => removeFrom(s3Key, client));
}
