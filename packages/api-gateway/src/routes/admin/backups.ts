/**
 * v3.18.23 D3: backup admin router
 *
 * Thin wrapper over the backup-service REST API. Exposes
 * /api/v1/admin/backups/* and forwards to http://backup-service:3004/backup/admin/*.
 * The Authorization header is passed through (backup-service has its own
 * requireAdmin check).
 *
 * The endpoints in the backup-service:
 *   POST /backup/admin/full            — trigger a full backup job (body format: zip | snapshot)
 *   GET  /backup/admin/store           — deduplicated store of the incremental backups: figures, last check
 *   POST /backup/admin/store/check     — start a structure check of that store
 *   POST /backup/admin/store/gc?dryRun=&confirm= — collector of that store: dry run, or the confirmed pass
 *   GET  /backup/admin/store/import    — import of old ZIP backups into that store: newest run and newest dry run
 *   POST /backup/admin/store/import?dryRun= — start it (deletes each ZIP after its check), or count only
 *   DELETE /backup/admin/store/import  — stop it after the current archive
 *   GET/PUT /backup/admin/settings/storage — storage available for backups, and whether the monthly ZIP copy fits
 *   POST /backup/admin/settings/storage/detect — ask the storage again how much room it has
 *   GET  /backup/admin/list?limit=     — list S3 backup objects
 *   GET  /backup/admin/jobs?limit=     — list BackupJob records from the DB
 *   POST /backup/admin/import/:userId?mode=&folderId= — restore an uploaded file (ZIP/MBOX, also .enc; raw bytes) as a job
 *   POST /backup/admin/restore         — 9.3: restore a STORED archive (jobId | key) as a job
 *   GET  /backup/admin/restore-points?mailboxId= — the backups that contain a mailbox
 *   GET  /backup/admin/archives/browse/{folders,messages}?job=|key= — list the messages in a backup (never their text)
 *   POST /backup/admin/restore-items   — restore messages, a folder or everything of a backup as a job
 *   POST /backup/admin/archives/download-items — the same selection as .eml / ZIP
 *   POST /backup/admin/schedules/recommended — 9.3: creates the missing recommended schedules (API only)
 */
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Router, type Router as RouterType, type Request, type Response, type NextFunction } from 'express';
import { requireArea, requireAction } from '../../middleware/auth.js'; // also loads the `apiUser` request augmentation
import { claimShared, prisma, releaseShared } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { audit, auditContext, auditNow } from '../../lib/audit.js';
import { canAccess, hasAdminAction } from '../../lib/rbac.js';

const BACKUP_URL = process.env['BACKUP_SERVICE_URL'] ?? 'http://localhost:3004';
const log = createLogger('api:backups');

/**
 * Routes that hand out or write MAILBOX CONTENT (8.0.x): per-mailbox backup,
 * job / archive downloads (a full backup contains every mailbox), MBOX import,
 * and listing, restoring or downloading the messages in a backup. They are ORGANIZATION_MANAGEMENT / COMPLIANCE_MANAGEMENT only —
 * SERVER_MANAGEMENT keeps the operational part (full backup trigger, schedules,
 * job list, deleting jobs/archives). Paths are relative to /api/v1/admin/backups.
 */
export function isMailboxDataRoute(req: Pick<Request, 'method' | 'path'>): boolean {
  // 9.1: the router below matches case-sensitively; the lower-cased path is a
  // second guard so no casing variant is ever classified as "not mailbox data".
  const paths = [req.path, req.path.toLowerCase()];
  // 9.3: POST /restore writes mailbox content from a stored archive
  if (req.method === 'POST') return paths.some((p) => /^\/(mailbox|import)\/[^/]+\/?$/.test(p) || /^\/restore(-items)?\/?$/.test(p) || /^\/archives\/download-items\/?$/.test(p));
  if (req.method === 'GET' || req.method === 'HEAD') {
    return paths.some((p) => /^\/download\/[^/]+\/?$/.test(p) || /^\/archive\/download\/?$/.test(p)
      || /^\/restore-points\/?$/.test(p) || /^\/archives\/browse\/(folders|messages)\/?$/.test(p));
  }
  return false;
}

/**
 * COMPLIANCE_MANAGEMENT has no 'servers' area: it reaches the mailbox-data routes, the lists
 * needed to pick a backup and pinning (case work).
 */
const complianceBackupAccess = (role: string, req: Request): boolean =>
  hasAdminAction(role, 'backupMailboxData') // 8.x action map (lib/rbac.ts)
  && (isMailboxDataRoute(req)
    || ((req.method === 'GET' || req.method === 'HEAD')
      && (/^\/(jobs|list|users|runs|overview)\/?$/.test(req.path) || /^\/users\/[^/]+\/folders\/?$/.test(req.path)))
    || ((req.method === 'PUT' || req.method === 'DELETE') && /^\/jobs\/[^/]+\/pin\/?$/.test(req.path)));

/** Dry runs are POST, but readers of the area may use them (the handlers of /store/gc and /store/import check who may delete). */
const previewAccess = (role: string, req: Request): boolean =>
  req.method === 'POST' && /^\/(schedules\/[^/]+\/retention-preview|store\/(gc|import))\/?$/.test(req.path) && canAccess(role, 'servers', 'GET');

const mailboxDataGuard = requireAction('backupMailboxData'); // ORGANIZATION_MANAGEMENT + COMPLIANCE_MANAGEMENT (lib/rbac.ts)

