/**
 * S/MIME administration (docs/plans/smime-security.md 2 and 9.3): the organisation's mail
 * CA, the certificates of the mailboxes, the revocation list, import and export. Used by
 * routes/admin/smime.ts (roles, scope, MFA) and the maintenance run (smime-jobs.ts).
 *
 * Several gateways may work at the same time: every change of the CA and every new
 * revocation list is a conditional update. What a crash leaves half done (a revocation
 * without a new list, a deleted CA whose certificates still count) the next run finishes.
 */
import { X509Certificate } from 'node:crypto';
import { createLogger } from '@coremail/core';
import {
  activateCertificate, addressesCovered, buildCrl, candidatesFromFile, certificateFingerprint, generateCaCertificate, getOwnCertificate,
  issueCertificate, listOwnCertificates, loadKey, loadMailCa, MailCaError, markExported, P12Error, parseCert, prisma, readP12, revokeCertificate,
  rsaV15SelfTest, sealSmimeKey, smimeCaAad, SmimeKeyStoreError, SmimeKeyUnreadableError, smimeKeysReadable, wipeKey, writeP12, type OwnCertificate, type SmimeOwner,
} from '@coremail/storage';
import { canonicalAddress, canonicalDomain } from '@coremail/storage/idn';
import { notifySecurityEvent } from '@coremail/storage/auth';
import { audit, auditNow, type AuditEntry } from './audit.js';
import { notifyMailboxInbox } from './internal-notify.js';

const log = createLogger('api:smime');

const DAY = 86_400_000;
const CERT_DAYS = 730;
const RENEW_BEFORE = 30 * DAY;
const CRL_VALID = 7 * DAY;
const CRL_RENEW_AFTER = DAY;
/** A revocation this close to the last list may be missing in it (clocks of several gateways). */
const CRL_MARGIN = 5 * 60_000;
/** More addresses are not read back from a certificate (storage cms-verify.ts). */
const MAX_ADDRESSES = 500;
export const P12_MIN_PASSWORD = 12;

/** Answered as `{ error, code }`. */
export class SmimeAdminError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'SmimeAdminError';
  }
}
export const noCa = (status = 409) => new SmimeAdminError(status, 'NO_CA', 'There is no mail CA');
const notUsable = (message: string) => new SmimeAdminError(422, 'CERT_NOT_USABLE', message);

/** Who did it, for the audit log. */
export type Actor = Pick<AuditEntry, 'actorId' | 'actorEmail' | 'ipAddress' | 'userAgent' | 'requestId'>;
export const SYSTEM: Actor = { actorEmail: 'system' };

// ── the organisation ─────────────────────────────────────────────────────────

const SINGLETON = { id: 'singleton' } as const;
const org = () => prisma.smimeOrg.findUnique({ where: SINGLETON });
const ensureOrg = () => prisma.smimeOrg.upsert({ where: SINGLETON, create: SINGLETON, update: {} });

export type OrgSettings = { autoIssue?: boolean | undefined; signDefault?: 'off' | 'internal' | 'all' | undefined };

export async function smimeSettings(): Promise<{ hasCa: boolean; autoIssue: boolean; signDefault: string }> {
  const o = await org();
  return { hasCa: !!o?.caCertPem, autoIssue: o?.autoIssue ?? true, signDefault: o?.signDefault ?? 'internal' };
}

export async function updateSmimeSettings(patch: OrgSettings, actor: Actor): Promise<void> {
  const { autoIssue, signDefault } = await ensureOrg();
  const before = { autoIssue, signDefault };
  const data = { ...(patch.autoIssue !== undefined ? { autoIssue: patch.autoIssue } : {}), ...(patch.signDefault !== undefined ? { signDefault: patch.signDefault } : {}) };
  await prisma.smimeOrg.update({ where: SINGLETON, data });
  audit({ ...actor, action: 'smime.settings.update', targetType: 'settings', targetId: 'smime', targetName: 'S/MIME', changes: { before, after: { ...before, ...data } } });
}

