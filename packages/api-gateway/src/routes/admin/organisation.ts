/**
 * Admin API: organisation (sharing policies + address lists)
 *
 * GET/POST/PUT/DELETE /api/v1/admin/organisation/sharing-policies
 * GET/POST/PUT/DELETE /api/v1/admin/organisation/address-lists
 * GET                 /api/v1/admin/organisation/gal            — global address list (live query)
 * GET                 /api/v1/admin/organisation/role-assignments — users + roles + scopes (RBAC page)
 * PUT                 /api/v1/admin/organisation/role-assignments/:id   — role + management scope
 * PUT                 /api/v1/admin/organisation/role-assignments/:id/scope — 9.5 management scope
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import { patchSchema } from '../../lib/zod-compat.js';
import { prisma } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { requireArea } from '../../middleware/auth.js';
import { getAuthFactorsMany, revokeAllSessions } from '@coremail/storage/auth';
import { scopeAssignmentError, USER_ROLES, type UserRoleName } from '../../lib/rbac.js';
import { LAST_ORG_ADMIN, auditRoleAndScope, lockAccount, removesLastOrgAdmin } from '../../lib/role-assignment.js';
import { scopeFromRows, scopeView } from '../../lib/admin-scope.js';

const log = createLogger('admin:organisation');
export const adminOrganisationRouter: RouterType = Router();
adminOrganisationRouter.use(requireArea('organisation'));

// ─── Role assignments (RBAC page) ─────────────────────────────────────────────
// GET /api/v1/admin/organisation/role-assignments — who holds which role, with the
// management scope (`scope`, lib/admin-scope.ts). Only the fields the page needs (no
// quota/usage/login data): every organisation reader may load it.
// `secondFactor` (admin accounts, ORGANIZATION_MANAGEMENT readers only: it says which
// admin is easier to attack): enrolled in the sense of the admin MFA rule. null = an
// account of an external identity provider without a factor here — the provider may ask for one.
adminOrganisationRouter.get('/role-assignments', async (req: Request, res: Response) => {
  const users = await prisma.user.findMany({
    select: {
      id: true, email: true, displayName: true, role: true, active: true, domainId: true, authSource: true,
      adminScopes: { select: { domain: { select: { id: true, name: true } } } },
    },
    orderBy: { email: 'asc' },
  });
  const factors = req.apiUser!.role === 'ORGANIZATION_MANAGEMENT'
    ? await getAuthFactorsMany(users.filter((u) => u.role !== 'USER').map((u) => u.id))
    : null;
  res.json(users.map(({ adminScopes, authSource, ...u }) => {
    const f = factors?.get(u.id);
    return {
      ...u,
      scope: scopeView(scopeFromRows(String(u.role), (adminScopes ?? []).map((s) => s.domain))),
      ...(f ? { secondFactor: f.enrolled || (authSource === 'OIDC' ? null : false) } : {}),
    };
  }));
});

// PUT /api/v1/admin/organisation/role-assignments/:id        { role, domainIds: string[] }
// PUT /api/v1/admin/organisation/role-assignments/:id/scope  { domainIds: string[] }
// Role and management scope in one transaction: a limited admin is never
// organisation-wide in between. [] = organisation-wide, so `domainIds` is required.
// ORGANIZATION_MANAGEMENT only (organisation write + scopeAssignmentError) — it is
// organisation-wide itself, so no admin can hand out more than it holds. Audited as
// `user.role.change` / `user.role.scope` (always logged); ends the account's web/API sessions.
const ScopeSchema = z.object({ domainIds: z.array(z.string().min(1).max(64)).max(500) }).strict();
const AssignmentSchema = ScopeSchema.extend({ role: z.enum(USER_ROLES) }).strict();

type Refusal = { status: number; body: { error: string; code?: string } };

async function assign(req: Request, res: Response, input: { role?: UserRoleName; domainIds: string[] }): Promise<void> {
  const id = req.params['id'] ?? '';
  const domainIds = [...new Set(input.domainIds)];
  const actor = req.apiUser!;
  const r = await prisma.$transaction(async (tx) => {
    const refuse = (status: number, error: string, code?: string): { refusal: Refusal } => ({ refusal: { status, body: { error, ...(code ? { code } : {}) } } });
    const before = await lockAccount(tx, id);
    if (!before) return refuse(404, 'User not found');
    const role = input.role ?? (before.role as UserRoleName);
    const refusal = scopeAssignmentError(actor.role, role, domainIds);
    if (refusal === 'FORBIDDEN_ROLE') return refuse(403, 'Only Organization Management may assign roles and management scopes', refusal);
    if (refusal === 'ROLE_NOT_SCOPABLE') return refuse(400, 'This role cannot be limited to domains', refusal);
    if (await removesLastOrgAdmin(before, { role }, tx)) return refuse(409, LAST_ORG_ADMIN.error, LAST_ORG_ADMIN.code);
    const domains = await tx.domain.findMany({ where: { id: { in: domainIds } }, select: { id: true, name: true } });
    if (domains.length !== domainIds.length) return refuse(400, 'Unknown domain', 'UNKNOWN_DOMAIN');

    const roleChanged = role !== before.role;
    const scopeChanged = before.domains.length !== domainIds.length || before.domains.some((d) => !domainIds.includes(d.id));
    if (roleChanged) await tx.user.update({ where: { id }, data: { role } });
    if (scopeChanged) {
      await tx.adminScope.deleteMany({ where: { userId: id } });
      await tx.adminScope.createMany({ data: domainIds.map((domainId) => ({ userId: id, domainId, grantedBy: actor.userId })) });
    }
    return { refusal: null, before, role, domains, roleChanged, scopeChanged };
  });
  if (r.refusal) { res.status(r.refusal.status).json(r.refusal.body); return; }
  const { before, role, domains, roleChanged, scopeChanged } = r;
  if (roleChanged || scopeChanged) {
    auditRoleAndScope(req, before, { role, domains });
    // role and scope travel with every admin check (cached per user): end the sessions and drop the caches
    await revokeAllSessions(id, { reason: roleChanged ? 'role-change' : 'scope-change' });
    log.info({ userId: id, role, domains: domains.map((d) => d.name) }, 'Admin role or management scope changed');
  }
  res.json({ id, role, scope: scopeView(scopeFromRows(role, domains)), changed: roleChanged || scopeChanged });
}

adminOrganisationRouter.put('/role-assignments/:id', async (req: Request, res: Response) => {
  const parsed = AssignmentSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid input', details: parsed.error.issues }); return; }
  await assign(req, res, parsed.data);
});

adminOrganisationRouter.put('/role-assignments/:id/scope', async (req: Request, res: Response) => {
  const parsed = ScopeSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid input', details: parsed.error.issues }); return; }
  await assign(req, res, parsed.data);
});

// ─── Sharing Policies ─────────────────────────────────────────────────────────

const SharingSchema = z.object({
  name:           z.string().min(1).max(200),
  description:    z.string().max(500).default(''),
  enabled:        z.boolean().default(true),
  allowedDomains: z.array(z.string()).default([]),
  allowCalendar:  z.boolean().default(true),
  allowContacts:  z.boolean().default(false),
  calendarDetail: z.enum(['FREEBUSY', 'LIMITED', 'FULL']).default('FREEBUSY'),
  isDefault:      z.boolean().default(false),
});

adminOrganisationRouter.get('/sharing-policies', async (_req: Request, res: Response) => {
  const policies = await prisma.sharingPolicy.findMany({ orderBy: { name: 'asc' } });
  res.json(policies);
});

adminOrganisationRouter.post('/sharing-policies', async (req: Request, res: Response) => {
  const p = SharingSchema.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: 'Invalid input', details: p.error.issues }); return; }
  if (p.data.isDefault) {
    await prisma.sharingPolicy.updateMany({ where: { isDefault: true }, data: { isDefault: false } });
  }
  const policy = await prisma.sharingPolicy.create({ data: p.data });
  log.info({ id: policy.id }, 'Sharing policy created');
  res.status(201).json(policy);
});

adminOrganisationRouter.put('/sharing-policies/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const p = patchSchema(SharingSchema).safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: 'Invalid input' }); return; }
  try {
    if (p.data.isDefault) {
      await prisma.sharingPolicy.updateMany({ where: { isDefault: true }, data: { isDefault: false } });
    }
    const d = p.data;
    const updateData: Record<string, unknown> = {};
    if (d.name           !== undefined) updateData['name']           = d.name;
    if (d.description    !== undefined) updateData['description']    = d.description;
    if (d.enabled        !== undefined) updateData['enabled']        = d.enabled;
    if (d.allowedDomains !== undefined) updateData['allowedDomains'] = d.allowedDomains;
    if (d.allowCalendar  !== undefined) updateData['allowCalendar']  = d.allowCalendar;
    if (d.allowContacts  !== undefined) updateData['allowContacts']  = d.allowContacts;
    if (d.calendarDetail !== undefined) updateData['calendarDetail'] = d.calendarDetail;
    if (d.isDefault      !== undefined) updateData['isDefault']      = d.isDefault;
    const policy = await prisma.sharingPolicy.update({ where: { id }, data: updateData });
    res.json(policy);
  } catch { res.status(404).json({ error: 'Not found' }); }
});

adminOrganisationRouter.delete('/sharing-policies/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  try {
    await prisma.sharingPolicy.delete({ where: { id } });
    res.status(204).end();
  } catch { res.status(404).json({ error: 'Not found' }); }
});

// ─── Address Lists ────────────────────────────────────────────────────────────

const AddressListSchema = z.object({
  name:        z.string().min(1).max(200),
  description: z.string().max(500).default(''),
  filter:      z.record(z.string(), z.unknown()).default({}),
  isGal:       z.boolean().default(false),
});

adminOrganisationRouter.get('/address-lists', async (_req: Request, res: Response) => {
  const lists = await prisma.addressList.findMany({ orderBy: [{ isGal: 'desc' }, { name: 'asc' }] });
  res.json(lists);
});

adminOrganisationRouter.post('/address-lists', async (req: Request, res: Response) => {
  const p = AddressListSchema.safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: 'Invalid input', details: p.error.issues }); return; }
  const list = await prisma.addressList.create({
    data: { name: p.data.name, description: p.data.description, isGal: p.data.isGal, filter: p.data.filter as object },
  });
  res.status(201).json(list);
});

adminOrganisationRouter.put('/address-lists/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const p = patchSchema(AddressListSchema).safeParse(req.body);
  if (!p.success) { res.status(400).json({ error: 'Invalid input' }); return; }
  try {
    const d = p.data;
    const updateData: Record<string, unknown> = {};
    if (d.name        !== undefined) updateData['name']        = d.name;
    if (d.description !== undefined) updateData['description'] = d.description;
    if (d.isGal       !== undefined) updateData['isGal']       = d.isGal;
    if (d.filter      !== undefined) updateData['filter']      = d.filter as object;
    const list = await prisma.addressList.update({ where: { id }, data: updateData });
    res.json(list);
  } catch { res.status(404).json({ error: 'Not found' }); }
});

adminOrganisationRouter.delete('/address-lists/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  try {
    await prisma.addressList.delete({ where: { id } });
    res.status(204).end();
  } catch { res.status(404).json({ error: 'Not found' }); }
});

// ─── GAL (live query of all mailboxes) ──────────────────────────────────────
adminOrganisationRouter.get('/gal', async (req: Request, res: Response) => {
  const { search = '', limit = '200' } = req.query as Record<string, string>;
  const where = search
    ? { OR: [
        { email: { contains: search, mode: 'insensitive' as const } },
        { displayName: { contains: search, mode: 'insensitive' as const } },
      ]}
    : {};

  const [users, sharedBoxes, groups] = await Promise.all([
    prisma.user.findMany({
      where: { active: true, ...where },
      take: parseInt(limit), orderBy: { displayName: 'asc' },
      select: { id: true, email: true, displayName: true, domainId: true },
    }),
    prisma.sharedMailbox.findMany({
      where: { active: true, ...where },
      take: parseInt(limit), orderBy: { displayName: 'asc' },
      select: { id: true, email: true, displayName: true },
    }),
    // v5.6.1: distributionGroup search removed
    Promise.resolve([] as Array<{ id: string; email: string; displayName: string }>),
  ]);

  res.json({
    users:     users.map(u => ({ ...u, type: 'USER' })),
    shared:    sharedBoxes.map(s => ({ ...s, type: 'SHARED' })),
    groups:    groups.map(g => ({ ...g, type: 'GROUP' })),
    total: users.length + sharedBoxes.length + groups.length,
  });
});