// 9.1: case-sensitive — Express matches routes case-insensitively by default, so
// GET /DOWNLOAD/:jobId would reach the download handler while the (case-sensitive)
// RBAC regexes above treated it as an ordinary route.
export const adminBackupsRouter: RouterType = Router({ caseSensitive: true });
adminBackupsRouter.use(requireArea('servers', (role, req) => complianceBackupAccess(role, req) || previewAccess(role, req)));
adminBackupsRouter.use((req: Request, res: Response, next: NextFunction) => {
  if (isMailboxDataRoute(req)) mailboxDataGuard(req, res, next);
  else next();
});

/** Generic upstream failure — never echo the internal error (URLs, ports, stack). */
function upstreamUnavailable(res: Response): void {
  if (!res.headersSent) res.status(502).json({ error: 'backup-service unavailable' });
  else res.end();
}

/**
 * Streams a backup-service download to the client. 10.9.6: pipeline() waits for
 * the client to take the data (back-pressure) and stops reading upstream when
 * the client aborts — a multi-GB archive no longer piles up in memory.
 */
async function sendDownload(upstream: Awaited<ReturnType<typeof fetch>>, res: Response): Promise<void> {
  if (!upstream.ok) {
    // JSON stays JSON (the client reads `code`); any other type is never echoed as HTML
    res.status(upstream.status).type(upstream.headers.get('content-type')?.startsWith('application/json') ? 'json' : 'text').send(await upstream.text());
    return;
  }
  for (const h of ['Content-Type', 'Content-Disposition', 'Content-Length', 'X-Backup-Skipped']) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  if (!upstream.body) { res.status(502).end(); return; }
  await pipeline(Readable.fromWeb(upstream.body), res);
}

async function forward(
  req: Request,
  res: Response,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  upstreamPath: string,
  bodyText?: string,
  contentType?: string,
  /** gets the answer of the backup-service as it is passed on (for an audit entry that tells the real result) */
  seen?: (text: string) => void,
): Promise<number> {
  try {
    const url = `${BACKUP_URL}${upstreamPath}`;
    const headers: Record<string, string> = {
      'Content-Type': contentType ?? 'application/json',
      // Pass Authorization through — backup-service checks it itself
      ...(req.get('Authorization') ? { Authorization: req.get('Authorization')! } : {}),
    };
    const init: RequestInit = { method, headers };
    if (bodyText !== undefined) init.body = bodyText;

    const upstream = await fetch(url, init);
    const text = await upstream.text();
    seen?.(text);
    res.status(upstream.status);
    const ct = upstream.headers.get('content-type');
    if (ct) res.setHeader('Content-Type', ct);
    res.send(text);
    return upstream.status;
  } catch {
    upstreamUnavailable(res);
    return 503;
  }
}

// GET /api/v1/admin/backups/jobs — list of all backup jobs from the DB
adminBackupsRouter.get('/jobs', async (req, res) => {
  const limit = String(req.query['limit'] ?? '100');
  await forward(req, res, 'GET', `/backup/admin/jobs?limit=${encodeURIComponent(limit)}`);
});

/** `?a=…&b=…` of the given query parameters that are present, for the backup-service (which validates them). */
function pickQuery(req: Request, names: readonly string[]): string {
  const q = new URLSearchParams();
  for (const n of names) { const v = req.query[n]; if (typeof v === 'string' && v) q.set(n, v); }
  return q.size ? `?${q.toString()}` : '';
}

// Backup runs with result, keep reasons, expiry date, pin and lock
adminBackupsRouter.get('/runs', async (req, res) => {
  await forward(req, res, 'GET', `/backup/admin/runs${pickQuery(req, ['scheduleId', 'day', 'cursor'])}`);
});

// Figures of the backup dashboard
adminBackupsRouter.get('/overview', async (req, res) => {
  await forward(req, res, 'GET', `/backup/admin/overview${pickQuery(req, ['month'])}`);
});

// Pin / unpin a run; audited once the backup-service accepted it
adminBackupsRouter.put('/jobs/:id/pin', async (req: Request, res: Response) => { await forwardPin(req, res, 'PUT'); });
adminBackupsRouter.delete('/jobs/:id/pin', async (req: Request, res: Response) => { await forwardPin(req, res, 'DELETE'); });

async function forwardPin(req: Request, res: Response, method: 'PUT' | 'DELETE'): Promise<void> {
  const { id } = req.params as { id: string };
  const note = (req.body as { note?: unknown } | undefined)?.note;
  const status = await forward(req, res, method, `/backup/admin/jobs/${encodeURIComponent(id)}/pin`, method === 'PUT' ? JSON.stringify({ note }) : undefined);
  if (status < 200 || status >= 300) return;
  audit({
    actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email,
    action: method === 'PUT' ? 'backup.pin' : 'backup.unpin', targetType: 'backup_job', targetId: id,
    ...(method === 'PUT' && typeof note === 'string' && note.trim() ? { changes: { note: note.trim() } } : {}),
    ...auditContext(req),
  });
}

// Retention of manual backups; the backup-service lets only ORGANIZATION_MANAGEMENT change it
adminBackupsRouter.get('/settings/retention', async (req: Request, res: Response) => {
  await forward(req, res, 'GET', '/backup/admin/settings/retention');
});

adminBackupsRouter.put('/settings/retention', async (req: Request, res: Response) => {
  const changes = { manualRetentionDays: (req.body as { manualRetentionDays?: unknown } | undefined)?.manualRetentionDays };
  const status = await forward(req, res, 'PUT', '/backup/admin/settings/retention', JSON.stringify(changes));
  if (status >= 200 && status < 300) {
    audit({ actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email, action: 'backup.retention.update', targetType: 'backup_settings', changes, ...auditContext(req) });
  }
});

