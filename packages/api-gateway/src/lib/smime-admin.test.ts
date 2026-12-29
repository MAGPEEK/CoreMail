/**
 * Mail CA, certificates of the mailboxes, revocation list and maintenance run.
 * With SMIME_TEST_DATABASE_URL on a real PostgreSQL (see test-support/smime-db.ts).
 * Run: node --import tsx --test --test-force-exit src/lib/smime-admin.test.ts  (in packages/api-gateway)
 */
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { addAlias, addDomain, addShared, addUser, prisma, redis, reset } from '../test-support/smime-db.js';
import { newTestKey, testCertificate } from '@coremail/storage/smime/testing/smime-cert';
import type { OwnKey, SmimeOwner } from '@coremail/storage';

const storage = await import('@coremail/storage');
const admin = await import('./smime-admin.js');
const jobs = await import('./smime-jobs.js');

const DAY = 86_400_000;
const inDays = (n: number): Date => new Date(Date.now() + n * DAY);
const code = (expected: string) => (err: unknown) => (err as { code?: string }).code === expected;
const user = (u: { id: string }): SmimeOwner => ({ kind: 'user', id: u.id });
const actions = async () => (await prisma.auditLog.findMany({})).map((r) => r.action).sort();
const org = async () => (await prisma.smimeOrg.findUnique({ where: { id: 'singleton' } }))!;
/** Serial numbers in the DER of the list (16 random bytes: no chance hits). */
const listed = (crl: Uint8Array, cert: Uint8Array): boolean => Buffer.from(crl).includes(Buffer.from(new X509Certificate(cert).serialNumber, 'hex'));
const key = newTestKey();
const box = async (owner: SmimeOwner) => (await admin.loadBox(owner))!;

beforeEach(reset);

test('certificatePlan: when to issue and what to revoke', () => {
  const ca = { domains: ['a.example'], notAfter: inDays(3650) };
  const mailbox = { active: true, addresses: ['me@a.example', 'alias@a.example', 'me@other.example'] };
  const cert = (o: object = {}) => ({ id: 'c', status: 'ACTIVE' as const, source: 'ISSUED' as const, addresses: ['me@a.example', 'alias@a.example'], notBefore: inDays(-1), notAfter: inDays(400), ...o });
  const plan = (certs: ReturnType<typeof cert>[], b = mailbox, authority: typeof ca | null = ca) => admin.certificatePlan(b, certs, authority);
  const nothing = { issue: false, revoke: [] };

  assert.deepEqual(plan([]), { issue: true, revoke: [] });
  assert.deepEqual(plan([cert()]), nothing, 'the address of an uncovered domain is no reason, every 15 minutes');
  assert.equal(plan([cert({ status: 'REVOKED' })]).issue, true, 'revoked by an admin: a new key');
  assert.equal(plan([cert({ notAfter: inDays(29) })]).issue, true);
  assert.equal(plan([cert({ notAfter: inDays(31) })]).issue, false);
  assert.equal(plan([cert({ notAfter: inDays(-1) })]).issue, true);
  assert.equal(plan([cert({ addresses: ['me@a.example'] })]).issue, true, 'an alias was added');
  assert.deepEqual(plan([cert({ addresses: ['me@a.example', 'gone@a.example'] })]), { issue: true, revoke: ['c'] });
  assert.deepEqual(plan([cert(), cert({ id: 'old', status: 'SUPERSEDED', addresses: ['gone@a.example'] })]), { issue: false, revoke: ['old'] });
  assert.deepEqual(plan([cert(), cert({ id: 'old', status: 'SUPERSEDED', addresses: ['gone@a.example'], notAfter: inDays(-1) })]), nothing);

  // imported: only when it does not count any more
  assert.deepEqual(plan([cert({ source: 'IMPORTED', addresses: ['me@a.example'], notAfter: inDays(5) })]), nothing);
  assert.equal(plan([cert({ source: 'IMPORTED', notAfter: inDays(-1) })]).issue, true);
  assert.deepEqual(plan([cert({ source: 'IMPORTED', addresses: ['gone@a.example'] })]), { issue: true, revoke: ['c'] });

  // the end of the CA: a renewal that gains nothing would come back every 15 minutes
  assert.equal(plan([cert({ notAfter: inDays(20) })], mailbox, { ...ca, notAfter: inDays(20) }).issue, false);
  assert.equal(plan([], mailbox, { ...ca, notAfter: inDays(-1) }).issue, false);

  // nothing may be issued: a lost address is revoked all the same
  for (const [b, authority] of [[{ ...mailbox, active: false }, ca], [mailbox, null], [{ active: true, addresses: ['me@other.example'] }, ca]] as const) {
    assert.deepEqual(plan([cert({ addresses: ['gone@a.example'] })], b as typeof mailbox, authority), { issue: false, revoke: ['c'] });
  }
});

