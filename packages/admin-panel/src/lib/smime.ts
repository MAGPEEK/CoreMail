/**
 * S/MIME (BCP page "Mail certificates" and the mailbox section): the API shapes
 * of docs/plans/smime-security.md 9.3 and the pure decisions. No React.
 */

export interface SmimeCert {
  id: string;
  fingerprint: string;
  addresses: string[];
  notBefore: string;
  notAfter: string;
  source: 'ISSUED' | 'IMPORTED';
  status: 'ACTIVE' | 'SUPERSEDED' | 'REVOKED';
  exportedAt: string | null;
  /** false after "Delete key"; absent = there is one */
  hasKey?: boolean;
}

export interface SmimeMailbox {
  active: SmimeCert | null;
  earlier: SmimeCert[];
  uncoveredAddresses: string[];
}

export type SmimeSign = 'off' | 'internal' | 'all';

export interface SmimeOverview {
  ca: { name: string; fingerprint: string; notAfter: string; domains: string[]; uncoveredDomains: string[] } | null;
  autoIssue: boolean;
  signDefault: SmimeSign;
  keys: 'ok' | 'unreadable' | 'none';
  rsaV15: boolean;
  mailboxes: { total: number; withCertificate: number };
  running: boolean;
}

export const P12_MIN_PASSWORD = 12;

export type MailboxCertState =
  | { kind: 'valid' | 'expired'; cert: SmimeCert }
  | { kind: 'revoked' | 'none' };

/** After a revoke there is no active certificate: the newest earlier one says "withdrawn". */
export function mailboxCertState(m: Pick<SmimeMailbox, 'active' | 'earlier'>, now = Date.now()): MailboxCertState {
  if (m.active) return { kind: Date.parse(m.active.notAfter) <= now ? 'expired' : 'valid', cert: m.active };
  return { kind: m.earlier[0]?.status === 'REVOKED' ? 'revoked' : 'none' };
}

/** SHA-256 fingerprint in pairs, as people compare it by phone. */
export function fingerprintText(hex: string): string {
  return (hex.toUpperCase().match(/.{1,2}/g) ?? []).join(':');
}

export function exportPasswordProblem(password: string, repeat: string): 'smime_err_weak_password' | 'smime_password_mismatch' | null {
  if (password.length < P12_MIN_PASSWORD) return 'smime_err_weak_password';
  return password === repeat ? null : 'smime_password_mismatch';
}

const ERROR_KEYS = {
  CA_EXISTS: 'smime_err_ca_exists',
  NO_DOMAINS: 'smime_err_no_domains',
  NO_CA: 'smime_err_no_ca',
  NAME_MISMATCH: 'smime_err_name_mismatch',
  MFA_NOT_VERIFIED: 'smime_err_mfa',
  OUT_OF_SCOPE: 'smime_err_out_of_scope',
  ADDRESS_NOT_COVERED: 'smime_err_address_not_covered',
  MAILBOX_INACTIVE: 'smime_err_mailbox_inactive',
  ADDRESS_MISMATCH: 'smime_err_address_mismatch',
  CERT_NOT_USABLE: 'smime_err_cert_not_usable',
  ALREADY_REVOKED: 'smime_err_already_revoked',
  WEAK_PASSWORD: 'smime_err_weak_password',
  KEY_WIPED: 'smime_err_key_wiped',
  KEY_ACTIVE: 'smime_err_key_active',
  SMIME_KEYS_UNREADABLE: 'smime_keys_unreadable',
  P12_WRONG_PASSWORD: 'smime_err_p12_password',
  P12_UNREADABLE: 'smime_err_p12_unreadable',
  P12_NO_KEY: 'smime_err_p12_no_key',
  P12_TOO_LARGE: 'smime_err_p12_too_large',
} as const;

/** Translation key of an API error code; undefined = show the server's message. */
export function smimeErrorKey(code: string | undefined): (typeof ERROR_KEYS)[keyof typeof ERROR_KEYS] | undefined {
  // "P12_* (the P12Error code)": accept `P12_wrong-password` as well as `P12_WRONG_PASSWORD`
  const normal = code?.toUpperCase().replace(/-/g, '_');
  return normal && Object.hasOwn(ERROR_KEYS, normal) ? ERROR_KEYS[normal as keyof typeof ERROR_KEYS] : undefined;
}