// Storage available for backups; the backup-service lets only ORGANIZATION_MANAGEMENT change it
adminBackupsRouter.get('/settings/storage', async (req: Request, res: Response) => {
  await forward(req, res, 'GET', '/backup/admin/settings/storage');
});

adminBackupsRouter.put('/settings/storage', async (req: Request, res: Response) => {
  const changes = { storageBudgetBytes: (req.body as { storageBudgetBytes?: unknown } | undefined)?.storageBudgetBytes };
  const status = await forward(req, res, 'PUT', '/backup/admin/settings/storage', JSON.stringify(changes));
  if (status >= 200 && status < 300) {
    audit({ actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email, action: 'backup.budget.update', targetType: 'backup_settings', changes, ...auditContext(req) });
  }
});

// External storage for the monthly ZIP copy; the backup-service lets only ORGANIZATION_MANAGEMENT change it.
// Only the known fields go on, and the audit row never holds the secret.
const TARGET_FIELDS = ['kind', 'mode', 'endpoint', 'region', 'bucket', 'accessKey', 'containerUrl', 'host', 'port', 'user', 'directory', 'hostKey', 'sizeGb'] as const;
/**
 * An address as the audit log may keep it: without its query, fragment and `user:password@`. A whole SAS URL may
 * be pasted into the address field, and the audit log is exported and never deleted.
 */
