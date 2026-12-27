/**
 * Room for the monthly ZIP copy. An object store does not say how much is left, so an admin can enter the
 * storage available for backups (BackupSettings.storageBudgetBytes; null = not known, nothing is checked).
 * The copy never uses the reserve of the incremental backups and is skipped when it does not fit.
 */
import { prisma } from '@coremail/storage';
import { isSnapshotKey } from '../store/object-codec.js';
import { dailyGrowth, isImported, metaOf } from './backup-runs.js';
import { NO_BACKUP_SCOPES } from './job-progress.js';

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

export interface StorageRoom {
  storageBudgetBytes: number | null;
  /** Everything stored now, also the previous copy and copies under Object Lock. */
  usedBytes: number;
  reserveBytes: number;
  copy: { expectedBytes: number; fits: boolean; missingBytes: number };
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

export async function storageRoom(now: Date = new Date()): Promise<StorageRoom> {
  const [settings, archives, counted, runs, expectedBytes] = await Promise.all([
    prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { storageBudgetBytes: true } }),
    prisma.backupJob.findMany({ where: { scope: { notIn: NO_BACKUP_SCOPES }, downloadUrl: { not: null } }, select: { downloadUrl: true, sizeBytes: true, progressMeta: true } }),
    prisma.backupStoreRun.findFirst({ where: { kind: 'check', bytesTotal: { not: null } }, orderBy: { startedAt: 'desc' }, select: { bytesTotal: true } }),
    prisma.backupJob.findMany({
      where: { scope: 'full', format: 'snapshot', status: { in: ['COMPLETED', 'EXPIRED'] }, createdAt: { gte: new Date(now.getTime() - RESERVE_DAYS * DAY_MS) } },
      orderBy: { createdAt: 'desc' }, select: { createdAt: true, sizeBytes: true, progressMeta: true },
    }),
    expectedCopyBytes(),
  ]);
  const budget = settings?.storageBudgetBytes == null ? null : Number(settings.storageBudgetBytes);
  const used = archives.reduce((n, a) => n + archiveBytes(a, counted !== null), Number(counted?.bytesTotal ?? 0n));
  const reserve = storeReserve(budget ?? 0, dailyGrowth(runs.filter((r) => !isImported(r)).map((r) => ({ createdAt: r.createdAt, sizeBytes: Number(r.sizeBytes ?? 0n) }))));
  const missingBytes = missingRoom({ budget, used, reserve }, expectedBytes);
  return { storageBudgetBytes: budget, usedBytes: used, reserveBytes: reserve, copy: { expectedBytes, fits: missingBytes === 0, missingBytes } };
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
