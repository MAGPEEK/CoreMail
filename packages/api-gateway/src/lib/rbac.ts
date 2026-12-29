/**
 * Admin RBAC — role → area matrix (v6).
 *
 * Every /api/v1/admin/* router is assigned exactly one AREA (some routers
 * guard sub-paths with different areas, e.g. the EMS bridge). A role has
 * either `write` (all methods) or `read` (GET/HEAD only) access to an area.
 * ORGANIZATION_MANAGEMENT always has write access to everything.
 *
 *  Area          Routers (mount under /api/v1/admin)                        write                 read (GET/HEAD)
 *  ───────────── ────────────────────────────────────────────────────────── ───────────────────── ─────────────────────────────────────────────
 *  dashboard     /dashboard                                                 —                     every admin role
 *  organisation  /settings, /organisation, /branding                        —                     SERVER_MANAGEMENT, VIEW_ONLY_ORG
 *  identity      /ldap, /sso                                                —                     VIEW_ONLY_ORG
 *  servers       /servers, /services, /certificates, /queues, /logs,        SERVER_MANAGEMENT     VIEW_ONLY_ORG
 *                /backups, /connectors, /smtp-config,
 *                /protocol-access, /protocol-access/domains/:id (9.4; the
 *                domain level is also readable by `domains` readers),
 *                /webmail-policies, /webmail-policies/domains/:id (9.4, same),
 *                /smime, /smime/settings (12.8; /smime/ca: ORGANIZATION_MANAGEMENT)
 *  recipients    /mailboxes, /shared-mailboxes, /mobile,                    RECIPIENT_MANAGEMENT  HELP_DESK, VIEW_ONLY_ORG
 *                aliases (/mailboxes/:id/aliases, /aliases, …),
 *                /ems/mailboxes, /ems/mailbox-statistics,
 *                /protocol-access/users/:id, /webmail-policies/users/:id (9.4),
 *                /smime/issue-all, /smime/mailboxes/:id, /smime/shared-mailboxes/:id,
 *                /smime/keys/:keyId/revoke (12.8; export and key deletion: ORGANIZATION_MANAGEMENT)
 *  domains       /domains, /ems/accepted-domains                            —                     RECIPIENT_MANAGEMENT, SERVER_MANAGEMENT, VIEW_ONLY_ORG
 *  hygiene       /security, /security/attacks, /quarantine,                 HYGIENE_MANAGEMENT    VIEW_ONLY_ORG
 *                /transport-rules, /ems/transport-rules
 *  compliance    /compliance/retention, /audit-log, /message-trace          COMPLIANCE_MANAGEMENT —  (VIEW_ONLY_ORG excluded: personal data)
 *
 * Special rules (enforced in the routes, see canManageAccount / canAssignRole):
 *  - HELP_DESK may additionally PUT /mailboxes/:id with ONLY `password` (and
 *    `active`) — and only for accounts whose role is USER.
 *  - Only ORGANIZATION_MANAGEMENT may assign/change roles, and modify, reset the
 *    password of, or delete another admin account (role ≠ USER) — 9.4: this
 *    includes the protocol switches of an admin account.
 *  - 9.5: only ORGANIZATION_MANAGEMENT assigns management scopes (canAssignScope).
 *
 * Management scopes (9.5, lib/admin-scope.ts): every admin role except
 * ORGANIZATION_MANAGEMENT may be limited to domains (AdminScope rows; none =
 * organisation-wide). A SCOPED admin keeps the role's matrix minus
 * UNSCOPED_ONLY_AREAS (server-wide: organisation, identity, servers) and sees /
 * changes only objects of its domains — docs/rbac.md lists the decision of every
 * admin route. The functions below take `scoped` (default false = organisation-wide).
 *
 * The caller's areas are exposed via GET /api/v1/admin/me/permissions
 * (`{ role, areas: { "<area>": "write" | "read" }, scope, mfaVerified }`) and, for
 * older clients, GET /api/v1/user/me → `adminAreas`, so the BCP can hide pages
 * and render read-only forms. ROLE_PERMISSIONS (below) is the per-role view of
 * this matrix and the one the guards consult.
 */
import type { Response } from 'express';
import { prisma } from '@coremail/storage';
import { isScoped, type AdminScope } from './admin-scope.js';

export const USER_ROLES = [
  'USER', 'HELP_DESK', 'RECIPIENT_MANAGEMENT', 'COMPLIANCE_MANAGEMENT',
  'HYGIENE_MANAGEMENT', 'SERVER_MANAGEMENT', 'VIEW_ONLY_ORG', 'ORGANIZATION_MANAGEMENT',
] as const;
export type UserRoleName = typeof USER_ROLES[number];

