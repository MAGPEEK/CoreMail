/** Stub (docs/plans/smime-security.md 9.5, W3): opening encrypted and opaque signed mail. */
import type { OwnKey, RecipientId } from './keys.js';

export class SmimeOpenError extends Error {
  readonly code = 'failed';
  constructor() {
    super('S/MIME object cannot be opened');
    this.name = 'SmimeOpenError';
  }
}

export function recipientIds(_cms: Buffer): RecipientId[] {
  throw new Error('not implemented');
}

export function openEnveloped(_cms: Buffer, _key: OwnKey, _id: RecipientId): Buffer {
  throw new Error('not implemented');
}

export function unwrapSigned(_cms: Buffer): Buffer {
  throw new Error('not implemented');
}

export function rsaV15SelfTest(): boolean {
  throw new Error('not implemented');
}
