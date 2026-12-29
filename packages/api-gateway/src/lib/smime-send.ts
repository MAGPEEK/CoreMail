/**
 * Protection of a mail sent from the webmail (docs/plans/smime-security.md 7): what is
 * asked for or preset, whether it is possible, and the finished message.
 *
 * An explicit choice is never lowered: what cannot be done is a 409 the client asks about.
 * Only an unmet default sends without protection.
 */
import { X509Certificate } from 'node:crypto';
import {
  prisma, certificateForAddress, contactCertificate, effectiveSendRate, encryptEntity, listContactCertificates, listOwnCertificates, loadMailFlowPolicy, loadSendRateSettings, messageEntity,
  replaceEntity, signEntity, signingKey, SmimeKeyUnreadableError, type OwnCertificate, type OwnKey, type RecipientCert, type SmimeOwner,
} from '@coremail/storage';
import { canonicalAddress, canonicalDomain } from '@coremail/storage/idn';
import { readableMailboxWhere } from './attachment-download.js';
import { canReadFolderOf } from './mailbox-access.js';
import { normalizeMessageId } from './reply-headers.js';
import { isEncryptedMail } from './smime-info.js';

export const SMIME_MODES = ['none', 'sign', 'encrypt'] as const;
export type SmimeMode = (typeof SMIME_MODES)[number];

export interface SmimeSendInput {
  requested: SmimeMode | undefined;
  /** the user agreed to send the quoted text of an encrypted mail unencrypted */
  confirmPlain: boolean;
  userId: string;
  from: string;
  fromOwner: SmimeOwner;
  /** bare addresses */
  to: string[];
  cc: string[];
  bcc: string[];
  /** the answered and the forwarded message: database id or Message-ID */
  inReplyTo: string | undefined;
  forwardOf: string | undefined;
}
export type SmimePlan = { mode: 'none' } | { mode: 'sign' | 'encrypt'; signer: OwnKey; recipients: RecipientCert[] };
export type SmimePlanResult = { ok: true; plan: SmimePlan } | { ok: false; status: 409 | 429; body: { error: string; code: string; missing?: string[]; retryAfter?: number } };

const NONE: SmimePlanResult = { ok: true, plan: { mode: 'none' } };
const TEXTS = {
  SMIME_NO_OWN_CERT: 'The sender mailbox has no certificate',
  SMIME_KEYS_UNREADABLE: 'The certificate keys of this server cannot be read at the moment',
  SMIME_RECIPIENT_CERT_MISSING: 'Some recipients have no certificate',
  SMIME_BCC: 'Bcc is not possible in an encrypted mail',
  SMIME_REPLY_PLAIN: 'The quoted text was encrypted',
};
const refuse = (code: keyof typeof TEXTS, missing?: string[]): SmimePlanResult =>
  ({ ok: false, status: 409, body: { error: TEXTS[code], code, ...(missing ? { missing } : {}) } });

/** Whether the user can read a message `ref` (database id or Message-ID) that is encrypted. */
export async function refersToEncrypted(ref: string | undefined, userId: string): Promise<boolean> {
  const v = ref?.trim();
  if (!v) return false;
  const messageId = v.includes('@') ? normalizeMessageId(v) : null;
  if (v.includes('@') && !messageId) return false;
  const where = messageId ? { messageId: { in: [messageId, messageId.slice(1, -1)] } } : { id: v };
  const select = {
    id: true, folderId: true, smimeMeta: true, bodyText: true, bodyHtml: true,
    attachments: { select: { id: true, mimeType: true, filename: true } },
  } as const;
  const found = await prisma.message.findMany({ where: { ...where, folder: { mailbox: readableMailboxWhere(userId) } }, select, take: 50 });
  // the filter knows only grants on whole mailboxes; a folder may be shared by itself
  const rows = found.length ? found : await prisma.message.findMany({ where, select, take: 50 });
  for (const row of rows) {
    if (await isEncryptedMail(row) && (found.length || await canReadFolderOf(userId, row.folderId))) return true;
  }
  return false;
}

