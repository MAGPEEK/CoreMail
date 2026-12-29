/**
 * Certificates of the mailboxes (keys.ts) and contacts (contacts.ts), in memory.
 * With SMIME_TEST_DATABASE_URL the same tests run on that PostgreSQL database (schema
 * pushed, contents disposable) — the row lock and the SQL conditions for real.
 * Run: node --import tsx --test src/smime/keys.test.ts  (in packages/storage)
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { inspect } from 'node:util';
import { newTestKey, testCertificate } from '../test-support/smime-cert.js';
import { createSmimeFake } from '../test-support/smime-fake.js';

const real = process.env['SMIME_TEST_DATABASE_URL'];
process.env['DATABASE_URL'] = real ?? 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] = 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] = 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';
delete process.env['MFA_ENCRYPTION_KEY'];
if (!real) (globalThis as Record<string, unknown>)['__prisma'] = createSmimeFake();

const { prisma, disconnectDatabase } = await import('../prisma/index.js');
const keys = await import('./keys.js');
const contacts = await import('./contacts.js');
const { sealSmimeKey, smimeCaAad, SmimeKeyUnreadableError } = await import('./key-crypto.js');
const { SmimeKeyStoreError } = keys;
type SmimeOwner = import('./keys.js').SmimeOwner;
type ContactCandidate = import('./contact-candidate.js').ContactCandidate;

if (real) after(() => disconnectDatabase());

const DAY = 86_400_000;
const inDays = (n: number): Date => new Date(Date.now() + n * DAY);
const privateKey = newTestKey(); // one key for most certificates: generating is slow
const cert = (addresses: string[], o: Parameters<typeof testCertificate>[0] = {}) =>
  ({ ...testCertificate({ addresses, privateKey, ...o }), chainDer: [], source: 'ISSUED' as const });

let n = 0;
/** A mailbox `name@<own domain>`; every test has its own domain. */
async function setup(domainName = `d${++n}-${Date.now()}.example`) {
  const domain = await prisma.domain.create({ data: { name: domainName, dkimPrivateKey: '' } });
  const add = async (kind: 'user' | 'shared', name: string, aliases: string[] = []): Promise<SmimeOwner & { email: string }> => {
    const data = { email: `${name}@${domainName}`, displayName: `Name of ${name}`, domainId: domain.id };
    const { id } = kind === 'user' ? await prisma.user.create({ data }) : await prisma.sharedMailbox.create({ data });
    for (const address of aliases) {
      await prisma.emailAlias.create({ data: { address, localPart: address.split('@')[0]!, domainId: domain.id, ...(kind === 'user' ? { targetUserId: id } : { targetSharedId: id }) } });
    }
    return { kind, id, email: data.email };
  };
  return { domain: domainName, add };
}
const byStatus = async (owner: SmimeOwner) => (await keys.listOwnCertificates(owner)).map((c) => c.status).sort();
const code = (expected: string) => (err: unknown) => (err as { code?: string }).code === expected;

