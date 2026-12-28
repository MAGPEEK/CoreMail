/** LDAP page (12.6): types of the API and the pure logic of the list and the form. */

export interface LdapSyncResult {
  ok: boolean;
  error?: string;
  found?: number; created?: number; updated?: number; deactivated?: number; reactivated?: number;
  conflicts?: string[];
  /** The run would have deactivated more accounts than the limit allows: nobody was deactivated. */
  blocked?: { wouldDeactivate: number; activeLdapUsers: number };
  finishedAt?: string;
}

export interface LdapSummary {
  domainId: string;
  domainName: string;
  host: string;
  port: number;
  ssl: boolean;
  startTls: boolean;
  enabled: boolean;
  syncEnabled: boolean;
  syncIntervalMinutes: number;
  lastSyncAt: string | null;
  lastSyncResult: LdapSyncResult | null;
  /** Not encrypted, and the server refuses to use it that way. */
  transportRefused?: boolean;
}

export interface LdapConfig extends LdapSummary {
  tlsVerify: boolean;
  tlsCaCert: string | null;
  baseDN: string;
  bindDN: string;
  hasBindPassword: boolean;
  userDN: string;
  userFilter: string;
  groupFilter: string | null;
  attributeMap: Record<string, string> | null;
  allowLocalTakeover: boolean;
}

export interface LdapTestResult {
  success: boolean;
  message: string;
  steps?: { step: string; ok: boolean; detail?: string }[];
  /** A number, or '25+'. */
  usersFound?: number | string;
  lookup?: { email: string; found: boolean; mailMatches?: boolean; ambiguous?: boolean };
}

export type Encryption = 'ldaps' | 'starttls' | 'none';
export type LoginName = 'account' | 'mail' | 'uid' | 'custom';

export interface LdapForm {
  domainId: string;
  host: string;
  encryption: Encryption;
  port: number;
  bindDN: string;
  bindPassword: string;
  userDN: string;
  loginName: LoginName;
  /** Used with loginName 'custom' only. */
  customFilter: string;
  enabled: boolean;
  syncEnabled: boolean;
  syncIntervalMinutes: number;
  attrEmail: string;
  attrDisplayName: string;
  attrUid: string;
  groupFilter: string;
  baseDN: string;
  tlsVerify: boolean;
  tlsCaCert: string;
  allowLocalTakeover: boolean;
}

export const LOGIN_FILTERS: Record<Exclude<LoginName, 'custom'>, string> = {
  account: '(sAMAccountName={{username}})',
  mail: '(mail={{email}})',
  uid: '(uid={{username}})',
};

const DEFAULT_PORT: Record<Encryption, number> = { ldaps: 636, starttls: 389, none: 389 };

export const encryptionOf = (c: { ssl: boolean; startTls: boolean }): Encryption => (c.ssl ? 'ldaps' : c.startTls ? 'starttls' : 'none');

/** The form of a stored connection, or of a new one for `domainId`. */
export function ldapForm(c: LdapConfig | null, domainId = ''): LdapForm {
  const map = c?.attributeMap ?? {};
  const filter = c?.userFilter ?? LOGIN_FILTERS.account;
  const preset = (Object.keys(LOGIN_FILTERS) as (keyof typeof LOGIN_FILTERS)[]).find((k) => LOGIN_FILTERS[k] === filter);
  return {
    domainId: c?.domainId ?? domainId,
    host: c?.host ?? '',
    encryption: c ? encryptionOf(c) : 'ldaps',
    port: c?.port ?? 636,
    bindDN: c?.bindDN ?? '',
    bindPassword: '',
    userDN: c?.userDN ?? '',
    loginName: preset ?? 'custom',
    customFilter: filter,
    enabled: c?.enabled ?? true,
    syncEnabled: c?.syncEnabled ?? true,
    syncIntervalMinutes: c?.syncIntervalMinutes ?? 1440,
    attrEmail: map['email'] || map['mail'] || '', // 'mail' = key of older versions, still read by the server
    attrDisplayName: map['displayName'] ?? '',
    attrUid: map['uid'] ?? '',
    groupFilter: c?.groupFilter ?? '',
    baseDN: c?.baseDN ?? '',
    tlsVerify: c?.tlsVerify ?? true,
    tlsCaCert: c?.tlsCaCert ?? '',
    allowLocalTakeover: c?.allowLocalTakeover ?? false,
  };
}

export const userFilterOf = (f: LdapForm): string => (f.loginName === 'custom' ? f.customFilter : LOGIN_FILTERS[f.loginName]);

