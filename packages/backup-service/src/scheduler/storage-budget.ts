/**
 * Room for the monthly ZIP copy. The storage available for backups is read from the storage where it tells
 * (storage-detect.ts); what an admin entered (BackupSettings.storageBudgetBytes) is the fallback and an optional
 * lower limit. Neither known = nothing is checked.
 * The copy never uses the reserve of the incremental backups and is skipped when it does not fit.
 */
import { prisma } from '@coremail/storage';
import { isSnapshotKey } from '../store/object-codec.js';
import { dailyGrowth, isImported, metaOf } from './backup-runs.js';
import { NO_BACKUP_SCOPES } from './job-progress.js';
import { detectCapacity, type Capacity } from './storage-detect.js';
import { bookedBytes, copyTarget, folderPath, folderSize, isExternalKey, loadTarget, targetId, type TargetKind, type TargetMode } from '../upload/copy-target.js';
import { place, storeMovedAt, storePlace } from '../upload/s3.js';

/** Size of a ZIP archive against the size of the messages in it (measured, docs/plans/backup-incremental.md). */
const ZIP_RATIO = 0.78;
const RESERVE_DAYS = 30;
const DAY_MS = 86_400_000;

/** JSON filter: the master job of a monthly copy. */
export const COPY_RUN = { scope: 'full', progressMeta: { path: ['secondCopy'], equals: true } };

/**
 * What a stored archive takes: `storeMeasured` = the size of the deduplicated store is counted on its own, so an
 * incremental backup counts with its index and pim archive only.
 */
export function archiveBytes(a: { downloadUrl: string | null; sizeBytes: bigint | null; progressMeta?: unknown }, storeMeasured: boolean): number {
  return storeMeasured && isSnapshotKey(a.downloadUrl ?? '') ? Number(metaOf(a)['snapshotBytes'] ?? 0) : Number(a.sizeBytes ?? 0n);
}

/** Growth of 30 days, at least 10 % of the budget. */
export const storeReserve = (budget: number, dailyBytes: number | null): number => Math.max(Math.ceil(budget / 10), RESERVE_DAYS * (dailyBytes ?? 0));

/** Bytes that are missing for `needed` more; 0 = it fits or no budget is set. */
export const missingRoom = (r: { budget: number | null; used: number; reserve: number }, needed: number): number =>
  (r.budget === null ? 0 : Math.max(0, r.used + needed + r.reserve - r.budget));

/**
 * What backups may fill as far as the storage tells: what they use now plus what is free there (the rest of the
 * volume may belong to other data); null = the storage does not tell. `used` is on both sides of every check, so
 * only the free space decides, also while the count of the used bytes is behind.
 */
export const detectedRoom = (c: Pick<Capacity, 'freeBytes'>, used: number): number | null => (c.freeBytes === null ? null : used + c.freeBytes);

/** The smaller of what was detected and what an admin allows; one of them alone counts as it is. */
export const effectiveBudget = (detected: number | null, limit: number | null): number | null =>
  (detected === null ? limit : limit === null ? detected : Math.min(detected, limit));

export interface StorageRoom {
  /** What an admin entered: the limit, and the budget when the storage tells nothing. */
  storageBudgetBytes: number | null;
  /** What the checks use (effectiveBudget); null = not known, nothing is checked. */
  budgetBytes: number | null;
  /** `source`: where the budget comes from; 'manual' = nothing detected, the entered value counts. */
  detection: { totalBytes: number | null; freeBytes: number | null; usedBytes: number; source: Capacity['source'] | 'manual'; detectedAt: Date; detail?: string };
  /** Everything stored now, also the previous copy and copies the storage did not delete. */
  usedBytes: number;
  reserveBytes: number;
  /** `storedBytes`: the monthly copies stored now; the previous one goes only after the new one was read back. */
  copy: { expectedBytes: number; fits: boolean; missingBytes: number; storedBytes: number };
  /** Most that is stored at once while the next monthly copy is written. */
  peakBytes: number;
  /** External storage for the ZIP copy; null = none. `next` = the next copy goes there; `freeBytes` null = the target does not tell. */
  external: { kind: TargetKind; mode: TargetMode; id: string; next: boolean; storedBytes: number; freeBytes: number | null } | null;
  /** The backups were put on another storage at `at`; `runs` backups are from before that — on this storage or not, the list of runs tells for each. null = never, or none is left. */
  moved: { at: Date; runs: number } | null;
  /** false = the storage has not answered yet whether the existing backups lie on it: until then nothing is deleted. */
  placeKnown: boolean;
}

