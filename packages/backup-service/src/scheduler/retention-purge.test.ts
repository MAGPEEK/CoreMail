/**
 * 10.10.2 schedule retention: every expired job is removed (not 500 per run), and
 * the newest archive of every mailbox survives however many jobs the schedule has.
 * Run: node --import tsx --test src/scheduler/retention-purge.test.ts  (in packages/backup-service)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'x'.repeat(40);
process.env['PEPPER'] ??= 'y'.repeat(40);

type Job = { id: string; scheduleId: string; userId: string; status: string; createdAt: Date; downloadUrl: string | null; progressMeta: null };
const jobs: Job[] = [];
type Where = { scheduleId: string; status: string | { in: string[] }; createdAt?: { gte: Date; lt: Date }; id?: { gt: string } };
(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  backupJob: {
    findMany: async ({ where, orderBy, take }: { where: Where; orderBy: { id?: 'asc'; createdAt?: 'desc' }; take?: number }) => {
      const statuses = typeof where.status === 'string' ? [where.status] : where.status.in;
      const rows = jobs.filter((j) => j.scheduleId === where.scheduleId && statuses.includes(j.status)
        && (!where.createdAt || (j.createdAt >= where.createdAt.gte && j.createdAt < where.createdAt.lt))
        && (!where.id || j.id > where.id.gt));
      rows.sort(orderBy.id ? (a, b) => (a.id < b.id ? -1 : 1) : (a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return rows.slice(0, take ?? rows.length);
    },
    delete: async ({ where }: { where: { id: string } }) => { jobs.splice(jobs.findIndex((j) => j.id === where.id), 1); },
  },
};
const { purgeExpiredScheduleBackups } = await import('./index.js');

test('10.10.2: all expired jobs go in one run; each mailbox keeps its newest archive, even an old one', async () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));
  const users = 3000;
  for (let u = 0; u < users; u++) {
    for (const d of [1, 2]) {
      jobs.push({ id: `j${String(d).padStart(2, '0')}-${String(u).padStart(5, '0')}`, scheduleId: 's', userId: `u${u}`,
        status: 'COMPLETED', createdAt: day(d), downloadUrl: `k/${d}/${u}.zip`, progressMeta: null });
    }
  }
  // u0..u9 failed on day 40; everyone else has a new archive on day 40
  for (let u = 10; u < users; u++) {
    jobs.push({ id: `j40-${String(u).padStart(5, '0')}`, scheduleId: 's', userId: `u${u}`, status: 'COMPLETED', createdAt: day(40), downloadUrl: `k/40/${u}.zip`, progressMeta: null });
  }
  const deleted: string[] = [];
  const removed = await purgeExpiredScheduleBackups('s', 30, day(41), { since: day(0), deleteObject: async (k) => { deleted.push(k); } });

  assert.equal(removed, 2 * users - 10, 'both old jobs of every renewed mailbox, the older one of the ten others');
  for (let u = 0; u < 10; u++) assert.ok(jobs.some((j) => j.userId === `u${u}` && j.downloadUrl === `k/2/${u}.zip`), `u${u} keeps its last archive`);
  assert.equal(jobs.filter((j) => j.createdAt.getTime() === day(40).getTime()).length, users - 10);
  assert.equal(deleted.length, removed);
});

test('10.13: an expired backup still under Object Lock retention is kept (job row and object)', async () => {
  jobs.length = 0;
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));
  const { BackupObjectLockedError } = await import('../upload/object-lock.js');
  jobs.push(
    { id: 'old-locked', scheduleId: 'l', userId: 'u1', status: 'COMPLETED', createdAt: day(1), downloadUrl: 'k/locked.zip', progressMeta: null },
    { id: 'old-free', scheduleId: 'l', userId: 'u2', status: 'COMPLETED', createdAt: day(1), downloadUrl: 'k/free.zip', progressMeta: null },
    { id: 'new-1', scheduleId: 'l', userId: 'u1', status: 'COMPLETED', createdAt: day(40), downloadUrl: 'k/n1.zip', progressMeta: null },
    { id: 'new-2', scheduleId: 'l', userId: 'u2', status: 'COMPLETED', createdAt: day(40), downloadUrl: 'k/n2.zip', progressMeta: null },
  );
  const removed = await purgeExpiredScheduleBackups('l', 30, day(41), {
    since: day(0),
    deleteObject: async (k) => { if (k === 'k/locked.zip') throw new BackupObjectLockedError(k, day(60), 'COMPLIANCE'); },
  });
  assert.equal(removed, 1);
  assert.ok(jobs.some((j) => j.id === 'old-locked'), 'locked backup kept until its retention ends');
  assert.ok(!jobs.some((j) => j.id === 'old-free'));
});