export const auditAddress = (v: string): string => v.replace(/[?#][^]*$/, '').replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, '$1');

adminBackupsRouter.get('/settings/copy-target', async (req: Request, res: Response) => {
  await forward(req, res, 'GET', '/backup/admin/settings/copy-target');
});

adminBackupsRouter.put('/settings/copy-target', async (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  // the booked size may come as a JSON number: it goes on as text, and the backup-service judges it
  if (typeof body['sizeGb'] === 'number') body['sizeGb'] = String(body['sizeGb']);
  const changes = Object.fromEntries(TARGET_FIELDS.filter((f) => typeof body[f] === 'string').map((f) => [f, body[f]]));
  const secret = typeof body['secret'] === 'string' ? { secret: body['secret'] } : {};
  const status = await forward(req, res, 'PUT', '/backup/admin/settings/copy-target', JSON.stringify({ ...changes, ...secret }));
  if (status >= 200 && status < 300) {
    const shown = Object.fromEntries(Object.entries(changes).map(([f, v]) => [f, f === 'endpoint' || f === 'containerUrl' ? auditAddress(v as string) : v]));
    // a signature that came inside the address is a new secret too
    const inAddress = /[?]./.test(String(changes['containerUrl'] ?? ''));
    audit({ actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email, action: 'backup.copy-target.update', targetType: 'backup_settings', changes: { ...shown, secretChanged: 'secret' in secret || inAddress }, ...auditContext(req) });
  }
});

// Checks the external storage that is set up (write, read back, delete). Audited with what the check found, also
// when the request itself was refused.
adminBackupsRouter.post('/settings/copy-target/check', async (req: Request, res: Response) => {
  let body = '';
  const status = await forward(req, res, 'POST', '/backup/admin/settings/copy-target/check', undefined, undefined, (text) => { body = text; });
  let check: { ok?: boolean; code?: string } | undefined;
  try { check = (JSON.parse(body) as { check?: { ok?: boolean; code?: string } }).check; } catch { /* no JSON: the status tells */ }
  const ok = status >= 200 && status < 300 && check?.ok === true;
  audit({
    actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email, action: 'backup.copy-target.check', targetType: 'backup_settings',
    success: ok, ...(ok ? {} : { errorMsg: status >= 200 && status < 300 ? check?.code ?? 'check failed' : `HTTP ${status}` }), ...auditContext(req),
  });
});

// All backups on the external storage, or back (the backup-service lets only ORGANIZATION_MANAGEMENT do it): start or
// go on, stop before the switch, and clear the storage they left. Each is audited with its result and the reason
// the backup-service gave when it refused.
function auditMove(req: Request, action: string, status: number, body: string, changes?: Record<string, unknown>): void {
  const ok = status >= 200 && status < 300;
  let code: unknown;
  try { code = (JSON.parse(body) as { code?: unknown }).code; } catch { /* no JSON: the status tells */ }
  audit({
    actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email, action, targetType: 'backup_settings', ...(changes ? { changes } : {}),
    success: ok, ...(ok ? {} : { errorMsg: typeof code === 'string' ? `HTTP ${status}: ${code}` : `HTTP ${status}` }), ...auditContext(req),
  });
}

adminBackupsRouter.post('/settings/store-move', async (req: Request, res: Response) => {
  const b = (req.body && typeof req.body === 'object' ? req.body : {}) as { to?: unknown };
  const changes = { to: b.to };
  let body = '';
  const status = await forward(req, res, 'POST', '/backup/admin/settings/store-move', JSON.stringify(changes), undefined, (text) => { body = text; });
  auditMove(req, 'backup.store-move.start', status, body, changes);
});

adminBackupsRouter.delete('/settings/store-move', async (req: Request, res: Response) => {
  let body = '';
  const status = await forward(req, res, 'DELETE', '/backup/admin/settings/store-move', undefined, undefined, (text) => { body = text; });
  auditMove(req, 'backup.store-move.cancel', status, body);
});

adminBackupsRouter.post('/settings/store-move/cleanup', async (req: Request, res: Response) => {
  let body = '';
  const status = await forward(req, res, 'POST', '/backup/admin/settings/store-move/cleanup', JSON.stringify({ confirm: (req.body as { confirm?: unknown } | undefined)?.confirm === true }), undefined, (text) => { body = text; });
  auditMove(req, 'backup.store-move.cleanup', status, body);
});

// the way out when the external storage is gone: only the confirmation goes on, nothing else of the request
adminBackupsRouter.post('/settings/store-move/leave', async (req: Request, res: Response) => {
  let body = '';
  const status = await forward(req, res, 'POST', '/backup/admin/settings/store-move/leave', JSON.stringify({ confirm: (req.body as { confirm?: unknown } | undefined)?.confirm === true }), undefined, (text) => { body = text; });
  auditMove(req, 'backup.store-move.leave', status, body);
});

adminBackupsRouter.delete('/settings/copy-target', async (req: Request, res: Response) => {
  const status = await forward(req, res, 'DELETE', '/backup/admin/settings/copy-target');
  if (status >= 200 && status < 300) {
    audit({ actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email, action: 'backup.copy-target.remove', targetType: 'backup_settings', ...auditContext(req) });
  }
});

// Asks the storage again; no body and no query go on: what is asked is in the configuration of the backup-service
// the noted change of the backup storage is taken back: older backups expire and are checked as usual again
adminBackupsRouter.delete('/settings/storage/moved', async (req: Request, res: Response) => {
  const status = await forward(req, res, 'DELETE', '/backup/admin/settings/storage/moved');
  if (status >= 200 && status < 300) {
    audit({ actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email, action: 'backup.store.moved.reset', targetType: 'backup_settings', ...auditContext(req) });
  }
});

adminBackupsRouter.post('/settings/storage/detect', async (req: Request, res: Response) => {
  const status = await forward(req, res, 'POST', '/backup/admin/settings/storage/detect');
  if (status >= 200 && status < 300) {
    audit({ actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email, action: 'backup.storage.detect', targetType: 'backup_settings', ...auditContext(req) });
  }
});

// Dry run of the keep rules of a schedule
adminBackupsRouter.post('/schedules/:id/retention-preview', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const next = typeof req.query['nextRunAt'] === 'string' ? `?nextRunAt=${encodeURIComponent(req.query['nextRunAt'])}` : '';
  await forward(req, res, 'POST', `/backup/admin/schedules/${encodeURIComponent(id)}/retention-preview${next}`, JSON.stringify(req.body ?? {}));
});

// GET /api/v1/admin/backups/list — S3 backup objects
adminBackupsRouter.get('/list', async (req, res) => {
  const limit = String(req.query['limit'] ?? '100');
  await forward(req, res, 'GET', `/backup/admin/list?limit=${encodeURIComponent(limit)}`);
});

// POST /api/v1/admin/backups/full — trigger a full backup job
adminBackupsRouter.post('/full', async (req: Request, res: Response) => {
  audit({
    actorId: req.apiUser!.userId,
    actorEmail: req.apiUser!.email,
    action: 'backup.full.trigger',
    targetType: 'backup',
    changes: { format: (req.body as { format?: unknown } | undefined)?.format === 'snapshot' ? 'snapshot' : 'zip' },
    ...auditContext(req),
  });
  await forward(req, res, 'POST', '/backup/admin/full', JSON.stringify(req.body ?? {}));
});

// Deduplicated store of the incremental backups: figures and last check
adminBackupsRouter.get('/store', async (req: Request, res: Response) => {
  await forward(req, res, 'GET', '/backup/admin/store');
});

// Structure check of the store
adminBackupsRouter.post('/store/check', async (req: Request, res: Response) => {
  audit({ actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email, action: 'backup.store.check', targetType: 'backup', ...auditContext(req) });
  await forward(req, res, 'POST', '/backup/admin/store/check');
});

// Collector of the store: a dry run (readers of the area), or with ?confirm=<id of the newest dry run or
// braked pass> the pass that deletes. The backup-service checks the role too and writes the audit row of the pass
adminBackupsRouter.post('/store/gc', async (req: Request, res: Response) => {
  if (req.query['confirm'] !== undefined && req.query['dryRun'] === undefined && req.apiUser!.role !== 'ORGANIZATION_MANAGEMENT') {
    res.status(403).json({ error: 'Nur ein Konto mit Vollzugriff darf den Sicherungsspeicher aufräumen' });
    return;
  }
  await forward(req, res, 'POST', `/backup/admin/store/gc${pickQuery(req, ['dryRun', 'confirm'])}`);
});

// Import of old ZIP backups into the store. A dry run is a read; starting and stopping is for
// ORGANIZATION_MANAGEMENT. The backup-service checks the role too and writes the audit rows
adminBackupsRouter.get('/store/import', async (req: Request, res: Response) => {
  await forward(req, res, 'GET', '/backup/admin/store/import');
});

const mayImport = (req: Request, res: Response): boolean => {
  if (req.apiUser!.role === 'ORGANIZATION_MANAGEMENT') return true;
  res.status(403).json({ error: 'Nur ein Konto mit Vollzugriff darf alte Sicherungen in den neuen Speicher übernehmen' });
  return false;
};

adminBackupsRouter.post('/store/import', async (req: Request, res: Response) => {
  // present in any form = dry run: a real one deletes files
  const dryRun = req.query['dryRun'] !== undefined;
  if (!dryRun && !mayImport(req, res)) return;
  await forward(req, res, 'POST', `/backup/admin/store/import${dryRun ? '?dryRun=1' : ''}`);
});

adminBackupsRouter.delete('/store/import', async (req: Request, res: Response) => {
  if (mayImport(req, res)) await forward(req, res, 'DELETE', '/backup/admin/store/import');
});

// v3.18.26 — per-mailbox backup
// 10.13: admin mailbox export evidence — format and optional case reference in the audit row
adminBackupsRouter.post('/mailbox/:userId', async (req: Request, res: Response) => {
  const { userId } = req.params as { userId: string };
  const b = (req.body ?? {}) as { format?: unknown; caseReference?: unknown };
  audit({
    actorId: req.apiUser!.userId,
    actorEmail: req.apiUser!.email,
    action: 'backup.mailbox.trigger',
    targetType: 'user',
    targetId: userId,
    changes: {
      format: typeof b.format === 'string' ? b.format : 'zip',
      ...(typeof b.caseReference === 'string' && b.caseReference.trim() ? { caseReference: b.caseReference.trim().slice(0, 100) } : {}),
    },
    ...auditContext(req),
  });
  const body = JSON.stringify(req.body ?? {});
  await forward(req, res, 'POST', `/backup/admin/mailbox/${encodeURIComponent(userId)}`, body);
});

// v3.18.26 — user list for the mailbox picker
adminBackupsRouter.get('/users', async (req: Request, res: Response) => {
  await forward(req, res, 'GET', '/backup/admin/users');
});

// v8.1 — folders of a user's mailbox: target picker of the MBOX import (?folderId=)
adminBackupsRouter.get('/users/:userId/folders', async (req: Request, res: Response) => {
  const { userId } = req.params as { userId: string };
  const folders = await prisma.folder.findMany({
    where: { mailbox: { userId } },
    select: { id: true, name: true, displayName: true },
    orderBy: { name: 'asc' },
  });
  res.json(folders);
});

// 9.1.x — encryption key state (source + key id, never the key) for the BCP
adminBackupsRouter.get('/encryption', async (req: Request, res: Response) => {
  await forward(req, res, 'GET', '/backup/admin/encryption');
});

// v3.18.26 — backup schedules CRUD
adminBackupsRouter.get('/schedules', async (req: Request, res: Response) => {
  await forward(req, res, 'GET', '/backup/admin/schedules');
});

adminBackupsRouter.post('/schedules', async (req: Request, res: Response) => {
  const status = await forward(req, res, 'POST', '/backup/admin/schedules', JSON.stringify(req.body ?? {}));
  const success = status >= 200 && status < 300;
  audit({
    actorId: req.apiUser!.userId,
    actorEmail: req.apiUser!.email,
    action: 'backup.schedule.create',
    targetType: 'backup_schedule',
    changes: req.body as Record<string, unknown>,
    success,
    ...(success ? {} : { errorMsg: `HTTP ${status}` }),
    ...auditContext(req),
  });
});

adminBackupsRouter.put('/schedules/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  audit({
    actorId: req.apiUser!.userId,
    actorEmail: req.apiUser!.email,
    action: 'backup.schedule.update',
    targetType: 'backup_schedule',
    targetId: id,
    changes: req.body as Record<string, unknown>,
    ...auditContext(req),
  });
  await forward(req, res, 'PUT', `/backup/admin/schedules/${encodeURIComponent(id)}`, JSON.stringify(req.body ?? {}));
});

