/**
 * LDAP service-account bind password at rest (10.13): `LdapConfig.bindPassword`
 * is stored as `enc:v1:<iv>:<tag>:<ciphertext>` with the storage helper for
 * secrets at rest (private-key-crypto.ts: AES-256-GCM, key from
 * MFA_ENCRYPTION_KEY or its JWT_SECRET + PEPPER fallback) — no own crypto.
 *
 * A value without the prefix is a pre-10.13 plain password: it is used as-is and
 * encrypted on the next write; the api-gateway encrypts all of them once at
 * startup (migrateLdapBindPasswords). Losing the key makes the stored password
 * unreadable: re-enter the bind password in the BCP. Never logged.
 */
import { prisma, encryptPrivateKey, isEncryptedPrivateKey, readPrivateKey, PrivateKeyDecryptError } from '@coremail/storage';

export class LdapBindPasswordDecryptError extends Error {
  constructor() {
    super('Stored LDAP bind password cannot be decrypted with the configured key '
      + '(MFA_ENCRYPTION_KEY, or JWT_SECRET/PEPPER without it, changed) — re-enter the bind password');
    this.name = 'LdapBindPasswordDecryptError';
  }
}

/** Value to store for a bind password typed by an admin. */
export function encryptBindPassword(plain: string): string {
  // encryptPrivateKey() keeps an `enc:v1:` value as-is; the admin route refuses such input.
  return encryptPrivateKey(plain);
}

/** Plain bind password of a stored value; legacy plain values are returned with needsReencrypt. */
export function readBindPassword(stored: string): { password: string; needsReencrypt: boolean } {
  if (!isEncryptedPrivateKey(stored)) return { password: stored, needsReencrypt: true };
  try {
    const { pem, needsReencrypt } = readPrivateKey(stored);
    return { password: pem, needsReencrypt };
  } catch (err) {
    if (err instanceof PrivateKeyDecryptError) throw new LdapBindPasswordDecryptError();
    throw err;
  }
}

export interface LdapBindPasswordMigrationResult { encrypted: number; current: number; unreadable: number }

/**
 * Encrypts every stored bind password that is plain (or encrypted with the
 * fallback key while MFA_ENCRYPTION_KEY is set). Idempotent; compare-and-set on
 * the old value, so a concurrent admin save wins; unreadable values are left.
 */
export async function migrateLdapBindPasswords(): Promise<LdapBindPasswordMigrationResult> {
  const result: LdapBindPasswordMigrationResult = { encrypted: 0, current: 0, unreadable: 0 };
  const rows = await prisma.ldapConfig.findMany({ select: { domainId: true, bindPassword: true } });
  for (const r of rows) {
    if (!r.bindPassword) continue;
    let read;
    try { read = readBindPassword(r.bindPassword); } catch { result.unreadable++; continue; }
    if (!read.needsReencrypt) { result.current++; continue; }
    const u = await prisma.ldapConfig.updateMany({
      where: { domainId: r.domainId, bindPassword: r.bindPassword },
      data: { bindPassword: encryptBindPassword(read.password) },
    });
    if (u.count === 1) result.encrypted++;
  }
  return result;
}
