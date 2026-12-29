/**
 * Certificates of the mailboxes with their private keys (table smime_keys,
 * docs/plans/smime-security.md 5). Every write of the table goes through this file.
 *
 *   - At most one ACTIVE row per owner: activateCertificate() locks the owner's row first.
 *   - A replaced or revoked certificate keeps its key: older mail stays readable.
 *   - A row without owner belongs to a deleted mailbox: its key is not opened any more.
 *
 * signingKey, decryptionKey and loadKey throw SmimeKeyUnreadableError when the stored key
 * does not open (master key changed, damaged value).
 */
import { X509Certificate, type KeyObject } from 'node:crypto';
import type { Prisma, SmimeKey } from '@prisma/client';
import { addressVariants, canonicalAddress } from '../idn.js';
import { GAL_VISIBLE_WHERE } from '../gal-visible.js';
import { prisma } from '../prisma/index.js';
import { parseCert } from './cms-verify.js';
import {
  certificateFingerprint, currentSmimeKeyPrefix, openSmimeKey, sealSmimeKey, smimeCaAad, smimeKeyAad,
  SmimeKeyUnreadableError, type SmimeKeyPurpose,
} from './key-crypto.js';

export type SmimeOwner = { kind: 'user' | 'shared'; id: string };

export interface OwnCertificate {
  id: string;
  /** null: the mailbox was deleted */
  owner: SmimeOwner | null;
  addresses: string[];
  certDer: Buffer;
  chainDer: Buffer[];
  fingerprint: string;
  source: 'ISSUED' | 'IMPORTED';
  status: 'ACTIVE' | 'SUPERSEDED' | 'REVOKED';
  notBefore: Date;
  notAfter: Date;
  revokedAt: Date | null;
  exportedAt: Date | null;
  hasKey: boolean;
}

export interface OwnKey extends OwnCertificate {
  privateKey: KeyObject;
}

/** How a CMS recipient entry names a certificate: {@link issuerSerialId}, or the key identifier in lower-case hex. */
export type RecipientId = { issuerSerial: string } | { subjectKeyId: string };

export class SmimeKeyStoreError extends Error {
  /**
   * no-owner              the mailbox does not exist
   * certificate-invalid   the certificate cannot be read or does not belong to the key
   * certificate-in-use    the certificate is stored for another mailbox, or was revoked
   * no-key                unknown id, wiped key or deleted mailbox
   */
  constructor(readonly code: 'no-owner' | 'certificate-invalid' | 'certificate-in-use' | 'no-key') {
    super(`S/MIME key store: ${code}`);
    this.name = 'SmimeKeyStoreError';
  }
}

/** `issuerDer`: the issuer name exactly as encoded; `serial`: content bytes of the serial number. */
export function issuerSerialId(issuerDer: Buffer, serial: Buffer): string {
  return `${issuerDer.toString('base64')}:${serial.toString('hex').replace(/^(00)+(?=.)/, '')}`;
}

const ownerWhere = (owner: SmimeOwner): { userId: string } | { sharedMailboxId: string } =>
  (owner.kind === 'user' ? { userId: owner.id } : { sharedMailboxId: owner.id });

const HAS_OWNER: Prisma.SmimeKeyWhereInput = { OR: [{ userId: { not: null } }, { sharedMailboxId: { not: null } }] };
const NO_OWNER = { userId: null, sharedMailboxId: null };

const usableAt = (at: Date) => ({ status: 'ACTIVE', notBefore: { lte: at }, notAfter: { gte: at } }) as const;

function ownerOf(row: Pick<SmimeKey, 'userId' | 'sharedMailboxId'>): SmimeOwner | null {
  if (row.userId) return { kind: 'user', id: row.userId };
  return row.sharedMailboxId ? { kind: 'shared', id: row.sharedMailboxId } : null;
}

