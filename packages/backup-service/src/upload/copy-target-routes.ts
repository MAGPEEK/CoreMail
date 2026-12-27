/** Routes of the external storage for the monthly ZIP copy (docs/backup.md 5e). */
import type { Express, Request, RequestHandler, Response } from 'express';
import { createLogger } from '@coremail/core';
import { prisma } from '@coremail/storage';
import { COPY_RUN, storageRoom } from '../scheduler/storage-budget.js';
import { clearStoreMoved, storeMovedAt, type Where } from './s3.js';
import { cancelMove, leaveTarget, mainView, SHARED, startCleanup, startMove, type MoveDeps, type MoveRefusal } from './store-move.js';
import { RUNNING_STATUSES } from '../scheduler/job-progress.js';
import { checkTarget, HostKeyError, loadTarget, parseTarget, saveCheck, saveTarget, targetId, TargetError, targetView, type TargetCheck, type TargetConfig, type TargetDeps } from './copy-target.js';

const log = createLogger('backup:copy-target');

const MOVE_REFUSED: Record<MoveRefusal, string> = {
  STORE_MOVE_FOREIGN: 'Auf einem der beiden Speicher liegen Sicherungen einer anderen Installation. Geben Sie dieser Installation einen eigenen Bucket oder Ordner.',
  STORE_MOVE_ONE_PLACE: 'Der externe Speicher ist derselbe Ort wie der bisherige Speicher der Sicherungen. Ein Umzug dorthin ist nicht möglich.',
  STORE_MOVE_FIXED: 'Der Speicher für alle Sicherungen ist in der Konfiguration festgelegt (BACKUP_S3_ENDPOINT) und lässt sich hier nicht ändern.',
  STORE_MOVE_KIND: 'Dieser Speicher kann nicht alle Sicherungen aufnehmen. Möglich sind ein S3-kompatibler Speicher, Azure Blob und ein eingebundener Ordner.',
  STORE_MOVE_PLACE: 'Es ist nicht geklärt, auf welchem Speicher die bisherigen Sicherungen liegen. Klären Sie das zuerst.',
  STORE_MOVE_CHECK: 'Ein Speicher hat die Prüfung vor dem Umzug nicht bestanden. Prüfen Sie, ob beide Speicher erreichbar sind.',
  STORE_MOVE_SPACE: 'Auf dem Speicher ist weniger Platz frei, als die Sicherungen brauchen.',
  STORE_MOVE_RUNNING: 'Die Sicherungen werden gerade in die andere Richtung umgezogen. Brechen Sie das zuerst ab.',
  STORE_MOVE_SAME: 'Die Sicherungen liegen bereits dort.',
  STORE_MOVE_NO_LIST: 'Der Speicher lässt sich nicht auflisten. Für alle Sicherungen braucht der Zugang auch das Recht zum Auflisten.',
};

