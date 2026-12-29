/**
 * Admin API: mail certificates (S/MIME), mounted at /api/v1/admin/smime
 * (docs/plans/smime-security.md 9.3, decisions in docs/rbac.md).
 *
 * Organisation (area servers, organisation-wide admins; the CA itself ORGANIZATION_MANAGEMENT):
 *   GET    /                              CA, settings, health, counts, running
 *   PUT    /settings                      { autoIssue?, signDefault? }
 *   POST   /ca  · /ca/renew               { name } · -                       MFA-verified session
 *   DELETE /ca                            { confirmName }                    MFA
 * Mailboxes (area recipients, out of scope = 404; admin accounts ORGANIZATION_MANAGEMENT):
 *   POST   /issue-all                     { domainId? }
 *   GET    /mailboxes/:id                 and the same under /shared-mailboxes/:id
 *   POST   /mailboxes/:id/issue
 *   POST   /mailboxes/:id/import          multipart file, password           MFA
 *   POST   /keys/:keyId/revoke            { reason }
 *   POST   /keys/:keyId/export            { password } → .p12                ORGANIZATION_MANAGEMENT, MFA
 *   DELETE /keys/:keyId/key                                                  ORGANIZATION_MANAGEMENT, MFA
 */
import { Router, type Router as RouterType, type Request, type Response, type NextFunction, type RequestHandler } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { createLogger } from '@coremail/core';
import { getOwnCertificate, prisma, type OwnCertificate, type SmimeOwner } from '@coremail/storage';
import { requireArea, requireRole } from '../../middleware/auth.js';
import { allowDomain, redactorOf, requireInScope, scopeOf, targetInScope } from '../../middleware/admin-scope.js';
import { isScoped, OUT_OF_SCOPE_NOT_FOUND, OUT_OF_SCOPE_REFUSAL } from '../../lib/admin-scope.js';
import { refuseManageAccount } from '../../lib/rbac.js';
import { audit, auditContext } from '../../lib/audit.js';
import {
  auditExportRefused, certificateView, createCa, deleteCa, deleteKey, errorCode, exportKey, importCertificate, issueNow, loadBox, mailboxCertificates,
  noCa, renewCa, revokeKey, smimeFailure, smimeOverview, smimeSettings, updateSmimeSettings, type Actor, type SmimeBox,
} from '../../lib/smime-admin.js';
import { requestSmimeIssue, smimeRunning } from '../../lib/smime-jobs.js';

const log = createLogger('admin:smime');

export const adminSmimeRouter: RouterType = Router();
adminSmimeRouter.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

const guard = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
  res.locals['ownAudit'] = 'success'; // every change here is audited with its target (lib/smime-admin.ts)
  fn(req, res).catch((err: unknown) => {
    const failure = smimeFailure(err);
    if (failure) res.status(failure.status).json({ error: failure.message, code: failure.code });
    else next(err);
  });
};
const actorOf = (req: Request): Actor => ({ actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email, ...auditContext(req) });

const MFA_REFUSAL = { error: 'This needs a session signed in with a second factor', code: 'MFA_NOT_VERIFIED' };
/** Whatever `requireMfaForAdmins` says: keys leave or replace what others trust. */
const requireMfa = (req: Request, res: Response, next: NextFunction): void => {
  if (req.apiUser?.mfaVerified === true) next();
  else res.status(403).json(MFA_REFUSAL);
};

function parse<T extends z.ZodTypeAny>(schema: T, req: Request, res: Response): z.output<T> | null {
  const parsed = schema.safeParse(req.body ?? {});
  if (parsed.success) return parsed.data as z.output<T>;
  res.status(400).json({ error: 'Invalid request' }); // no details: they may quote a password
  return null;
}

// ── organisation ─────────────────────────────────────────────────────────────

