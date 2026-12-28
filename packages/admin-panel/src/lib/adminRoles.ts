/** Permissions page — pure logic of the admin list and the role dialog. */
import { isScopableRole, isScoped, parseScope, scopeDomainIds } from './permissions.ts';

/** Admin roles in display order. */
export const ADMIN_ROLES = [
  'ORGANIZATION_MANAGEMENT', 'RECIPIENT_MANAGEMENT', 'SERVER_MANAGEMENT', 'HYGIENE_MANAGEMENT',
  'COMPLIANCE_MANAGEMENT', 'HELP_DESK', 'VIEW_ONLY_ORG',
] as const;
export type AdminRole = typeof ADMIN_ROLES[number];

/** A row of GET /admin/organisation/role-assignments. */
export interface RoleAccount {
  id: string;
  email: string;
  displayName: string;
  role: string;
  active: boolean;
  scope?: unknown;
  /** Only for readers with full access; null = unknown (external sign-in). */
  secondFactor?: boolean | null;
}
export interface DomainOption { id: string; name: string }

const FULL_ACCESS = 'ORGANIZATION_MANAGEMENT';
const nameOf = (a: RoleAccount): string => a.displayName || a.email;

/** Accounts with an admin role: full access first, then by name. */
export function adminRows(accounts: readonly RoleAccount[]): RoleAccount[] {
  return accounts.filter((a) => a.role !== 'USER').sort((a, b) =>
    Number(b.role === FULL_ACCESS) - Number(a.role === FULL_ACCESS)
    || nameOf(a).localeCompare(nameOf(b)) || a.email.localeCompare(b.email));
}

export function matchesAccount(account: RoleAccount, query: string): boolean {
  const q = query.trim().toLowerCase();
  return account.displayName.toLowerCase().includes(q) || account.email.toLowerCase().includes(q);
}

/** Accounts offered in the "add" dialog; nothing before the first letter. */
export function candidates(accounts: readonly RoleAccount[], query: string): RoleAccount[] {
  if (!query.trim()) return [];
  return accounts.filter((a) => a.role === 'USER' && matchesAccount(a, query));
}

/** Domain names of the area column, shortened; null = all domains. */
export function areaOf(account: RoleAccount, max = 3): { text: string; full: string } | null {
  const scope = parseScope(account.scope);
  if (!isScoped(scope)) return null;
  const names = scope.domains.map((d) => d.name).sort((a, b) => a.localeCompare(b));
  const more = names.length - max;
  return { text: names.slice(0, max).join(', ') + (more > 0 ? ` +${more}` : ''), full: names.join(', ') };
}

/** What the dialog shows; `all` = every domain. */
export interface RoleChoice { role: AdminRole | null; all: boolean; picked: DomainOption[] }

export function initialChoice(account: RoleAccount | null): RoleChoice {
  if (!account) return { role: null, all: true, picked: [] };
  const scope = parseScope(account.scope);
  return {
    role: ADMIN_ROLES.find((r) => r === account.role) ?? null,
    all: !isScoped(scope),
    picked: isScoped(scope) ? [...scope.domains] : [],
  };
}

/** Why the choice cannot be saved. "Nur bestimmte" without a domain must never be sent: [] means every domain. */
export function saveBlocker(account: RoleAccount | null, choice: RoleChoice): 'account' | 'role' | 'domains' | 'unchanged' | null {
  if (!account) return 'account';
  if (!choice.role) return 'role';
  if (isScopableRole(choice.role) && !choice.all && choice.picked.length === 0) return 'domains';
  const before = scopeDomainIds(parseScope(account.scope)).sort().join();
  const after = assignmentBody(choice.role, choice).domainIds.sort().join();
  return choice.role === account.role && before === after ? 'unchanged' : null;
}

/** Body of PUT /admin/organisation/role-assignments/:id. */
export function assignmentBody(role: AdminRole, choice: RoleChoice): { role: AdminRole; domainIds: string[] } {
  return { role, domainIds: isScopableRole(role) && !choice.all ? choice.picked.map((d) => d.id) : [] };
}

/** The loaded domains plus the chosen ones beyond the loaded page, so that each choice can be undone. */
export function domainOptions(loaded: readonly DomainOption[], picked: readonly DomainOption[], query: string): DomainOption[] {
  const q = query.trim().toLowerCase();
  return [...loaded, ...picked.filter((p) => !loaded.some((d) => d.id === p.id))].filter((d) => d.name.toLowerCase().includes(q));
}

const ERROR_KEYS = {
  LAST_ORG_ADMIN: 'rbac_err_last',
  UNKNOWN_DOMAIN: 'rbac_err_domain',
  ROLE_NOT_SCOPABLE: 'rbac_err_scope',
  FORBIDDEN_ROLE: 'rbac_readonly_hint',
  MFA_NOT_VERIFIED: 'rbac_err_mfa',
} as const;

/** Text key for an error code of the role API, null = show the message itself. */
export function roleErrorKey(code: string | undefined): (typeof ERROR_KEYS)[keyof typeof ERROR_KEYS] | null {
  return code && Object.hasOwn(ERROR_KEYS, code) ? ERROR_KEYS[code as keyof typeof ERROR_KEYS] : null;
}
