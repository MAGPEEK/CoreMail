/**
 * 12.8: S/MIME decisions of the webmail that are not the reader line (lib/smimeLine.ts): the protection
 * of a mail being written, the recipient marks, the stop dialogs, the attachment paths and the
 * certificate display (docs/plans/smime-security.md 7.2, 9.3, 9.4). Pure — unit-tested.
 */
import { parseRecipient } from './recipients.ts';

export type SmimeMode = 'none' | 'sign' | 'encrypt';
export const SMIME_MODES: readonly SmimeMode[] = ['none', 'sign', 'encrypt'];

export const parseSmimeMode = (v: unknown): SmimeMode | undefined => SMIME_MODES.find((m) => m === v);

/** GET /smime/settings */
export interface SmimeSettings {
  sign: 'default' | 'off' | 'internal' | 'all';
  signDefault: 'off' | 'internal' | 'all';
  autoEncrypt: boolean;
  verifyIncoming: boolean;
}

/** GET /smime/certificate */
export interface OwnCert {
  id: string; fingerprint: string; addresses: string[]; notBefore: string; notAfter: string;
  source: string; status: string; exportedAt: string | null;
}
export interface OwnCertificates { active: OwnCert | null; earlier: OwnCert[]; ca: { fingerprint: string; notAfter: string } | null }

/** GET /smime/contacts */
export interface ContactCert { id: string; address: string; fingerprint: string; trust: string; notAfter: string; acceptedAt: string }

/** POST /smime/contacts/inspect */
export interface CertCandidate {
  fingerprint: string; addresses: string[]; subjectName: string; issuerName: string; selfSigned: boolean;
  notBefore: string; notAfter: string; problem: string | null; current: { fingerprint: string; trust: string } | null;
}

/** POST /smime/recipients */
export interface RecipientStates { own: boolean; recipients: { address: string; state: string; internal: boolean }[] }

export const MAX_STATE_ADDRESSES = 100;

const signSetting = (s: SmimeSettings) => (s.sign === 'default' ? s.signDefault : s.sign);

/**
 * The preset the compose window shows while the user has chosen nothing (7.2). The server decides
 * again when it sends; anything not known yet leaves the preset at "none".
 */
export function presetMode(o: {
  replyToEncrypted: boolean; settings: SmimeSettings | undefined;
  addresses: readonly string[]; states: RecipientStates | undefined;
  /** Bcc, or more recipients than were checked: an unmet default falls back quietly (7.2). */
  noAutoEncrypt?: boolean;
}): SmimeMode {
  if (o.replyToEncrypted) return 'encrypt';
  const { settings, states, addresses } = o;
  if (!settings || !states?.own || addresses.length === 0) return 'none';
  const known = addresses.map((a) => states.recipients.find((r) => r.address.toLowerCase() === a));
  if (settings.autoEncrypt && !o.noAutoEncrypt && known.every((r) => recipientMark(r?.state) === 'ok')) return 'encrypt';
  const sign = signSetting(settings);
  if (sign === 'all') return 'sign';
  return sign === 'internal' && known.every((r) => r?.internal) ? 'sign' : 'none';
}

/**
 * The value that goes with a send. Nothing chosen: the server applies the default, except when
 * encryption is shown, which must never be lowered without a question.
 */
export const modeToSend = (chosen: SmimeMode | undefined, shown: SmimeMode): SmimeMode | undefined =>
  chosen ?? (shown === 'encrypt' ? 'encrypt' : undefined);

/** Whether recipient states are needed at all: never for "Not protected" or "Signed" by choice. */
export function needsRecipientStates(chosen: SmimeMode | undefined, replyToEncrypted: boolean, settings: SmimeSettings | undefined): boolean {
  if (chosen) return chosen === 'encrypt';
  if (replyToEncrypted) return true;
  return !!settings && (settings.autoEncrypt || signSetting(settings) !== 'off');
}

/** Mark of a recipient chip while encryption is chosen; undefined = not known yet (no mark). */
export type RecipientMark = 'ok' | 'missing' | 'expired';

