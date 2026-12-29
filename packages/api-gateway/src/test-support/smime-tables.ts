/** Test-only: the S/MIME tables next to another Prisma fake, and mailboxes with keys in them. */
import { createSmimeFake } from '@coremail/storage/smime/testing/smime-fake';
import { testCertificate, type TestCert } from '@coremail/storage/smime/testing/smime-cert';
import type { SmimeOwner } from '@coremail/storage';

type Row = Record<string, unknown>;
type Model = Record<string, (a?: unknown) => Promise<Row & Row[]>>;

const fake = createSmimeFake() as unknown as Record<string, Model>;
/** For `installFakePrisma(...)`: Object.assign(state.models, smimeModels). */
export const smimeModels = { smimeKey: fake['smimeKey']!, smimeOrg: fake['smimeOrg']!, smimeContactCert: fake['smimeContactCert']! };

export const hideFromAddressList = (userId: string) => fake['user']!['updateMany']!({ where: { id: userId }, data: { mailFlowPolicy: { hiddenFromGal: true } } });

export async function resetSmime(): Promise<void> {
  for (const t of ['smimeKey', 'smimeOrg', 'smimeContactCert', 'user', 'sharedMailbox', 'emailAlias']) await fake[t]!['deleteMany']!({ where: {} });
}

/** The active certificate of a mailbox; the first call for `owner` also creates the mailbox for the address lookup. */
export async function addKey(owner: SmimeOwner, email: string, cert: TestCert = testCertificate({ cn: email, addresses: [email] }), extra: Row = {}): Promise<TestCert> {
  const { certificateFingerprint, issuerSerialId, parseCert, sealSmimeKey, smimeKeyAad } = await import('@coremail/storage');
  const table = fake[owner.kind === 'user' ? 'user' : 'sharedMailbox']!;
  if (!await table['findUnique']!({ where: { id: owner.id } })) await table['create']!({ data: { id: owner.id, email, displayName: email.split('@')[0] } });
  const c = parseCert(cert.certDer)!;
  await smimeModels.smimeKey['create']!({ data: {
    ...(owner.kind === 'user' ? { userId: owner.id } : { sharedMailboxId: owner.id }),
    addresses: c.emails, certDer: cert.certDer, chainDer: [], fingerprint: certificateFingerprint(cert.certDer),
    issuerSerial: issuerSerialId(c.issuerDer, Buffer.from(c.serialHex, 'hex')), subjectKeyId: c.ski?.toString('hex') ?? null,
    keyEnc: sealSmimeKey(cert.privateKey.export({ type: 'pkcs8', format: 'der' }), smimeKeyAad(owner, cert.certDer)),
    source: 'ISSUED', notBefore: c.notBefore, notAfter: c.notAfter, ...extra,
  } });
  return cert;
}