test('CA: one of two parallel creations wins; renewal keeps key, name and earlier certificates; delete revokes', async () => {
  await assert.rejects(admin.createCa('Org', admin.SYSTEM), code('NO_DOMAINS'));
  await assert.rejects(admin.renewCa(admin.SYSTEM), code('NO_CA'));
  const domain = await addDomain();
  const created = await Promise.allSettled([admin.createCa('Org', admin.SYSTEM), admin.createCa('Org', admin.SYSTEM)]);
  assert.deepEqual(created.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.ok(code('CA_EXISTS')((created.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason));
  const first = await org();
  assert.ok(first.crlDer && first.crlNumber === 1);

  const me = await addUser(domain, 'me');
  const cert = await admin.issueNow(await box(user(me)), admin.SYSTEM);
  await addDomain();
  await Promise.all([admin.renewCa(admin.SYSTEM), admin.renewCa(admin.SYSTEM)]);
  const renewed = await org();
  assert.equal(renewed.caDomains.length, 2);
  assert.equal(renewed.caPreviousPem[0], first.caCertPem);
  const [a, b] = [new X509Certificate(first.caCertPem!), new X509Certificate(renewed.caCertPem!)];
  assert.equal(a.subject, b.subject);
  assert.ok(new X509Certificate(cert.certDer).verify(b.publicKey));
  assert.ok((await storage.loadMailCa())!.privateKey, 'the key was sealed for the new certificate');

  await assert.rejects(admin.deleteCa('org', admin.SYSTEM), code('NAME_MISMATCH'));
  await admin.deleteCa('Org', admin.SYSTEM);
  const [mine] = await storage.listOwnCertificates(user(me));
  assert.deepEqual([mine!.status, mine!.hasKey], ['REVOKED', true]);
  await admin.createCa('Org', admin.SYSTEM);
  const again = await org();
  assert.ok(again.crlNumber > renewed.crlNumber, 'numbers go on rising');
  assert.ok(!listed(again.crlDer!, cert.certDer), 'not a certificate of this CA');
});

test('a certificate being issued while the CA is deleted does not survive it', async () => {
  const me = user(await addUser(await addDomain(), 'me'));
  await admin.createCa('Org', admin.SYSTEM);
  const issuing = admin.issueNow(await box(me), admin.SYSTEM);
  await new Promise((r) => setTimeout(r, 20)); // the key is being made
  await admin.deleteCa('Org', admin.SYSTEM);
  await issuing.catch(() => undefined);
  assert.ok((await storage.listOwnCertificates(me)).every((c) => c.status === 'REVOKED'));
});

test('revocation list: parallel revocations are all in it, imported and expired ones are not', async () => {
  const domain = await addDomain();
  await admin.createCa('Org', admin.SYSTEM);
  const ca = (await storage.loadMailCa())!;
  const boxes = await Promise.all(Array.from({ length: 6 }, (_, i) => addUser(domain, `u${i}`)));
  const certs = await Promise.all(boxes.map(async (u) => admin.issueNow(await box(user(u)), admin.SYSTEM)));
  const before = (await org()).crlNumber;
  await Promise.all(certs.slice(0, 5).map(async (c, i) => admin.revokeKey(await box(user(boxes[i]!)), c, 'lost phone', admin.SYSTEM)));
  const after = await org();
  assert.ok(certs.slice(0, 5).every((c) => listed(after.crlDer!, c.certDer)));
  assert.ok(!listed(after.crlDer!, certs[5]!.certDer));
  assert.equal(after.crlNumber, before + 5);
  await assert.rejects(admin.revokeKey(await box(user(boxes[0]!)), (await storage.getOwnCertificate(certs[0]!.id))!, 'x', admin.SYSTEM), code('ALREADY_REVOKED'));

  const imported = testCertificate({ addresses: ['u5@x.example'], privateKey: key });
  const old = testCertificate({ addresses: ['u5@x.example'], privateKey: key, issuer: ca, to: inDays(-1), from: inDays(-9) });
  for (const [c, source] of [[imported, 'IMPORTED'], [old, 'ISSUED']] as const) {
    const row = await storage.activateCertificate(user(boxes[5]!), { ...c, chainDer: [], source }, 'supersede');
    await admin.revokeKey(await box(user(boxes[5]!)), row, 'x', admin.SYSTEM);
  }
  const last = (await org()).crlDer!;
  assert.ok(!listed(last, imported.certDer) && !listed(last, old.certDer));
  assert.equal(await admin.crlDue(), true, 'revoked just before the list: another gateway may not have seen it');
  await prisma.smimeKey.updateMany({ where: { notAfter: { gte: new Date() } }, data: { revokedAt: inDays(-1) } });
  assert.equal(await admin.crlDue(Date.now() + 0.9 * DAY), false, 'the expired one does not make a list due');
  assert.equal(await admin.crlDue(Date.now() + 1.1 * DAY), true);
});

test('import: only addresses of the mailbox, only certificates that can sign, encrypt and are for mail', async () => {
  const domain = await addDomain();
  const me = await addUser(domain, 'me');
  await addAlias(domain, `alias@${domain.name}`, { targetUserId: me.id });
  const other = await addUser(domain, 'other');
  const b = await box(user(me));
  const p12 = (o: Parameters<typeof testCertificate>[0], password = 'pw') =>
    storage.writeP12({ ...testCertificate({ privateKey: key, ...o }), chainDer: [] } as unknown as OwnKey, [], password);
  const run = (file: Buffer, password = 'pw') => admin.importCertificate(b, file, password, admin.SYSTEM);

  await assert.rejects(run(Buffer.from('no p12')), code('P12_UNREADABLE'));
  await assert.rejects(run(Buffer.alloc(65 * 1024)), code('P12_TOO_LARGE'));
  await assert.rejects(run(p12({ addresses: [me.email] }), 'wrong'), code('P12_WRONG_PASSWORD'));
  for (const addresses of [[], [other.email], [me.email, other.email], [me.email, 'ceo@bank.example']]) {
    await assert.rejects(run(p12({ addresses })), code('ADDRESS_MISMATCH'), String(addresses));
  }
  const bad: Parameters<typeof testCertificate>[0][] = [
    { to: inDays(-1), from: inDays(-9) }, { from: inDays(1) }, { eku: ['1.3.6.1.5.5.7.3.1'] },
    { keyUsage: 1 /* digitalSignature */ }, { keyUsage: 4 /* keyEncipherment */ }, { ca: true },
  ];
  for (const o of bad) await assert.rejects(run(p12({ addresses: [me.email], ...o })), code('CERT_NOT_USABLE'), JSON.stringify(o));
  assert.deepEqual(await storage.listOwnCertificates(user(me)), []);

  await admin.createCa('Org', admin.SYSTEM);
  await admin.issueNow(b, admin.SYSTEM);
  const file = p12({ addresses: [me.email.toUpperCase(), `alias@${domain.name}`] });
  assert.equal((await run(file)).status, 'ACTIVE');
  assert.deepEqual((await storage.listOwnCertificates(user(me))).map((c) => `${c.source} ${c.status}`).sort(), ['IMPORTED ACTIVE', 'ISSUED SUPERSEDED']);
  await assert.rejects(admin.importCertificate({ ...(await box(user(other))), addresses: b.addresses }, file, 'pw', admin.SYSTEM), code('CERT_NOT_USABLE'), 'held by another mailbox');

  await jobs.runSmimeMaintenance();
  assert.equal((await storage.listOwnCertificates(user(me))).find((c) => c.status === 'ACTIVE')!.source, 'IMPORTED', 'the run leaves it alone');
});

test('maintenance: users and shared mailboxes, inactive ones not, a lost alias and a deleted mailbox', async () => {
  const domain = await addDomain();
  const [me, off, gone] = [await addUser(domain, 'me'), await addUser(domain, 'off', { active: false }), await addUser(domain, 'gone')];
  const team = await addShared(domain, 'team');
  const alias = await addAlias(domain, `alias@${domain.name}`, { targetUserId: me.id });
  await jobs.runSmimeMaintenance(); // no CA: nothing
  assert.equal(await prisma.smimeKey.count(), 0);
  await admin.createCa('Org', admin.SYSTEM);
  await Promise.all([jobs.runSmimeMaintenance(), jobs.runSmimeMaintenance()]); // two gateways
  assert.equal(await prisma.smimeKey.count(), 3, 'one each');
  assert.equal((await storage.listOwnCertificates(user(off))).length, 0);
  assert.equal((await storage.listOwnCertificates({ kind: 'shared', id: team.id }))[0]!.status, 'ACTIVE');
  const [mine] = await storage.listOwnCertificates(user(me));
  assert.deepEqual([...mine!.addresses].sort(), [`alias@${domain.name}`, me.email]);
  assert.equal(await jobs.smimeRunning(), false);
  await jobs.runSmimeMaintenance();
  assert.equal(await prisma.smimeKey.count(), 3, 'nothing to do');

  // also with automatic issue off: what went away is revoked and in the list, nothing new is made
  await admin.updateSmimeSettings({ autoIssue: false }, admin.SYSTEM);
  const [lost] = await storage.listOwnCertificates(user(gone));
  await prisma.emailAlias.delete({ where: { id: alias.id } });
  await prisma.user.delete({ where: { id: gone.id } });
  await jobs.runSmimeMaintenance();
  const list = (await org()).crlDer!;
  assert.ok(listed(list, mine!.certDer) && listed(list, lost!.certDer));
  const wiped = (await storage.getOwnCertificate(lost!.id))!;
  assert.deepEqual([wiped.status, wiped.hasKey, wiped.owner], ['REVOKED', false, null]);
  assert.equal(await prisma.smimeKey.count(), 3);

  await jobs.requestSmimeIssue(null);
  assert.equal(await jobs.smimeRunning(), true, 'asked for: shown at once');
  await jobs.runSmimeMaintenance();
  assert.equal(await jobs.smimeRunning(), false);
  assert.deepEqual((await storage.listOwnCertificates(user(me)))[0]!.addresses, [me.email]);
  assert.ok((await actions()).filter((a) => a === 'smime.key.issue').length === 4);
});

test('maintenance: a deactivated mailbox loses its certificate, keeps its key, and gets a new one when it comes back', async () => {
  const domain = await addDomain();
  const [me, team] = [await addUser(domain, 'me'), await addShared(domain, 'team')];
  await admin.createCa('Org', admin.SYSTEM);
  await jobs.runSmimeMaintenance();
  const [before] = await storage.listOwnCertificates(user(me));
  await admin.issueNow(await box(user(me)), admin.SYSTEM);
  const mine = (await storage.listOwnCertificates(user(me))).find((c) => c.status === 'ACTIVE');
  assert.equal((await storage.getOwnCertificate(before!.id))!.status, 'SUPERSEDED');
  const [shared] = await storage.listOwnCertificates({ kind: 'shared', id: team.id });
  await prisma.user.updateMany({ where: { id: me.id }, data: { active: false } });
  await prisma.sharedMailbox.updateMany({ where: { id: team.id }, data: { active: false } });
  redis.keys.set('smime:maintenance:lock', 'other gateway'); // needs no lock
  await jobs.runSmimeMaintenance();
  redis.keys.delete('smime:maintenance:lock');
  const list = (await org()).crlDer!;
  for (const cert of [before!, mine!, shared!]) { // a renewed one still signs until it ends
    const now = (await prisma.smimeKey.findUnique({ where: { id: cert.id } }))!;
    assert.deepEqual([now.status, now.revokeReason, !!now.keyEnc, listed(list, cert.certDer)], ['REVOKED', 'mailbox-deactivated', true, true]);
  }
  await assert.rejects(admin.importCertificate(await box(user(me)), Buffer.alloc(0), '', admin.SYSTEM), code('MAILBOX_INACTIVE'));
  await jobs.runSmimeMaintenance();
  assert.equal(await prisma.smimeKey.count(), 3, 'nothing is issued');
  assert.equal((await actions()).filter((a) => a === 'smime.key.revoke').length, 3);
  await prisma.user.updateMany({ where: { id: me.id }, data: { active: true } });
  await jobs.runSmimeMaintenance();
  const certs = await storage.listOwnCertificates(user(me));
  assert.deepEqual(certs.map((c) => c.status).sort(), ['ACTIVE', 'REVOKED', 'REVOKED']);
});

test('maintenance: an imported certificate survives the deactivation, is not used meanwhile and works again afterwards', async () => {
  const domain = await addDomain();
  const me = await addUser(domain, 'me');
  const file = storage.writeP12({ ...testCertificate({ privateKey: key, addresses: [me.email] }), chainDer: [] } as unknown as OwnKey, [], 'pw');
  const { id } = await admin.importCertificate(await box(user(me)), file, 'pw', admin.SYSTEM);
  await prisma.user.updateMany({ where: { id: me.id }, data: { active: false } });
  await jobs.runSmimeMaintenance();
  await jobs.runSmimeMaintenance();
  const resting = (await prisma.smimeKey.findUnique({ where: { id } }))!;
  assert.deepEqual([resting.status, resting.inactive.length, await storage.certificateForAddress(me.email)], ['ACTIVE', 1, null]);
  await prisma.user.updateMany({ where: { id: me.id }, data: { active: true } });
  await jobs.runSmimeMaintenance();
  assert.deepEqual((await storage.listOwnCertificates(user(me))).map((c) => [c.id, c.status]), [[id, 'ACTIVE']], 'no new import, none issued beside it');
  assert.equal((await storage.certificateForAddress(me.email))?.fingerprint, resting.fingerprint);
  assert.equal((await storage.findOwnCertificate(resting.fingerprint))!.revokedAt, null);
});

test('maintenance: a request waits while another gateway holds the lock; an unreadable CA key ends it', async () => {
  const domain = await addDomain();
  await addUser(domain, 'me');
  await admin.createCa('Org', admin.SYSTEM);
  await admin.updateSmimeSettings({ autoIssue: false }, admin.SYSTEM);
  redis.keys.set('smime:maintenance:lock', 'other gateway');
  await jobs.requestSmimeIssue(domain.id);
  await jobs.runSmimeMaintenance();
  assert.equal(await prisma.smimeKey.count(), 0);
  assert.deepEqual(await redis.smembers('smime:issue-requested'), [domain.id]);
  assert.equal(redis.keys.get('smime:maintenance:lock'), 'other gateway');
  redis.keys.delete('smime:maintenance:lock');

  const { caKeyEnc } = await org();
  await prisma.smimeOrg.updateMany({ where: {}, data: { caKeyEnc: caKeyEnc!.slice(0, -4) + 'AAAA' } });
  await assert.rejects(jobs.runSmimeMaintenance());
  assert.equal(await jobs.smimeRunning(), false, 'the panel does not wait for ever');
});
