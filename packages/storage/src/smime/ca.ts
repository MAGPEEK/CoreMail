/** Stub (docs/plans/smime-security.md 9.5, W2): the organisation mail CA. */
import type { KeyObject } from 'node:crypto';

export interface MailCa {
  certDer: Buffer;
  privateKey: KeyObject;
  /** earlier certificates of the same key */
  previous: Buffer[];
}

export async function generateCaCertificate(_o: { name: string; domains: string[]; years?: number; key?: KeyObject }): Promise<{ certDer: Buffer; privateKey: KeyObject }> {
  throw new Error('not implemented');
}

export async function issueCertificate(_ca: MailCa, _o: { addresses: string[]; displayName: string; organisation: string; days?: number; crlUrl: string }): Promise<{ certDer: Buffer; privateKey: KeyObject }> {
  throw new Error('not implemented');
}

export function buildCrl(_ca: MailCa, _revoked: { serialHex: string; revokedAt: Date }[], _number: number, _nextUpdate: Date): Buffer {
  throw new Error('not implemented');
}

export async function loadMailCa(): Promise<MailCa | null> {
  throw new Error('not implemented');
}

export function addressesCovered(_addresses: string[], _caDomains: string[]): { covered: string[]; left: string[] } {
  throw new Error('not implemented');
}