export const ADMIN_ROLES: readonly UserRoleName[] = USER_ROLES.filter((r) => r !== 'USER');

export const ADMIN_AREAS = [
  'dashboard', 'organisation', 'identity', 'servers', 'recipients', 'domains', 'hygiene', 'compliance',
] as const;
export type AdminArea = typeof ADMIN_AREAS[number];

export type AreaAccess = 'write' | 'read';

/**
 * Server-wide areas (9.5): only organisation-wide admins reach them — a scoped
 * admin (AdminScope rows) never does, whatever its role grants.
 */
export const UNSCOPED_ONLY_AREAS: readonly AdminArea[] = ['organisation', 'identity', 'servers'];

/**
 * Roles that may be limited to domains (9.5). ORGANIZATION_MANAGEMENT is always
 * organisation-wide; SERVER_MANAGEMENT works on server-wide areas only (a
 * scope would leave it nothing to write); USER has no admin role to limit.
 */
export const SCOPABLE_ROLES: readonly UserRoleName[] = [
  'HELP_DESK', 'RECIPIENT_MANAGEMENT', 'COMPLIANCE_MANAGEMENT', 'HYGIENE_MANAGEMENT', 'VIEW_ONLY_ORG',
];

export function isScopableRole(role: string | undefined): boolean {
  return !!role && (SCOPABLE_ROLES as readonly string[]).includes(role);
}

/** Is `area` closed to a scoped admin? */
export function isUnscopedOnlyArea(area: AdminArea): boolean {
  return UNSCOPED_ONLY_AREAS.includes(area);
}

export const AREA_MATRIX: Record<AdminArea, { write: readonly UserRoleName[]; read: readonly UserRoleName[] }> = {
  dashboard:    { write: [],                         read: ADMIN_ROLES },
  organisation: { write: [],                         read: ['SERVER_MANAGEMENT', 'VIEW_ONLY_ORG'] },
  identity:     { write: [],                         read: ['VIEW_ONLY_ORG'] },
  servers:      { write: ['SERVER_MANAGEMENT'],      read: ['VIEW_ONLY_ORG'] },
  recipients:   { write: ['RECIPIENT_MANAGEMENT'],   read: ['HELP_DESK', 'VIEW_ONLY_ORG'] },
  domains:      { write: [],                         read: ['RECIPIENT_MANAGEMENT', 'SERVER_MANAGEMENT', 'VIEW_ONLY_ORG'] },
  hygiene:      { write: ['HYGIENE_MANAGEMENT'],     read: ['VIEW_ONLY_ORG'] },
  compliance:   { write: ['COMPLIANCE_MANAGEMENT'],  read: [] },
};

/** One permission entry: `access` on `area` (write implies read). */
export interface AreaPermission { readonly area: AdminArea; readonly access: AreaAccess }

/**
 * Role → permissions (8.x). THE map every area guard consults: `areaAccess()`
 * — and therefore `canAccess()`, `requireArea()`, `allowedAreas()`,
 * `GET /api/v1/user/me` (`adminAreas`) and `GET /api/v1/admin/me/permissions` —
 * reads it. Built once from AREA_MATRIX (which stays the readable per-area
 * view); ORGANIZATION_MANAGEMENT gets write on every area, USER gets nothing.
 * `requireRole()` without roles (EMS fallback, /storage) is ORGANIZATION_MANAGEMENT
 * only and therefore needs no area.
 */
export const ROLE_PERMISSIONS: Readonly<Record<UserRoleName, readonly AreaPermission[]>> = Object.freeze(
  Object.fromEntries(USER_ROLES.map((role) => {
    const perms: AreaPermission[] = [];
    if (role !== 'USER') {
      for (const area of ADMIN_AREAS) {
        const m = AREA_MATRIX[area];
        if (role === 'ORGANIZATION_MANAGEMENT' || m.write.includes(role)) perms.push(Object.freeze({ area, access: 'write' as const }));
        else if (m.read.includes(role)) perms.push(Object.freeze({ area, access: 'read' as const }));
      }
    }
    return [role, Object.freeze(perms)];
  })) as Record<UserRoleName, readonly AreaPermission[]>,
);