test('activate, sign, renew, read with the old key; user and shared mailbox', async () => {
  const { add } = await setup();
  for (const kind of ['user', 'shared'] as const) {
    const owner = await add(kind, `box-${kind}`);
    const other = await add(kind, `other-${kind}`);
    const first = cert([owner.email.toUpperCase()], { to: inDays(10) });
    const a = await keys.activateCertificate(owner, first, 'supersede');
    assert.deepEqual([a.owner, a.addresses, a.status, a.hasKey, a.source, a.revokedAt],
      [{ kind, id: owner.id }, [owner.email], 'ACTIVE', true, 'ISSUED', null]);
    assert.equal(a.fingerprint, createHash('sha256').update(first.certDer).digest('hex'));
    const signing = await keys.signingKey(owner, `  <${owner.email.toUpperCase()}>`);
    assert.ok(signing?.privateKey.equals(privateKey));
    assert.equal(await keys.signingKey(owner, other.email), null, 'an address the certificate does not name');
    assert.equal(await keys.signingKey(owner, owner.email, inDays(11)), null, 'expired');
    assert.equal(await keys.signingKey(other, owner.email), null);

    const b = await keys.activateCertificate(owner, cert([owner.email]), 'supersede');
    assert.deepEqual((await keys.listOwnCertificates(owner)).map((c) => [c.id, c.status]), [[b.id, 'ACTIVE'], [a.id, 'SUPERSEDED']]);

    const x = new X509Certificate(first.certDer);
    const row = (await prisma.smimeKey.findUnique({ where: { id: a.id } }))!;
    assert.ok(row.issuerSerial.endsWith(`:${x.serialNumber.toLowerCase().replace(/^(00)+/, '')}`));
    const strange = { issuerSerial: 'AAAA:01' };
    const old = await keys.decryptionKey(owner, [strange, { issuerSerial: row.issuerSerial }]);
    assert.deepEqual([old?.key.id, old?.id], [a.id, { issuerSerial: row.issuerSerial }]);
    assert.ok(await keys.decryptionKey(owner, [{ subjectKeyId: row.subjectKeyId! }]));
    assert.equal(await keys.decryptionKey(owner, [strange]), null);
    assert.equal(await keys.decryptionKey(other, [{ issuerSerial: row.issuerSerial }]), null, 'keys of the mailbox only');
    await keys.revokeCertificate(a.id, 'test');
    assert.equal((await keys.decryptionKey(owner, [{ issuerSerial: row.issuerSerial }]))?.key.status, 'REVOKED');
  }
});

test('at most one ACTIVE row per owner, also for parallel first certificates and renewals', async () => {
  const { add } = await setup();
  for (const kind of ['user', 'shared'] as const) {
    const owner = await add(kind, `race-${kind}`);
    for (const round of [1, 2, 3]) {
      const batch = Array.from({ length: 8 }, () => cert([owner.email]));
      await Promise.all(batch.map((c, i) => keys.activateCertificate(owner, c, i % 2 ? 'supersede' : 'revoke')));
      const status = await byStatus(owner);
      assert.equal(status.length, 8 * round);
      assert.equal(status.filter((s) => s === 'ACTIVE').length, 1, `round ${round}`);
    }
  }
});

test('revoke mode: the active certificate and earlier ones naming a dropped address', async () => {
  const { add, domain } = await setup();
  const owner = await add('user', 'moved');
  const alias = `alias@${domain}`;
  const before = await keys.activateCertificate(owner, cert([owner.email]), 'supersede');
  const withAlias = await keys.activateCertificate(owner, cert([owner.email, alias]), 'supersede');
  const renewed = await keys.activateCertificate(owner, cert([owner.email, alias]), 'supersede');
  const now = await keys.activateCertificate(owner, cert([owner.email]), 'revoke');
  const status = new Map((await keys.listOwnCertificates(owner)).map((c) => [c.id, c]));
  assert.deepEqual([before, withAlias, renewed, now].map((c) => status.get(c.id)!.status), ['SUPERSEDED', 'REVOKED', 'REVOKED', 'ACTIVE']);
  assert.ok(status.get(withAlias.id)!.revokedAt && status.get(withAlias.id)!.hasKey);

  const { revokedAt } = status.get(renewed.id)!;
  await keys.revokeCertificate(renewed.id, 'again');
  const row = await prisma.smimeKey.findUnique({ where: { id: renewed.id } });
  assert.deepEqual([row?.revokedAt, row?.revokeReason], [revokedAt, 'address-changed'], 'the first revocation counts');
});

