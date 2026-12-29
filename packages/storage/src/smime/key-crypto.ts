/**
 * S/MIME private keys at rest (SmimeKey.keyEnc, SmimeOrg.caKeyEnc):
 * `smk:v1:<kid>:<iv>:<tag>:<ciphertext>`, base64url, AES-256-GCM over the PKCS #8 DER.
 *
 * Key: a sub-key of its own (HKDF-SHA256) of the master key (secret-keys.ts), one for
 * mailbox keys and one for the CA key. kid = first 8 hex characters of SHA-256 of the
 * sub-key: it tells a wrong master key from a damaged value. A value sealed with the
 * derived master key stays readable after MFA_ENCRYPTION_KEY is introduced.
 *
 * The additional authenticated data names the owner and the certificate: a value copied
 * to another mailbox's row does not open. Errors carry a code, never key material.
 */
import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, hkdfSync, randomBytes, type KeyObject,
} from 'node:crypto';
import { explicitSecretKey, fallbackSecretKey, primarySecretKey } from '../secret-keys.js';

const PREFIX = 'smk:v1';
const SALT = 'coremail-smime';
const INFO = { key: 'smime-key-v1', ca: 'smime-ca-v1' } as const;
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type SmimeKeyPurpose = keyof typeof INFO;

export class SmimeKeyUnreadableError extends Error {
  constructor(readonly code: 'wrong-key' | 'malformed') {
    super(code === 'wrong-key'
      ? 'Stored S/MIME key was encrypted with another master key (MFA_ENCRYPTION_KEY, or JWT_SECRET/PEPPER without it)'
      : 'Stored S/MIME key is damaged or belongs to another row');
    this.name = 'SmimeKeyUnreadableError';
  }
}

/** SHA-256 of a DER certificate, 64 lower-case hex characters. */
export function certificateFingerprint(certDer: Buffer): string {
  return createHash('sha256').update(certDer).digest('hex');
}

/** Authenticated data of a mailbox key. */
export function smimeKeyAad(owner: { kind: 'user' | 'shared'; id: string }, certDer: Buffer): string {
  return `${owner.kind}:${owner.id}:${certificateFingerprint(certDer)}`;
}

/** Authenticated data of the CA key: seal it again when the CA certificate is renewed. */
export function smimeCaAad(caCertDer: Buffer): string {
  return `ca:${certificateFingerprint(caCertDer)}`;
}

function subKey(master: Buffer, purpose: SmimeKeyPurpose): { key: Buffer; kid: string } {
  const key = Buffer.from(hkdfSync('sha256', master, SALT, INFO[purpose], 32));
  return { key, kid: createHash('sha256').update(key).digest('hex').slice(0, 8) };
}

/** Start of every value sealed with the present master key. */
export function currentSmimeKeyPrefix(purpose: SmimeKeyPurpose = 'key'): string {
  return `${PREFIX}:${subKey(primarySecretKey(), purpose).kid}:`;
}

export function sealSmimeKey(pkcs8: Buffer, aad: string, purpose: SmimeKeyPurpose = 'key'): string {
  const { key, kid } = subKey(primarySecretKey(), purpose);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES }).setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(pkcs8), cipher.final()]);
  return [PREFIX, kid, ...[iv, cipher.getAuthTag(), ct].map((b) => b.toString('base64url'))].join(':');
}

/** Opens a stored key; `needsReseal`: sealed with the derived master key while MFA_ENCRYPTION_KEY is set. */
export function openSmimeKey(stored: string, aad: string, purpose: SmimeKeyPurpose = 'key'): { key: KeyObject; needsReseal: boolean } {
  const m = /^smk:v1:([0-9a-f]{8}):([\w-]+):([\w-]+):([\w-]+)$/.exec(stored);
  const [iv, tag, ct] = (m?.slice(2) ?? []).map((p) => Buffer.from(p, 'base64url'));
  // a shortened tag would be accepted by the runtime and is easier to forge
  if (!m || !iv || !tag || !ct || iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new SmimeKeyUnreadableError('malformed');

  let sub = subKey(primarySecretKey(), purpose);
  const needsReseal = sub.kid !== m[1];
  if (needsReseal) {
    if (!explicitSecretKey()) throw new SmimeKeyUnreadableError('wrong-key');
    sub = subKey(fallbackSecretKey(), purpose);
    if (sub.kid !== m[1]) throw new SmimeKeyUnreadableError('wrong-key');
  }
  let pkcs8: Buffer | undefined;
  try {
    const d = createDecipheriv(ALGORITHM, sub.key, iv, { authTagLength: TAG_BYTES }).setAAD(Buffer.from(aad, 'utf8')).setAuthTag(tag);
    pkcs8 = d.update(ct);
    d.final();
    return { key: createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' }), needsReseal };
  } catch {
    throw new SmimeKeyUnreadableError('malformed');
  } finally {
    pkcs8?.fill(0);
  }
}