// field by field: the encrypted key never leaves this file
function toCertificate(row: SmimeKey): OwnCertificate {
  return {
    id: row.id, owner: ownerOf(row), addresses: row.addresses, certDer: row.certDer, chainDer: row.chainDer,
    fingerprint: row.fingerprint, source: row.source, status: row.status, notBefore: row.notBefore, notAfter: row.notAfter,
    revokedAt: row.revokedAt, exportedAt: row.exportedAt, hasKey: row.keyEnc !== null,
  };
}

function toOwnKey(row: SmimeKey | null): OwnKey {
  const owner = row && ownerOf(row);
  if (!owner || !row.keyEnc) throw new SmimeKeyStoreError('no-key');
  return { ...toCertificate(row), privateKey: openSmimeKey(row.keyEnc, smimeKeyAad(owner, row.certDer)).key };
}

function seal(key: KeyObject, aad: string, purpose: SmimeKeyPurpose = 'key'): string {
  const pkcs8 = key.export({ type: 'pkcs8', format: 'der' });
  try {
    return sealSmimeKey(pkcs8, aad, purpose);
  } finally {
    pkcs8.fill(0);
  }
}

/** Primary address and active aliases, canonical; empty for an unknown mailbox. */
export async function ownerAddresses(owner: SmimeOwner): Promise<string[]> {
  const args = {
    where: { id: owner.id },
    select: { email: true, aliases: { where: { active: true }, select: { address: true } } },
  } as const;
  const row = owner.kind === 'user' ? await prisma.user.findUnique(args) : await prisma.sharedMailbox.findUnique(args);
  return row ? [...new Set([row.email, ...row.aliases.map((a) => a.address)].map(canonicalAddress))] : [];
}

export async function ownerOfMailbox(mailboxId: string): Promise<SmimeOwner | null> {
  const box = await prisma.mailbox.findUnique({ where: { id: mailboxId }, select: { userId: true, sharedBoxId: true } });
  return box && ownerOf({ userId: box.userId, sharedMailboxId: box.sharedBoxId });
}

/** Newest first. */
export async function listOwnCertificates(owner: SmimeOwner): Promise<OwnCertificate[]> {
  return (await prisma.smimeKey.findMany({ where: ownerWhere(owner), orderBy: { createdAt: 'desc' } })).map(toCertificate);
}

/** Also of a deleted mailbox (`owner: null`). */
export async function getOwnCertificate(id: string): Promise<OwnCertificate | null> {
  const row = await prisma.smimeKey.findUnique({ where: { id } });
  return row && toCertificate(row);
}

/** The key the mailbox signs with as `from`: active, valid and made out to that address. */
export async function signingKey(owner: SmimeOwner, from: string, at = new Date()): Promise<OwnKey | null> {
  const row = await prisma.smimeKey.findFirst({
    where: { ...ownerWhere(owner), ...usableAt(at), keyEnc: { not: null }, addresses: { has: canonicalAddress(from) } },
  });
  return row && toOwnKey(row);
}

/** The key of this mailbox that one of the recipient entries names, whatever its status; null: none. */
export async function decryptionKey(owner: SmimeOwner, ids: readonly RecipientId[]): Promise<{ key: OwnKey; id: RecipientId } | null> {
  const rows = await prisma.smimeKey.findMany({
    where: { ...ownerWhere(owner), keyEnc: { not: null } },
    orderBy: { createdAt: 'desc' },
  });
  for (const row of rows) {
    const id = ids.find((i) => ('issuerSerial' in i ? i.issuerSerial === row.issuerSerial : i.subjectKeyId === row.subjectKeyId));
    if (id) return { key: toOwnKey(row), id };
  }
  return null;
}

/**
 * The certificate to encrypt to for an address of this server (mailbox or alias); null for any
 * other address. `shownTo`: null also for a mailbox hidden from the address list, unless it is this
 * user's own or the user has a right on it.
 */
