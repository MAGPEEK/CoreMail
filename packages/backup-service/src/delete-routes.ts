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
import { jobElsewhere, ArchiveElsewhereError, StorePlaceUnknownError, deleteJobObjects, isArchivePinned, isJobPinned, jobObjectKeys, markExpired, metaOf } from './scheduler/backup-runs.js';
import { NO_BACKUP_SCOPES, RUNNING_STATUSES } from './scheduler/job-progress.js';
import { assertDeletable } from './upload/s3.js';
import { BackupLockStateUnknownError, BackupObjectLockedError } from './upload/object-lock.js';

const log = createLogger('backup:delete');

function sendDeleteError(res: Response, err: unknown, ctx: Record<string, unknown>): void {
  if (err instanceof BackupObjectLockedError) { res.status(409).json({ error: err.message, retainUntil: err.retainUntil }); return; }
  if (err instanceof ArchiveElsewhereError) { res.status(409).json({ error: err.message, code: 'BACKUP_ELSEWHERE' }); return; }
  if (err instanceof StorePlaceUnknownError) { res.status(503).json({ error: err.message, code: 'BACKUP_STORE_UNKNOWN' }); return; }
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
    if (req.query['discard'] === '1') {
      // Its archives lie on a storage this server no longer uses: the entries go, the files stay where they are.
      // Only for a run of which nothing can be reached from here, and only for the organization management.
      if ((req as { role?: string }).role !== 'ORGANIZATION_MANAGEMENT') { res.status(403).json({ error: 'Einträge verwerfen darf nur die Organisationsverwaltung' }); return; }
      // also a failed copy that only names what it may have left behind
      const parts = [job, ...await prisma.backupJob.findMany({ where: { parentJobId: id } })].filter((j) => jobObjectKeys(j).length);
      const gone = await Promise.all(parts.map((j) => jobElsewhere(j).catch(() => false)));
      if (!parts.length || gone.includes(false)) {
        res.status(409).json({ error: 'Die Sicherung liegt (auch) auf dem jetzigen Speicher — bitte normal löschen', code: 'BACKUP_NOT_ELSEWHERE' });
        return;
      }
      await prisma.backupJob.deleteMany({ where: { parentJobId: id } });
      await prisma.backupJob.delete({ where: { id } });
      log.info({ jobId: id, archives: parts.length }, 'Entries of a backup on a former storage discarded; its files were not touched');
      res.json({ ok: true, discarded: parts.length });
      return;
    }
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