const hostedDomains = async (): Promise<string[]> =>
  [...new Set((await prisma.domain.findMany({ select: { name: true } })).map((d) => canonicalDomain(d.name)))].sort();

/** Answer of GET /admin/smime. */
export async function smimeOverview() {
  const now = new Date();
  const [o, domains, keys, users, shared, withCertificate] = await Promise.all([
    org(), hostedDomains(), smimeKeysReadable(),
    prisma.user.count({ where: { active: true } }), prisma.sharedMailbox.count({ where: { active: true } }),
    prisma.smimeKey.count({
      where: { status: 'ACTIVE', notBefore: { lte: now }, notAfter: { gte: now }, OR: [{ user: { active: true } }, { shared: { active: true } }] },
    }),
  ]);
  return {
    ca: o?.caCertPem ? {
      name: o.caName, fingerprint: certificateFingerprint(new X509Certificate(o.caCertPem).raw), notAfter: o.caNotAfter,
      domains: o.caDomains, uncoveredDomains: domains.filter((d) => !o.caDomains.includes(d)),
    } : null,
    autoIssue: o?.autoIssue ?? true, signDefault: o?.signDefault ?? 'internal',
    keys, rsaV15: rsaV15SelfTest(),
    mailboxes: { total: users + shared, withCertificate },
  };
}

type NewCa = Awaited<ReturnType<typeof generateCaCertificate>>;
function caColumns({ certDer, privateKey }: NewCa, domains: string[]) {
  const cert = new X509Certificate(certDer);
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' });
  try {
    return { caCertPem: cert.toString(), caKeyEnc: sealSmimeKey(pkcs8, smimeCaAad(certDer), 'ca'), caDomains: domains, caNotAfter: new Date(cert.validTo) };
  } finally {
    pkcs8.fill(0);
  }
}

async function caDomains(): Promise<string[]> {
  const domains = await hostedDomains();
  if (domains.length === 0) throw new SmimeAdminError(409, 'NO_DOMAINS', 'No mail domain is set up');
  return domains;
}

function auditCa(action: 'create' | 'renew' | 'delete', name: string, certPem: string, domains: string[], actor: Actor): void {
  audit({
    ...actor, action: `smime.ca.${action}`, targetType: 'settings', targetId: 'smime', targetName: name,
    changes: { fingerprint: certificateFingerprint(new X509Certificate(certPem).raw), domains },
  });
}

export async function createCa(name: string, actor: Actor): Promise<void> {
  const exists = () => new SmimeAdminError(409, 'CA_EXISTS', 'There is already a mail CA');
  if ((await ensureOrg()).caCertPem) throw exists(); // before the slow key
  const domains = await caDomains();
  const ca = caColumns(await generateCaCertificate({ name, domains }), domains);
  // crlNumber goes on rising: a new CA of the same name must not publish lower numbers
  const { count } = await prisma.smimeOrg.updateMany({ where: { ...SINGLETON, caCertPem: null }, data: { ...ca, caName: name, caPreviousPem: [] } });
  if (count === 0) throw exists();
  auditCa('create', name, ca.caCertPem, domains, actor);
  await rebuildCrlQuietly();
}

/** Same key, same name, the present domains: certificates issued before stay valid. */
export async function renewCa(actor: Actor): Promise<void> {
  const [o, old] = [await org(), await loadMailCa()];
  if (!o?.caCertPem || !o.caName || !old) throw noCa(404);
  const domains = await caDomains();
  const ca = caColumns(await generateCaCertificate({ name: o.caName, domains, key: old.privateKey }), domains);
  const { count } = await prisma.smimeOrg.updateMany({
    where: { ...SINGLETON, caCertPem: o.caCertPem }, data: { ...ca, caPreviousPem: [...o.caPreviousPem, o.caCertPem] },
  });
  if (count > 0) { auditCa('renew', o.caName, ca.caCertPem, domains, actor); return; }
  if (!(await org())?.caCertPem) throw noCa(404); // deleted meanwhile; else another admin renewed it just now
}