export async function certificateForAddress(address: string, at = new Date(), shownTo?: string): Promise<OwnCertificate | null> {
  const spellings = { in: addressVariants(canonicalAddress(address)) };
  const receives = { active: true, OR: [{ email: spellings }, { aliases: { some: { address: spellings, active: true } } }] };
  const granted = { mailbox: { is: { OR: [{ delegates: { some: { granteeId: shownTo! } } }, { folderPermissions: { some: { granteeId: shownTo!, rights: { not: 0 } } } }] } } };
  const user = shownTo === undefined ? receives : { ...receives, AND: [{ OR: [GAL_VISIBLE_WHERE, { id: shownTo }, granted] }] };
  const shared = shownTo === undefined ? receives : { ...receives, AND: [{ OR: [GAL_VISIBLE_WHERE, { permissions: { some: { userId: shownTo } } }, granted] }] };
  const row = await prisma.smimeKey.findFirst({ where: { ...usableAt(at), OR: [{ user }, { shared }] } });
  return row && toCertificate(row);
}

/**
 * For the signature check: does this server hold the certificate, for whom, and since when is it
 * revoked? It counts as revoked too when the mailbox was deactivated at `at` (the arrival).
 */
export async function findOwnCertificate(fingerprint: string, at = new Date()): Promise<{ addresses: string[]; revokedAt: Date | null; ownerName: string } | null> {
  const row = await prisma.smimeKey.findUnique({
    where: { fingerprint },
    select: {
      addresses: true, revokedAt: true, notAfter: true, inactive: true,
      user: { select: { displayName: true, active: true, deactivatedAt: true } }, shared: { select: { displayName: true, active: true } },
    },
  });
  if (!row) return null;
  const owner = row.user ?? row.shared;
  // not recorded yet (recordInactivity): the account's own time, without one from the beginning. A revoked one has its time, an expired one is not recorded
  const unseen = owner && !owner.active && !row.revokedAt && row.notAfter > new Date() && row.inactive.length % 2 === 0;
  const times = unseen ? [...row.inactive, row.user?.deactivatedAt ?? new Date(0)] : row.inactive;
  const past = times.filter((t) => t <= at);
  const off = past.length % 2 === 1 ? past.at(-1)! : null;
  return {
    addresses: row.addresses, revokedAt: off && !(row.revokedAt && row.revokedAt < off) ? off : row.revokedAt,
    ownerName: row.user?.displayName ?? row.shared?.displayName ?? row.addresses[0] ?? '', // deleted mailbox: its address
  };
}

/**
 * Makes `c` the one active certificate of the mailbox. 'supersede' keeps the replaced one
 * valid; 'revoke' (an address went away) revokes it and every earlier certificate that
 * names an address the new one does not. A certificate the mailbox already had becomes
 * active again, unless it was revoked.
 */