export function registerCopyTargetRoutes(app: Express, requireAdmin: RequestHandler, deps: TargetDeps & { move?: MoveDeps } = {}): void {
  /** The external storage, and where all backups lie (`main`). */
  const view = async () => ({ ...(await targetView()), main: await mainView() });

  // GET/PUT/DELETE /backup/admin/settings/copy-target — external storage for the monthly ZIP copy.
  // Changing it: ORGANIZATION_MANAGEMENT only (the server connects to the address). PUT checks the target
  // (write, read back, delete) and saves only what passed; the secret is never returned.
  app.get('/backup/admin/settings/copy-target', requireAdmin, async (_req, res) => {
    res.json(await view());
  });

  /**
   * While all backups lie on the external storage, or are on their way to or from it, it stays the place it is:
   * only its access data may change. Answers 409 otherwise.
   */
  async function placeFree(res: Response, next: TargetConfig | null): Promise<boolean> {
    const main = await mainView();
    const stored = await loadTarget(true);
    // nor while the storage the backups left is being cleared: that works on the two storages of the switch
    const free = main.where !== 'target' && (!main.move || main.move.state === 'done') && main.move?.cleanup?.state !== 'running';
    if (free || (next && stored && targetId(next) === targetId(stored))) return true;
    res.status(409).json({ error: 'Auf diesem Speicher liegen alle Sicherungen, oder sie werden gerade umgezogen. Nur die Zugangsdaten lassen sich ändern. Für einen anderen Speicher ziehen Sie die Sicherungen zuerst zurück.', code: 'STORE_MOVE_IN_USE' });
    return false;
  }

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
      // while all backups lie on the storage or move there, a folder must still hold the marker of its first check
      const main = await mainView();
      const inUse = main.where === 'target' || (!!main.move && main.move.state !== 'done' && main.move.to === 'target');
      await checkTarget(config, process.env, { ...deps, inUse }, steps);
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
    if (!(await placeFree(res, parsed.config))) return;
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
    // nor may a move of all backups have begun meanwhile: it would end on a storage without them
    if (!(await placeFree(res, parsed.config))) return;
    await saveTarget(parsed.config, (req as unknown as { userId: string }).userId, result.check);
    res.json(await view());
  });

  // POST /backup/admin/settings/store-move { to: 'target' | 'default' } — copies all backups to the
  // external storage (or back) and switches over when everything is there (upload/store-move.ts). Also goes on with
  // a move that failed. DELETE stops a move before its switch. ORGANIZATION_MANAGEMENT only.
  app.post('/backup/admin/settings/store-move', requireAdmin, async (req, res) => {
    if (!orgOnly(req, res)) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { to?: unknown };
    if (body.to !== 'target' && body.to !== 'default') { res.status(400).json({ error: 'to muss target oder default sein', code: 'STORE_MOVE_INVALID' }); return; }
    const started = await startMove(body.to as Where, (req as unknown as { userId: string }).userId, { ...deps.move, target: deps });
    if (!started.ok) { res.status(409).json({ error: MOVE_REFUSED[started.code], code: started.code }); return; }
    res.json(await view());
  });

  app.delete('/backup/admin/settings/store-move', requireAdmin, async (req, res) => {
    if (!orgOnly(req, res)) return;
    const stopped = await cancelMove();
    if (stopped === 'late') { res.status(409).json({ error: 'Die Sicherungen werden gerade umgeschaltet. Das lässt sich nicht mehr abbrechen.', code: 'STORE_MOVE_LATE' }); return; }
    if (stopped === 'none') { res.status(404).json({ error: 'Es läuft kein Umzug der Sicherungen', code: 'STORE_MOVE_NONE' }); return; }
    res.json(await view());
  });

  // POST /backup/admin/settings/store-move/cleanup { confirm: true } — after the switch: deletes at the storage the
  // backups moved away from what the one in use holds as well. Never runs by itself. ORGANIZATION_MANAGEMENT only.
  app.post('/backup/admin/settings/store-move/cleanup', requireAdmin, async (req, res) => {
    if (!orgOnly(req, res)) return;
    if ((req.body as { confirm?: unknown } | undefined)?.confirm !== true) { res.status(400).json({ error: 'Das Löschen am alten Speicher muss bestätigt werden', code: 'STORE_MOVE_CONFIRM' }); return; }
    const cleaning = await startCleanup((req as unknown as { userId: string }).userId, deps.move);
    if (cleaning === 'none') { res.status(409).json({ error: 'Es gibt keinen abgeschlossenen Umzug, dessen alter Speicher geleert werden könnte', code: 'STORE_MOVE_NONE' }); return; }
    if (cleaning === 'shared') { res.status(409).json({ error: SHARED, code: 'STORE_MOVE_SHARED' }); return; }
    res.json(await view());
  });

  // POST /backup/admin/settings/store-move/leave { confirm: true } — the way out when the external storage with all
  // backups is gone for good: the storage of the configuration is used again, without the backups that lie there.
  // Refused while the external storage answers (then the backups move back). Nothing is deleted. ORGANIZATION_MANAGEMENT only.
  app.post('/backup/admin/settings/store-move/leave', requireAdmin, async (req, res) => {
    if (!orgOnly(req, res)) return;
    if ((req.body as { confirm?: unknown } | undefined)?.confirm !== true) { res.status(400).json({ error: 'Das muss bestätigt werden', code: 'STORE_MOVE_CONFIRM' }); return; }
    const left = await leaveTarget();
    if (left === 'answers') { res.status(409).json({ error: 'Der externe Speicher antwortet. Ziehen Sie die Sicherungen zurück, statt sie dort zurückzulassen.', code: 'STORE_MOVE_ANSWERS' }); return; }
    if (left === 'busy') { res.status(409).json({ error: 'Es läuft gerade eine Sicherung. Bitte versuchen Sie es später erneut.', code: 'STORE_MOVE_BUSY' }); return; }
    if (left === 'running') { res.status(409).json({ error: 'Es läuft gerade ein Umzug oder das Leeren eines Speichers', code: 'STORE_MOVE_RUNNING' }); return; }
    if (left === 'none') { res.status(409).json({ error: 'Die Sicherungen liegen nicht auf dem externen Speicher', code: 'STORE_MOVE_NONE' }); return; }
    res.json(await view());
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
      res.json(await view());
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
    if (!(await copyIdle(res)) || !(await placeFree(res, null))) return;
    await saveTarget(null, (req as unknown as { userId: string }).userId);
    res.json(await view());
  });
}
