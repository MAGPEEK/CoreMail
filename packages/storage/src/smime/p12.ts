/** Stub (docs/plans/smime-security.md 9.5, W2): `.p12` files. */
import type { KeyObject } from 'node:crypto';
import type { OwnKey } from './keys.js';

export class P12Error extends Error {
  constructor(readonly code: 'wrong-password' | 'unreadable' | 'no-key' | 'too-large') {
    super(`.p12 file: ${code}`);
    this.name = 'P12Error';
  }
}

export function readP12(_file: Buffer, _password: string): { privateKey: KeyObject; certDer: Buffer; chainDer: Buffer[] } {
  throw new Error('not implemented');
}

export function writeP12(_key: OwnKey, _caCerts: Buffer[], _password: string): Buffer {
  throw new Error('not implemented');
}
