/**
 * 12.6: LDAP connection API — the stored bind password stays with the server it was
 * saved for (save and draft test), unencrypted connections are refused, values survive
 * a round trip. Infra-free (fake Prisma, fake directory client).
 * Run: node --import tsx --test --test-force-exit src/routes/admin/ldap.test.ts  (in packages/api-gateway)
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] ??= 'error';
delete process.env['LDAP_ALLOW_INSECURE'];

const { createFakePrisma, createFakeRedis } = await import('@coremail/storage/auth/testing');
const db = createFakePrisma();
const redis = createFakeRedis();
Object.assign(redis, { publish: async () => 1 });
const auditRows: Record<string, unknown>[] = [];
(db as unknown as Record<string, unknown>)['auditLog'] = {
  create: async (a: { data: Record<string, unknown> }) => { auditRows.push(a.data); return a.data; },
};
(globalThis as Record<string, unknown>)['__prisma'] = db;
(globalThis as Record<string, unknown>)['__authRedis'] = redis;

const express = (await import('express')).default;
const core = await import('@coremail/core');
const ldap = await import('@coremail/auth-ldap');
const { adminLdapRouter } = await import('./ldap.js');
const { ALWAYS_AUDIT, auditMiddleware } = await import('../../lib/audit.js');

/** Every connection the server opened, with the password it sent. */
const opened: { host: string; password?: string }[] = [];
ldap.setLdapClientFactory((s) => {
  const seen: { host: string; password?: string } = { host: s.host };
  opened.push(seen);
  return {
    async startTLS() { /* no-op */ },
    async bind(_dn: string, password: string) { seen.password = password; },
    async search() { return { searchEntries: [{ dn: 'cn=a' }, { dn: 'cn=b' }] }; },
    async unbind() { /* no-op */ },
  };
});