export async function deleteCa(confirmName: string, actor: Actor): Promise<void> {
  const o = await org();
  if (!o?.caCertPem || !o.caName) throw noCa(404);
  if (confirmName.trim() !== o.caName) throw new SmimeAdminError(400, 'NAME_MISMATCH', 'The name does not match');
  // first the CA, then its certificates: a certificate being issued right now looks for the CA afterwards
  const { count } = await prisma.smimeOrg.updateMany({
    where: { ...SINGLETON, caName: o.caName, caCertPem: { not: null } }, // a renewal meanwhile changes nothing
    data: { caCertPem: null, caPreviousPem: [], caKeyEnc: null, caName: null, caDomains: [], caNotAfter: null, crlDer: null, crlThisUpdate: null },
  });
  if (count === 0) throw noCa(404);
  auditCa('delete', o.caName, o.caCertPem, o.caDomains, actor);
  await revokeAllIssued();
}

/** The CA is gone: none of its certificates counts any more. */
export async function revokeAllIssued(): Promise<void> {
  const rows = await prisma.smimeKey.findMany({ where: { source: 'ISSUED', status: { not: 'REVOKED' } }, select: { id: true } });
  for (const { id } of rows) await revokeCertificate(id, 'ca-deleted');
}

// ── revocation list ──────────────────────────────────────────────────────────

const REVOKED_ISSUED = { status: 'REVOKED', source: 'ISSUED' } as const; // an imported one is revoked by its own CA

export async function crlDue(now = Date.now()): Promise<boolean> {
  const o = await prisma.smimeOrg.findUnique({ where: SINGLETON, select: { caCertPem: true, crlThisUpdate: true } });
  if (!o?.caCertPem) return false;
  if (!o.crlThisUpdate || now - o.crlThisUpdate.getTime() > CRL_RENEW_AFTER) return true;
  return !!(await prisma.smimeKey.findFirst({
    where: { ...REVOKED_ISSUED, notAfter: { gte: new Date(now) }, revokedAt: { gte: new Date(o.crlThisUpdate.getTime() - CRL_MARGIN) } }, select: { id: true },
  }));
}

/**
 * Signs and publishes a new list. The number is read before the revocations and written
 * only while it is still the same: numbers rise by one, and no list lacks a revocation
 * that was in the database when its predecessor was published.
 */
export async function rebuildCrl(): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const o = await prisma.smimeOrg.findUnique({ where: SINGLETON, select: { caCertPem: true, crlNumber: true } });
    const ca = await loadMailCa();
    if (!o?.caCertPem || !ca) return;
    const now = new Date();
    const rows = await prisma.smimeKey.findMany({ where: { ...REVOKED_ISSUED, notAfter: { gte: now } }, select: { certDer: true, revokedAt: true } });
    const caKey = new X509Certificate(ca.certDer).publicKey;
    const revoked = rows.flatMap(({ certDer, revokedAt }) => {
      const cert = new X509Certificate(certDer);
      return cert.verify(caKey) ? [{ serialHex: cert.serialNumber, revokedAt: revokedAt ?? now }] : []; // not those of a deleted CA
    });
    const { count } = await prisma.smimeOrg.updateMany({
      where: { ...SINGLETON, caCertPem: o.caCertPem, crlNumber: o.crlNumber },
      data: { crlNumber: o.crlNumber + 1, crlDer: buildCrl(ca, revoked, o.crlNumber + 1, new Date(now.getTime() + CRL_VALID)), crlThisUpdate: now },
    });
    if (count > 0) return;
  }
  throw new Error('revocation list: too many concurrent changes');
}

/** The revocation itself already counts; a list that cannot be made now is made by the next maintenance run. */
export async function rebuildCrlQuietly(): Promise<void> {
  await rebuildCrl().catch((err: unknown) => log.error({ code: errorCode(err) }, 'S/MIME revocation list could not be made'));
}