test('the same certificate again: active for its mailbox, refused for another one or when revoked', async () => {
  const { add } = await setup();
  const owner = await add('user', 'import');
  const imported = { ...cert([owner.email]), source: 'IMPORTED' as const };
  const first = await keys.activateCertificate(owner, imported, 'supersede');
  const issued = await keys.activateCertificate(owner, cert([owner.email]), 'supersede');
  await keys.wipeKey(first.id);
  const again = await keys.activateCertificate(owner, imported, 'supersede');
  assert.deepEqual([again.id, again.status, again.hasKey], [first.id, 'ACTIVE', true]);
  assert.deepEqual(await byStatus(owner), ['ACTIVE', 'SUPERSEDED']);

  const thief = await add('user', 'thief');
  const kept = await keys.activateCertificate(thief, cert([thief.email]), 'supersede');
  await assert.rejects(keys.activateCertificate(thief, imported, 'supersede'), code('certificate-in-use'));
  assert.equal((await keys.listOwnCertificates(thief)).find((c) => c.id === kept.id)?.status, 'ACTIVE', 'nothing was changed');
  await keys.revokeCertificate(issued.id, 'lost');
  const row = await prisma.smimeKey.findUnique({ where: { id: issued.id } });
  await assert.rejects(keys.activateCertificate(owner, { certDer: row!.certDer, chainDer: [], privateKey, source: 'ISSUED' }, 'supersede'), code('certificate-in-use'));
});

test('refused: key of another certificate, garbage, unknown mailbox', async () => {
  const { add } = await setup();
  const owner = await add('user', 'strict');
  await assert.rejects(keys.activateCertificate(owner, { ...cert([owner.email]), privateKey: newTestKey() }, 'supersede'), code('certificate-invalid'));
  await assert.rejects(keys.activateCertificate(owner, { ...cert([owner.email]), certDer: Buffer.from('30030101ff', 'hex') }, 'supersede'), code('certificate-invalid'));
  await assert.rejects(keys.activateCertificate({ kind: 'shared', id: owner.id }, cert([owner.email]), 'supersede'), code('no-owner'));
  assert.deepEqual(await keys.listOwnCertificates(owner), []);
});

