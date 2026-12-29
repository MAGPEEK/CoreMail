/**
 * /api/v1/admin/smime and /pki: role, scope, MFA, unknown and foreign ids, admin accounts,
 * and the way from the CA to the exported key. With SMIME_TEST_DATABASE_URL on a real
 * PostgreSQL (see test-support/smime-db.ts).
 * Run: node --import tsx --test --test-force-exit src/routes/admin/smime.test.ts  (in packages/api-gateway)
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { addAlias, addDomain, addShared, addUser, prisma, redis, reset } from '../../test-support/smime-db.js';
import { testCertificate } from '@coremail/storage/smime/testing/smime-cert';
import { NO_OPENSSL, withOpenssl } from '@coremail/storage/smime/testing/openssl';
import type { OwnKey } from '@coremail/storage';

const core = await import('@coremail/core');
const storage = await import('@coremail/storage');
const { setSecurityNotifier } = await import('@coremail/storage/auth');
const express = (await import('express')).default;
const { mountAdminRoutes } = await import('./index.js');
const { auditMiddleware } = await import('../../lib/audit.js');
const { pkiRouter } = await import('../pki.js');
const { runSmimeMaintenance } = await import('../../lib/smime-jobs.js');

type Json = Record<string, unknown> & { code?: string };
type Who = { id: string; email: string; role: string; mfa?: boolean };

let server: Server;
let base = '';
const notices: { userId: string; subject: string; bodyText: string }[] = [];
before(async () => {
  setSecurityNotifier(async (n: (typeof notices)[number]) => { notices.push(n); });
  const app = express();
  app.use(express.json());
  app.use('/pki', pkiRouter);
  app.use('/api/v1/admin', auditMiddleware);
  mountAdminRoutes(app);
  app.use(core.errorMiddleware({ error: () => undefined, warn: () => undefined }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());
beforeEach(async () => { await reset(); notices.length = 0; });

async function raw(who: Who, method: string, path: string, body?: unknown): Promise<Response> {
  const token = core.signAccessToken({ sub: who.id, email: who.email, role: who.role as 'USER', domainId: 'x', sessionId: 's', mfaVerified: who.mfa !== false });
  const form = body instanceof FormData;
  return fetch(`${base}/api/v1/admin/smime${path}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body && !form ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: form ? body : JSON.stringify(body) } : {}),
  });
}
async function call(who: Who, method: string, path: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const r = await raw(who, method, path, body);
  assert.equal(r.headers.get('cache-control'), 'no-store', `${method} ${path}`);
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) as Json : {} };
}
const p12Form = (file: Buffer, password: string): FormData => {
  const form = new FormData();
  form.append('password', password);
  form.append('file', new Blob([new Uint8Array(file)]), 'me.p12');
  return form;
};
const p12 = (addresses: string[], password = 'file password') =>
  storage.writeP12({ ...testCertificate({ addresses }), chainDer: [] } as unknown as OwnKey, [], password);

async function world() {
  const [a, b] = [await addDomain(), await addDomain()];
  const admin = async (name: string, role: string, scope?: { id: string }): Promise<Who> => {
    const u = await addUser(a, name, { role });
    if (scope) await prisma.adminScope.create({ data: { userId: u.id, domainId: scope.id } });
    return { id: u.id, email: u.email, role };
  };
  const org = await admin('org', 'ORGANIZATION_MANAGEMENT');
  return {
    a, b, org, noMfa: { ...org, mfa: false },
    servers: await admin('servers', 'SERVER_MANAGEMENT'), recipients: await admin('recipients', 'RECIPIENT_MANAGEMENT'),
    scoped: await admin('scoped', 'RECIPIENT_MANAGEMENT', a), help: await admin('help', 'HELP_DESK'),
    me: await addUser(a, 'me'), foreign: await addUser(b, 'foreign'), team: await addShared(a, 'team'),
  };
}
const UNKNOWN = 'c0000000000000000000000x1';

test('organisation: servers admins read and set, only ORGANIZATION_MANAGEMENT with MFA touches the CA', async () => {
  const w = await world();
  for (const who of [w.recipients, w.scoped, w.help]) assert.equal((await call(who, 'GET', '/')).status, 403);
  const empty = await call(w.servers, 'GET', '/');
  assert.deepEqual([empty.status, empty.json['ca'], empty.json['autoIssue'], empty.json['signDefault'], empty.json['running']], [200, null, true, 'internal', false]);
  assert.equal((await call(w.servers, 'PUT', '/settings', { signDefault: 'some' })).status, 400);
  assert.equal((await call(w.servers, 'PUT', '/settings', { signDefault: 'all' })).json['signDefault'], 'all');

  for (const [method, path, body] of [['POST', '/ca', { name: 'Org' }], ['POST', '/ca/renew', undefined], ['DELETE', '/ca', { confirmName: 'Org' }]] as const) {
    assert.equal((await call(w.servers, method, path, body)).json.code, 'FORBIDDEN_ROLE', path);
    assert.equal((await call(w.noMfa, method, path, body)).json.code, 'MFA_NOT_VERIFIED', path);
  }
  assert.deepEqual((await call(w.org, 'POST', '/ca/renew')).json.code, 'NO_CA');
  assert.equal((await call(w.org, 'POST', '/ca', { name: ' ' })).status, 400);
  const made = await call(w.org, 'POST', '/ca', { name: 'Org' });
  assert.equal(made.status, 200);
  assert.equal(made.json['running'], true, 'the certificates of the mailboxes follow');
  assert.equal((await call(w.org, 'POST', '/ca', { name: 'Org' })).json.code, 'CA_EXISTS');
  assert.equal((await call(w.org, 'DELETE', '/ca', { confirmName: 'x' })).json.code, 'NAME_MISMATCH');
  await addDomain();
  assert.equal(((await call(w.servers, 'GET', '/')).json['ca'] as { uncoveredDomains: string[] }).uncoveredDomains.length, 1);
  assert.deepEqual(((await call(w.org, 'POST', '/ca/renew')).json['ca'] as { uncoveredDomains: string[] }).uncoveredDomains, []);
  assert.equal((await raw(w.org, 'DELETE', '/ca', { confirmName: 'Org' })).status, 204);
});

test('mailboxes: scope is 404, admin accounts belong to ORGANIZATION_MANAGEMENT, foreign addresses are hidden', async () => {
  const w = await world();
  await addAlias(w.b, `alias@${w.b.name}`, { targetUserId: w.me.id });
  assert.equal((await call(w.org, 'POST', `/mailboxes/${w.me.id}/issue`)).json.code, 'NO_CA');
  assert.equal((await call(w.org, 'POST', '/issue-all', {})).json.code, 'NO_CA');
  await call(w.org, 'POST', '/ca', { name: 'Org' });
  const foreign = await call(w.recipients, 'POST', `/mailboxes/${w.foreign.id}/issue`);
  assert.equal(foreign.status, 200);
  const orgKey = (await call(w.org, 'POST', `/mailboxes/${w.org.id}/issue`)).json;

  for (const id of [w.foreign.id, UNKNOWN]) {
    for (const [method, path, body] of [['GET', '', undefined], ['POST', '/issue', undefined], ['POST', '/import', p12Form(Buffer.from('x'), 'x')]] as const) {
      const r = await call(w.scoped, method, `/mailboxes/${id}${path}`, body);
      assert.equal(r.status, 404, `${method} ${path}`);
      assert.deepEqual(r.json, (await call(w.scoped, method, `/shared-mailboxes/${UNKNOWN}${path}`, method === 'GET' ? undefined : body)).json, 'as an unknown id');
    }
  }
  for (const id of [foreign.json['id'], UNKNOWN]) assert.equal((await call(w.scoped, 'POST', `/keys/${id}/revoke`, { reason: 'x' })).status, 404);
  for (const path of [`/mailboxes/${w.org.id}/issue`, `/keys/${orgKey['id']}/revoke`]) {
    assert.equal((await call(w.recipients, 'POST', path, { reason: 'x' })).status, 403, path);
  }
  assert.equal((await call(w.help, 'GET', `/mailboxes/${w.me.id}`)).status, 200);
  assert.equal((await call(w.help, 'POST', `/mailboxes/${w.me.id}/issue`)).status, 403);
  assert.equal((await call(w.servers, 'GET', `/mailboxes/${w.me.id}`)).status, 403);

  const mine = await call(w.scoped, 'POST', `/mailboxes/${w.me.id}/issue`);
  assert.equal(mine.status, 200);
  assert.ok(!JSON.stringify(mine.json).includes(w.b.name), 'the alias in the other domain');
  assert.ok(Date.parse(mine.json['notAfter'] as string) > Date.now());
  assert.ok(JSON.stringify((await call(w.org, 'GET', `/mailboxes/${w.me.id}`)).json).includes(`alias@${w.b.name}`));
  assert.equal((await call(w.scoped, 'POST', `/shared-mailboxes/${w.team.id}/issue`)).status, 200);

  assert.equal((await call(w.scoped, 'POST', '/issue-all', {})).json.code, 'OUT_OF_SCOPE');
  assert.notEqual((await call(w.scoped, 'POST', '/issue-all', { domainId: w.b.id })).status, 202);
  assert.equal((await call(w.org, 'POST', '/issue-all', { domainId: UNKNOWN })).status, 404);
  redis.keys.clear();
  assert.deepEqual(await call(w.scoped, 'POST', '/issue-all', { domainId: w.a.id }), { status: 202, json: { started: true } });
  assert.deepEqual(await redis.smembers('smime:issue-requested'), [w.a.id]);

  const off = await addUser(w.a, 'off', { active: false });
  assert.equal((await call(w.org, 'POST', `/mailboxes/${off.id}/issue`)).json.code, 'MAILBOX_INACTIVE');
  const late = await addUser(await addDomain(), 'late');
  assert.equal((await call(w.org, 'POST', `/mailboxes/${late.id}/issue`)).json.code, 'ADDRESS_NOT_COVERED');
});

test('import, export, revoke, delete key: MFA, codes, notice, and no secret in the audit log', async () => {
  const w = await world();
  await call(w.org, 'POST', '/ca', { name: 'Org' });
  const issued = (await call(w.org, 'POST', `/mailboxes/${w.me.id}/issue`)).json;
  const box = `/mailboxes/${w.me.id}`;
  const file = p12([w.me.email]);

  assert.equal((await call({ ...w.recipients, mfa: false }, 'POST', `${box}/import`, p12Form(file, 'file password'))).json.code, 'MFA_NOT_VERIFIED');
  const refused = async (form: FormData) => { const r = await call(w.recipients, 'POST', `${box}/import`, form); return `${r.status} ${r.json.code}`; };
  assert.equal(await refused(p12Form(file, 'wrong')), '422 P12_WRONG_PASSWORD');
  assert.equal(await refused(p12Form(Buffer.alloc(65 * 1024), 'x')), '422 P12_TOO_LARGE');
  assert.equal(await refused(p12Form(Buffer.from('x'), 'x')), '422 P12_UNREADABLE');
  assert.equal(await refused(new FormData()), '422 P12_UNREADABLE');
  assert.equal(await refused(p12Form(p12([w.foreign.email]), 'file password')), '422 ADDRESS_MISMATCH');
  const imported = await call(w.recipients, 'POST', `${box}/import`, p12Form(file, 'file password'));
  assert.deepEqual([imported.status, imported.json['source'], imported.json['status'], imported.json['hasKey']], [200, 'IMPORTED', 'ACTIVE', true]);

  const key = `/keys/${issued['id']}`;
  const password = 'twelve chars or more';
  assert.equal((await call(w.recipients, 'POST', `${key}/export`, { password })).json.code, 'FORBIDDEN_ROLE');
  assert.equal((await call(w.noMfa, 'POST', `${key}/export`, { password })).json.code, 'MFA_NOT_VERIFIED');
  assert.equal((await call(w.org, 'POST', `${key}/export`, { password: 'elevenchars' })).json.code, 'WEAK_PASSWORD');
  assert.equal((await call(w.org, 'POST', `/keys/${UNKNOWN}/export`, { password })).status, 404);
  const out = await raw(w.org, 'POST', `${key}/export`, { password });
  assert.deepEqual([out.status, out.headers.get('content-type'), out.headers.get('cache-control')], [200, 'application/x-pkcs12', 'no-store']);
  const opened = storage.readP12(Buffer.from(await out.arrayBuffer()), password);
  assert.equal(storage.certificateFingerprint(opened.certDer), issued['fingerprint']);
  assert.equal(opened.chainDer.length, 1, 'with the CA certificate');
  assert.deepEqual(notices.map((n) => [n.userId, n.subject]), [[w.me.id, 'Your mail certificate was exported by an administrator']]);

  const earlier = (await call(w.org, 'GET', box)).json['earlier'] as Json[];
  assert.ok(earlier[0]!['exportedAt']);
  assert.equal((await call(w.recipients, 'POST', `${key}/revoke`, { reason: ' ' })).status, 400);
  assert.equal((await call(w.recipients, 'POST', `${key}/revoke`, { reason: 'lost' })).json['status'], 'REVOKED');
  assert.equal((await call(w.recipients, 'POST', `${key}/revoke`, { reason: 'lost' })).json.code, 'ALREADY_REVOKED');
  assert.equal((await call(w.noMfa, 'DELETE', `${key}/key`)).json.code, 'MFA_NOT_VERIFIED');
  assert.equal((await call(w.org, 'DELETE', `/keys/${imported.json['id']}/key`)).json.code, 'KEY_ACTIVE');
  assert.equal((await call(w.org, 'DELETE', `${key}/key`)).json['hasKey'], false);
  assert.equal((await call(w.org, 'POST', `${key}/export`, { password })).json.code, 'KEY_WIPED');

  await new Promise((r) => setTimeout(r, 200)); // refusals are written in the background
  const rows = await prisma.auditLog.findMany({});
  const exports = rows.filter((r) => r.action === 'smime.key.export').map((r) => r.success ? 'ok' : r.errorMsg).sort();
  assert.deepEqual(exports, ['KEY_WIPED', 'MFA_NOT_VERIFIED', 'WEAK_PASSWORD', 'ok']);
  for (const action of ['smime.ca.create', 'smime.key.issue', 'smime.key.import', 'smime.key.revoke', 'smime.key.delete']) {
    assert.ok(rows.some((r) => r.action === action && r.success), action);
  }
  // one entry per action: a successful one only with its target, a refused export only once
  assert.ok(rows.filter((r) => r.success).every((r) => r.targetId && r.targetName), 'no second, target-less entry for a success');
  // without a target only what was refused before the handler: the role and the unknown id (the others are in `exports`)
  assert.equal(rows.filter((r) => !r.targetName && r.action.includes('export')).length, 2);
  assert.doesNotMatch(JSON.stringify(rows), /twelve|elevenchars|file password|PRIVATE|keyEnc|v1:/i);

  // the owner of a deleted mailbox is gone: its certificate is an unknown id
  await prisma.user.delete({ where: { id: w.me.id } });
  assert.equal((await call(w.org, 'POST', `/keys/${imported.json['id']}/export`, { password })).status, 404);
});

test('public: certificate and revocation list as openssl reads them; 404 without a CA', { skip: NO_OPENSSL }, async () => {
  const w = await world();
  for (const file of ['crt', 'crl']) assert.equal((await fetch(`${base}/pki/mail-ca.${file}`)).status, 404);
  await call(w.org, 'POST', '/ca', { name: 'Org & "Söhne"' });
  await runSmimeMaintenance();
  const good = (await storage.listOwnCertificates({ kind: 'user', id: w.me.id }))[0]!;
  const bad = (await storage.listOwnCertificates({ kind: 'user', id: w.foreign.id }))[0]!;
  await call(w.org, 'POST', '/ca/renew'); // the list is checked against the renewed certificate
  await call(w.org, 'POST', `/keys/${bad.id}/revoke`, { reason: 'lost' });
  const get = async (file: string, type: string) => {
    const r = await fetch(`${base}/pki/mail-ca.${file}`);
    assert.deepEqual([r.status, r.headers.get('content-type'), r.headers.get('cache-control')], [200, type, 'max-age=3600']);
    return Buffer.from(await r.arrayBuffer());
  };
  const [crt, crl] = [await get('crt', 'application/pkix-cert'), await get('crl', 'application/pkix-crl')];
  await withOpenssl((o) => {
    o.write('ca.pem', new X509Certificate(crt).toString());
    o.write('crl.der', crl);
    assert.ok(o.run('crl', '-inform', 'DER', '-in', 'crl.der', '-out', 'crl.pem').ok);
    for (const [name, cert] of [['good', good], ['bad', bad]] as const) o.write(`${name}.pem`, new X509Certificate(cert.certDer).toString());
    const verify = (name: string) => o.run('verify', '-crl_check', '-purpose', 'smimesign', '-CAfile', 'ca.pem', '-CRLfile', 'crl.pem', `${name}.pem`);
    assert.ok(verify('good').ok, verify('good').output);
    assert.match(verify('bad').output, /revoked/);
  });
});