/** For the log: never the message of a database error, it can quote the values. */
export const errorCode = (err: unknown): string => String((err as { code?: unknown }).code ?? (err as Error).name);

// ── mailboxes ────────────────────────────────────────────────────────────────

export interface SmimeBox {
  owner: SmimeOwner;
  email: string;
  displayName: string;
  active: boolean;
  /** null: shared mailbox */
  role: string | null;
  /** primary address first, canonical */
  addresses: string[];
}

export async function loadBox(owner: SmimeOwner): Promise<SmimeBox | null> {
  const select = { email: true, displayName: true, active: true, aliases: { where: { active: true }, select: { address: true } } } as const;
  const row = owner.kind === 'user'
    ? await prisma.user.findUnique({ where: { id: owner.id }, select: { ...select, role: true } })
    : await prisma.sharedMailbox.findUnique({ where: { id: owner.id }, select });
  if (!row) return null;
  const { email, displayName, active, aliases } = row;
  return {
    owner, email, displayName, active, role: 'role' in row ? String(row.role) : null,
    addresses: [...new Set([email, ...aliases.map((a) => a.address).sort()].map(canonicalAddress))],
  };
}

type PlanCertificate = Pick<OwnCertificate, 'id' | 'status' | 'source' | 'addresses' | 'notBefore' | 'notAfter'>;

/**
 * What the maintenance run does for a mailbox. `ca: null`: nothing may be issued.
 *
 *   revoke  certificates naming an address that is not the mailbox's any more (it may go to somebody else)
 *   issue   none valid, one of ours that ends soon, lacks an address or names a lost one. An imported
 *           certificate is replaced only when it does not count any more: ours is worth less outside.
 */
export function certificatePlan(
  box: Pick<SmimeBox, 'active' | 'addresses'>, certs: readonly PlanCertificate[], ca: { domains: string[]; notAfter: Date } | null, now = Date.now(),
): { issue: boolean; revoke: string[] } {
  const stale = certs.filter((c) => c.status !== 'REVOKED' && c.notAfter.getTime() > now && c.addresses.some((a) => !box.addresses.includes(a)));
  const plan = (issue: boolean) => ({ issue, revoke: stale.map((c) => c.id) });
  const wanted = ca ? wantedAddresses(box, ca.domains) : [];
  if (!ca || !box.active || wanted.length === 0 || ca.notAfter.getTime() <= now) return plan(false);

  const active = certs.find((c) => c.status === 'ACTIVE');
  if (!active || stale.includes(active) || active.notBefore.getTime() > now || active.notAfter.getTime() <= now) return plan(true);
  if (active.source === 'IMPORTED') return plan(false);
  if (wanted.some((a) => !active.addresses.includes(a))) return plan(true);
  // never valid longer than the CA: near its end a new certificate would gain nothing, every 15 minutes
  const newEnd = Math.min(now + CERT_DAYS * DAY, ca.notAfter.getTime());
  return plan(active.notAfter.getTime() - now <= RENEW_BEFORE && newEnd > active.notAfter.getTime() + DAY);
}

const wantedAddresses = (box: Pick<SmimeBox, 'addresses'>, domains: string[]): string[] => addressesCovered(box.addresses, domains).covered.slice(0, MAX_ADDRESSES);

function auditCertificate(action: 'issue' | 'renew' | 'import' | 'revoke' | 'export' | 'delete', box: Pick<SmimeBox, 'owner' | 'email'>, cert: Pick<OwnCertificate, 'fingerprint' | 'addresses'>, actor: Actor, extra: Record<string, unknown> = {}): AuditEntry {
  return {
    ...actor, action: `smime.key.${action}`, targetType: 'mailbox', targetId: box.owner.id, targetName: box.email,
    changes: { fingerprint: cert.fingerprint, addresses: cert.addresses, ...extra },
  };
}