/** Whoever holds the key outside this server (exported, or imported from a file) may read only the older forms. */
const asRecipient = (c: OwnCertificate): RecipientCert => {
  const modern = c.source === 'ISSUED' && c.exportedAt === null;
  return { certDer: c.certDer, gcm: modern, oaep: modern };
};

const usable = (c: OwnCertificate, at = new Date()): boolean => c.status === 'ACTIVE' && c.notBefore <= at && c.notAfter >= at;

/** Can `owner` sign as `from`? Without opening the key. */
export async function hasOwnCertificate(owner: SmimeOwner, from: string): Promise<boolean> {
  return (await listOwnCertificates(owner)).some((c) => usable(c) && c.hasKey && c.addresses.includes(canonicalAddress(from)));
}

/** The domains of this server, canonical. */
async function hostedDomains(): Promise<Set<string>> {
  return new Set((await prisma.domain.findMany({ select: { name: true } })).map((d) => canonicalDomain(d.name)));
}
const isInternal = (address: string, domains: Set<string>): boolean => domains.has(address.slice(address.lastIndexOf('@') + 1));

const HOUR = 3_600_000;
const lookups = new Map<string, { until: number; addresses: Set<string> }>();

/**
 * Whether an address of this server exists and has a certificate is told for as many different
 * addresses an hour as a user may write to. Returns the seconds to wait, 0 = counted.
 * shortcut: counted per process, move it to Redis when several gateways serve the same users.
 */
export async function countLookups(userId: string, addresses: readonly string[]): Promise<number> {
  const { recipientsPerHour } = effectiveSendRate(await loadSendRateSettings(), await loadMailFlowPolicy({ userId }).catch(() => null));
  const now = Date.now();
  for (const [id, w] of lookups) if (w.until <= now) lookups.delete(id);
  const { until, addresses: before } = lookups.get(userId) ?? { until: now + HOUR, addresses: new Set<string>() };
  const after = new Set([...before, ...addresses.map(canonicalAddress)]);
  if (after.size > recipientsPerHour) return Math.ceil((until - now) / 1000);
  lookups.set(userId, { until, addresses: after });
  return 0;
}

async function recipientCerts(userId: string, addresses: string[]): Promise<{ certs: RecipientCert[]; missing: boolean }> {
  const certs: RecipientCert[] = [];
  let missing = false;
  for (const address of addresses) {
    const own = await certificateForAddress(address);
    const cert = own ? asRecipient(own) : await contactCertificate(userId, address);
    if (cert) certs.push(cert);
    else missing = true;
  }
  return { certs, missing };
}

/** The key that signs, with the CA certificate for readers outside in its chain. */
async function signer(i: SmimeSendInput): Promise<OwnKey | null | 'unreadable'> {
  try {
    const key = await signingKey(i.fromOwner, i.from);
    if (key?.source !== 'ISSUED') return key;
    const pem = (await prisma.smimeOrg.findUnique({ where: { id: 'singleton' }, select: { caCertPem: true } }))?.caCertPem;
    const ca = pem ? new X509Certificate(pem) : null;
    return ca && new X509Certificate(key.certDer).verify(ca.publicKey) ? { ...key, chainDer: [ca.raw] } : key;
  } catch (err) {
    if (err instanceof SmimeKeyUnreadableError) return 'unreadable';
    throw err;
  }
}

