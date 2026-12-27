/** Routes of the external storage for the monthly ZIP copy (docs/backup.md 5e). */
import type { Express, Request, RequestHandler, Response } from 'express';
import { createLogger } from '@coremail/core';
import { prisma } from '@coremail/storage';
import { COPY_RUN, storageRoom } from '../scheduler/storage-budget.js';
import { clearStoreMoved, storeMovedAt } from './s3.js';
import { RUNNING_STATUSES } from '../scheduler/job-progress.js';
import { checkTarget, HostKeyError, loadTarget, parseTarget, saveCheck, saveTarget, TargetError, targetView, type TargetCheck, type TargetConfig, type TargetDeps } from './copy-target.js';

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

  const NOT_WRITABLE = { error: 'Der Ordner ist für den Benutzer, unter dem der Dienst läuft, nicht schreibbar. Bitte geben Sie ihm Schreibrechte auf den Ordner.', code: 'COPY_TARGET_NOT_WRITABLE' };
  const NO_DELETE = { error: 'Der Speicher nimmt Dateien an und gibt sie zurück, lässt sie aber nicht löschen. Bitte geben Sie dem Zugang das Recht zu löschen.', code: 'COPY_TARGET_NO_DELETE' };

  /**
   * Checks a target (write, read back, delete). `failed` = the answer for the admin. The steps are told as they
   * went only once the storage returned what was written to it, or where the target itself said what is wrong
   * (versions, a folder that is no mount or not writable); before that there is one answer and one failed step.
   */
  /** The storage said no (not: it did not answer): only then the rights are what is missing. */
  const refused = (err: unknown): boolean => {
    const e = err as { $metadata?: { httpStatusCode?: number }; status?: number; code?: unknown; name?: string } | null;
    const status = e?.$metadata?.httpStatusCode ?? e?.status;
    return status === 401 || status === 403 || status === 405 || e?.name === 'AccessDenied' || e?.code === 3 /* SFTP: permission denied */ || e?.code === 'EACCES' || e?.code === 'EPERM';
  };

  async function check(config: TargetConfig): Promise<{ check: TargetCheck; failed?: { error: string; code: string }; hostKey?: string }> {
    const steps: Pick<TargetCheck, 'write' | 'read' | 'delete'> = { write: null, read: null, delete: null };
    const at = new Date().toISOString();
    try {
      await checkTarget(config, process.env, deps, steps);
      return { check: { at, ok: true, ...steps } };
    } catch (err) {
      if (err instanceof HostKeyError) return { check: { at, ok: false, write: false, read: null, delete: null, code: 'COPY_TARGET_HOST_CHANGED' }, hostKey: err.fingerprint };
      log.warn({ err, kind: config.kind }, 'External storage did not pass its check');
      // the folder comes from the configuration, so its state may be told: the usual cause is a share owned by another user, or a read-only one
      const failed = config.kind === 'folder' && ['EACCES', 'EPERM', 'EROFS'].includes((err as NodeJS.ErrnoException)?.code ?? '') ? NOT_WRITABLE
        : steps.read && !steps.delete && refused(err) ? NO_DELETE
          : CHECK_FAILED[err instanceof TargetError ? err.reason : 'failed'];
      const told = steps.read || failed.code !== 'COPY_TARGET_FAILED';
      return { check: { at, ok: false, ...(told ? steps : { write: false, read: null, delete: null }), code: failed.code }, failed };
    }
  }

  app.put('/backup/admin/settings/copy-target', requireAdmin, async (req, res) => {
    if (!orgOnly(req, res)) return;
    if (!(await copyIdle(res))) return;
    // the stored secret as it is now, not as it was up to 30 seconds ago; nothing is closed for a request that may be refused
    const parsed = parseTarget(req.body, await loadTarget(true));
    if (!parsed.ok) { res.status(400).json({ error: parsed.error, code: parsed.code }); return; }
    const result = await check(parsed.config);
    if (result.hostKey) {
      // the admin compares the fingerprint (`id`) and sends it back as hostKey; a key that replaced a confirmed one says so
      res.status(409).json(parsed.config.hostKey
        ? { error: 'Der SFTP-Server zeigt einen anderen Schlüssel als den bestätigten', code: 'COPY_TARGET_HOST_CHANGED', id: result.hostKey }
        : { error: 'Der SFTP-Server ist noch nicht bestätigt', id: result.hostKey });
      return;
    }
    if (result.failed) { res.status(422).json(result.failed); return; }
    // the check may have taken half a minute: a copy that started meanwhile keeps its storage
    if (!(await copyIdle(res))) return;
    await saveTarget(parsed.config, (req as unknown as { userId: string }).userId, result.check);
    res.json(await targetView());
  });

  // POST /backup/admin/settings/copy-target/check — checks the storage that is set up, on demand, and notes the
  // result so the tab shows it after a reload. ORGANIZATION_MANAGEMENT only (the server connects to the address);
  // one check at a time and at most one in ten seconds. Answers 200 with the view also when the check failed:
  // `check.ok` tells, and the gateway audits it.
  let checking = false;
  let checkedAt = 0;
  app.post('/backup/admin/settings/copy-target/check', requireAdmin, async (req, res) => {
    if (!orgOnly(req, res)) return;
    const config = await loadTarget(true);
    if (!config) { res.status(404).json({ error: 'Es ist kein externer Speicher eingerichtet', code: 'COPY_TARGET_NONE' }); return; }
    if (checking || Date.now() - checkedAt < (deps.checkGapMs ?? 10_000)) { res.status(429).json({ error: 'Der Speicher wurde gerade erst geprüft. Bitte warten Sie einen Moment.', code: 'COPY_TARGET_CHECK_SOON' }); return; }
    checking = true;
    try {
      const result = await check(config);
      // only for the target that was checked: one that was changed or removed meanwhile keeps its own result
      // (and the answer would show, and the gateway would audit, the result of the other one)
      if (JSON.stringify(await loadTarget(true)) !== JSON.stringify(config)) { res.status(409).json({ error: 'Der externe Speicher wurde währenddessen geändert. Bitte prüfen Sie ihn erneut.', code: 'COPY_TARGET_CHANGED' }); return; }
      await saveCheck(result.check);
      res.json(await targetView());
    } finally {
      checking = false;
      checkedAt = Date.now();
    }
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