test('addresses: aliases, internationalised domains, inactive mailboxes and aliases', async () => {
  const label = `bücher${++n}x${Date.now()}`;
  const ascii = new URL(`http://${label}.example`).hostname;
  const { add } = await setup(`${label}.example`); // stored as the admin typed it
  const user = await add('user', 'anna', [`info@${ascii}`]);
  const shared = await add('shared', 'team', [`sales@${label}.example`]);
  assert.deepEqual(await keys.ownerAddresses(user), [`anna@${ascii}`, `info@${ascii}`]);
  assert.deepEqual(await keys.ownerAddresses({ kind: 'shared', id: user.id }), []);
  const a = await keys.activateCertificate(user, cert([`anna@${ascii}`]), 'supersede');
  const s = await keys.activateCertificate(shared, cert([`team@${ascii}`]), 'supersede');
  const found = async (address: string, at?: Date) => (await keys.certificateForAddress(address, at))?.id ?? null;
  for (const address of [`anna@${label}.example`, `ANNA@${ascii}`, `<info@${label}.example>`]) assert.equal(await found(address), a.id, address);
  assert.equal(await found(`team@${ascii}`), s.id);
  assert.equal(await found(`sales@${ascii}`), s.id);
  assert.equal(await found(`nobody@${ascii}`), null);
  assert.equal(await found(`anna@${ascii}`, inDays(366)), null, 'expired');
  assert.ok(await keys.signingKey(user, `anna@${label}.example`), 'either spelling');

  // hidden from the address list: found for sending, shown to nobody but its own user
  const shown = async (address: string, userId: string) => (await keys.certificateForAddress(address, new Date(), userId))?.id ?? null;
  assert.deepEqual([await shown(`info@${ascii}`, 'x'), await shown(`sales@${ascii}`, 'x')], [a.id, s.id]);
  await prisma.user.updateMany({ where: { id: user.id }, data: { mailFlowPolicy: { hiddenFromGal: true } } as object });
  await prisma.sharedMailbox.updateMany({ where: { id: shared.id }, data: { mailFlowPolicy: { hiddenFromGal: true } } as object });
  assert.deepEqual([await shown(`info@${ascii}`, 'x'), await shown(`sales@${ascii}`, 'x'), await shown(`info@${ascii}`, user.id)], [null, null, a.id]);
  assert.deepEqual([await found(`info@${ascii}`), await found(`sales@${ascii}`)], [a.id, s.id]);
  await prisma.sharedMailbox.updateMany({ where: { id: shared.id }, data: { permissions: [{ userId: 'member' }], mailbox: { folderPermissions: [{ granteeId: 'reader', rights: 1 }, { granteeId: 'x', rights: 0 }] } } as object });
  await prisma.user.updateMany({ where: { id: user.id }, data: { mailbox: { delegates: [{ granteeId: 'deputy' }] } } as object });
  assert.deepEqual([await shown(`sales@${ascii}`, 'member'), await shown(`sales@${ascii}`, 'reader'), await shown(`info@${ascii}`, 'deputy')], [s.id, s.id, a.id], 'who has a right on it');
  assert.deepEqual([await shown(`sales@${ascii}`, 'x'), await shown(`sales@${ascii}`, 'deputy'), await shown(`info@${ascii}`, 'member')], [null, null, null]);

  await prisma.emailAlias.updateMany({ where: { address: `info@${ascii}` }, data: { active: false } });
  assert.equal(await found(`info@${ascii}`), null);
  assert.deepEqual(await keys.ownerAddresses(user), [`anna@${ascii}`]);
  await prisma.sharedMailbox.updateMany({ where: { id: shared.id }, data: { active: false } });
  assert.equal(await found(`sales@${ascii}`), null, 'alias of an inactive mailbox');
  await keys.revokeCertificate(a.id, 'test');
  assert.equal(await found(`anna@${ascii}`), null);

  const box = await prisma.mailbox.create({ data: { userId: user.id } });
  const sharedBox = await prisma.mailbox.create({ data: { sharedBoxId: shared.id } });
  assert.deepEqual(await keys.ownerOfMailbox(box.id), { kind: 'user', id: user.id });
  assert.deepEqual(await keys.ownerOfMailbox(sharedBox.id), { kind: 'shared', id: shared.id });
  assert.equal(await keys.ownerOfMailbox('none'), null);
});

test('a deleted mailbox: the row stays, its key does not open and is wiped', async () => {
  const { add } = await setup();
  const owner = await add('shared', 'gone');
  const old = await keys.activateCertificate(owner, cert([owner.email]), 'supersede');
  await keys.revokeCertificate(old.id, 'lost');
  const c = await keys.activateCertificate(owner, cert([owner.email]), 'supersede');
  assert.deepEqual(await keys.findOwnCertificate(c.fingerprint), { addresses: [owner.email], revokedAt: null, ownerName: 'Name of gone' });
  await prisma.sharedMailbox.delete({ where: { id: owner.id } });

  await assert.rejects(keys.loadKey(c.id), code('no-key'));
  assert.equal(await keys.certificateForAddress(owner.email), null);
  assert.equal(await keys.retireOwnerlessKeys(), 1);
  assert.equal(await keys.retireOwnerlessKeys(), 0);
  const rows = await prisma.smimeKey.findMany({ where: { id: { in: [old.id, c.id] } }, orderBy: { createdAt: 'asc' } });
  assert.deepEqual(rows.map((r) => [r.userId, r.sharedMailboxId, r.status, r.keyEnc, r.revokeReason]),
    [[null, null, 'REVOKED', null, 'lost'], [null, null, 'REVOKED', null, 'mailbox-deleted']]);
  const found = await keys.findOwnCertificate(c.fingerprint);
  assert.ok(found?.revokedAt);
  assert.equal(found.ownerName, owner.email);
  assert.equal(await keys.findOwnCertificate('0'.repeat(64)), null);
});