const servers = requireArea('servers');
const orgAdmin = requireRole();
const overview = async (res: Response): Promise<void> => {
  const [view, running] = await Promise.all([smimeOverview(), smimeRunning().catch(() => false)]);
  res.json({ ...view, running });
};
/** After a change of the CA or of automatic issue; without Redis the regular run does it. */
async function issueSoon(): Promise<void> {
  if ((await smimeSettings()).autoIssue) await requestSmimeIssue(null).catch((err: unknown) => log.warn({ code: errorCode(err) }, 'S/MIME run not requested'));
}

adminSmimeRouter.get('/', servers, guard(async (_req, res) => overview(res)));

adminSmimeRouter.put('/settings', servers, guard(async (req, res) => {
  const body = parse(z.object({ autoIssue: z.boolean().optional(), signDefault: z.enum(['off', 'internal', 'all']).optional() }).strict(), req, res);
  if (!body) return;
  await updateSmimeSettings(body, actorOf(req));
  if (body.autoIssue && (await smimeSettings()).hasCa) await issueSoon();
  await overview(res);
}));

adminSmimeRouter.post('/ca', orgAdmin, requireMfa, guard(async (req, res) => {
  const body = parse(z.object({ name: z.string().trim().min(1).max(64) }).strict(), req, res);
  if (!body) return;
  await createCa(body.name, actorOf(req));
  await issueSoon();
  await overview(res);
}));

adminSmimeRouter.post('/ca/renew', orgAdmin, requireMfa, guard(async (req, res) => {
  await renewCa(actorOf(req));
  await issueSoon(); // addresses of a newly covered domain
  await overview(res);
}));

adminSmimeRouter.delete('/ca', orgAdmin, requireMfa, guard(async (req, res) => {
  const body = parse(z.object({ confirmName: z.string() }).strict(), req, res);
  if (!body) return;
  await deleteCa(body.confirmName, actorOf(req));
  res.status(204).end();
}));

// ── mailboxes ────────────────────────────────────────────────────────────────

const recipients = requireArea('recipients');

adminSmimeRouter.post('/issue-all', recipients, guard(async (req, res) => {
  const body = parse(z.object({ domainId: z.string().min(1).optional() }).strict(), req, res);
  if (!body) return;
  if (!body.domainId && isScoped(scopeOf(req))) { res.status(403).json(OUT_OF_SCOPE_REFUSAL); return; }
  if (body.domainId && !allowDomain(req, res, body.domainId)) return;
  const domain = body.domainId ? await prisma.domain.findUnique({ where: { id: body.domainId }, select: { id: true, name: true } }) : null;
  if (body.domainId && !domain) { res.status(404).json(OUT_OF_SCOPE_NOT_FOUND); return; }
  if (!(await smimeSettings()).hasCa) throw noCa();
  await requestSmimeIssue(domain?.id ?? null);
  audit({ ...actorOf(req), action: 'smime.issue-all', ...(domain ? { targetType: 'domain', targetId: domain.id, targetName: domain.name } : { targetType: 'settings', targetId: 'smime', targetName: 'S/MIME' }) });
  res.status(202).json({ started: true });
}));

const boxOf = (res: Response): SmimeBox => res.locals['smimeBox'] as SmimeBox;
const certOf = (res: Response): OwnCertificate => res.locals['smimeCert'] as OwnCertificate;

/** Admin accounts: ORGANIZATION_MANAGEMENT only, like their passkeys. */
const manageable = (req: Request, res: Response, next: NextFunction): void => {
  const { owner, role } = boxOf(res);
  if (owner.kind === 'shared') { next(); return; }
  refuseManageAccount(res, req.apiUser?.role, { id: owner.id, role }, 'Only Organization Management may change the certificate of an admin account', scopeOf(req))
    .then((refused) => { if (!refused) next(); }, next);
};

const MAX_P12 = 64 * 1024;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_P12, files: 1, fields: 1, parts: 2, fieldSize: 4096 } }).single('file');
const p12Upload = (req: Request, res: Response, next: NextFunction): void => {
  upload(req, res, (err?: unknown) => {
    if (!err) { next(); return; }
    const tooLarge = (err as { code?: string }).code === 'LIMIT_FILE_SIZE';
    res.setHeader('Connection', 'close');
    res.status(422).json({ error: tooLarge ? 'The file is too large' : 'The upload cannot be read', code: tooLarge ? 'P12_TOO_LARGE' : 'P12_UNREADABLE' });
  });
};

