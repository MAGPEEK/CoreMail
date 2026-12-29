/** Stub (docs/plans/smime-security.md 9.5, W3): signing and encrypting. */
import type { OwnKey } from './keys.js';

export interface RecipientCert {
  certDer: Buffer;
  /** reads AES-256-GCM */
  gcm: boolean;
  /** reads RSA-OAEP with SHA-256 */
  oaep: boolean;
}

export function signEntity(_entity: Buffer, _key: OwnKey, _extraCerts: Buffer[], _at: Date): Buffer {
  throw new Error('not implemented');
}

export function encryptEntity(_entity: Buffer, _recipients: readonly RecipientCert[]): Buffer {
  throw new Error('not implemented');
}

export function replaceEntity(_rawMessage: Buffer, _entity: Buffer): Buffer {
  throw new Error('not implemented');
}

export function messageEntity(_rawMessage: Buffer): Buffer {
  throw new Error('not implemented');
}
