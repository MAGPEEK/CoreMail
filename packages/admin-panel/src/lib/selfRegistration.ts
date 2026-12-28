/**
 * 10.6: BCP self-registration page — types of the admin API
 * (/api/v1/admin/self-registration) and pure helpers (unit-tested).
 */

export type SelfRegistrationMode = 'approval' | 'immediate';

export interface SelfRegistrationView {
  enabled: boolean;
  domainIds: string[];
  mode: SelfRegistrationMode;
  inviteOnly: boolean;
  domains: Array<{ id: string; name: string; active: boolean }>;
}

export interface PendingView {
  id: string;
  email: string;
  displayName: string;
  domain: string;
  createdAt: string;
  ipAddress: string;
}

/** Registration is on, but no active domain is allowed: the server answers as if it were off. */
export function needsDomain(enabled: boolean, domainIds: readonly string[], domains: SelfRegistrationView['domains']): boolean {
  return enabled && !domains.some((d) => d.active && domainIds.includes(d.id));
}

/** Same set of ids, order ignored. */
export function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((x) => set.has(x));
}