/** Decides before anything is counted, stored or queued. */
export async function planSmimeSend(i: SmimeSendInput): Promise<SmimePlanResult> {
  const quotesEncrypted = !i.confirmPlain && i.requested !== 'encrypt' && (await refersToEncrypted(i.inReplyTo, i.userId) || await refersToEncrypted(i.forwardOf, i.userId));
  if (quotesEncrypted && i.requested) return refuse('SMIME_REPLY_PLAIN');
  const asked = i.requested ?? (quotesEncrypted ? 'encrypt' : undefined);
  if (asked === 'none') return NONE;

  const [settings, org] = asked ? [null, null] : await Promise.all([
    prisma.smimeSettings.findUnique({ where: { userId: i.userId }, select: { sign: true, autoEncrypt: true } }),
    prisma.smimeOrg.findUnique({ where: { id: 'singleton' }, select: { signDefault: true } }),
  ]);
  const signDefault = settings?.sign ?? org?.signDefault ?? 'internal';
  if (!asked && !settings?.autoEncrypt && signDefault === 'off') return NONE;
  if (asked === 'encrypt' && i.bcc.length) return refuse('SMIME_BCC');

  const key = await signer(i);
  if (key === 'unreadable') return asked ? refuse('SMIME_KEYS_UNREADABLE') : NONE;
  if (!key) return asked ? refuse('SMIME_NO_OWN_CERT') : NONE;

  const addresses = [...new Set([...i.to, ...i.cc, ...i.bcc].map(canonicalAddress))];
  if (asked === 'encrypt') {
    // counted also when all are found: a send refused later (limit, size) has told it without a mail
    const retryAfter = await countLookups(i.userId, addresses);
    if (retryAfter) return { ok: false, status: 429, body: { error: 'Too many recipients looked up', code: 'SMIME_LOOKUP_LIMIT', retryAfter } };
  }
  if (asked === 'encrypt' || (!asked && settings?.autoEncrypt && !i.bcc.length)) {
    const { certs, missing } = await recipientCerts(i.userId, addresses);
    if (!missing) {
      // the sender too, so that every Sent copy opens
      const actor = i.fromOwner.kind === 'shared' ? (await listOwnCertificates({ kind: 'user', id: i.userId })).find((c) => usable(c)) : undefined;
      return { ok: true, plan: { mode: 'encrypt', signer: key, recipients: [...certs, asRecipient(key), ...(actor ? [asRecipient(actor)] : [])] } };
    }
    if (asked) {
      // as the marks say it: a refusal does not tell a hidden mailbox from an unknown address either
      const states = await recipientStates(i.userId, addresses);
      return refuse('SMIME_RECIPIENT_CERT_MISSING', states.filter((r) => r.state === 'missing' || r.state === 'expired').map((r) => r.address));
    }
  }
  const domains = asked || signDefault !== 'internal' ? null : await hostedDomains();
  if (!asked && signDefault !== 'all' && !(domains && addresses.every((a) => isInternal(a, domains)))) return NONE;
  return { ok: true, plan: { mode: 'sign', signer: key, recipients: [] } };
}

/**
 * The finished message; unchanged for 'none'. Synchronous on purpose: encrypting takes a
 * multiple of the message in memory, so only one is worked on at a time.
 */
export function applySmimePlan(rawMessage: Buffer, plan: SmimePlan, at: Date): Buffer {
  if (plan.mode === 'none') return rawMessage;
  const signed = signEntity(messageEntity(rawMessage), plan.signer, plan.signer.chainDer, at);
  return replaceEntity(rawMessage, plan.mode === 'encrypt' ? encryptEntity(signed, plan.recipients) : signed);
}

export type RecipientState = 'organisation' | 'verified' | 'accepted' | 'expired' | 'missing';

/** `internal`: an address of a hosted domain, whether or not it has a certificate. A hidden mailbox looks like an unknown address. */
export async function recipientStates(userId: string, addresses: string[]): Promise<{ address: string; state: RecipientState; internal: boolean }[]> {
  const domains = await hostedDomains();
  const contacts = new Set((await listContactCertificates(userId)).map((c) => c.address));
  const out: { address: string; state: RecipientState; internal: boolean }[] = [];
  for (const address of addresses) {
    const canonical = canonicalAddress(address);
    const own = await certificateForAddress(canonical, new Date(), userId);
    const contact = own ? null : await contactCertificate(userId, canonical);
    const state = own ? 'organisation' : contact ? (contact.trust === 'VERIFIED' ? 'verified' : 'accepted') : contacts.has(canonical) ? 'expired' : 'missing';
    out.push({ address, state, internal: isInternal(canonical, domains) });
  }
  return out;
}