test('an imported certificate rests while its mailbox is deactivated: signatures of that time do not count, earlier and later ones do', async () => {
  const { add } = await setup();
  for (const kind of ['user', 'shared'] as const) {
    const owner = await add(kind, `away-${kind}`);
    const c = await keys.activateCertificate(owner, { ...cert([owner.email]), source: 'IMPORTED' }, 'supersede');
    const off = new Date(Date.now() - 60_000);
    const set = (active: boolean) => (kind === 'user'
      ? prisma.user.updateMany({ where: { id: owner.id }, data: { active, deactivatedAt: active ? null : off } })
      : prisma.sharedMailbox.updateMany({ where: { id: owner.id }, data: { active } }));
    const counts = async (at?: Date) => (await keys.findOwnCertificate(c.fingerprint, at))!.revokedAt === null;
    const times = async () => (await prisma.smimeKey.findUnique({ where: { id: c.id } }))!.inactive;

    await set(false);
    assert.equal(await counts(), false, 'before the run has seen it');
    if (kind === 'user') assert.equal(await counts(new Date(off.getTime() - 1)), true, 'arrived before');
    await Promise.all([keys.recordInactivity(), keys.recordInactivity()]); // two gateways
    const [from, ...more] = await times();
    assert.deepEqual([more.length, await counts(from), await counts(new Date(from!.getTime() - 1))], [0, false, true]);
    if (kind === 'user') assert.deepEqual(from, off);

    await new Promise((done) => setTimeout(done, 5)); // not the same millisecond
    await set(true);
    await keys.recordInactivity();
    await keys.recordInactivity();
    const [, until, ...rest] = await times();
    assert.deepEqual([rest.length, await counts(), await counts(from), await counts(new Date(from!.getTime() - 1)), await counts(until)], [0, true, false, true, true]);
    assert.ok(await keys.signingKey(owner, owner.email), 'signs again');
  }
  // mail from before keeps its result also when the certificate was revoked, or had expired, without a recorded time
  const team = await add('shared', 'closed');
  const expired = await keys.activateCertificate(team, { ...cert([team.email], { from: inDays(-9), to: inDays(-1) }), source: 'IMPORTED' }, 'supersede');
  const issued = await keys.activateCertificate(team, cert([team.email]), 'supersede');
  await prisma.sharedMailbox.updateMany({ where: { id: team.id }, data: { active: false } });
  await keys.revokeCertificate(issued.id, 'mailbox-deactivated');
  await keys.recordInactivity();
  const at = async (fingerprint: string, days: number) => { const { revokedAt } = (await keys.findOwnCertificate(fingerprint, inDays(days)))!; return revokedAt !== null && revokedAt <= inDays(days); };
  assert.deepEqual([await at(issued.fingerprint, -0.01), await at(issued.fingerprint, 0.01), await at(expired.fingerprint, -2)], [false, true, false]);
});

test('key material is not in the stored row, in JSON, in an inspected object or in the metadata', async () => {
  const { add } = await setup();
  const owner = await add('user', 'secret');
  const c = await keys.activateCertificate(owner, cert([owner.email]), 'supersede');
  await keys.markExported(c.id);
  const own = await keys.loadKey(c.id);
  assert.ok(own.exportedAt);
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' });
  const secret = pkcs8.subarray(-64); // CRT coefficient, not in the certificate
  const row = await prisma.smimeKey.findUnique({ where: { id: c.id } });
  const shown = [JSON.stringify(own), inspect(own, { depth: 9, showHidden: true, maxArrayLength: null }), JSON.stringify(row), JSON.stringify(c)].join('\n');
  for (const form of ['hex', 'base64', 'base64url'] as const) assert.ok(!shown.includes(secret.toString(form).slice(4, 60)), form);
  assert.ok(!shown.includes('PRIVATE KEY'));
  assert.ok(!('keyEnc' in own) && !JSON.stringify(own).includes('smk:v1'), 'nor the sealed value');
  assert.equal(JSON.stringify(own.privateKey), '{}');

  await keys.wipeKey(c.id);
  await assert.rejects(keys.loadKey(c.id), code('no-key'));
  await assert.rejects(keys.loadKey('unknown'), code('no-key'));
  assert.equal(await keys.signingKey(owner, owner.email), null);
  assert.equal((await keys.listOwnCertificates(owner))[0]?.hasKey, false);
});

