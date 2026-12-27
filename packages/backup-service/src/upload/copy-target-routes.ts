/** Routes of the external storage for the monthly ZIP copy (docs/backup.md 5e). */
import type { Express, Request, RequestHandler, Response } from 'express';
import { createLogger } from '@coremail/core';
import { prisma } from '@coremail/storage';
import { COPY_RUN, storageRoom } from '../scheduler/storage-budget.js';
import { clearStoreMoved, storeMovedAt } from './s3.js';
import { RUNNING_STATUSES } from '../scheduler/job-progress.js';
import { checkTarget, HostKeyError, loadTarget, parseTarget, saveTarget, TargetError, targetView, type TargetDeps } from './copy-target.js';

const log = createLogger('backup:copy-target');

export function registerCopyTargetRoutes(app: Express, requireAdmin: RequestHandler, deps: TargetDeps = {}): void {
  // GET/PUT/DELETE /backup/admin/settings/copy-target — external storage for the monthly ZIP copy.
  // Changing it: ORGANIZATION_MANAGEMENT only (the server connects to the address). PUT checks the target
  // (write, read back, delete) and saves only what passed; the secret is never returned.
  app.get('/backup/admin/settings/copy-target', requireAdmin, async (_req, res) => {
    res.json(await targetView());
  });

  const orgOnly = (req: Request, res: Response): boolean => {
    if ((req as { role?: string }).role === 'ORGANIZATION_MANAGEMENT') return true;
    res.status(403).json({ error: 'Den externen Speicher darf nur die Organisationsverwaltung ändern' });
    return false;
  };

  /**
   * A copy that is being written keeps its storage: a change would cut its upload or split the run over two places,
   * and the run would still count as complete. Answers 409 when one runs.
   */
  async function copyIdle(res: Response): Promise<boolean> {
    if (!(await prisma.backupJob.findFirst({ where: { ...COPY_RUN, status: { in: [...RUNNING_STATUSES] } } as never, select: { id: true } }))) return true;
    res.status(409).json({ error: 'Gerade wird eine ZIP-Kopie geschrieben. Der externe Speicher kann erst danach geändert werden.', code: 'COPY_TARGET_BUSY' });
    return false;
  }

  /** Why the check of a target failed. One answer for everything before the storage let us in: it must not tell what runs at an address. */
  const CHECK_FAILED: Record<TargetError['reason'] | 'failed', { error: string; code: string }> = {
    failed: { error: 'Der Speicher ist nicht erreichbar oder hat den Zugriff abgelehnt. Bitte prüfen Sie Adresse, Zugangsdaten und Rechte.', code: 'COPY_TARGET_FAILED' },
    elsewhere: { error: 'Der Speicher ist nicht erreichbar oder hat den Zugriff abgelehnt. Bitte prüfen Sie Adresse, Zugangsdaten und Rechte.', code: 'COPY_TARGET_FAILED' },
    // also something that answers every request with "fine" (any web server): no other answer than for a closed port
    broken: { error: 'Der Speicher ist nicht erreichbar oder hat den Zugriff abgelehnt. Bitte prüfen Sie Adresse, Zugangsdaten und Rechte.', code: 'COPY_TARGET_FAILED' },
    versioned: { error: 'Der Bucket bewahrt Versionen auf: Eine gelöschte Kopie bliebe dort liegen. Bitte schalten Sie die Versionierung des Buckets aus.', code: 'COPY_TARGET_VERSIONED' },
    'not-mounted': { error: 'Der Ordner fehlt oder ist kein eigenes eingebundenes Laufwerk.', code: 'COPY_TARGET_NOT_MOUNTED' },
  };

  app.put('/backup/admin/settings/copy-target', requireAdmin, async (req, res) => {
    if (!orgOnly(req, res)) return;
    if (!(await copyIdle(res))) return;
    // the stored secret as it is now, not as it was up to 30 seconds ago; nothing is closed for a request that may be refused
    const parsed = parseTarget(req.body, await loadTarget(true));
    if (!parsed.ok) { res.status(400).json({ error: parsed.error, code: parsed.code }); return; }
    try {
      await checkTarget(parsed.config, process.env, deps);
    } catch (err) {
      if (err instanceof HostKeyError) {
        // the admin compares the fingerprint (`id`) and sends it back as hostKey; a key that replaced a confirmed one says so
        res.status(409).json(parsed.config.hostKey
          ? { error: 'Der SFTP-Server zeigt einen anderen Schlüssel als den bestätigten', code: 'COPY_TARGET_HOST_CHANGED', id: err.fingerprint }
          : { error: 'Der SFTP-Server ist noch nicht bestätigt', id: err.fingerprint });
        return;
      }
      log.warn({ err, kind: parsed.config.kind }, 'External storage did not pass its check');
      // the folder comes from the configuration, so its state may be told: the usual cause is a share owned by another user, or a read-only one
      if (parsed.config.kind === 'folder' && ['EACCES', 'EPERM', 'EROFS'].includes((err as NodeJS.ErrnoException)?.code ?? '')) {
        res.status(422).json({ error: 'Der Ordner ist für den Benutzer, unter dem der Dienst läuft, nicht schreibbar. Bitte geben Sie ihm Schreibrechte auf den Ordner.', code: 'COPY_TARGET_NOT_WRITABLE' });
        return;
      }
      res.status(422).json(CHECK_FAILED[err instanceof TargetError ? err.reason : 'failed']);
      return;
    }
    // the check may have taken half a minute: a copy that started meanwhile keeps its storage
    if (!(await copyIdle(res))) return;
    await saveTarget(parsed.config, (req as unknown as { userId: string }).userId);
    res.json(await targetView());
  });

  // DELETE /backup/admin/settings/storage/moved — the noted change of the backup storage was a mistake: the backups do
  // lie here. Older backups then expire and are checked as usual again. ORGANIZATION_MANAGEMENT only.
  app.delete('/backup/admin/settings/storage/moved', requireAdmin, async (req, res) => {
    if ((req as { role?: string }).role !== 'ORGANIZATION_MANAGEMENT') {
      res.status(403).json({ error: 'Den vermerkten Speicherwechsel darf nur die Organisationsverwaltung aufheben' });
      return;
    }
    if (storeMovedAt()) await clearStoreMoved();
    res.json(await storageRoom());
  });

  app.delete('/backup/admin/settings/copy-target', requireAdmin, async (req, res) => {
    if (!orgOnly(req, res)) return;
    if (!(await copyIdle(res))) return;
    await saveTarget(null, (req as unknown as { userId: string }).userId);
    res.json(await targetView());
  });
}