export async function activateCertificate(
  owner: SmimeOwner,
  c: { certDer: Buffer; chainDer: Buffer[]; privateKey: KeyObject; source: 'ISSUED' | 'IMPORTED' },
  previous: 'supersede' | 'revoke',
): Promise<OwnCertificate> {
  const info = parseCert(c.certDer);
  if (!info?.x509.checkPrivateKey(c.privateKey)) throw new SmimeKeyStoreError('certificate-invalid');
  const certDer = info.x509.raw;
  const fingerprint = certificateFingerprint(certDer);
  const addresses = [...new Set(info.emails.map(canonicalAddress))];
  const keyEnc = seal(c.privateKey, smimeKeyAad(owner, certDer));

  const row = await prisma.$transaction(async (tx) => {
    // The owner's row, not the key rows: a first certificate has none to lock. NO KEY: other tables may keep referring to it.
    const locked = owner.kind === 'user'
      ? await tx.$queryRaw<unknown[]>`SELECT "id" FROM "users" WHERE "id" = ${owner.id} FOR NO KEY UPDATE`
      : await tx.$queryRaw<unknown[]>`SELECT "id" FROM "shared_mailboxes" WHERE "id" = ${owner.id} FOR NO KEY UPDATE`;
    if (locked.length === 0) throw new SmimeKeyStoreError('no-owner');

    const rows = await tx.smimeKey.findMany({
      where: { ...ownerWhere(owner), status: { not: 'REVOKED' }, fingerprint: { not: fingerprint } },
      select: { id: true, status: true, addresses: true },
    });
    const replaced = rows.filter((r) => r.status === 'ACTIVE' || (previous === 'revoke' && r.addresses.some((a) => !addresses.includes(a))));
    await tx.smimeKey.updateMany({
      where: { id: { in: replaced.map((r) => r.id) }, status: { not: 'REVOKED' } },
      data: previous === 'revoke' ? { status: 'REVOKED', revokedAt: new Date(), revokeReason: 'address-changed' } : { status: 'SUPERSEDED' },
    });

    const again = await tx.smimeKey.updateMany({
      where: { fingerprint, ...ownerWhere(owner), status: { not: 'REVOKED' } },
      data: { status: 'ACTIVE', keyEnc, chainDer: c.chainDer },
    });
    if (again.count > 0) return tx.smimeKey.findUniqueOrThrow({ where: { fingerprint } });
    return tx.smimeKey.create({
      data: {
        ...ownerWhere(owner), addresses, certDer, chainDer: c.chainDer, fingerprint,
        issuerSerial: issuerSerialId(info.issuerDer, Buffer.from(info.serialHex, 'hex')),
        subjectKeyId: info.ski?.toString('hex') ?? null,
        keyEnc, source: c.source, notBefore: info.notBefore, notAfter: info.notAfter,
      },
    });
  }).catch((err: unknown) => {
    if ((err as { code?: string }).code === 'P2002') throw new SmimeKeyStoreError('certificate-in-use');
    throw err;
  });
  return toCertificate(row);
}

/** Takes effect at once; the key stays for reading. A second call keeps the first time and reason. */
export async function revokeCertificate(id: string, reason: string): Promise<void> {
  await prisma.smimeKey.updateMany({
    where: { id, status: { not: 'REVOKED' } },
    data: { status: 'REVOKED', revokedAt: new Date(), revokeReason: reason },
  });
}

/**
 * A certificate brought along outlives the deactivation of its mailbox: once revoked it could never
 * be imported again. What is signed with it meanwhile must not count, so the times are recorded.
 */
export async function recordInactivity(): Promise<void> {
  const rows = await prisma.smimeKey.findMany({
    where: { AND: [HAS_OWNER, { source: 'IMPORTED', status: { not: 'REVOKED' }, notAfter: { gte: new Date() } }] },
    select: { id: true, inactive: true, user: { select: { active: true, deactivatedAt: true } }, shared: { select: { active: true } } },
  });
  for (const { id, inactive, user, shared } of rows) {
    const off = !(user ?? shared)!.active;
    if (off === (inactive.length % 2 === 1)) continue;
    const since = (off && user?.deactivatedAt) || new Date();
    await prisma.smimeKey.updateMany({ where: { id, inactive: { equals: inactive } }, data: { inactive: [...inactive, since] } }); // another gateway may be first
  }
}

/** Deletes the private key; mail encrypted to it can then be read only with an exported file. */
export async function wipeKey(id: string): Promise<void> {
  await prisma.smimeKey.updateMany({ where: { id }, data: { keyEnc: null } });
}

export async function markExported(id: string): Promise<void> {
  await prisma.smimeKey.updateMany({ where: { id }, data: { exportedAt: new Date() } });
}

/** For the export. Throws SmimeKeyStoreError 'no-key' for an unknown id, a wiped key or a deleted mailbox. */
export async function loadKey(id: string): Promise<OwnKey> {
  return toOwnKey(await prisma.smimeKey.findUnique({ where: { id } }));
}