/**
 * Narrow admin actions (8.x) — rights finer than an area's read/write that the
 * routes grant via `requireArea(area, extra)` / handler checks. The guards
 * consult `hasAdminAction()` (mailboxes, backups), GET /admin/me/permissions
 * reports them as `actions: { <area>: AdminAction[] }`, and the BCP shows
 * exactly these actions (permissions.test.ts proves guards and map agree).
 *
 *  action             area        what (route)                                           granted to
 *  ─────────────────  ──────────  ─────────────────────────────────────────────────────  ─────────────────────────────────────────
 *  resetPassword      recipients  PUT /mailboxes/:id { password, revokeAppPasswords }    write on recipients + HELP_DESK (USER accounts only)
 *  toggleActive       recipients  PUT /mailboxes/:id { active }                          write on recipients + HELP_DESK (USER accounts only)
 *  revokeSessions     recipients  POST /mailboxes/:id/revoke-sessions                    write on recipients + HELP_DESK (USER accounts only)
 *  backupMailboxData  servers     per-mailbox backup, job/archive download, MBOX import  ORGANIZATION_MANAGEMENT + COMPLIANCE_MANAGEMENT
 *                                 (+ GET job/run/archive/user lists, overview and        (NOT implied by write on servers)
 *                                 pinning a backup for COMPLIANCE)
 */
export const ADMIN_ACTIONS = {
  resetPassword:     { area: 'recipients', impliedByWrite: true },
  toggleActive:      { area: 'recipients', impliedByWrite: true },
  revokeSessions:    { area: 'recipients', impliedByWrite: true },
  backupMailboxData: { area: 'servers',    impliedByWrite: false },
} as const satisfies Record<string, { area: AdminArea; impliedByWrite: boolean }>;
export type AdminAction = keyof typeof ADMIN_ACTIONS;

/** Explicit action grants beyond the area matrix (ORGANIZATION_MANAGEMENT has every action). */
export const ROLE_ACTION_GRANTS: Readonly<Partial<Record<UserRoleName, readonly AdminAction[]>>> = {
  HELP_DESK:             ['resetPassword', 'toggleActive', 'revokeSessions'],
  COMPLIANCE_MANAGEMENT: ['backupMailboxData'],
};

/** Request-body fields a role WITHOUT write on recipients may send to PUT /mailboxes/:id, per action. */
export const ACTION_FIELDS: Readonly<Partial<Record<AdminAction, readonly string[]>>> = {
  resetPassword: ['password', 'revokeAppPasswords'],
  toggleActive:  ['active'],
};

export function isUserRole(v: unknown): v is UserRoleName {
  return typeof v === 'string' && (USER_ROLES as readonly string[]).includes(v);
}

export function isAdminRole(role: string | undefined): boolean {
  return !!role && role !== 'USER' && isUserRole(role);
}

/** Privilege rank (v7.1.0) — used to pick the stricter of two roles. */
const ROLE_RANK: Record<UserRoleName, number> = {
  USER: 0, VIEW_ONLY_ORG: 1, HELP_DESK: 1,
  RECIPIENT_MANAGEMENT: 2, COMPLIANCE_MANAGEMENT: 2, HYGIENE_MANAGEMENT: 2, SERVER_MANAGEMENT: 2,
  ORGANIZATION_MANAGEMENT: 3,
};

/**
 * The less privileged of two roles (v7.1.0): the role in an access token vs.
 * the current role in the database. Same rank (lateral change) → `current`
 * (the database is authoritative); unknown roles count as USER.
 */
export function stricterRole(tokenRole: string, current: string): string {
  const rank = (r: string): number => (isUserRole(r) ? ROLE_RANK[r] : 0);
  return rank(tokenRole) < rank(current) ? tokenRole : current;
}

export function isReadMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD';
}

/** Access level of `role` on `area`, or null. A scoped admin never reaches UNSCOPED_ONLY_AREAS. */
export function areaAccess(role: string | undefined, area: AdminArea, scoped = false): AreaAccess | null {
  if (!role || !isUserRole(role)) return null;
  if (scoped && isUnscopedOnlyArea(area)) return null;
  return ROLE_PERMISSIONS[role].find((p) => p.area === area)?.access ?? null;
}

export function canAccess(role: string | undefined, area: AdminArea, method: string, scoped = false): boolean {
  const a = areaAccess(role, area, scoped);
  if (a === 'write') return true;
  return a === 'read' && isReadMethod(method.toUpperCase());
}

/** `{ area: 'write' | 'read' }` for every area the role can reach (empty for USER). */
export function allowedAreas(role: string | undefined, scoped = false): Partial<Record<AdminArea, AreaAccess>> {
  const out: Partial<Record<AdminArea, AreaAccess>> = {};
  for (const area of ADMIN_AREAS) {
    const a = areaAccess(role, area, scoped);
    if (a) out[area] = a;
  }
  return out;
}