function movedView(at: Date | null, archives: ReadonlyArray<{ createdAt: Date }>): StorageRoom['moved'] {
  const runs = at ? archives.filter((a) => a.createdAt < at).length : 0;
  return at && runs ? { at, runs } : null;
}

/** Free bytes of the external storage; null when it does not tell or does not answer in time. */
async function externalFree(): Promise<number | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      copyTarget().then((t) => t?.free?.() ?? null),
      new Promise<null>((done) => { timer = setTimeout(() => done(null), 5_000); }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Size of the last complete copy, or of the newest one when that is larger (a message that can never be read makes
 * every copy incomplete); before the first complete one, of all messages as a ZIP.
 */
async function expectedCopyBytes(): Promise<number> {
  const newest = (where: object) => prisma.backupJob.findFirst({ where, orderBy: { createdAt: 'desc' }, select: { sizeBytes: true, logicalBytes: true } });
  const done = { status: { in: ['COMPLETED', 'EXPIRED'] } };
  const good = { ...done, errorClass: null };
  const last = Number((await newest({ ...COPY_RUN, ...done }))?.sizeBytes ?? 0n);
  const copy = await newest({ ...COPY_RUN, ...good });
  if (copy?.sizeBytes) return Math.max(Number(copy.sizeBytes), last);
  const snapshot = await newest({ scope: 'full', format: 'snapshot', ...good });
  const logical = snapshot?.logicalBytes ?? (await prisma.message.aggregate({ _sum: { rawSize: true } }))._sum.rawSize ?? 0;
  return Math.max(Math.ceil(Number(logical) * ZIP_RATIO), last);
}

/** Size of the external storage while all backups lie on it: a folder tells, for a bucket or a container the booked size counts. */
async function targetCapacity(): Promise<Capacity> {
  const target = await loadTarget();
  const totalBytes = bookedBytes(target);
  if (totalBytes !== null) return { totalBytes, freeBytes: null, source: 'unknown', detectedAt: new Date(), detail: 'external:booked-size' };
  const size = target?.kind === 'folder' ? await folderSize(folderPath()) : null;
  return size ? { ...size, source: 'volume', detectedAt: new Date() } : { totalBytes: null, freeBytes: null, source: 'unknown', detectedAt: new Date(), detail: 'external:no-size' };
}

/** Of a booked size only the total is known: what backups do not use of it counts as free. */
export const withBookedFree = (c: Capacity, stored: number): Capacity =>
  (c.detail === 'external:booked-size' && c.totalBytes !== null ? { ...c, freeBytes: Math.max(0, c.totalBytes - stored) } : c);

/** Capacity of the storage the backups lie on now. */
export const activeCapacity = async (opts: { force?: boolean } = {}): Promise<Capacity> => ((await place()).main === 'target' ? targetCapacity() : detectCapacity(opts));

export async function storageRoom(now: Date = new Date(), opts: { force?: boolean } = {}): Promise<StorageRoom> {
  const onTarget = (await place()).main === 'target';
  const [detected, settings, all, counted, runs, expectedBytes, target] = await Promise.all([
    activeCapacity(opts),
    prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { storageBudgetBytes: true } }),
    prisma.backupJob.findMany({ where: { scope: { notIn: NO_BACKUP_SCOPES }, downloadUrl: { not: null } }, select: { downloadUrl: true, sizeBytes: true, progressMeta: true, createdAt: true } }),
    prisma.backupStoreRun.findFirst({ where: { kind: 'check', bytesTotal: { not: null } }, orderBy: { startedAt: 'desc' }, select: { bytesTotal: true } }),
    prisma.backupJob.findMany({
      where: { scope: 'full', format: 'snapshot', status: { in: ['COMPLETED', 'EXPIRED'] }, createdAt: { gte: new Date(now.getTime() - RESERVE_DAYS * DAY_MS) } },
      orderBy: { createdAt: 'desc' }, select: { createdAt: true, sizeBytes: true, progressMeta: true },
    }),
    expectedCopyBytes(),
    loadTarget(),
  ]);
  // copies on the external storage take no room here
  const archives = all.filter((a) => !isExternalKey(a.downloadUrl));
  // only the copies on the storage that is set up now: what lies on a former one takes none of its room
  const here = target ? `.ext.${targetId(target)}/` : null;
  const externalBytes = all.filter((a) => here && isExternalKey(a.downloadUrl) && a.downloadUrl!.includes(here)).reduce((n, a) => n + Number(a.sizeBytes ?? 0n), 0);
  const limit = settings?.storageBudgetBytes == null ? null : Number(settings.storageBudgetBytes);
  const used = archives.reduce((n, a) => n + archiveBytes(a, counted !== null), Number(counted?.bytesTotal ?? 0n));
  const thereBytes = externalBytes + (onTarget ? used : 0);
  const capacity = withBookedFree(detected, thereBytes);
  const booked = bookedBytes(target);
  const bookedFree = booked === null ? null : Math.max(0, booked - thereBytes);
  const budget = effectiveBudget(detectedRoom(capacity, used), limit);
  const reserve = storeReserve(budget ?? 0, dailyGrowth(runs.filter((r) => !isImported(r)).map((r) => ({ createdAt: r.createdAt, sizeBytes: Number(r.sizeBytes ?? 0n) }))));
  const missingBytes = missingRoom({ budget, used, reserve }, expectedBytes);
  const { source, ...measured } = capacity;
  // with all backups on the external storage the copy lies there like everything else: nothing is sent "out"
  const next = !!target && !onTarget && (target.mode === 'always' || missingBytes > 0);
  const external = target && {
    kind: target.kind, mode: target.mode, id: targetId(target), next, freeBytes: await externalFree() ?? bookedFree, storedBytes: thereBytes,
  };
  return {
    storageBudgetBytes: limit, budgetBytes: budget, usedBytes: used, reserveBytes: reserve,
    detection: { ...measured, usedBytes: used, source: source === 'unknown' && budget !== null ? 'manual' : source },
    copy: { expectedBytes, fits: missingBytes === 0, missingBytes, storedBytes: archives.filter((a) => metaOf(a)['secondCopy']).reduce((n, a) => n + Number(a.sizeBytes ?? 0n), 0) },
    peakBytes: used + (next ? 0 : expectedBytes),
    external,
    placeKnown: await storePlace() !== 'unknown',
    moved: movedView(storeMovedAt(), archives),
  };
}

const MIN_BUDGET = 1024 ** 3;

/** Body of PUT /settings/storage: `{ storageBudgetBytes: number | null }`. */
export function parseStorageBudget(body: unknown): { ok: true; bytes: number | null } | { ok: false; error: string } {
  const v = (body && typeof body === 'object' ? body as Record<string, unknown> : {})['storageBudgetBytes'];
  if (v === null) return { ok: true, bytes: null };
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < MIN_BUDGET) return { ok: false, error: `storageBudgetBytes must be null or a whole number of at least ${MIN_BUDGET}` };
  return { ok: true, bytes: v };
}

/** "12,3 GB" for messages to the admins. */
export const gbText = (bytes: number): string => `${(bytes / 1024 ** 3).toLocaleString('de-DE', { maximumFractionDigits: 1, minimumFractionDigits: 1 })} GB`;