/** Deleted mailboxes: revokes their certificates and wipes the keys. Returns the number of revoked certificates. */
export async function retireOwnerlessKeys(): Promise<number> {
  const { count } = await prisma.smimeKey.updateMany({
    where: { ...NO_OWNER, status: { not: 'REVOKED' } },
    data: { status: 'REVOKED', revokedAt: new Date(), revokeReason: 'mailbox-deleted' },
  });
  await prisma.smimeKey.updateMany({ where: { ...NO_OWNER, keyEnc: { not: null } }, data: { keyEnc: null } });
  return count;
}

const storedKeys = (where: Prisma.SmimeKeyWhereInput, take?: number) => prisma.smimeKey.findMany({
  where: { AND: [HAS_OWNER, { keyEnc: { not: null } }, where] }, // a deleted mailbox's key never opens
  select: { id: true, userId: true, sharedMailboxId: true, certDer: true, keyEnc: true },
  ...(take ? { take } : {}),
});

const openStored = (row: Awaited<ReturnType<typeof storedKeys>>[number]) => openSmimeKey(row.keyEnc!, smimeKeyAad(ownerOf(row)!, row.certDer));

async function storedCaKey(): Promise<{ stored: string; aad: string } | null> {
  const org = await prisma.smimeOrg.findUnique({ where: { id: 'singleton' }, select: { caCertPem: true, caKeyEnc: true } });
  return org?.caKeyEnc && org.caCertPem ? { stored: org.caKeyEnc, aad: smimeCaAad(new X509Certificate(org.caCertPem).raw) } : null;
}

/** Health line of the admin panel: test decryption of the CA key, one current key and every key sealed with another master key. */
export async function smimeKeysReadable(): Promise<'ok' | 'unreadable' | 'none'> {
  const current = { keyEnc: { startsWith: currentSmimeKeyPrefix() } };
  const [ca, one, others] = await Promise.all([storedCaKey(), storedKeys(current, 1), storedKeys({ NOT: current })]);
  if (!ca && one.length + others.length === 0) return 'none';
  try {
    if (ca) openSmimeKey(ca.stored, ca.aad, 'ca');
    [...one, ...others].forEach(openStored);
    return 'ok';
  } catch (err) {
    if (err instanceof SmimeKeyUnreadableError) return 'unreadable';
    throw err;
  }
}

/**
 * Seals every key again that still depends on the derived master key while MFA_ENCRYPTION_KEY
 * is set. Part of the startup migration (private-key-migration.ts); compare-and-set: a
 * concurrent write wins.
 */
export async function resealSmimeKeys(): Promise<{ encrypted: number; unreadable: number }> {
  const result = { encrypted: 0, unreadable: 0 };
  const attempt = async (open: () => ReturnType<typeof openSmimeKey>, save: (key: KeyObject) => Promise<{ count: number }>) => {
    try {
      const { key, needsReseal } = open();
      if (needsReseal) result.encrypted += (await save(key)).count;
    } catch (err) {
      if (!(err instanceof SmimeKeyUnreadableError)) throw err;
      result.unreadable++;
    }
  };
  for (const row of await storedKeys({ NOT: { keyEnc: { startsWith: currentSmimeKeyPrefix() } } })) {
    await attempt(() => openStored(row), (key) => prisma.smimeKey.updateMany({
      where: { id: row.id, keyEnc: row.keyEnc }, data: { keyEnc: seal(key, smimeKeyAad(ownerOf(row)!, row.certDer)) },
    }));
  }
  const ca = await storedCaKey();
  if (ca) {
    await attempt(() => openSmimeKey(ca.stored, ca.aad, 'ca'), (key) => prisma.smimeOrg.updateMany({
      where: { id: 'singleton', caKeyEnc: ca.stored }, data: { caKeyEnc: seal(key, ca.aad, 'ca') },
    }));
  }
  return result;
}
