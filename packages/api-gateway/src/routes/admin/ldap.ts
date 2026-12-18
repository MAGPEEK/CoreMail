/**
 * Admin API: LDAP / Active Directory
 *
 * GET    /api/v1/admin/ldap                    — all configured domains
 * GET    /api/v1/admin/ldap/:domainId           — LDAP configuration for a domain (no bindPassword)
 * PUT    /api/v1/admin/ldap/:domainId           — create / update (empty bindPassword on update = unchanged)
 * DELETE /api/v1/admin/ldap/:domainId           — delete
 * POST   /api/v1/admin/ldap/:domainId/test      — connect + service bind + search ({ email? } looks up one login)
 * POST   /api/v1/admin/ldap/:domainId/sync      — run the directory sync now (Redis lock, 409 while running);
 *                                                 10.12.1: { force: true } overrides the deactivation limit for this
 *                                                 run (audited `ldap.sync.force`); a blocked run answers 200 with result.blocked
 *
 * v6.1: the sync really syncs (@coremail/auth-ldap syncLdapUsers) and the test
 * really binds; bindPassword is never returned (only `hasBindPassword`).
 * 10.13: bindPassword is stored encrypted at rest (input starting with `enc:v1:` → 400).
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma, isEncryptedPrivateKey } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { encryptBindPassword, runLdapSyncLocked, testLdapConnection, LdapSyncBusyError } from '@coremail/auth-ldap';
import { requireArea } from '../../middleware/auth.js';
import { publicLdapConfig } from '../../lib/secrets.js';
import { invalidInputMessage } from '../../lib/zod-message.js';
import { audit, auditContext } from '../../lib/audit.js';

const log = createLogger('admin:ldap');
export const adminLdapRouter: RouterType = Router();
adminLdapRouter.use(requireArea('identity'));

// Response shape: every path goes through publicLdapConfig (lib/secrets.ts),
// so bindPassword can never leak (write-only, `hasBindPassword` instead).

// ── GET / ─────────────────────────────────────────────────────────────────────
adminLdapRouter.get('/', async (_req: Request, res: Response) => {
  const configs = await prisma.ldapConfig.findMany({
    include: { domain: { select: { id: true, name: true } } },
    orderBy: { domain: { name: 'asc' } },
  });
  res.json(configs.map(c => ({
    domainId:    c.domainId,
    domainName:  c.domain.name,
    host:        c.host,
    port:        c.port,
    ssl:         c.ssl,
    startTls:    c.startTls,
    tlsVerify:   c.tlsVerify,
    baseDN:      c.baseDN,
    bindDN:      c.bindDN,
    enabled:     c.enabled,
    syncEnabled: c.syncEnabled,
    syncIntervalMinutes: c.syncIntervalMinutes,
    lastSyncAt:  c.lastSyncAt,
    lastSyncResult: c.lastSyncResult,
  })));
});

// ── GET /:domainId ────────────────────────────────────────────────────────────
adminLdapRouter.get('/:domainId', async (req: Request, res: Response) => {
  const { domainId } = req.params as { domainId: string };
  const cfg = await prisma.ldapConfig.findUnique({
    where: { domainId },
    include: { domain: { select: { id: true, name: true } } },
  });
  if (!cfg) { res.status(404).json({ error: 'Konfiguration nicht gefunden' }); return; }
  res.json({ ...publicLdapConfig(cfg), domainName: cfg.domain.name });
});

// ── PUT /:domainId ────────────────────────────────────────────────────────────
const LdapConfigSchema = z.object({
  host:        z.string().min(1),
  port:        z.number().int().min(1).max(65535).default(636),
  ssl:         z.boolean().default(true),
  startTls:    z.boolean().default(false),
  tlsVerify:   z.boolean().default(true),
  tlsCaCert:   z.string().max(65536).nullable().optional(),
  baseDN:      z.string().min(1),
  bindDN:      z.string().min(1),
  bindPassword: z.string().optional(),
  userDN:      z.string().min(1),
  userFilter:  z.string().min(3).default('(sAMAccountName={{username}})'),
  groupFilter: z.string().nullable().optional(),
  attributeMap: z.record(z.string(), z.string()).default({}),
  enabled:     z.boolean().default(true),
  syncEnabled: z.boolean().default(true),
  syncIntervalMinutes: z.number().int().min(15).max(10080).default(1440),
  allowLocalTakeover: z.boolean().default(false),
});

adminLdapRouter.put('/:domainId', async (req: Request, res: Response) => {
  const { domainId } = req.params as { domainId: string };

  const domain = await prisma.domain.findUnique({ where: { id: domainId } });
  if (!domain) { res.status(404).json({ error: 'Domain nicht gefunden' }); return; }

  const p = LdapConfigSchema.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: invalidInputMessage(p.error), issues: p.error.issues }); return; }
  if (!p.data.userFilter.includes('{{')) {
    res.status(400).json({ error: 'Der Benutzerfilter muss {{username}} oder {{email}} enthalten' });
    return;
  }

  const existing = await prisma.ldapConfig.findUnique({ where: { domainId }, select: { id: true } });
  const { bindPassword, tlsCaCert, groupFilter, ...rest } = p.data;
  if (bindPassword && isEncryptedPrivateKey(bindPassword)) {
    // would be stored unencrypted as if it were ciphertext (encryptBindPassword keeps enc:v1: values)
    res.status(400).json({ error: 'Ungültiges Bind-Passwort' });
    return;
  }
  // 10.13: stored encrypted at rest (@coremail/auth-ldap bind-password.ts)
  const pw = bindPassword && bindPassword.length > 0 ? encryptBindPassword(bindPassword) : undefined;
  if (!existing && !pw) { res.status(400).json({ error: 'Bind-Passwort erforderlich' }); return; }

  const data = {
    ...rest,
    ...(pw ? { bindPassword: pw } : {}),
    ...(tlsCaCert !== undefined ? { tlsCaCert: tlsCaCert?.trim() ? tlsCaCert : null } : {}),
    ...(groupFilter !== undefined ? { groupFilter: groupFilter?.trim() ? groupFilter.trim() : null } : {}),
  };
  const cfg = existing
    ? await prisma.ldapConfig.update({ where: { domainId }, data })
    : await prisma.ldapConfig.create({ data: { ...data, domainId, bindPassword: pw! } });
  log.info({ domainId, host: p.data.host }, 'LDAP config saved');
  res.json(publicLdapConfig(cfg));
});

// ── DELETE /:domainId ─────────────────────────────────────────────────────────
adminLdapRouter.delete('/:domainId', async (req: Request, res: Response) => {
  const { domainId } = req.params as { domainId: string };
  try {
    await prisma.ldapConfig.delete({ where: { domainId } });
    log.info({ domainId }, 'LDAP config deleted');
    res.status(204).end();
  } catch { res.status(404).json({ error: 'Nicht gefunden' }); }
});

// ── POST /:domainId/test ──────────────────────────────────────────────────────
adminLdapRouter.post('/:domainId/test', async (req: Request, res: Response) => {
  const { domainId } = req.params as { domainId: string };
  const cfg = await prisma.ldapConfig.findUnique({ where: { domainId } });
  if (!cfg) { res.status(404).json({ error: 'Konfiguration nicht gefunden' }); return; }
  const email = (req.body as { email?: unknown } | undefined)?.email;
  const lookup = typeof email === 'string' && email.includes('@') && email.length <= 320 ? email : undefined;
  const result = await testLdapConnection(cfg, lookup);
  log.info({ domainId, success: result.success }, 'LDAP connection test');
  res.json(result);
});

// ── POST /:domainId/sync ──────────────────────────────────────────────────────
adminLdapRouter.post('/:domainId/sync', async (req: Request, res: Response) => {
  const { domainId } = req.params as { domainId: string };
  const cfg = await prisma.ldapConfig.findUnique({ where: { domainId }, select: { id: true, enabled: true } });
  if (!cfg) { res.status(404).json({ error: 'Konfiguration nicht gefunden' }); return; }
  if (!cfg.enabled) { res.status(409).json({ error: 'LDAP ist für diese Domain deaktiviert' }); return; }
  // 10.12.1: an admin override of the deactivation limit for this one run (scheduled runs never force)
  const force = (req.body as { force?: unknown } | undefined)?.force === true;
  const auditForced = (changes: Record<string, unknown>, success: boolean, errorMsg?: string): void => {
    if (!force) return;
    audit({
      actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email,
      action: 'ldap.sync.force', targetType: 'ldap', targetId: domainId,
      changes, success, ...(errorMsg !== undefined ? { errorMsg } : {}),
      ...auditContext(req),
    });
  };
  try {
    const result = await runLdapSyncLocked(domainId, undefined, { force });
    log.info({ domainId, created: result.created, deactivated: result.deactivated, blocked: !!result.blocked, force }, 'LDAP sync run by admin');
    auditForced({ deactivated: result.deactivated, reactivated: result.reactivated, keptAdmins: result.keptAdmins ?? [] }, true);
    res.json({ ok: true, syncedAt: result.finishedAt, result });
  } catch (err) {
    if (err instanceof LdapSyncBusyError) { res.status(409).json({ error: 'Eine Synchronisation läuft bereits' }); return; }
    log.error({ err, domainId }, 'LDAP sync failed');
    auditForced({}, false, (err as Error).message);
    res.status(502).json({ error: `Synchronisation fehlgeschlagen: ${(err as Error).message}` });
  }
});
