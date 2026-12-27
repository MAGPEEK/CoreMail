/**
 * Routes of the deduplicated store (GET /store, POST /store/check, POST /store/gc, /store/import) and the download of
 * an incremental backup. Registered on the app with their full paths: requireAdmin
 * classifies by `req.path`.
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Express, Request, RequestHandler, Response } from 'express';
import { createLogger } from '@coremail/core';
import { BackupDecryptError, BackupKeyConfigError } from '../crypto/backup-crypto.js';
import { restoreTempDir } from '../restore/job.js';
import { backupStore, collectorAccess } from '../upload/s3.js';
import { startStoreCheck, storeOverview } from './check.js';
import { GcRefusedError, startGc } from './gc.js';
import { importState, startImport, stopImport } from './import.js';
import { SNAPSHOT_SUFFIX } from './object-codec.js';
import { fetchPim, openSnapshot, sendSnapshotZip } from './snapshot-read.js';
import { SnapshotRefusedError } from './snapshot.js';

const log = createLogger('backup:store');

const IMPORT_FORBIDDEN = 'Nur die Organisationsverwaltung darf alte Sicherungen in den neuen Speicher übernehmen';

/** 409 for an incremental backup that could not be locked although Object Lock is on; false = another error. */
export function sendSnapshotRefusal(res: Response, err: unknown): boolean {
  if (!(err instanceof SnapshotRefusedError)) return false;
  res.status(409).json({ error: err.message, code: 'SNAPSHOT_OBJECT_LOCK' });
  return true;
}

/**
 * Sends an incremental backup as a ZIP archive in the layout of a classic ZIP backup,
 * assembled on the fly. Errors known before the first byte (index, key, pim archive) answer
 * 500; a missing or damaged object later aborts the connection.
 */
export async function sendSnapshot(res: Response, indexKey: string): Promise<void> {
  const dir = await restoreTempDir();
  try {
    const store = backupStore();
    const snap = await openSnapshot(indexKey, store, dir);
    if (res.destroyed) return;
    const pimPath = join(dir, 'pim.zip');
    const hasPim = await fetchPim(snap.header, store, pimPath);
    const name = indexKey.slice(indexKey.lastIndexOf('/') + 1, -SNAPSHOT_SUFFIX.length).replace(/[^\x20-\x7e]|["\\]/g, '_');
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${name}.zip"` });
    await sendSnapshotZip(snap, hasPim ? pimPath : null, store, res);
  } catch (err) {
    log.error({ err, key: indexKey }, 'Download of an incremental backup failed');
    if (res.headersSent) { res.destroy(); return; }
    res.removeHeader('Content-Disposition');
    res.status(500).json({ error: 'Download failed', ...(err instanceof BackupDecryptError || err instanceof BackupKeyConfigError ? { detail: err.message } : {}) });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function registerStoreRoutes(
  app: Express, requireAdmin: RequestHandler, notifyProblem: (summary: string) => unknown, notifyGcProblem: (summary: string) => unknown,
): void {
  // size of the store, stored incremental backups, deduplication, last structure check
  app.get('/backup/admin/store', requireAdmin, (_req, res, next) => {
    storeOverview().then((o) => res.json(o), next);
  });

  // structure check: every index readable, every object it lists present
  app.post('/backup/admin/store/check', requireAdmin, (req: Request, res, next) => {
    startStoreCheck(backupStore(), `MANUAL:${(req as Request & { userId: string }).userId}`, notifyProblem).then((started) => {
      if (started) res.status(202).json({ runId: started.runId });
      else res.status(409).json({ error: 'Es läuft bereits eine Prüfung des Sicherungsspeichers', code: 'STORE_CHECK_RUNNING' });
    }, next);
  });

  // collector: a dry run unless ?confirm= names the newest dry run (or the pass the brake stopped);
  // only that deletes, and only ORGANIZATION_MANAGEMENT may do it. Results: GET /store, lastGc
  app.post('/backup/admin/store/gc', requireAdmin, (req: Request, res, next) => {
    const { userId, role } = req as Request & { userId: string; role: string };
    const { confirm, dryRun } = req.query;
    if (confirm !== undefined && (typeof confirm !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(confirm))) { res.status(400).json({ error: 'confirm: run id expected' }); return; }
    const real = confirm !== undefined && dryRun === undefined;
    if (real && role !== 'ORGANIZATION_MANAGEMENT') { res.status(403).json({ error: 'Nur die Organisationsverwaltung darf den Sicherungsspeicher aufräumen' }); return; }
    startGc(backupStore(), collectorAccess(), {
      triggeredBy: `MANUAL:${userId}`, actorId: userId, dryRun: !real, ...(real ? { confirm } : {}), onProblem: notifyGcProblem,
    }).then((started) => { res.status(202).json({ runId: started.runId, dryRun: !real }); }, (err: unknown) => {
      if (err instanceof GcRefusedError) res.status(409).json({ error: err.message, code: err.code });
      else next(err);
    });
  });

  // import of old ZIP backups: newest run and newest dry run
  app.get('/backup/admin/store/import', requireAdmin, (_req, res, next) => {
    importState().then((s) => res.json(s), next);
  });

  // ?dryRun=1 counts and writes nothing; without it old ZIP files are deleted, so ORGANIZATION_MANAGEMENT only
  app.post('/backup/admin/store/import', requireAdmin, (req: Request, res, next) => {
    const { userId, role } = req as Request & { userId: string; role: string };
    const dryRun = req.query['dryRun'] !== undefined;
    if (!dryRun && role !== 'ORGANIZATION_MANAGEMENT') { res.status(403).json({ error: IMPORT_FORBIDDEN }); return; }
    const store = backupStore();
    startImport(store, {
      triggeredBy: `MANUAL:${userId}`, actorId: userId, dryRun, onImported: () => startStoreCheck(store, 'AFTER_RUN', notifyProblem),
    }).then((started) => {
      if (started) res.status(202).json({ runId: started.runId, dryRun });
      else res.status(409).json({ error: 'Alte Sicherungen werden bereits übernommen oder geprüft', code: 'STORE_IMPORT_RUNNING' });
    }, next);
  });

  // ends after the current archive; what is left stays as it is until somebody starts the import again
  app.delete('/backup/admin/store/import', requireAdmin, (req: Request, res, next) => {
    const { userId, role } = req as Request & { userId: string; role: string };
    if (role !== 'ORGANIZATION_MANAGEMENT') { res.status(403).json({ error: IMPORT_FORBIDDEN }); return; }
    stopImport(userId).then((stopped) => {
      if (stopped) res.status(202).json({ stopping: true });
      else res.status(409).json({ error: 'Es werden gerade keine alten Sicherungen übernommen', code: 'STORE_IMPORT_IDLE' });
    }, next);
  });
}
