/**
 * How many stored backups are encrypted, counted from the job rows (no storage listing).
 * Every upload since client-side encryption stores its object as `<key>.enc`; a completed job
 * whose stored key has no such suffix is a backup from before encryption.
 */
import { ENCRYPTED_SUFFIX } from './backup-crypto.js';

export interface StoredShare {
  /** Completed jobs that still hold a stored backup. */
  total: number;
  unencrypted: number;
  /** Date of the newest unencrypted backup (ISO), null when there is none. */
  newestUnencryptedAt: string | null;
}

/** The two calls of `prisma.backupJob` this needs. */
export interface JobCounter {
  count(args: { where: Record<string, unknown> }): Promise<number>;
  findFirst(args: { where: Record<string, unknown>; orderBy: { createdAt: 'desc' }; select: { createdAt: true } }): Promise<{ createdAt: Date } | null>;
}

const STORED = { status: 'COMPLETED', downloadUrl: { not: null } } as const;
const PLAIN = { ...STORED, NOT: { downloadUrl: { endsWith: ENCRYPTED_SUFFIX } } } as const;

export async function storedShare(jobs: JobCounter): Promise<StoredShare> {
  const [total, unencrypted] = await Promise.all([jobs.count({ where: STORED }), jobs.count({ where: PLAIN })]);
  const newest = unencrypted ? await jobs.findFirst({ where: PLAIN, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }) : null;
  return { total, unencrypted, newestUnencryptedAt: newest?.createdAt.toISOString() ?? null };
}
