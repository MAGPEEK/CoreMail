/** Stub (docs/plans/smime-security.md 9.5, W4): certificates offered for acceptance. */
export interface ContactCandidate {
  fingerprint: string;
  signFingerprint: string;
  certDer: Buffer;
  addresses: string[];
  subjectName: string;
  issuerName: string;
  selfSigned: boolean;
  notBefore: Date;
  notAfter: Date;
  capabilities: string[];
  problem: 'expired' | 'not-yet-valid' | 'weak' | 'unsupported-key' | 'sign-only' | 'not-for-email' | null;
}

export async function candidateFromSignedMessage(_raw: Buffer): Promise<ContactCandidate | null> {
  throw new Error('not implemented');
}

export function candidatesFromFile(_file: Buffer): ContactCandidate[] {
  throw new Error('not implemented');
}
