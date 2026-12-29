/**
 * Management shell (EMS) REST bridge — Phase 8
 *
 * Implements management-shell style cmdlets as REST endpoints.
 *
 * All endpoints mirror EMS cmdlet semantics:
 *   GET    → Get-*       (list / get single)
 *   POST   → New-*       (create)
 *   PUT    → Set-*       (update)
 *   DELETE → Remove-*    (delete)
 *
 * Endpoints under /api/v1/admin/ems/
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma, releaseProfilePhotoQuietly, releaseUserBackgroundQuietly, userMessageObjectKeys, releaseMessageObjectsQuietly } from '@coremail/storage';
import { hashPassword } from '@coremail/core';
import { checkPasswordPolicy, publishUserAuthChange, revokeAllSessions } from '@coremail/storage/auth';
import { requireArea, requireRole } from '../../middleware/auth.js';
import { requireUnscoped, scopeOf } from '../../middleware/admin-scope.js';
import { refuseManageAccount, type AdminArea } from '../../lib/rbac.js';
import { generateStoredDkimKey } from '../../lib/dkim.js';
import { invalidRegexConditionMessage } from '../../lib/rule-validation.js';
import { addressCollision } from '../../lib/address-collision.js';
import { quotaLevelPatchError } from '../../lib/quota-levels.js';
import { smimeMailboxesChanged } from '../../lib/smime-jobs.js';
import { ownerMailboxGrantees, publishPermissionChange } from '../../lib/permission-events.js';
// 10.9.3: the cmdlet bridge enforces the same rules as the regular mailbox routes
import { SELF_DELETE } from './mailboxes.js';
import { LAST_ORG_ADMIN, unlessLastOrgAdmin } from '../../lib/role-assignment.js';

export const adminEmsRouter: RouterType = Router();
// v6 RBAC: the EMS bridge spans several areas — guard per cmdlet family.
// Anything not listed: ORGANIZATION_MANAGEMENT only (fail closed).
const EMS_AREAS: Array<[RegExp, AdminArea]> = [
  [/^\/(mailboxes|mailbox-statistics)(\/|$)/, 'recipients'],
  [/^\/accepted-domains(\/|$)/, 'domains'],
  [/^\/transport-rules(\/|$)/, 'hygiene'],
];
const emsAreaGuards = new Map(EMS_AREAS.map(([, area]) => [area, requireArea(area)] as const));
const emsOrgOnly = requireRole();
adminEmsRouter.use((req, res, next) => {
  const hit = EMS_AREAS.find(([re]) => re.test(req.path));
  (hit ? emsAreaGuards.get(hit[1])! : emsOrgOnly)(req, res, next);
});
// 9.5: the cmdlet bridge addresses objects by identity across the organisation —
// organisation-wide admins only (scoped admins use the regular admin routes).
adminEmsRouter.use(requireUnscoped);

// ──────────────────────────────────────────────────────────────────
// Get-Mailbox / New-Mailbox / Set-Mailbox / Remove-Mailbox
// ──────────────────────────────────────────────────────────────────

// GET /api/v1/admin/ems/mailboxes[?identity=email&filter=...]
adminEmsRouter.get('/mailboxes', async (req: Request, res: Response) => {
  const { identity, resultSize } = req.query as { identity?: string; resultSize?: string };
  // 10.9.3: non-numeric / non-positive → default 100 (NaN reached Prisma as take → 500)
  const requested = Number.parseInt(resultSize ?? '', 10);
  const take = Math.min(Number.isFinite(requested) && requested > 0 ? requested : 100, 1000);

  if (identity) {
    const user = await prisma.user.findFirst({
      where: { OR: [{ email: identity }, { id: identity }] },
      include: { mailbox: { select: { id: true, uidNext: true } }, domain: { select: { name: true } } },
    });
    if (!user) { res.status(404).json({ error: `The operation couldn't be performed because object '${identity}' couldn't be found.` }); return; }
    res.json([formatMailbox(user)]);
    return;
  }

  const users = await prisma.user.findMany({
    include: { mailbox: { select: { id: true, uidNext: true } }, domain: { select: { name: true } } },
    orderBy: { email: 'asc' },
    take,
  });
  res.json(users.map(formatMailbox));
});

function formatMailbox(u: { id: string; email: string; displayName: string; role: string; active: boolean; quotaBytes: bigint; usedBytes: bigint; domain: { name: string } | null; mailbox: { id: string; uidNext: number } | null }) {
  return {
    Identity: u.id,
    Alias: u.email.split('@')[0],
    DisplayName: u.displayName,
    PrimarySmtpAddress: u.email,
    UserPrincipalName: u.email,
    Database: `CoreMailDB-${u.domain?.name ?? 'default'}`,
    MailboxPlan: 'CoreMailPlan',
    RecipientType: 'UserMailbox',
    RecipientTypeDetails: 'UserMailbox',
    IsEnabled: u.active,
    ProhibitSendQuota: formatQuota(u.quotaBytes),
    UsageQuota: formatQuota(u.usedBytes),
    Guid: u.id,
    ExchangeGuid: u.mailbox?.id ?? u.id,
    ServerName: 'CoreMail',
    OrganizationalUnit: u.domain?.name ?? '',
    WhenCreated: new Date().toISOString(),
  };
}

function formatQuota(bytes: bigint): string {
  const gb = Number(bytes) / 1073741824;
  return `${gb.toFixed(2)} GB (${bytes.toString()} bytes)`;
}

// POST /api/v1/admin/ems/mailboxes  → New-Mailbox
adminEmsRouter.post('/mailboxes', async (req: Request, res: Response) => {
  const schema = z.object({
    Name: z.string().min(1),
    DisplayName: z.string().optional(),
    Password: z.string().min(1).max(128), // length policy: checkPasswordPolicy()
    PrimarySmtpAddress: z.string().email(),
    Database: z.string().optional(),
    OrganizationalUnit: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const { Name, DisplayName, Password, PrimarySmtpAddress } = parsed.data;
  const email = PrimarySmtpAddress.toLowerCase();
  const domainName = email.split('@')[1] ?? '';

  const policyError = await checkPasswordPolicy(Password);
  if (policyError) { res.status(400).json({ error: policyError }); return; }

  // users, shared mailboxes and aliases share one address namespace
  const collision = await addressCollision(email);
  if (collision) { res.status(409).json({ error: collision }); return; }

  const domain = await prisma.domain.findFirst({ where: { name: domainName } });
  if (!domain) { res.status(400).json({ error: `Domain '${domainName}' is not an accepted domain.` }); return; }

  const passwordHash = await hashPassword(Password);
  const user = await prisma.user.create({
    data: {
      email,
      displayName: DisplayName ?? Name,
      passwordHash,
      domainId: domain.id,
      mailbox: {
        create: {
          folders: {
            create: [
              { name: 'INBOX', displayName: 'Inbox' },
              { name: 'Drafts', displayName: 'Drafts' },
              { name: 'Sent', displayName: 'Sent Items' },
              { name: 'Trash', displayName: 'Deleted Items' },
              { name: 'Junk', displayName: 'Junk Email' },
              { name: 'Archive', displayName: 'Archive' },
            ],
          },
        },
      },
      calendars: { create: [{ name: 'Calendar', color: '#0078D4' }] },
    },
    include: { mailbox: { select: { id: true, uidNext: true } }, domain: { select: { name: true } } },
  });
  smimeMailboxesChanged(); // its certificate
  res.status(201).json(formatMailbox(user));
});

// PUT /api/v1/admin/ems/mailboxes/:identity  → Set-Mailbox
adminEmsRouter.put('/mailboxes/:identity', async (req: Request, res: Response) => {
  const { identity } = req.params as { identity: string };
  const schema = z.object({
    DisplayName: z.string().optional(),
    ProhibitSendQuota: z.number().int().nonnegative().optional(),
    IsEnabled: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const user = await prisma.user.findFirst({ where: { OR: [{ email: identity }, { id: identity }] } });
  if (!user) { res.status(404).json({ error: `Mailbox '${identity}' not found.` }); return; }
  if (await refuseManageAccount(res, req.apiUser?.role, user, 'Only Organization Management may modify admin accounts', scopeOf(req))) return;

  const { DisplayName, ProhibitSendQuota, IsEnabled } = parsed.data;
  // ProhibitSendQuota maps to quotaBytes; checked against the stored levels like PUT /admin/mailboxes/:id
  const levelError = quotaLevelPatchError({ quotaBytes: ProhibitSendQuota }, user);
  if (levelError) { res.status(400).json({ error: levelError }); return; }
  const updated = await unlessLastOrgAdmin(user, { active: IsEnabled }, (db) => db.user.update({
    where: { id: user.id },
    data: {
      ...(DisplayName !== undefined ? { displayName: DisplayName } : {}),
      ...(ProhibitSendQuota !== undefined ? { quotaBytes: BigInt(ProhibitSendQuota) } : {}),
      // 10.12.1: an admin's decision on `active` is never undone by the LDAP sync
      ...(IsEnabled !== undefined ? { active: IsEnabled, ...(IsEnabled !== user.active ? { deactivatedBySync: false, deactivatedAt: IsEnabled ? null : new Date() } : {}) } : {}),
    },
  }));
  if (!updated) { res.status(409).json(LAST_ORG_ADMIN); return; }
  // v7.1.0: same semantics as PUT /admin/mailboxes/:id — disabling ends all
  // sessions; any change of the enabled state drops cached logins.
  if (IsEnabled === false && user.active) await revokeAllSessions(user.id, { reason: 'deactivated' });
  else if (IsEnabled !== undefined && IsEnabled !== user.active) await publishUserAuthChange(user.id, 'reactivated');
  // 10.12.1: delegates and folder grantees lose (or regain) the mailbox at once
  if (IsEnabled !== undefined && IsEnabled !== user.active) {
    smimeMailboxesChanged(); // its certificate is revoked, or a new one issued
    await publishPermissionChange(await ownerMailboxGrantees(user.id));
  }
  res.json({ Identity: user.id, Result: 'Success' });
});

// DELETE /api/v1/admin/ems/mailboxes/:identity  → Remove-Mailbox
adminEmsRouter.delete('/mailboxes/:identity', async (req: Request, res: Response) => {
  const { identity } = req.params as { identity: string };
  const user = await prisma.user.findFirst({ where: { OR: [{ email: identity }, { id: identity }] } });
  if (!user) { res.status(404).json({ error: `Mailbox '${identity}' not found.` }); return; }
  if (await refuseManageAccount(res, req.apiUser?.role, user, 'Only Organization Management may delete admin accounts', scopeOf(req))) return;
  if (req.apiUser?.userId === user.id) { res.status(409).json(SELF_DELETE); return; }
  const objectKeys = await userMessageObjectKeys(user.id);
  const grantees = await ownerMailboxGrantees(user.id); // before the cascade removes the grants
  if (!await unlessLastOrgAdmin(user, { deleted: true }, (db) => db.user.delete({ where: { id: user.id } }))) { res.status(409).json(LAST_ORG_ADMIN); return; }
  void releaseMessageObjectsQuietly(objectKeys);
  await revokeAllSessions(user.id, { reason: 'deleted' });
  await publishPermissionChange(grantees);
  // the photo / background objects go with the account, as in DELETE /admin/mailboxes/:id
  await releaseProfilePhotoQuietly(user.photoKey);
  await releaseUserBackgroundQuietly(user.backgroundKey);
  smimeMailboxesChanged(); // its certificate is revoked, its key wiped
  res.status(204).end();
});

// v5.6.1: Get-/New-/Set-/Remove-DistributionGroup endpoints removed
// (DistributionGroup feature completely gone).

// ──────────────────────────────────────────────────────────────────
// Get-AcceptedDomain / New-AcceptedDomain / Remove-AcceptedDomain
// ──────────────────────────────────────────────────────────────────

adminEmsRouter.get('/accepted-domains', async (_req: Request, res: Response) => {
  const domains = await prisma.domain.findMany({ orderBy: { name: 'asc' } });
  res.json(domains.map((d) => ({
    Identity: d.id,
    Name: d.name,
    DomainName: d.name,
    DomainType: 'Authoritative',
    IsEnabled: d.active,
    Default: false,
  })));
});

adminEmsRouter.post('/accepted-domains', async (req: Request, res: Response) => {
  const schema = z.object({
    Name: z.string().min(1),
    DomainName: z.string().min(1),
    DomainType: z.enum(['Authoritative', 'InternalRelay', 'ExternalRelay']).default('Authoritative'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }

  const existing = await prisma.domain.findUnique({ where: { name: parsed.data.DomainName } });
  if (existing) { res.status(409).json({ error: `Domain '${parsed.data.DomainName}' already exists.` }); return; }

  const domain = await prisma.domain.create({
    data: { name: parsed.data.DomainName, dkimPrivateKey: generateStoredDkimKey(), dkimSelector: 'coremail' },
  });
  res.status(201).json({ Identity: domain.id, Name: parsed.data.Name, DomainName: domain.name, DomainType: parsed.data.DomainType });
});

// ──────────────────────────────────────────────────────────────────
// Get-TransportRule / New-TransportRule / Set-TransportRule / Remove-TransportRule
// ──────────────────────────────────────────────────────────────────

adminEmsRouter.get('/transport-rules', async (_req: Request, res: Response) => {
  const rules = await prisma.transportRule.findMany({ orderBy: { priority: 'asc' } });
  res.json(rules.map((r) => ({
    Identity: r.id, Name: r.name, Description: r.description,
    Priority: r.priority, State: r.enabled ? 'Enabled' : 'Disabled',
    Conditions: r.conditions, Actions: r.actions,
  })));
});

adminEmsRouter.post('/transport-rules', async (req: Request, res: Response) => {
  const schema = z.object({
    Name: z.string().min(1),
    Description: z.string().default(''),
    Priority: z.number().int().default(0),
    Conditions: z.array(z.record(z.string(), z.unknown())).default([]),
    Actions: z.array(z.record(z.string(), z.unknown())).default([]),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  const patternError = invalidRegexConditionMessage(parsed.data.Conditions);
  if (patternError) { res.status(400).json({ error: patternError }); return; }

  const createdBy = req.apiUser?.userId ?? '';
  const rule = await prisma.transportRule.create({
    data: {
      name: parsed.data.Name,
      description: parsed.data.Description,
      priority: parsed.data.Priority,
      conditions: parsed.data.Conditions as unknown as object,
      actions: parsed.data.Actions as unknown as object,
      createdBy,
    },
  });
  res.status(201).json({ Identity: rule.id, Name: rule.name, Priority: rule.priority, State: 'Enabled' });
});

adminEmsRouter.put('/transport-rules/:identity', async (req: Request, res: Response) => {
  const { identity } = req.params as { identity: string };
  const schema = z.object({
    Name: z.string().optional(),
    Priority: z.number().int().optional(),
    State: z.enum(['Enabled', 'Disabled']).optional(),
    Conditions: z.array(z.record(z.string(), z.unknown())).optional(),
    Actions: z.array(z.record(z.string(), z.unknown())).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
  const patternError = invalidRegexConditionMessage(parsed.data.Conditions);
  if (patternError) { res.status(400).json({ error: patternError }); return; }

  const rule = await prisma.transportRule.findFirst({ where: { OR: [{ name: identity }, { id: identity }] } });
  if (!rule) { res.status(404).json({ error: `Rule '${identity}' not found.` }); return; }

  const { Name, Priority, State, Conditions, Actions } = parsed.data;
  await prisma.transportRule.update({
    where: { id: rule.id },
    data: {
      ...(Name !== undefined ? { name: Name } : {}),
      ...(Priority !== undefined ? { priority: Priority } : {}),
      ...(State !== undefined ? { enabled: State === 'Enabled' } : {}),
      ...(Conditions !== undefined ? { conditions: Conditions as unknown as object } : {}),
      ...(Actions !== undefined ? { actions: Actions as unknown as object } : {}),
    },
  });
  res.json({ Identity: rule.id, Result: 'Success' });
});

adminEmsRouter.delete('/transport-rules/:identity', async (req: Request, res: Response) => {
  const { identity } = req.params as { identity: string };
  const rule = await prisma.transportRule.findFirst({ where: { OR: [{ name: identity }, { id: identity }] } });
  if (!rule) { res.status(404).json({ error: `Rule '${identity}' not found.` }); return; }
  await prisma.transportRule.delete({ where: { id: rule.id } });
  res.status(204).end();
});

// ──────────────────────────────────────────────────────────────────
// Get-MailboxStatistics
// ──────────────────────────────────────────────────────────────────

adminEmsRouter.get('/mailbox-statistics', async (req: Request, res: Response) => {
  const { identity } = req.query as { identity?: string };
  if (!identity) { res.status(400).json({ error: 'Identity parameter required.' }); return; }

  const user = await prisma.user.findFirst({
    where: { OR: [{ email: identity }, { id: identity }] },
    include: { mailbox: { include: { _count: { select: { folders: true } } } } },
  });
  if (!user) { res.status(404).json({ error: `Mailbox '${identity}' not found.` }); return; }

  const messageCount = user.mailbox ? await prisma.message.count({
    where: { folder: { mailboxId: user.mailbox.id }, deletedAt: null },
  }) : 0;

  res.json({
    DisplayName: user.displayName,
    MailboxType: 'User',
    ItemCount: messageCount,
    TotalItemSize: formatQuota(user.usedBytes),
    DatabaseName: `CoreMailDB-${user.email.split('@')[1]}`,
    ServerName: 'CoreMail',
    LastLogonTime: new Date().toISOString(),
    LastLogoffTime: new Date().toISOString(),
  });
});