async function revokeStale(box: SmimeBox, ids: readonly string[], certs: readonly OwnCertificate[], actor: Actor): Promise<void> {
  let list = false;
  for (const cert of certs.filter((c) => ids.includes(c.id))) {
    await revokeCertificate(cert.id, 'address-changed');
    audit(auditCertificate('revoke', box, cert, actor, { reason: 'address-changed' }));
    list ||= cert.source === 'ISSUED';
  }
  if (list) await rebuildCrlQuietly();
}

/**
 * Deactivated mailboxes: nobody signs in their name any more. The keys stay, old mail is readable; the maintenance issues a
 * new certificate after the reactivation. Imported ones only rest (storage recordInactivity): a revoked one cannot be imported again.
 */
export async function revokeInactiveBoxes(): Promise<void> {
  const box = { select: { id: true, email: true } };
  const rows = await prisma.smimeKey.findMany({
    where: { source: 'ISSUED', status: { not: 'REVOKED' }, notAfter: { gte: new Date() }, OR: [{ user: { active: false } }, { shared: { active: false } }] },
    select: { id: true, fingerprint: true, addresses: true, user: box, shared: box },
  });
  const reason = 'mailbox-deactivated';
  for (const { id, user, shared, ...cert } of rows) {
    await revokeCertificate(id, reason);
    const { email, id: owner } = (user ?? shared)!;
    audit(auditCertificate('revoke', { owner: { kind: user ? 'user' : 'shared', id: owner }, email }, cert, SYSTEM, { reason }));
  }
}

/** A new key and certificate; the active one becomes SUPERSEDED. null: another certificate became active meanwhile (`unlessChanged`). */
async function issue(box: SmimeBox, certs: readonly OwnCertificate[], actor: Actor, unlessChanged: boolean): Promise<OwnCertificate | null> {
  const [o, ca] = [await org(), await loadMailCa()];
  if (!o?.caCertPem || !ca) throw noCa();
  if (!box.active) throw new SmimeAdminError(409, 'MAILBOX_INACTIVE', 'The mailbox is deactivated');
  const addresses = wantedAddresses(box, o.caDomains);
  if (addresses.length === 0) throw new SmimeAdminError(409, 'ADDRESS_NOT_COVERED', 'The CA certificate does not cover an address of the mailbox');
  const host = (await prisma.serverSettings.findUnique({ where: SINGLETON, select: { publicHostname: true } }))?.publicHostname || 'mail.local';

  const made = await issueCertificate(ca, {
    addresses, displayName: box.displayName, organisation: o.caName ?? '', days: CERT_DAYS, crlUrl: `http://${host}/pki/mail-ca.crl`,
  });
  const before = certs.find((c) => c.status === 'ACTIVE');
  // the key took a while: an import of that time is not replaced
  if (unlessChanged && (await listOwnCertificates(box.owner)).find((c) => c.status === 'ACTIVE')?.id !== before?.id) return null;
  const cert = await activateCertificate(box.owner, { ...made, chainDer: [], source: 'ISSUED' }, 'supersede');

  const present = (await org())?.caCertPem;
  if (!present || !new X509Certificate(cert.certDer).verify(new X509Certificate(present).publicKey)) {
    await revokeCertificate(cert.id, 'ca-deleted');
    throw noCa();
  }
  audit(auditCertificate(before ? 'renew' : 'issue', box, cert, actor));
  return cert;
}

/** POST …/issue: issue or renew now. */
export async function issueNow(box: SmimeBox, actor: Actor): Promise<OwnCertificate> {
  const certs = await listOwnCertificates(box.owner);
  const cert = await issue(box, certs, actor, false);
  await revokeStale(box, certificatePlan(box, certs, null).revoke, certs, actor);
  return cert!;
}