/** May `role` perform the narrow admin `action` (see ADMIN_ACTIONS)? Scoped: not on UNSCOPED_ONLY_AREAS. */
export function hasAdminAction(role: string | undefined, action: AdminAction, scoped = false): boolean {
  if (!role || !isUserRole(role) || role === 'USER') return false;
  const def = ADMIN_ACTIONS[action];
  if (scoped && isUnscopedOnlyArea(def.area)) return false;
  if (role === 'ORGANIZATION_MANAGEMENT') return true;
  if (def.impliedByWrite && areaAccess(role, def.area) === 'write') return true;
  return (ROLE_ACTION_GRANTS[role] ?? []).includes(action);
}

/** `{ <area>: AdminAction[] }` for every action the role may perform (empty for USER). */
export function allowedActions(role: string | undefined, scoped = false): Partial<Record<AdminArea, AdminAction[]>> {
  const out: Partial<Record<AdminArea, AdminAction[]>> = {};
  for (const action of Object.keys(ADMIN_ACTIONS) as AdminAction[]) {
    if (!hasAdminAction(role, action, scoped)) continue;
    (out[ADMIN_ACTIONS[action].area] ??= []).push(action);
  }
  return out;
}

/**
 * Fields a role may send to PUT /mailboxes/:id: null = unrestricted (write on
 * recipients), otherwise the union of ACTION_FIELDS of its granted actions.
 */
export function mailboxUpdateFields(role: string | undefined): ReadonlySet<string> | null {
  if (areaAccess(role, 'recipients') === 'write') return null;
  const fields = new Set<string>();
  for (const [action, f] of Object.entries(ACTION_FIELDS) as Array<[AdminAction, readonly string[]]>) {
    if (hasAdminAction(role, action)) f.forEach((x) => fields.add(x));
  }
  return fields;
}

/**
 * May `actorRole` modify / reset the password of / delete an account with
 * `targetRole`? Admin accounts are ORGANIZATION_MANAGEMENT-only.
 */
export function canManageAccount(actorRole: string | undefined, targetRole: string | undefined): boolean {
  if (actorRole === 'ORGANIZATION_MANAGEMENT') return true;
  return (targetRole ?? 'USER') === 'USER';
}

export const ADMIN_ACCESS_HOLDER = {
  error: "This account has access to an administrator's mailbox or calendar – only Organization Management may change it.",
  code: 'ADMIN_ACCESS_HOLDER',
} as const;

export const OUT_OF_SCOPE_ACCESS_HOLDER = {
  error: "This account has access to a mailbox or calendar outside your management scope – only an organisation-wide admin may change it.",
  code: 'OUT_OF_SCOPE_ACCESS_HOLDER',
} as const;

/** Which grant rule refuses managing `targetId` (canManageAccount already passed); null = none. */
async function grantRefusal(
  actorRole: string | undefined, targetId: string, scope: AdminScope,
): Promise<typeof ADMIN_ACCESS_HOLDER | typeof OUT_OF_SCOPE_ACCESS_HOLDER | null> {
  if (actorRole === 'ORGANIZATION_MANAGEMENT') return null;
  const notUser = { role: { not: 'USER' as const } };
  const adminMailbox = { user: notUser };
  // task list / notebook shares carry the owner id without a relation: decided on the owners' user rows
  const [taskListShares, notebookShares] = await Promise.all([
    prisma.taskListShare.findMany({ where: { granteeId: targetId }, select: { ownerId: true } }),
    prisma.notebookShare.findMany({ where: { granteeId: targetId }, select: { ownerId: true } }),
  ]);
  const shareOwners = [...new Set([...taskListShares, ...notebookShares].map((s) => s.ownerId))];
  const shareOwner = (where: { role: { not: 'USER' } } | { domainId: { notIn: string[] } }) => (shareOwners.length
    ? prisma.user.findFirst({ where: { id: { in: shareOwners }, ...where }, select: { id: true } })
    : null);
  const [delegation, folderGrant, calendarShare, adminShareOwner] = await Promise.all([
    prisma.mailboxDelegate.findFirst({ where: { granteeId: targetId, mailbox: adminMailbox }, select: { id: true } }),
    prisma.folderPermission.findFirst({ where: { granteeId: targetId, mailbox: adminMailbox }, select: { id: true } }),
    prisma.calendarShare.findFirst({ where: { granteeId: targetId, calendar: { user: notUser } }, select: { id: true } }),
    shareOwner(notUser),
  ]);
  if (delegation || folderGrant || calendarShare || adminShareOwner) return ADMIN_ACCESS_HOLDER;
  if (!isScoped(scope)) return null;
  const ids = scope.domains.map((d) => d.id);
  // matched positively (no NOT over the nullable userId / sharedBoxId: SQL NULL would drop the row);
  // a mailbox without a known owner counts as outside (fail closed)
  const outside = { domainId: { notIn: ids } };
  const foreignMailbox = { OR: [{ user: outside }, { sharedBox: outside }, { userId: null, sharedBoxId: null }] };
  const [fDelegation, fFolderGrant, fSharedPerm, fCalendarShare, fShareOwner] = await Promise.all([
    prisma.mailboxDelegate.findFirst({ where: { granteeId: targetId, mailbox: foreignMailbox }, select: { id: true } }),
    prisma.folderPermission.findFirst({ where: { granteeId: targetId, mailbox: foreignMailbox }, select: { id: true } }),
    prisma.sharedMailboxPerm.findFirst({ where: { userId: targetId, sharedMailbox: { domainId: { notIn: ids } } }, select: { id: true } }),
    prisma.calendarShare.findFirst({ where: { granteeId: targetId, calendar: { user: { domainId: { notIn: ids } } } }, select: { id: true } }),
    shareOwner({ domainId: { notIn: ids } }),
  ]);
  return fDelegation || fFolderGrant || fSharedPerm || fCalendarShare || fShareOwner ? OUT_OF_SCOPE_ACCESS_HOLDER : null;
}

