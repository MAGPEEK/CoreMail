/**
 * Admin API: LDAP / Active Directory
 *
 * GET    /api/v1/admin/ldap                    — all configured domains
 * GET    /api/v1/admin/ldap/:domainId           — LDAP configuration for a domain (no bindPassword)
 * PUT    /api/v1/admin/ldap/:domainId           — create / update (empty bindPassword on update = unchanged)
 * DELETE /api/v1/admin/ldap/:domainId           — delete
 * POST   /api/v1/admin/ldap/:domainId/test      — connect + service bind + search ({ email? } looks up one login);
 *                                                 12.6: { config } tests unsaved values (validated like PUT)
 * POST   /api/v1/admin/ldap/:domainId/sync      — run the directory sync now (Redis lock, 409 while running);
 *                                                 10.12.1: { force: true } overrides the deactivation limit for this
 *                                                 run (audited `ldap.sync.force`); a blocked run answers 200 with result.blocked
 *
 * v6.1: the sync really syncs (@coremail/auth-ldap syncLdapUsers) and the test
 * really binds; bindPassword is never returned (only `hasBindPassword`).
 * 10.13: bindPassword is stored encrypted at rest (input starting with `enc:v1:` → 400).
 * 12.6: the stored bindPassword is only used for the server and transport security it was saved
 * with; a save or draft test that changes them needs it again (400 BIND_PASSWORD_REQUIRED).
 * A connection the client would refuse as unencrypted is not saved (400 LDAP_TLS_REQUIRED);
 * stored ones are marked `transportRefused` in the answers.
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma, isEncryptedPrivateKey } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import {
  encryptBindPassword, runLdapSyncLocked, sameBindTarget, testLdapConnection, toLdapSettings, transportSecurityError, LdapSyncBusyError,
  type LdapConfigRow,
} from '@coremail/auth-ldap';
import { requireArea } from '../../middleware/auth.js';
import { publicLdapConfig } from '../../lib/secrets.js';
import { invalidInputMessage } from '../../lib/zod-message.js';
import { audit, auditContext } from '../../lib/audit.js';

const log = createLogger('admin:ldap');
export const adminLdapRouter: RouterType = Router();
adminLdapRouter.use(requireArea('identity'));

// Response shape: every path goes through publicLdapConfig (lib/secrets.ts),
// so bindPassword can never leak (write-only, `hasBindPassword` instead).

const transportRefused = (row: LdapConfigRow): boolean => transportSecurityError(toLdapSettings(row)) !== null;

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
    transportRefused: transportRefused(c),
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
  res.json({ ...publicLdapConfig(cfg), domainName: cfg.domain.name, transportRefused: transportRefused(cfg) });
});

// ── PUT /:domainId ────────────────────────────────────────────────────────────
const LdapConfigSchema = z.object({
  host:        z.string().trim().min(1),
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

/** Checks a submitted configuration, for saving and for testing it before; null = the refusal was sent. */
async function checkedConfig(domainId: string, body: unknown, res: Response) {
  const refuse = (status: number, answer: Record<string, unknown>): null => { res.status(status).json(answer); return null; };

  const domain = await prisma.domain.findUnique({ where: { id: domainId } });
  if (!domain) return refuse(404, { error: 'Domain nicht gefunden' });

  const p = LdapConfigSchema.safeParse(body);
  if (!p.success) return refuse(400, { error: invalidInputMessage(p.error), issues: p.error.issues });
  if (!p.data.userFilter.includes('{{')) {
    return refuse(400, { error: 'Der Benutzerfilter muss {{username}} oder {{email}} enthalten' });
  }

  const existing = await prisma.ldapConfig.findUnique({ where: { domainId } });
  const { bindPassword, tlsCaCert, groupFilter, ...rest } = p.data;
  if (bindPassword && isEncryptedPrivateKey(bindPassword)) {
    // would be stored unencrypted as if it were ciphertext (encryptBindPassword keeps enc:v1: values)
    return refuse(400, { error: 'Ungültiges Bind-Passwort' });
  }
  // 10.13: stored encrypted at rest (@coremail/auth-ldap bind-password.ts)
  const pw = bindPassword && bindPassword.length > 0 ? encryptBindPassword(bindPassword) : undefined;

  const data = {
    ...rest,
    ...(pw ? { bindPassword: pw } : {}),
    ...(tlsCaCert !== undefined ? { tlsCaCert: tlsCaCert?.trim() ? tlsCaCert : null } : {}),
    ...(groupFilter !== undefined ? { groupFilter: groupFilter?.trim() ? groupFilter : null } : {}),
  };
  const password = pw ?? existing?.bindPassword;
  const row = { ...existing, ...data, domainId, bindPassword: password ?? '' };
  const settings = toLdapSettings(row);
  const sameTarget = !!existing && sameBindTarget(toLdapSettings(existing), settings);
  // a stored unencrypted connection may still be switched off: without the sign-in nothing is sent
  if (transportSecurityError(settings) && !(sameTarget && !row.enabled)) {
    return refuse(400, { error: 'Unverschlüsselte Verbindungen werden abgelehnt. Wählen Sie LDAPS oder StartTLS.', code: 'LDAP_TLS_REQUIRED' });
  }
  if (!password) return refuse(400, { error: 'Bind-Passwort erforderlich', code: 'BIND_PASSWORD_REQUIRED' });
  if (!pw && existing && !sameTarget) {
    return refuse(400, {
      error: 'Server oder Verschlüsselung geändert: Geben Sie das Bind-Passwort neu ein.', code: 'BIND_PASSWORD_REQUIRED',
    });
  }
  return { data, row, existing };
}

adminLdapRouter.put('/:domainId', async (req: Request, res: Response) => {
  const { domainId } = req.params as { domainId: string };
  const checked = await checkedConfig(domainId, req.body, res);
  if (!checked) return;
  const { data, row, existing } = checked;
  let cfg: LdapConfigRow | null;
  // the password rule was checked against `existing`: write only while its server and password are still stored
  try {
    cfg = existing
      ? await prisma.ldapConfig.update({
        where: {
          domainId, host: existing.host, port: existing.port, ssl: existing.ssl, startTls: existing.startTls,
          tlsVerify: existing.tlsVerify, tlsCaCert: existing.tlsCaCert, bindPassword: existing.bindPassword,
        },
        data,
      })
      : await prisma.ldapConfig.create({ data: { ...data, domainId, bindPassword: row.bindPassword } });
  } catch (err) {
    if (!['P2025', 'P2002'].includes((err as { code?: string }).code ?? '')) throw err;
    res.status(409).json({ error: 'Die Verbindung wurde inzwischen geändert. Bitte neu laden.', code: 'LDAP_CHANGED' });
    return;
  }
  log.info({ domainId, host: data.host }, 'LDAP config saved');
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
  const { email, config } = (req.body ?? {}) as { email?: unknown; config?: unknown };
  let cfg: LdapConfigRow | null;
  if (config !== undefined) {
    cfg = (await checkedConfig(domainId, config, res))?.row ?? null;
    if (!cfg) return;
  } else {
    cfg = await prisma.ldapConfig.findUnique({ where: { domainId } });
    if (!cfg) { res.status(404).json({ error: 'Konfiguration nicht gefunden' }); return; }
  }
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