/** One mailbox of the maintenance run. Returns whether a certificate was issued. */
export async function maintainMailbox(owner: SmimeOwner, mayIssue: boolean): Promise<boolean> {
  const box = await loadBox(owner);
  if (!box) return false;
  const [o, certs] = [await org(), await listOwnCertificates(owner)];
  const plan = certificatePlan(box, certs, mayIssue && o?.caCertPem && o.caNotAfter ? { domains: o.caDomains, notAfter: o.caNotAfter } : null);
  try {
    return plan.issue && (await issue(box, certs, SYSTEM, true)) !== null;
  } finally {
    await revokeStale(box, plan.revoke, certs, SYSTEM);
  }
}

/** Answer of GET …/mailboxes/:id. */
export async function mailboxCertificates(box: SmimeBox) {
  const [o, certs] = [await org(), await listOwnCertificates(box.owner)];
  const active = certs.find((c) => c.status === 'ACTIVE');
  return {
    active: active ? certificateView(active) : null,
    earlier: certs.filter((c) => c !== active).map(certificateView),
    uncoveredAddresses: o?.caCertPem ? addressesCovered(box.addresses, o.caDomains).left : [],
  };
}

export const certificateView = (c: OwnCertificate) => ({
  id: c.id, fingerprint: c.fingerprint, addresses: c.addresses, notBefore: c.notBefore, notAfter: c.notAfter,
  source: c.source, status: c.status, exportedAt: c.exportedAt, hasKey: c.hasKey,
});

const KU_SIGN = 0x80 | 0x40; // digitalSignature | nonRepudiation

/**
 * The certificate of the file becomes the active one. Whoever stands in smime_keys is
 * "trusted" for this server, so the certificate may name no address of anybody else.
 */
export async function importCertificate(box: SmimeBox, file: Buffer, password: string, actor: Actor): Promise<OwnCertificate> {
  if (!box.active) throw new SmimeAdminError(409, 'MAILBOX_INACTIVE', 'The mailbox is deactivated');
  let p12: ReturnType<typeof readP12>;
  try {
    p12 = readP12(file, password);
  } catch (err) {
    if (err instanceof P12Error) throw new SmimeAdminError(422, `P12_${err.code.toUpperCase().replaceAll('-', '_')}`, err.message);
    throw err;
  }
  const cert = parseCert(p12.certDer);
  const usable = candidatesFromFile(p12.certDer)[0]; // kind and strength of the key, e-mail, encryption, dates
  if (!cert || !usable || usable.problem || cert.ca || cert.weak || (cert.keyUsage !== null && !(cert.keyUsage & KU_SIGN))) {
    throw notUsable(`The certificate cannot be used for mail${usable?.problem ? ` (${usable.problem})` : ''}`);
  }
  if (usable.addresses.length === 0 || usable.addresses.some((a) => !box.addresses.includes(a))) {
    throw new SmimeAdminError(422, 'ADDRESS_MISMATCH', 'The certificate must name only addresses of the mailbox');
  }
  const certs = await listOwnCertificates(box.owner);
  const active = await activateCertificate(box.owner, { ...p12, source: 'IMPORTED' }, 'supersede').catch((err: unknown) => {
    if (err instanceof SmimeKeyStoreError && err.code !== 'no-owner') throw notUsable('The certificate belongs to another mailbox or was revoked');
    throw err;
  });
  audit(auditCertificate('import', box, active, actor));
  await revokeStale(box, certificatePlan(box, certs, null).revoke, certs, actor);
  return active;
}

// ── one certificate ──────────────────────────────────────────────────────────

export async function revokeKey(box: SmimeBox, cert: OwnCertificate, reason: string, actor: Actor): Promise<OwnCertificate> {
  if (cert.status === 'REVOKED') throw new SmimeAdminError(409, 'ALREADY_REVOKED', 'The certificate is already revoked');
  await revokeCertificate(cert.id, reason);
  audit(auditCertificate('revoke', box, cert, actor, { reason }));
  if (cert.source === 'ISSUED') await rebuildCrlQuietly();
  return (await getOwnCertificate(cert.id)) ?? cert;
}