test('a sealed key copied into another mailbox does not open there', async () => {
  const { add } = await setup();
  const victim = await add('user', 'victim');
  const thief = await add('user', 'copycat');
  const v = await keys.activateCertificate(victim, cert([victim.email]), 'supersede');
  const t = await keys.activateCertificate(thief, cert([thief.email]), 'supersede');
  const stolen = (await prisma.smimeKey.findUnique({ where: { id: v.id } }))!;
  await prisma.smimeKey.updateMany({ where: { id: t.id }, data: { keyEnc: stolen.keyEnc } });
  await assert.rejects(keys.loadKey(t.id), SmimeKeyUnreadableError);
  // with the certificate too, and with the whole row moved
  await prisma.smimeKey.updateMany({ where: { id: t.id }, data: { keyEnc: stolen.keyEnc, certDer: stolen.certDer } });
  await assert.rejects(keys.loadKey(t.id), SmimeKeyUnreadableError);
  await prisma.smimeKey.updateMany({ where: { id: v.id }, data: { userId: thief.id } });
  await assert.rejects(keys.decryptionKey(thief, [{ issuerSerial: stolen.issuerSerial }]), SmimeKeyUnreadableError);
  await prisma.smimeKey.deleteMany({ where: { id: { in: [v.id, t.id] } } });
});

test('health line and new master key: readable, sealed again once, unreadable keys left alone', async () => {
  await prisma.smimeKey.deleteMany({});
  await prisma.smimeOrg.deleteMany({});
  assert.equal(await keys.smimeKeysReadable(), 'none');
  const { add } = await setup();
  const owner = await add('user', 'rotate');
  const c = await keys.activateCertificate(owner, cert([owner.email]), 'supersede');
  const ca = testCertificate({ cn: 'CA', privateKey });
  const caKeyEnc = sealSmimeKey(privateKey.export({ type: 'pkcs8', format: 'der' }), smimeCaAad(ca.certDer), 'ca');
  await prisma.smimeOrg.create({ data: { id: 'singleton', caCertPem: new X509Certificate(ca.certDer).toString(), caKeyEnc } });
  const stored = async () => (await prisma.smimeKey.findUnique({ where: { id: c.id } }))!.keyEnc!;
  const before = await stored();
  assert.equal(await keys.smimeKeysReadable(), 'ok');
  assert.deepEqual(await keys.resealSmimeKeys(), { encrypted: 0, unreadable: 0 });
  assert.equal(await stored(), before);

  try {
    process.env['MFA_ENCRYPTION_KEY'] = 'c'.repeat(64);
    assert.equal(await keys.smimeKeysReadable(), 'ok');
    assert.deepEqual(await keys.resealSmimeKeys(), { encrypted: 2, unreadable: 0 });
    assert.deepEqual(await keys.resealSmimeKeys(), { encrypted: 0, unreadable: 0 });
    const resealed = await stored();
    assert.notEqual(resealed, before);
    process.env['JWT_SECRET'] = 'rotated-secret-rotated-secret-123456';
    assert.ok((await keys.loadKey(c.id)).privateKey.equals(privateKey), 'independent of the derived key now');

    process.env['MFA_ENCRYPTION_KEY'] = 'd'.repeat(64);
    assert.equal(await keys.smimeKeysReadable(), 'unreadable');
    assert.deepEqual(await keys.resealSmimeKeys(), { encrypted: 0, unreadable: 2 });
    assert.equal(await stored(), resealed);
    await assert.rejects(keys.signingKey(owner, owner.email), (e: unknown) => e instanceof SmimeKeyUnreadableError && e.code === 'wrong-key');
    // a newer readable key does not hide the lost ones
    await prisma.smimeOrg.deleteMany({});
    await keys.activateCertificate(owner, cert([owner.email]), 'supersede');
    assert.equal(await keys.smimeKeysReadable(), 'unreadable');
  } finally {
    delete process.env['MFA_ENCRYPTION_KEY'];
    process.env['JWT_SECRET'] = 'test-secret-test-secret-test-secret-1234';
  }
});

