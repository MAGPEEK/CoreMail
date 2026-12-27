/**
 * Routes that delete a stored backup by hand: one archive by its key, or a job with everything it stored.
 * Either all of it is gone, or the answer is an error and the job stays. Registered on the app
 * with their full paths: requireAdmin classifies by `req.path`.
 */
import type { Express, RequestHandler, Response } from 'express';
import { prisma } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { isSafeArchiveKey } from './http-utils.js';
import { archiveKeys, deleteArchive } from './catalogue/build-index.js';
import { deleteJobObjects, isArchivePinned, isJobPinned, jobObjectKeys, markExpired, metaOf } from './scheduler/backup-runs.js';
import { NO_BACKUP_SCOPES, RUNNING_STATUSES } from './scheduler/job-progress.js';
import { assertDeletable } from './upload/s3.js';
import { BackupLockStateUnknownError, BackupObjectLockedError } from './upload/object-lock.js';

const log = createLogger('backup:delete');

function sendDeleteError(res: Response, err: unknown, ctx: Record<string, unknown>): void {
  if (err instanceof BackupObjectLockedError) { res.status(409).json({ error: err.message, retainUntil: err.retainUntil }); return; }
  log.error({ err, ...ctx }, 'Backup not deleted');
  if (err instanceof BackupLockStateUnknownError) { res.status(503).json({ error: err.message, code: 'LOCK_STATE_UNKNOWN' }); return; }
  res.status(502).json({
    error: 'Der Backup-Speicher hat das Löschen nicht (vollständig) ausgeführt — bitte die Rechte des Zugangskontos prüfen und erneut löschen',
    code: 'BACKUP_DELETE_FAILED', detail: err instanceof Error ? err.message : String(err),
  });
}

export function registerDeleteRoutes(app: Express, requireAdmin: RequestHandler): void {
  // v3.18.29 — a stored archive, also one without a job (backups from before
  // BackupJob tracking, external imports into the bucket)
  app.delete('/backup/admin/archive', requireAdmin, async (req, res) => {
    const key = typeof req.query['key'] === 'string' ? req.query['key'] : '';
    if (!key) { res.status(400).json({ error: 'key query param required' }); return; }
    if (!isSafeArchiveKey(key)) { res.status(400).json({ error: 'Invalid archive key' }); return; }
    if (await isArchivePinned(key)) { res.status(409).json({ error: 'Die Sicherung ist angeheftet — zuerst die Anheftung lösen', code: 'BACKUP_PINNED' }); return; }
    try {
      // its jobs name the companion too, so that what cannot be deleted now is not forgotten
      const jobs = (await prisma.backupJob.findMany({ where: { downloadUrl: key } }))
        .map((j) => ({ ...j, progressMeta: { ...metaOf(j), extraKeys: [...new Set([...jobObjectKeys(j), ...archiveKeys(key)])].filter((k) => k !== key) } }));
      // 10.13: nothing goes while one of the objects is locked, or its lock state cannot be checked
      for (const k of new Set([...archiveKeys(key), ...jobs.flatMap(jobObjectKeys)])) await assertDeletable(k);
      if (!jobs.length) await deleteArchive(key);
      const failed: unknown[] = [];
      for (const j of jobs) await deleteJobObjects(j).then(() => markExpired(j, new Date()), (err: unknown) => failed.push(err));
      if (failed.length) throw failed[0];
      log.info({ key }, 'Archive object deleted');
      res.json({ ok: true });
    } catch (err) {
      sendDeleteError(res, err, { key });
    }
  });

  // v3.18.28 — a backup job (row + stored objects)
  app.delete('/backup/admin/jobs/:id', requireAdmin, async (req, res) => {
    const { id } = req.params as { id: string };
    const job = await prisma.backupJob.findUnique({ where: { id } });
    if (!job) { res.status(404).json({ error: 'Job nicht gefunden' }); return; }
    // a running restore keeps writing into the mailbox — deleting its row would only hide it
    if (NO_BACKUP_SCOPES.includes(job.scope) && (RUNNING_STATUSES as readonly string[]).includes(job.status)) {
      res.status(409).json({ error: 'Der Vorgang läuft noch — der Job kann erst nach seinem Ende gelöscht werden' });
      return;
    }
    if (await isJobPinned(job)) { res.status(409).json({ error: 'Die Sicherung ist angeheftet — zuerst die Anheftung lösen', code: 'BACKUP_PINNED' }); return; }
    try {
      // 10.13: nothing goes while one of its objects is locked, or its lock state cannot be checked
      for (const key of jobObjectKeys(job)) await assertDeletable(key);
      await deleteJobObjects(job);
    } catch (err) {
      sendDeleteError(res, err, { jobId: id });
      return;
    }
    await prisma.backupJob.delete({ where: { id } });
    log.info({ jobId: id }, 'Backup job deleted');
    res.json({ ok: true });
  });
}