export async function deleteKey(box: SmimeBox, cert: OwnCertificate, actor: Actor): Promise<OwnCertificate> {
  if (cert.status === 'ACTIVE') throw new SmimeAdminError(409, 'KEY_ACTIVE', 'The key is in use');
  await wipeKey(cert.id);
  audit(auditCertificate('delete', box, cert, actor));
  return (await getOwnCertificate(cert.id)) ?? cert;
}

/** The audit entry of an export that was refused. */
export function auditExportRefused(box: SmimeBox, cert: OwnCertificate, code: string, actor: Actor): void {
  audit({ ...auditCertificate('export', box, cert, actor), success: false, errorMsg: code });
}

/** The .p12 with key, certificate and CA certificate. Nothing leaves the server before the audit entry is written. */
export async function exportKey(box: SmimeBox, cert: OwnCertificate, password: string, actor: Actor): Promise<Buffer> {
  if ([...password].length < P12_MIN_PASSWORD) throw new SmimeAdminError(400, 'WEAK_PASSWORD', `The password needs at least ${P12_MIN_PASSWORD} characters`);
  if (!cert.hasKey) throw new SmimeAdminError(409, 'KEY_WIPED', 'The key was deleted');
  const caPem = (await org())?.caCertPem;
  const ca = caPem ? new X509Certificate(caPem) : null;
  const file = writeP12(await loadKey(cert.id), ca && new X509Certificate(cert.certDer).verify(ca.publicKey) ? [ca.raw] : [], password);
  await auditNow(auditCertificate('export', box, cert, actor));
  await markExported(cert.id);
  void notifyExport(box, cert).catch((err: unknown) => log.error({ code: errorCode(err), mailbox: box.owner.id }, 'S/MIME export notice failed'));
  return file;
}

async function notifyExport(box: SmimeBox, cert: OwnCertificate): Promise<void> {
  const subject = 'Your mail certificate was exported by an administrator';
  const bodyText = `An administrator exported the certificate of ${box.email} together with its private key on ${new Date().toUTCString()}.\n\n`
    + `Fingerprint (SHA-256): ${cert.fingerprint.toUpperCase().match(/../g)!.join(':')}\n\n`
    + 'Whoever has the file and its password can read encrypted mail to this mailbox and sign in its name.';
  if (box.owner.kind === 'user') return notifySecurityEvent({ userId: box.owner.id, subject, bodyText });
  const [mailbox, settings] = await Promise.all([
    prisma.mailbox.findFirst({ where: { sharedBoxId: box.owner.id }, select: { id: true } }),
    prisma.serverSettings.findUnique({ where: SINGLETON, select: { publicHostname: true } }),
  ]);
  if (mailbox) await notifyMailboxInbox(mailbox.id, { fromName: 'Security', fromAddr: `system@${settings?.publicHostname || 'localhost'}`, subject, bodyText });
}

/** `{ status, code, message }` of an expected failure; null: an error of the server. */
export function smimeFailure(err: unknown): { status: number; code: string; message: string } | null {
  if (err instanceof SmimeAdminError) return err;
  if (err instanceof SmimeKeyUnreadableError) return { status: 409, code: 'SMIME_KEYS_UNREADABLE', message: 'The stored keys cannot be opened with the present master key' };
  if (err instanceof MailCaError) {
    if (err.code === 'expired') return { status: 409, code: 'NO_CA', message: 'The CA certificate has expired; renew it first' };
    if (err.code === 'domains') return { status: 409, code: 'NO_DOMAINS', message: 'A domain name cannot stand in a certificate' };
    if (err.code === 'addresses') return { status: 409, code: 'ADDRESS_NOT_COVERED', message: 'The CA certificate does not cover the addresses' };
  }
  if (err instanceof SmimeKeyStoreError) {
    if (err.code === 'no-owner') return { status: 404, code: 'NOT_FOUND', message: 'Not found' };
    if (err.code === 'no-key') return { status: 409, code: 'KEY_WIPED', message: 'The key was deleted' };
  }
  return null;
}