/** The stored mapping with only the changed fields replaced; an empty field means the server's default. */
function attributeMapOf(stored: LdapConfig | null, form: LdapForm): Record<string, string> {
  const before = ldapForm(stored);
  const map = { ...stored?.attributeMap };
  const put = (key: string, was: string, now: string) => {
    if (was === now) return;
    if (key === 'email') delete map['mail'];
    if (now.trim()) map[key] = now.trim(); else delete map[key];
  };
  put('email', before.attrEmail, form.attrEmail);
  put('displayName', before.attrDisplayName, form.attrDisplayName);
  put('uid', before.attrUid, form.attrUid);
  return map;
}

/** Body of PUT /admin/ldap/:domainId and `config` of the test. */
export function ldapPayload(stored: LdapConfig | null, f: LdapForm) {
  return {
    host: f.host.trim(),
    port: f.port,
    ssl: f.encryption === 'ldaps',
    startTls: f.encryption === 'starttls',
    tlsVerify: f.tlsVerify,
    tlsCaCert: f.tlsCaCert,
    baseDN: f.baseDN.trim() ? f.baseDN : f.userDN,
    bindDN: f.bindDN,
    bindPassword: f.bindPassword, // empty = keep the stored one
    userDN: f.userDN,
    userFilter: userFilterOf(f),
    groupFilter: f.groupFilter,
    attributeMap: attributeMapOf(stored, f),
    enabled: f.enabled,
    syncEnabled: f.syncEnabled,
    syncIntervalMinutes: f.syncIntervalMinutes,
    allowLocalTakeover: f.allowLocalTakeover,
  };
}

/** The server asks for the password again when the target or its transport security changes (sameBindTarget in auth-ldap). */
export function passwordNeeded(stored: LdapConfig | null, form: LdapForm): boolean {
  if (!stored?.hasBindPassword) return true;
  const key = (f: LdapForm) => JSON.stringify([f.host.trim().toLowerCase(), f.port, f.encryption, f.tlsVerify, f.tlsCaCert.trim()]);
  return key(ldapForm(stored)) !== key(form);
}

/** This machine itself: the only place where the server accepts an unencrypted connection by default (auth-ldap client.ts). */
export const isLoopbackHost = (host: string): boolean => /^(localhost|::1|127(\.\d{1,3}){1,3})$/.test(host.trim());

/** Another encryption brings its usual port, unless an own port is set. */
export const withEncryption = (f: LdapForm, encryption: Encryption): LdapForm => ({
  ...f, encryption, port: f.port === DEFAULT_PORT[f.encryption] ? DEFAULT_PORT[encryption] : f.port,
});

/** Fields that keep the form from being saved or tested. */
export function invalidFields(stored: LdapConfig | null, f: LdapForm): Set<keyof LdapForm> {
  const bad = new Set<keyof LdapForm>();
  for (const k of ['domainId', 'host', 'bindDN', 'userDN'] as const) if (!f[k].trim()) bad.add(k);
  if (!Number.isInteger(f.port) || f.port < 1 || f.port > 65535) bad.add('port');
  if (!userFilterOf(f).includes('{{')) bad.add('customFilter');
  if (!f.bindPassword && passwordNeeded(stored, f)) bad.add('bindPassword');
  return bad;
}

/** Offered intervals in minutes; a stored one that is not among them is offered too. */
export const intervalOptions = (stored: number): number[] => [...new Set([60, 360, 1440, 10080, stored])].sort((a, b) => a - b);

export type IntervalLabel = { key: 'ldp_int_hourly' | 'ldp_int_daily' | 'ldp_int_weekly' | 'ldp_int_days' | 'ldp_int_hours' | 'ldp_int_minutes'; n: number };

export function intervalLabel(minutes: number): IntervalLabel {
  if (minutes === 60) return { key: 'ldp_int_hourly', n: 1 };
  if (minutes === 1440) return { key: 'ldp_int_daily', n: 1 };
  if (minutes === 10080) return { key: 'ldp_int_weekly', n: 1 };
  if (minutes % 1440 === 0) return { key: 'ldp_int_days', n: minutes / 1440 };
  if (minutes % 60 === 0) return { key: 'ldp_int_hours', n: minutes / 60 };
  return { key: 'ldp_int_minutes', n: minutes };
}

/** What the sync really does: it never runs while the sign-in is off. */
export const syncState = (c: Pick<LdapSummary, 'enabled' | 'syncEnabled'>): 'on' | 'off' | 'waiting' =>
  (!c.syncEnabled ? 'off' : c.enabled ? 'on' : 'waiting');