let server: Server;
let base = '';
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/admin', auditMiddleware);
  app.use('/api/v1/admin/ldap', adminLdapRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/admin/ldap`;
});
after(() => { server.close(); });

const CONFIG = {
  host: 'dc.example.test', port: 389, ssl: false, startTls: true, tlsVerify: true, tlsCaCert: null as string | null,
  baseDN: 'dc=example,dc=test', bindDN: 'cn=svc', userDN: 'ou=people,dc=example,dc=test', userFilter: '(sAMAccountName={{username}})',
};
const SECRET = 'stored-secret';

beforeEach(async () => {
  for (const t of ['user', 'domain', 'ldapConfig', 'serverSettings', 'adminScope'] as const) db[t].rows = [];
  opened.length = 0;
  auditRows.length = 0;
  await db.serverSettings.create({ data: { id: 'singleton', requireMfaForAdmins: false } });
  await db.domain.create({ data: { id: 'd1', name: 'example.test' } });
  await db.domain.create({ data: { id: 'd2', name: 'new.test' } });
  await db.user.create({ data: { id: 'org', email: 'org@example.test', role: 'ORGANIZATION_MANAGEMENT', domainId: 'd1', active: true } });
  await db.user.create({ data: { id: 'view', email: 'view@example.test', role: 'VIEW_ONLY_ORG', domainId: 'd1', active: true } });
  await db.ldapConfig.create({ data: { ...CONFIG, domainId: 'd1', bindPassword: ldap.encryptBindPassword(SECRET), groupFilter: null, attributeMap: {}, enabled: true, syncEnabled: true } });
});

async function call(method: string, path: string, body?: unknown, user: 'org' | 'view' = 'org') {
  const token = core.signAccessToken({
    sub: user, email: `${user}@example.test`, role: user === 'org' ? 'ORGANIZATION_MANAGEMENT' : 'VIEW_ONLY_ORG', domainId: 'd1', sessionId: `s-${user}`, mfaVerified: true,
  });
  const r = await fetch(base + path, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, text, json: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
}
const stored = () => db.ldapConfig.rows.find((r) => r['domainId'] === 'd1')!;

const CHANGES: Record<string, object> = {
  host: { host: 'attacker.example' },
  port: { port: 3890 },
  'ssl instead of StartTLS': { ssl: true, startTls: false },
  tlsVerify: { tlsVerify: false },
  tlsCaCert: { tlsCaCert: '-----BEGIN CERTIFICATE-----\nx' },
};

for (const [name, change] of Object.entries(CHANGES)) {
  test(`changed ${name}: save and draft test need the password again, nothing is sent or stored`, async () => {
    const beforeRow = JSON.stringify(stored());
    for (const bindPassword of [undefined, '']) {
      const config = { ...CONFIG, ...change, bindPassword };
      for (const r of [await call('PUT', '/d1', config), await call('POST', '/d1/test', { config })]) {
        assert.equal(r.status, 400, r.text);
        assert.equal(r.json['code'], 'BIND_PASSWORD_REQUIRED');
      }
    }
    assert.equal(opened.length, 0, 'no connection was opened');
    assert.equal(JSON.stringify(stored()), beforeRow);

    // with the password it goes through, and only the typed one is sent
    const config = { ...CONFIG, ...change, bindPassword: 'typed' };
    assert.equal((await call('POST', '/d1/test', { config })).json['success'], true);
    assert.deepEqual(opened.map((o) => o.password), ['typed']);
    assert.equal(JSON.stringify(stored()), beforeRow, 'a test stores nothing');
    assert.equal((await call('PUT', '/d1', config)).status, 200);
    assert.equal(ldap.readBindPassword(stored()['bindPassword'] as string).password, 'typed');
  });
}

test('unchanged target: the stored password is kept on save and used by the draft test', async () => {
  // other spelling of the same target, other user folder
  const config = { ...CONFIG, host: ' DC.example.test ', tlsCaCert: '', userDN: 'ou=other', bindPassword: '' };
  const r = await call('POST', '/d1/test', { config });
  assert.equal(r.json['success'], true, r.text);
  assert.equal(r.json['usersFound'], 2);
  assert.deepEqual(opened, [{ host: 'DC.example.test', password: SECRET }]);
  assert.equal((await call('PUT', '/d1', config)).status, 200);
  assert.equal(ldap.readBindPassword(stored()['bindPassword'] as string).password, SECRET);

  // an omitted CA keeps the stored one, so it is no change
  stored()['tlsCaCert'] = 'PEM';
  const { tlsCaCert: _omitted, ...noCa } = CONFIG;
  assert.equal((await call('PUT', '/d1', noCa)).status, 200);
  assert.equal(stored()['tlsCaCert'], 'PEM');

  // startTls has no effect next to ssl: dropping it is no change of the target
  Object.assign(stored(), { ssl: true, startTls: true, port: 636 });
  assert.equal((await call('PUT', '/d1', { ...noCa, ssl: true, startTls: false, port: 636 })).status, 200);
});

test('a new connection can be tested before it is saved, but not without a password', async () => {
  const none = await call('POST', '/d2/test', { config: CONFIG });
  assert.equal(none.status, 400);
  assert.equal(none.json['code'], 'BIND_PASSWORD_REQUIRED');
  assert.equal((await call('POST', '/d2/test', { config: { ...CONFIG, bindPassword: 'pw' } })).json['success'], true);
  assert.equal(db.ldapConfig.rows.length, 1);
  assert.equal((await call('POST', '/d2/test', {})).status, 404, 'nothing stored to test');
  assert.equal((await call('POST', '/nope/test', { config: { ...CONFIG, bindPassword: 'pw' } })).status, 404);
});

test('the draft test validates like a save, needs write access and is audited without values', async () => {
  const bad = [{ ...CONFIG, userFilter: '(uid=fix)' }, { ...CONFIG, port: 0 }, { ...CONFIG, bindPassword: 'enc:v1:x' }, null, 'x'];
  for (const config of bad) assert.equal((await call('POST', '/d1/test', { config })).status, 400);
  assert.equal((await call('POST', '/d1/test', { config: CONFIG }, 'view')).status, 403);
  assert.equal(opened.length, 0);
  auditRows.length = 0;
  await call('POST', '/d1/test', { config: { ...CONFIG, bindPassword: 'typed-secret' } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(auditRows.length, 1);
  assert.match(String(auditRows[0]!['action']), /^ldap\..*test\.post$/);
  assert.ok(ALWAYS_AUDIT.test(String(auditRows[0]!['action'])));
  assert.ok(!JSON.stringify(auditRows).includes('typed-secret'));
});

test('unencrypted: refused on save and test except for this machine and LDAP_ALLOW_INSECURE; stored ones are marked, not changed', async () => {
  const plain = { ...CONFIG, startTls: false, bindPassword: 'pw' };
  for (const host of ['dc.example.test', '127.example.test', '127.0.0.1.example.test']) {
    for (const r of [await call('PUT', '/d1', { ...plain, host }), await call('POST', '/d1/test', { config: { ...plain, host } })]) {
      assert.equal(r.status, 400, host);
      assert.equal(r.json['code'], 'LDAP_TLS_REQUIRED');
    }
  }
  assert.equal(opened.length, 0);
  assert.equal((await call('PUT', '/d2', { ...plain, host: '127.0.0.1' })).status, 200);
  process.env['LDAP_ALLOW_INSECURE'] = 'true';
  try { assert.equal((await call('PUT', '/d2', plain)).status, 200); } finally { delete process.env['LDAP_ALLOW_INSECURE']; }

  const list = JSON.parse((await call('GET', '')).text) as Record<string, unknown>[];
  assert.deepEqual(list.map((c) => [c['domainId'], c['transportRefused']]).sort(), [['d1', false], ['d2', true]]);
  const one = await call('GET', '/d2');
  assert.deepEqual([one.json['ssl'], one.json['startTls'], one.json['transportRefused']], [false, false, true]);
});

test('a stored unencrypted connection can be switched off, but nothing else about it can be saved', async () => {
  Object.assign(stored(), { startTls: false });
  const plain = { ...CONFIG, startTls: false };
  assert.equal((await call('PUT', '/d1', { ...plain, enabled: true })).json['code'], 'LDAP_TLS_REQUIRED');
  assert.equal((await call('PUT', '/d1', { ...plain, enabled: false, host: 'evil.example.test', bindPassword: 'pw' })).json['code'], 'LDAP_TLS_REQUIRED');
  assert.equal((await call('PUT', '/d1', { ...plain, enabled: false })).status, 200);
  assert.equal(stored()['enabled'], false);
  assert.equal(opened.length, 0);
});

test('two saves at the same moment never join a new password to the old server', async () => {
  const real = db.ldapConfig.findUnique;
  db.ldapConfig.findUnique = (async (a: never) => {
    const row = await real.call(db.ldapConfig, a);
    Object.assign(stored(), { host: 'new.example.test', bindPassword: 'other' }); // another admin saves in between
    return row;
  }) as never;
  try {
    const r = await call('PUT', '/d1', CONFIG);
    assert.equal(r.status, 409);
    assert.equal(r.json['code'], 'LDAP_CHANGED');
  } finally { db.ldapConfig.findUnique = real; }
  assert.equal(stored()['host'], 'new.example.test');
});

test('filters, interval and mapping come back exactly as they were sent', async () => {
  const values = {
    userFilter: ' (&(objectClass=user)(|(mail={{email}})(uid={{username}}))) ', groupFilter: ' (memberOf=CN=Mail Ü,DC=example) ',
    syncIntervalMinutes: 137, attributeMap: { mail: 'proxyAddresses', other: 'x' }, enabled: false, syncEnabled: false, allowLocalTakeover: true,
  };
  assert.equal((await call('PUT', '/d1', { ...CONFIG, ...values })).status, 200);
  const { json } = await call('GET', '/d1');
  for (const [k, v] of Object.entries(values)) assert.deepEqual(json[k], v, k);
  assert.equal(json['bindPassword'], undefined);
});