export function recipientMark(state: string | undefined): RecipientMark | undefined {
  if (state === undefined) return undefined;
  if (state === 'expired') return 'expired';
  return state === 'organisation' || state === 'verified' || state === 'accepted' ? 'ok' : 'missing';
}

export const SMIME_STOP_CODES = [
  'SMIME_NO_OWN_CERT', 'SMIME_RECIPIENT_CERT_MISSING', 'SMIME_BCC', 'SMIME_REPLY_PLAIN', 'SMIME_KEYS_UNREADABLE',
] as const;
export type SmimeStopCode = (typeof SMIME_STOP_CODES)[number];
export interface SmimeStop { code: SmimeStopCode; missing: string[] }

/** The stop of a refused send (409 of the contract), or null for every other error. */
export function smimeStopOf(err: unknown): SmimeStop | null {
  const e = err as { code?: unknown; status?: unknown; missing?: unknown } | null;
  const code = SMIME_STOP_CODES.find((c) => c === e?.code);
  if (!code || e?.status !== 409) return null;
  return { code, missing: Array.isArray(e.missing) ? e.missing.filter((a): a is string => typeof a === 'string') : [] };
}

export type StopAction = 'signOnly' | 'removeMissing' | 'sendPlain' | 'sendEncrypted' | 'sendUnprotected';

/** What the stop dialog offers besides "Cancel": the less protected way first, the safe one last. `othersLeft`: a recipient stays when the missing ones are removed. */
export function stopActions(stop: SmimeStop, othersLeft: boolean): StopAction[] {
  switch (stop.code) {
    case 'SMIME_NO_OWN_CERT': return ['sendUnprotected'];
    case 'SMIME_RECIPIENT_CERT_MISSING': return stop.missing.length && othersLeft ? ['signOnly', 'removeMissing'] : ['signOnly'];
    case 'SMIME_BCC': return ['signOnly'];
    case 'SMIME_REPLY_PLAIN': return ['sendPlain', 'sendEncrypted'];
    case 'SMIME_KEYS_UNREADABLE': return [];
  }
}

/** Only these keep the protection: the highlighted button is never one that lowers it. */
export const isSafeStopAction = (a: StopAction): boolean => a === 'removeMissing' || a === 'sendEncrypted';

/** Attachments of a decrypted message have ids "smime:<index>" and are served by the message's parts route. */
export function attachmentPath(mailBase: string, messageId: string, attachmentId: string): string {
  const part = /^smime:(\d{1,6})$/.exec(attachmentId);
  return part
    ? `${mailBase}/messages/${encodeURIComponent(messageId)}/smime-parts/${part[1]}`
    : `/mail/attachments/${attachmentId}`;
}

export const isCertificateFile = (name: string): boolean => /\.(cer|crt|p7b)$/i.test(name.trim());

/** Which certificate and address the accept dialog starts with: the ones the reader line is about. */
export function preselect(
  list: readonly CertCandidate[], fingerprint: string | undefined, address: string | null | undefined,
): { index: number; address: string | undefined } {
  const index = Math.max(0, list.findIndex((c) => c.fingerprint.toLowerCase() === fingerprint?.toLowerCase()));
  return { index, address: list[index]?.addresses.find((a) => a.toLowerCase() === address?.toLowerCase()) };
}

/** SHA-256 fingerprint in groups of four; '' for anything that is not one (then nothing can be accepted). */
export function groupFingerprint(hex: string): string {
  return /^[0-9a-f]{64}$/i.test(hex) ? hex.toUpperCase().match(/.{4}/g)!.join(' ') : '';
}

/** Recipient entries as the addresses POST /smime/recipients takes: valid, lower case, unique, at most 100. */
export function stateAddresses(entries: readonly string[]): string[] {
  const list = entries.map(parseRecipient).filter((r) => r.valid).map((r) => r.address.toLowerCase());
  return [...new Set(list)].slice(0, MAX_STATE_ADDRESSES);
}

/** "Remove these recipients": the entries without the addresses that have no certificate. */
export function withoutAddresses(entries: readonly string[], missing: readonly string[]): string[] {
  const gone = new Set(missing.map((a) => a.toLowerCase()));
  return entries.filter((e) => !gone.has(parseRecipient(e).address.toLowerCase()));
}