adminBackupsRouter.delete('/schedules/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  audit({
    actorId: req.apiUser!.userId,
    actorEmail: req.apiUser!.email,
    action: 'backup.schedule.delete',
    targetType: 'backup_schedule',
    targetId: id,
    ...auditContext(req),
  });
  await forward(req, res, 'DELETE', `/backup/admin/schedules/${encodeURIComponent(id)}`);
});

// v3.18.28: download (stream proxy to the backup-service)
adminBackupsRouter.get('/download/:jobId', async (req: Request, res: Response) => {
  const { jobId } = req.params as { jobId: string };
  // 10.13: explicit row with the job's owner, case reference and archive hash (export evidence)
  const job = await prisma.backupJob.findUnique({
    where: { id: jobId }, select: { userId: true, scope: true, format: true, caseReference: true, sha256: true },
  }).catch(() => null);
  audit({
    actorId: req.apiUser!.userId,
    actorEmail: req.apiUser!.email,
    action: 'backup.job.download',
    targetType: 'backup_job',
    targetId: jobId,
    ...(job ? {
      changes: {
        scope: job.scope, ...(job.userId ? { userId: job.userId } : {}),
        ...(job.caseReference ? { caseReference: job.caseReference } : {}),
        // an incremental backup is sent as a ZIP built on the fly: its recorded hash is the one of the index
        ...(job.sha256 ? { [job.format === 'snapshot' ? 'indexSha256' : 'sha256']: job.sha256 } : {}),
      },
    } : {}),
    ...auditContext(req),
  });
  try {
    const upstream = await fetch(`${BACKUP_URL}/backup/admin/download/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      headers: { ...(req.get('Authorization') ? { Authorization: req.get('Authorization')! } : {}) },
    });
    await sendDownload(upstream, res);
  } catch {
    upstreamUnavailable(res);
  }
});

// v3.18.29: backup archive download (by S3 key) — stream proxy
adminBackupsRouter.get('/archive/download', async (req: Request, res: Response) => {
  const key = typeof req.query['key'] === 'string' ? req.query['key'] : '';
  if (!key) { res.status(400).json({ error: 'key query param required' }); return; }
  // 9.3: system backups (database dump: password hashes, DKIM/TLS keys) — ORGANIZATION_MANAGEMENT
  // only (the backup-service enforces it as well, also for /download/:jobId of system jobs)
  if (key.startsWith('system/') && req.apiUser!.role !== 'ORGANIZATION_MANAGEMENT') {
    res.status(403).json({ error: 'System-Sicherungen darf nur ein Konto mit Vollzugriff herunterladen' });
    return;
  }
  // The generic audit middleware records the GET (AUDIT_SENSITIVE_GET), but not the key.
  audit({
    actorId: req.apiUser!.userId,
    actorEmail: req.apiUser!.email,
    action: 'backup.archive.download',
    targetType: 'backup_archive',
    targetId: key,
    ...auditContext(req),
  });
  try {
    const upstream = await fetch(`${BACKUP_URL}/backup/admin/archive/download?key=${encodeURIComponent(key)}`, {
      method: 'GET',
      headers: { ...(req.get('Authorization') ? { Authorization: req.get('Authorization')! } : {}) },
    });
    await sendDownload(upstream, res);
  } catch {
    upstreamUnavailable(res);
  }
});

// v3.18.29: delete backup archive object
adminBackupsRouter.delete('/archive', async (req: Request, res: Response) => {
  const key = typeof req.query['key'] === 'string' ? req.query['key'] : '';
  if (!key) { res.status(400).json({ error: 'key query param required' }); return; }
  audit({
    actorId: req.apiUser!.userId,
    actorEmail: req.apiUser!.email,
    action: 'backup.archive.delete',
    targetType: 'backup_archive',
    targetId: key,
    ...auditContext(req),
  });
  await forward(req, res, 'DELETE', `/backup/admin/archive?key=${encodeURIComponent(key)}`);
});

/** Why a discard was refused, for the audit log (the answer itself has gone to the client). */
const discardRefusal = (status: number): string => (
  status === 409 ? 'HTTP 409: refused, the backup is pinned, in use, or not known to lie only on a former storage'
    : status === 403 ? 'HTTP 403: only the organization management discards entries'
      : status === 404 ? 'HTTP 404: no such job' : `HTTP ${status}`);

// v3.18.28: delete backup job
adminBackupsRouter.delete('/jobs/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  if (req.query['discard'] === '1') {
    // discard: the entries of a backup on a former storage go, its files are not deleted. Recorded with its real
    // result: a refused discard (403, 409) must not read like one that happened.
    const status = await forward(req, res, 'DELETE', `/backup/admin/jobs/${encodeURIComponent(id)}?discard=1`);
    const done = status >= 200 && status < 300;
    audit({
      actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email, action: 'backup.job.discard', targetType: 'backup_job', targetId: id,
      success: done, ...(done ? {} : { errorMsg: discardRefusal(status) }), ...auditContext(req),
    });
    return;
  }
  audit({
    actorId: req.apiUser!.userId,
    actorEmail: req.apiUser!.email,
    action: 'backup.job.delete',
    targetType: 'backup_job',
    targetId: id,
    ...auditContext(req),
  });
  await forward(req, res, 'DELETE', `/backup/admin/jobs/${encodeURIComponent(id)}`);
});

// 9.3, API only since 11.0: creates the missing nightly system + full backup schedules
adminBackupsRouter.post('/schedules/recommended', async (req: Request, res: Response) => {
  audit({
    actorId: req.apiUser!.userId,
    actorEmail: req.apiUser!.email,
    action: 'backup.schedule.recommended',
    targetType: 'backup_schedule',
    ...auditContext(req),
  });
  await forward(req, res, 'POST', '/backup/admin/schedules/recommended', '{}');
});

/** 9.3: body of POST /restore that is forwarded (only the known fields). */
export function restoreBody(body: unknown): Record<string, unknown> {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of ['jobId', 'key', 'targetUserId', 'mode', 'folderId', 'confirmTarget', 'force']) if (b[k] !== undefined) out[k] = b[k];
  return out;
}

// 9.3: restore a stored archive (BCP → Backup-Archiv / Jobs) into a mailbox — runs as a job
adminBackupsRouter.post('/restore', async (req: Request, res: Response) => {
  const body = restoreBody(req.body);
  try {
    const upstream = await fetch(`${BACKUP_URL}/backup/admin/restore`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(req.get('Authorization') ? { Authorization: req.get('Authorization')! } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await upstream.text();
    let out: { jobId?: string; targetUserId?: string | null; targetEmail?: string } = {};
    try { out = JSON.parse(text) as typeof out; } catch { /* not JSON */ }
    const jobId = typeof out.jobId === 'string' ? out.jobId : undefined;
    // the target the backup-service resolved (the archive's owner when none was chosen)
    const targetId = typeof out.targetUserId === 'string' ? out.targetUserId : typeof body['targetUserId'] === 'string' ? body['targetUserId'] : undefined;
    audit({
      actorId: req.apiUser!.userId,
      actorEmail: req.apiUser!.email,
      action: 'backup.restore',
      targetType: 'user',
      ...(targetId ? { targetId } : {}),
      changes: {
        source: 'archive', ...body, status: upstream.status, ...(jobId ? { restoreJobId: jobId } : {}),
        ...(typeof out.targetEmail === 'string' ? { targetEmail: out.targetEmail } : {}),
      },
      success: upstream.ok,
      ...auditContext(req),
    });
    res.status(upstream.status);
    const ct = upstream.headers.get('content-type');
    if (ct) res.setHeader('Content-Type', ct);
    res.send(text);
  } catch {
    upstreamUnavailable(res);
  }
});

/** The backup a request names, for its audit row. */
const sourceOf = (src: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(['job', 'key'].flatMap((k) => (typeof src[k] === 'string' ? [[k, (src[k] as string).slice(0, 1024)]] : [])));

// kind = contacts, notes or tasks instead of messages
const ITEM_FIELDS = ['job', 'key', 'kind', 'paths', 'folder', 'all'] as const;
const kindOf = (src: Record<string, unknown>): { kind?: string } => (src['kind'] === undefined ? {} : { kind: String(src['kind']).slice(0, 32) });
const knownFields = (body: unknown, names: readonly string[]): Record<string, unknown> => {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  return Object.fromEntries(names.flatMap((k) => (b[k] === undefined ? [] : [[k, b[k]]])));
};
const selectionKind = (body: Record<string, unknown>): string => ['paths', 'folder', 'all'].find((k) => body[k] !== undefined) ?? 'none';

const authHeader = (req: Request): Record<string, string> => (req.get('Authorization') ? { Authorization: req.get('Authorization')! } : {});

// The backups that contain a mailbox
adminBackupsRouter.get('/restore-points', async (req: Request, res: Response) => {
  await forward(req, res, 'GET', `/backup/admin/restore-points${pickQuery(req, ['mailboxId'])}`);
});

// Folders / messages of a stored backup; 202 while its index is being built
adminBackupsRouter.get('/archives/browse/folders', async (req: Request, res: Response) => { await browse(req, res, 'folders', ['job', 'key']); });
adminBackupsRouter.get('/archives/browse/messages', async (req: Request, res: Response) => {
  await browse(req, res, 'messages', ['job', 'key', 'kind', 'folder', 'q', 'from', 'to', 'cursor']);
});

async function browse(req: Request, res: Response, what: 'folders' | 'messages', params: readonly string[]): Promise<void> {
  try {
    const upstream = await fetch(`${BACKUP_URL}/backup/admin/archives/browse/${what}${pickQuery(req, params)}`, { headers: authHeader(req) });
    const text = await upstream.text();
    if (upstream.status === 200) await auditBrowse(req, text); // before the answer: what is listed is on record
    res.status(upstream.status);
    const ct = upstream.headers.get('content-type');
    if (ct) res.setHeader('Content-Type', ct);
    res.send(text);
  } catch {
    upstreamUnavailable(res);
  }
}

/** One row per admin, archive, kind and hour: paging and searching belong to the same look into a backup. */
async function auditBrowse(req: Request, text: string): Promise<void> {
  const out = JSON.parse(text) as { archive: { key: string; jobId: string | null; owner?: string | null }; owner?: { email: string | null } };
  const kind = kindOf(req.query);
  const claim = `backup:browse-audit:${req.apiUser!.userId}:${out.archive.key}${kind.kind ? `:${kind.kind}` : ''}`;
  if (!await claimShared(claim, 3600)) return;
  await auditNow({
    actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email,
    action: 'backup.archive.browse', targetType: 'backup_archive', targetId: out.archive.key,
    changes: { jobId: out.archive.jobId, mailbox: out.owner?.email ?? out.archive.owner ?? null, ...kind },
    ...auditContext(req),
  }).catch(async (err: unknown) => {
    log.error({ err }, 'Audit row of a backup listing not written');
    await releaseShared(claim); // the next page tries again
  });
}

// Restore messages, a folder or everything of a stored backup — runs as a job
adminBackupsRouter.post('/restore-items', async (req: Request, res: Response) => {
  const body = knownFields(req.body, [...ITEM_FIELDS, 'target', 'mailboxId', 'confirmTarget', 'force']);
  try {
    const upstream = await fetch(`${BACKUP_URL}/backup/admin/restore-items`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeader(req) }, body: JSON.stringify(body),
    });
    const text = await upstream.text();
    let out: Record<string, unknown> = {};
    try { out = JSON.parse(text) as typeof out; } catch { /* not JSON */ }
    const mailboxId = out['targetMailboxId'] ?? body['mailboxId'];
    audit({
      actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email,
      action: 'backup.restore.items', targetType: 'mailbox', ...(typeof mailboxId === 'string' ? { targetId: mailboxId } : {}),
      ...(typeof out['targetEmail'] === 'string' ? { targetName: out['targetEmail'] } : {}),
      changes: {
        ...sourceOf(body), ...kindOf(body), selection: selectionKind(body), target: String(body['target']).slice(0, 32), ...(body['force'] === true ? { force: true } : {}), status: upstream.status,
        ...(upstream.ok ? { count: out['count'], bytes: out['bytes'], targetFolder: out['targetFolder'], restoreJobId: out['jobId'] } : { code: out['code'] }),
      },
      success: upstream.ok,
      ...auditContext(req),
    });
    res.status(upstream.status);
    const ct = upstream.headers.get('content-type');
    if (ct) res.setHeader('Content-Type', ct);
    res.send(text);
  } catch {
    upstreamUnavailable(res);
  }
});

// The same selection as a file: one message as .eml, several as a ZIP of .eml files
adminBackupsRouter.post('/archives/download-items', async (req: Request, res: Response) => {
  const body = knownFields(req.body, ITEM_FIELDS);
  try {
    const upstream = await fetch(`${BACKUP_URL}/backup/admin/archives/download-items`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeader(req) }, body: JSON.stringify(body),
    });
    const header = (name: string): string | null => { const v = upstream.headers.get(name); return v ? decodeURIComponent(v) : null; };
    const key = header('X-Backup-Archive');
    audit({
      actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email,
      action: 'backup.download.items', targetType: 'backup_archive', ...(key ? { targetId: key } : {}),
      changes: {
        ...sourceOf(body), ...kindOf(body), selection: selectionKind(body), status: upstream.status,
        ...(upstream.ok ? { mailbox: header('X-Backup-Owner'), count: Number(header('X-Backup-Items')) } : {}),
      },
      success: upstream.ok,
      ...auditContext(req),
    });
    await sendDownload(upstream, res);
  } catch {
    upstreamUnavailable(res);
  }
});

adminBackupsRouter.post('/schedules/:id/run-now', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  audit({
    actorId: req.apiUser!.userId,
    actorEmail: req.apiUser!.email,
    action: 'backup.schedule.run_now',
    targetType: 'backup_schedule',
    targetId: id,
    ...auditContext(req),
  });
  await forward(req, res, 'POST', `/backup/admin/schedules/${encodeURIComponent(id)}/run-now`);
});

/** Max. import body (bytes) — env BACKUP_IMPORT_MAX_BYTES, default 500 MiB (the backup-service limit). */
export function importMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env['BACKUP_IMPORT_MAX_BYTES']);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 500 * 1024 * 1024;
}

class ImportTooLargeError extends Error {}

// POST /api/v1/admin/backups/import/:userId?folderId=… — MBOX import / restore
// v8.1: the body is forwarded as RAW BYTES (streamed, never decoded as UTF-8 —
// that corrupted encrypted `.mbox.enc` backups and non-UTF-8 mailboxes) with the
// target folder as `?folderId=` (the backup-service requires it). Size cap:
// BACKUP_IMPORT_MAX_BYTES (413 when exceeded).
// 9.3: ?mode=subfolder|original|folder (folderId only for "folder"; a folderId alone =
// "folder" as before). The backup-service answers 202 { jobId } — the restore runs as a job.
adminBackupsRouter.post('/import/:userId', async (req: Request, res: Response) => {
  const { userId } = req.params as { userId: string };
  const folderId = typeof req.query['folderId'] === 'string' ? req.query['folderId'] : '';
  const mode = typeof req.query['mode'] === 'string' ? req.query['mode'] : (folderId ? 'folder' : '');
  if (!['subfolder', 'original', 'folder'].includes(mode)) {
    res.status(400).json({ error: 'mode (subfolder | original | folder) or folderId query parameter required' });
    return;
  }
  if ((mode === 'folder' || folderId) && !/^[A-Za-z0-9_-]{1,64}$/.test(folderId)) {
    res.status(400).json({ error: 'folderId query parameter required' });
    return;
  }
  // 9.3 review (SemVer MINOR): the pre-9.3 call `?folderId=` without `mode` is
  // forwarded as such — the backup-service answers it synchronously with the old
  // response shape (200 { imported, errors, encrypted }) and it keeps its audit action.
  const legacy = typeof req.query['mode'] !== 'string' || req.query['mode'] === '';
  const confirmTarget = typeof req.query['confirmTarget'] === 'string' ? req.query['confirmTarget'] : '';
  const confirmations = `${confirmTarget ? `&confirmTarget=${encodeURIComponent(confirmTarget)}` : ''}${req.query['force'] === 'true' ? '&force=true' : ''}`;
  const upstreamQuery = (legacy
    ? `folderId=${encodeURIComponent(folderId)}`
    : `mode=${encodeURIComponent(mode)}${mode === 'folder' ? `&folderId=${encodeURIComponent(folderId)}` : ''}`) + confirmations;
  const max = importMaxBytes();
  const declared = Number(req.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    res.status(413).json({ error: `Import too large (max ${max} bytes)` });
    return;
  }

  let received = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      received += chunk.length;
      if (received > max) { cb(new ImportTooLargeError('too large')); return; }
      cb(null, chunk);
    },
  });
  const source = req.pipe(counter);
  req.on('error', (err) => counter.destroy(err));

  try {
    const upstream = await fetch(
      `${BACKUP_URL}/backup/admin/import/${encodeURIComponent(userId)}?${upstreamQuery}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          ...(req.get('Authorization') ? { Authorization: req.get('Authorization')! } : {}),
        },
        body: Readable.toWeb(source) as unknown as RequestInit['body'],
        duplex: 'half',
      } as RequestInit & { duplex: 'half' },
    );
    const text = await upstream.text();
    let jobId: string | undefined;
    try { jobId = (JSON.parse(text) as { jobId?: string }).jobId; } catch { /* not JSON */ }
    audit({
      actorId: req.apiUser!.userId,
      actorEmail: req.apiUser!.email,
      // 9.3: backup.restore for the new upload restore; the pre-9.3 call keeps backup.mbox.import
      action: legacy ? 'backup.mbox.import' : 'backup.restore',
      targetType: 'user',
      targetId: userId,
      changes: legacy
        ? { sizeBytes: received, folderId, status: upstream.status, ...(jobId ? { restoreJobId: jobId } : {}) }
        : { source: 'upload', sizeBytes: received, mode, ...(mode === 'folder' ? { folderId } : {}), status: upstream.status, ...(jobId ? { restoreJobId: jobId } : {}) },
      success: upstream.ok,
      ...auditContext(req),
    });
    res.status(upstream.status);
    const ct = upstream.headers.get('content-type');
    if (ct) res.setHeader('Content-Type', ct);
    res.send(text);
  } catch (err) {
    if (received > max || err instanceof ImportTooLargeError || (err as { cause?: unknown })?.cause instanceof ImportTooLargeError) {
      if (!res.headersSent) res.status(413).json({ error: `Import too large (max ${max} bytes)` });
      req.resume(); // drain the rest of the upload
      return;
    }
    upstreamUnavailable(res);
  }
});