const send = async (req: Request, res: Response, body: object): Promise<void> => {
  res.json((await redactorOf(req)).deep(body)); // an alias may lie in a domain outside the scope
};

for (const [path, kind] of [['/mailboxes/:id', 'user'], ['/shared-mailboxes/:id', 'shared']] as const) {
  const load: RequestHandler = (req, res, next) => {
    loadBox({ kind, id: String(req.params['id']) }).then((box) => {
      if (!box) { res.status(404).json(OUT_OF_SCOPE_NOT_FOUND); return; }
      res.locals['smimeBox'] = box;
      next();
    }, next);
  };
  const target = [recipients, requireInScope(kind), load];

  adminSmimeRouter.get(path, target, guard(async (req, res) => send(req, res, await mailboxCertificates(boxOf(res)))));

  adminSmimeRouter.post(`${path}/issue`, target, manageable, guard(async (req, res) => {
    await send(req, res, certificateView(await issueNow(boxOf(res), actorOf(req))));
  }));

  adminSmimeRouter.post(`${path}/import`, target, manageable, requireMfa, p12Upload, guard(async (req, res) => {
    const password: unknown = (req.body as { password?: unknown } | undefined)?.password;
    await send(req, res, certificateView(await importCertificate(boxOf(res), req.file?.buffer ?? Buffer.alloc(0), typeof password === 'string' ? password : '', actorOf(req))));
  }));
}

// ── one certificate ──────────────────────────────────────────────────────────

/** The mailbox of the certificate decides; that of a deleted mailbox is as unknown as any other id. */
const loadKeyRow: RequestHandler = (req, res, next) => {
  (async () => {
    const cert = await getOwnCertificate(String(req.params['keyId']));
    const owner: SmimeOwner | null = cert?.owner ?? null;
    const box = owner && await targetInScope(req, owner.kind, owner.id) ? await loadBox(owner) : null;
    if (!cert || !box) { res.status(404).json(OUT_OF_SCOPE_NOT_FOUND); return; }
    Object.assign(res.locals, { smimeBox: box, smimeCert: cert });
    next();
  })().catch(next);
};

adminSmimeRouter.post('/keys/:keyId/revoke', recipients, loadKeyRow, manageable, guard(async (req, res) => {
  const body = parse(z.object({ reason: z.string().trim().min(1).max(200) }).strict(), req, res);
  if (body) await send(req, res, certificateView(await revokeKey(boxOf(res), certOf(res), body.reason, actorOf(req))));
}));

adminSmimeRouter.post('/keys/:keyId/export', orgAdmin, loadKeyRow, guard(async (req, res) => {
  const [box, cert, actor] = [boxOf(res), certOf(res), actorOf(req)];
  if (req.apiUser?.mfaVerified !== true) {
    res.locals['ownAudit'] = 'always';
    auditExportRefused(box, cert, MFA_REFUSAL.code, actor);
    res.status(403).json(MFA_REFUSAL);
    return;
  }
  const body = z.object({ password: z.string().max(1024) }).safeParse(req.body);
  let file: Buffer;
  try {
    file = await exportKey(box, cert, body.success ? body.data.password : '', actor);
  } catch (err) {
    res.locals['ownAudit'] = 'always';
    auditExportRefused(box, cert, smimeFailure(err)?.code ?? 'ERROR', actor);
    throw err;
  }
  res.attachment(`${box.email}.p12`).type('application/x-pkcs12').send(file);
}));

adminSmimeRouter.delete('/keys/:keyId/key', orgAdmin, loadKeyRow, requireMfa, guard(async (req, res) => {
  await send(req, res, certificateView(await deleteKey(boxOf(res), certOf(res), actorOf(req))));
}));