/**
 * canManageAccount plus the delegate rule: an actor other than
 * ORGANIZATION_MANAGEMENT may not manage (password, sign-in, delete) a USER who
 * holds a delegation, a personal folder permission, a calendar share or a task
 * list / notebook share on an admin's mailbox, calendar, list or notebook —
 * taking over that user would reach the admin's data. Shared mailboxes have no owning user, so their rights never
 * reach an admin mailbox.
 *
 * Scope rule: a domain-scoped actor (`scope` from scopeOf(req)) may
 * not manage a USER who holds a delegation, folder permission, shared-mailbox
 * permission, calendar share or task list / notebook share whose mailbox /
 * calendar / owner lies outside its domains —
 * taking over that user would reach another domain's mail. Organisation-wide
 * actors are not affected.
 *
 * Sends the 403 and returns true when refused —
 * FORBIDDEN_ROLE with `adminMessage` for an admin target, ADMIN_ACCESS_HOLDER
 * for a USER that only the delegate rule protects, OUT_OF_SCOPE_ACCESS_HOLDER
 * for a USER with grants outside a scoped actor's domains.
 */
export async function refuseManageAccount(
  res: Response, actorRole: string | undefined, target: { id: string; role: string | null | undefined }, adminMessage: string,
  scope: AdminScope,
): Promise<boolean> {
  if (!canManageAccount(actorRole, target.role ?? undefined)) {
    res.status(403).json({ error: adminMessage, code: 'FORBIDDEN_ROLE' });
    return true;
  }
  const refusal = await grantRefusal(actorRole, target.id, scope);
  if (refusal) {
    res.status(403).json(refusal);
    return true;
  }
  return false;
}

/**
 * May `actorRole` set `newRole` on an account whose current role is
 * `currentRole` (undefined = account is being created)?
 */
export function canAssignRole(actorRole: string | undefined, newRole: string | undefined, currentRole?: string): boolean {
  if (actorRole === 'ORGANIZATION_MANAGEMENT') return true;
  if (newRole === undefined) return true;
  if (currentRole === undefined) return newRole === 'USER';
  return newRole === currentRole;
}

/**
 * Why `actorRole` may not give an account with `targetRole` the management
 * scope `domainIds` (empty = organisation-wide), or null when it may (9.5).
 * Only ORGANIZATION_MANAGEMENT assigns scopes: it is organisation-wide itself,
 * so nobody can hand out more than it holds. A scope needs a scopable role.
 */
export function scopeAssignmentError(
  actorRole: string | undefined, targetRole: string | undefined, domainIds: readonly string[],
): 'FORBIDDEN_ROLE' | 'ROLE_NOT_SCOPABLE' | null {
  if (actorRole !== 'ORGANIZATION_MANAGEMENT') return 'FORBIDDEN_ROLE';
  if (domainIds.length > 0 && !isScopableRole(targetRole)) return 'ROLE_NOT_SCOPABLE';
  return null;
}