test('contacts: per user, canonical address, replaced, usable only while valid', async () => {
  const { add } = await setup();
  const me = await add('user', 'me');
  const you = await add('user', 'you');
  const candidate = (o: Partial<ContactCandidate> = {}): ContactCandidate => {
    const { certDer } = testCertificate({ privateKey, to: inDays(30) });
    const fingerprint = createHash('sha256').update(certDer).digest('hex');
    return {
      certDer, fingerprint, signFingerprint: fingerprint, addresses: ['Eve@BÜCHER.example'], subjectName: 'Eve', issuerName: 'Eve',
      selfSigned: true, notBefore: inDays(-1), notAfter: new Date(new X509Certificate(certDer).validTo), capabilities: [], problem: null, ...o,
    };
  };
  const first = candidate();
  await contacts.saveContactCertificate(me.id, 'eve@xn--bcher-kva.example', first, 'ACCEPTED');
  const got = await contacts.contactCertificate(me.id, 'EVE@bücher.example');
  assert.deepEqual([got?.fingerprint, got?.trust, got?.gcm, got?.oaep], [first.fingerprint, 'ACCEPTED', false, false]);
  assert.ok(got?.certDer.equals(first.certDer));
  assert.equal(await contacts.contactCertificate(you.id, 'eve@bücher.example'), null, 'another user does not have it');
  assert.equal(await contacts.contactCertificate(me.id, 'eve@bücher.example', inDays(31)), null, 'expired');
  assert.equal(await contacts.contactCertificate(me.id, 'eve@bücher.example', inDays(-2)), null, 'not yet valid');

  const second = candidate({ capabilities: ['2.16.840.1.101.3.4.1.46', '1.2.840.113549.1.1.7'], signFingerprint: 'f'.repeat(64) });
  await contacts.saveContactCertificate(me.id, 'eve@bücher.example', second, 'VERIFIED');
  const list = await contacts.listContactCertificates(me.id);
  assert.deepEqual(list.map((c) => [c.address, c.fingerprint, c.signFingerprint, c.trust]),
    [['eve@xn--bcher-kva.example', second.fingerprint, 'f'.repeat(64), 'VERIFIED']]);
  const now = await contacts.contactCertificate(me.id, 'eve@bücher.example');
  assert.deepEqual([now?.gcm, now?.oaep], [true, true]);

  await assert.rejects(contacts.saveContactCertificate(me.id, 'eve@bücher.example', candidate({ problem: 'expired' }), 'ACCEPTED'), code('not-usable'));
  await assert.rejects(contacts.saveContactCertificate(me.id, 'mallory@evil.example', candidate(), 'ACCEPTED'), code('address-mismatch'));
  await contacts.saveContactCertificate(me.id, 'mallory@evil.example', candidate({ addresses: [] }), 'ACCEPTED'); // names none: allowed

  assert.equal(await contacts.deleteContactCertificate(you.id, list[0]!.id), false);
  assert.equal(await contacts.deleteContactCertificate(me.id, list[0]!.id), true);
  assert.deepEqual((await contacts.listContactCertificates(me.id)).map((c) => c.address), ['mallory@evil.example']);
});

test('errors of the key store carry a code only', () => {
  const err = new SmimeKeyStoreError('no-key');
  assert.deepEqual([err.message, err.cause], ['S/MIME key store: no-key', undefined]);
});
