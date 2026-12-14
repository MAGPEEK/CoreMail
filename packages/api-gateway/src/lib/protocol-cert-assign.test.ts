/**
 * 9.3 — protocol TLS single source of truth:
 *  - PUT assigning SMTP/IMAP/POP3 switches ServerSettings.tlsCert (full chain) and
 *    publishes the reload; the previous certificate loses isActiveProtocol; audited;
 *  - removing the services falls back to the self-signed default for the public host name;
 *  - staging certificates never get mail services (PUT 409, POST /letsencrypt 400,
 *    activate-protocol 409); activate-protocol also sets the services;
 *  - startup reconciliation repairs the exact test-server state (LE cert with the
 *    services, self-signed mail.localhost still active) and is idempotent;
 *  - the self-signed default for mail.localhost is regenerated for the public host name
 *    (a trusted certificate is never replaced);
 *  - ACME completion auto-assigns a certificate for the public host name while the mail
 *    protocols use the self-signed default (and activates HTTPS without a trusted one).
 * In-memory Prisma + Redis, no network.
 * Run: node --import tsx --test --test-force-exit src/lib/protocol-cert-assign.test.ts
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, applySelect, setTestEnv } from '../test-support/fake-prisma.js';
import { makeTestCertPem } from '../test-support/fake-acme.js';

setTestEnv();

type Row = Record<string, unknown>;
const certs = new Map<string, Row>();
let settings: Row = {};
const audits: Row[] = [];
let nextId = 1;
let failCertFindMany = false;
/** > 0: the next serverSettings.upsert calls throw (DB hiccup while writing the legacy copy). */
let failSettingsUpserts = 0;
/** > 0: certificate reads resolve late (snapshot taken first) — lets concurrent switches interleave. */
let certReadDelayMs = 0;
const late = <T>(v: T): T | Promise<T> => certReadDelayMs > 0 ? new Promise((r) => setTimeout(() => r(v), certReadDelayMs)) : v;

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      const cond = v as { in?: unknown[]; not?: unknown };
      if (cond.in && !cond.in.includes(row[k])) return false;
      if ('not' in cond && row[k] === cond.not) return false;
    } else if (row[k] !== v) return false;
  }
  return true;
}

installFakePrisma({
  user: { findUnique: () => ({ role: 'ORGANIZATION_MANAGEMENT', active: true }) },
  certificate: {
    findUnique: (a) => {
      const { where, select } = a as { where: { id: string }; select?: Row };
      return late(applySelect(certs.get(where.id) ?? null, select));
    },
    findMany: (a) => {
      if (failCertFindMany) throw new Error('db down');
      const { where, select } = (a ?? {}) as { where?: Row; select?: Row };
      return late([...certs.values()].filter((r) => matches(r, where)).map((r) => applySelect(r, select)));
    },
    create: (a) => {
      const { data, select } = a as { data: Row; select?: Row };
      const row: Row = {
        id: `gen${nextId++}`, isActiveProtocol: false, isActiveHttps: false, acmeStaging: false, chainPem: null,
        createdAt: new Date(), updatedAt: new Date(), ...data,
      };
      certs.set(String(row['id']), row);
      return applySelect(row, select);
    },
    update: (a) => {
      const { where, data, select } = a as { where: { id: string }; data: Row; select?: Row };
      const row = certs.get(where.id);
      if (!row) throw new Error('Record to update not found');
      Object.assign(row, data, { updatedAt: new Date() });
      return applySelect(row, select);
    },
    updateMany: (a) => {
      const { where, data } = a as { where?: Row; data: Row };
      let count = 0;
      for (const r of certs.values()) if (matches(r, where)) { Object.assign(r, data); count++; }
      return { count };
    },
    delete: (a) => { certs.delete((a as { where: { id: string } }).where.id); return {}; },
  },
  serverSettings: {
    findUnique: (a) => applySelect({ ...settings }, (a as { select?: Row }).select),
    upsert: (a) => {
      if (failSettingsUpserts > 0) { failSettingsUpserts--; throw new Error('db hiccup'); }
      Object.assign(settings, (a as { update: Row }).update); return settings;
    },
    update: (a) => { Object.assign(settings, (a as { data: Row }).data); return settings; },
  },
  auditLog: { create: (a) => { audits.push((a as { data: Row }).data); return {}; } },
  domain: { findFirst: () => ({ name: 'heybuddies.de' }) },
});

const published: Array<[string, string]> = [];
(globalThis as Record<string, unknown>)['__certAcmeRedis'] = {
  async publish(channel: string, msg: string) { published.push([channel, msg]); return 1; },
};
// Cluster-wide locks (protocol switch lock; reconcile lock default) — in-memory SET NX PX / compare-and-delete.
const lockKv = new Map<string, string>();
(globalThis as Record<string, unknown>)['__certRenewRedis'] = {
  async set(k: string, v: string, _px: 'PX', _ttl: number, nx?: 'NX') {
    if (nx === 'NX' && lockKv.has(k)) return null;
    lockKv.set(k, v); return 'OK' as const;
  },
  async eval(_s: string, _n: number, k: string, token: string) {
    if (lockKv.get(k) === token) { lockKv.delete(k); return 1; }
    return 0;
  },
};

const core = await import('@coremail/core');
const pca = await import('./protocol-cert-assign.js');
const express = (await import('express')).default;
const { requireAuth } = await import('../middleware/auth.js');
const { adminCertificatesRouter } = await import('../routes/admin/certificates.js');
const { decryptPrivateKey } = await import('@coremail/storage');

const tok = core.signAccessToken({ sub: 'admin', email: 'admin@example.com', role: 'ORGANIZATION_MANAGEMENT', domainId: 'd1', sessionId: 's', mfaVerified: true });
let server: Server;
let base = '';
before(async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(express.json());
  app.use('/api/v1/admin/certificates', requireAuth, adminCertificatesRouter);
  app.use(core.errorMiddleware({ error: () => undefined, warn: () => undefined }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());
beforeEach(() => {
  certs.clear(); audits.length = 0; published.length = 0; certReadDelayMs = 0; lockKv.clear(); failSettingsUpserts = 0;
  settings = { id: 'singleton', publicHostname: 'mail.heybuddies.de', tlsCert: null, tlsKey: null };
});

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: Row }> {
  const r = await fetch(`${base}/api/v1/admin/certificates${path}`, {
    method, headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let json: Row = {};
  try { json = JSON.parse(text) as Row; } catch { /* empty */ }
  return { status: r.status, json };
}

const PEM_LE = makeTestCertPem(['mail.heybuddies.de']);
const PEM_SELF_LOCALHOST = makeTestCertPem(['mail.localhost']);

function addCert(id: string, over: Row = {}): Row {
  const row: Row = {
    id, name: id, type: 'LETSENCRYPT', status: 'ACTIVE', domains: ['mail.heybuddies.de'], services: [],
    acmeEmail: 'admin@heybuddies.de', autoRenew: true, acmeStaging: false, certPem: PEM_LE, keyPem: 'KEY-LE',
    chainPem: null, acmeAccount: null, isActiveProtocol: false, isActiveHttps: false,
    lastError: null, lastErrorCode: null, updatedAt: new Date(), createdAt: new Date(), ...over,
  };
  certs.set(id, row);
  return row;
}
/** The verified test-server state (BCP showed SMTP/IMAP/POP3 on LE, ports served mail.localhost). */
function testServerState(): { le: Row; self: Row } {
  const self = addCert('self', {
    name: 'mail.localhost', type: 'SELF_SIGNED', domains: ['mail.localhost'], services: [], autoRenew: false,
    certPem: PEM_SELF_LOCALHOST, keyPem: 'KEY-SELF', isActiveProtocol: true, acmeEmail: null,
  });
  const le = addCert('le', { name: 'mail.heybuddies.de', services: ['SMTP', 'IMAP', 'POP3'] });
  settings['tlsCert'] = PEM_SELF_LOCALHOST;
  settings['tlsKey'] = 'KEY-SELF';
  return { le, self };
}
const settingsReloads = () => published.filter(([c]) => c === core.CHANNEL_SETTINGS_RELOAD);
const tick = () => new Promise((r) => setTimeout(r, 30));

// ── PUT = the switch ─────────────────────────────────────────────────────────

test('10.9.6: a switch whose legacy-copy write fails is repaired by retrying it', async () => {
  const { le, self } = testServerState();
  le['services'] = [];
  self['services'] = ['SMTP', 'IMAP', 'POP3'];
  failSettingsUpserts = 1;
  const failed = await call('PUT', '/le', { services: ['SMTP', 'IMAP', 'POP3'] });
  assert.notEqual(failed.status, 200, 'the failed write is reported');
  assert.deepEqual(self['services'], ['SMTP', 'IMAP', 'POP3'], 'nothing moved (one transaction)');
  assert.equal(settingsReloads().length, 0);
  const r = await call('PUT', '/le', { services: ['SMTP', 'IMAP', 'POP3'] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(settings['tlsCert'], PEM_LE, 'retry writes the legacy copy');
  assert.equal(le['isActiveProtocol'], true);
  assert.equal(settingsReloads().length, 1, 'retry publishes the reload');
});

test('PUT services on a trusted cert applies it: tlsCert switched, reload published, previous cert inactive, audited', async () => {
  const { le, self } = testServerState();
  le['services'] = [];
  self['services'] = ['SMTP', 'IMAP', 'POP3'];
  const r = await call('PUT', '/le', { services: ['SMTP', 'IMAP', 'POP3'] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json['protocolApplied'], true);
  assert.deepEqual(r.json['services'], ['SMTP', 'IMAP', 'POP3']);
  assert.deepEqual(r.json['protocols'], ['SMTP', 'IMAP', 'POP3']);
  assert.equal(settings['tlsCert'], PEM_LE);
  assert.match(String(settings['tlsKey']), /^enc:v1:/, 'tlsKey stored encrypted');
  assert.equal(decryptPrivateKey(String(settings['tlsKey'])), 'KEY-LE');
  assert.equal(le['isActiveProtocol'], true);
  assert.equal(self['isActiveProtocol'], false, 'previous cert loses isActiveProtocol');
  assert.deepEqual(self['services'], []);
  assert.equal(settingsReloads().length, 1, 'CHANNEL_SETTINGS_RELOAD published');
  assert.ok(published.some(([c]) => c === 'coremail:tls:reload'));
  await tick();
  const a = audits.find((x) => x['action'] === 'certificate.protocol.switch');
  assert.ok(a, 'switch audited');
  assert.equal(a!['targetId'], 'le');
  assert.equal(a!['actorEmail'], 'admin@example.com');
  assert.deepEqual((a!['changes'] as Row)['from'], [{ id: 'self', name: 'mail.localhost' }]);
  // 10.9: one audit entry per protocol, naming it
  const switches = audits.filter((x) => x['action'] === 'certificate.protocol.switch');
  assert.deepEqual(switches.map((x) => (x['changes'] as Row)['protocol']), ['SMTP', 'IMAP', 'POP3']);
});

test('PUT with the full chain: chainPem is appended to the served PEM', async () => {
  const chain = makeTestCertPem(['Intermediate CA']);
  addCert('c1', { type: 'CUSTOM', chainPem: chain });
  const r = await call('PUT', '/c1', { services: ['IMAP', 'POP3', 'SMTP'] });
  assert.equal(r.status, 200);
  assert.ok(String(settings['tlsCert']).includes(chain.trim().split('\n')[1]!), 'intermediate served');
  assert.ok(String(settings['tlsCert']).startsWith(PEM_LE.trim().split('\n')[0]!));
});

test('PUT removing the services from the protocol cert → self-signed default for the public host name', async () => {
  const le = addCert('le', { services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true });
  settings['tlsCert'] = PEM_LE;
  const r = await call('PUT', '/le', { services: [] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(le['services'], []);
  assert.equal(le['isActiveProtocol'], false);
  const fallback = [...certs.values()].find((c) => c['type'] === 'SELF_SIGNED')!;
  assert.ok(fallback, 'self-signed default created');
  assert.deepEqual(fallback['domains'], ['mail.heybuddies.de']);
  assert.equal(fallback['isActiveProtocol'], true);
  assert.deepEqual(fallback['services'], ['SMTP', 'IMAP', 'POP3']);
  assert.equal(settings['tlsCert'], fallback['certPem']);
  assert.match(new X509Certificate(String(settings['tlsCert'])).subject, /CN=mail\.heybuddies\.de/);
  assert.equal(settingsReloads().length, 1);

  // the self-signed default itself cannot be left without the services
  const refused = await call('PUT', `/${String(fallback['id'])}`, { services: [] });
  assert.equal(refused.status, 409);
  assert.equal(refused.json['code'], 'PROTOCOL_CERT_REQUIRED');
});

test('a not-yet-issued certificate keeps the assignment pending; nothing switches', async () => {
  testServerState();
  addCert('pending', { status: 'PENDING', certPem: null, keyPem: null });
  const r = await call('PUT', '/pending', { services: ['SMTP', 'IMAP', 'POP3'] });
  assert.equal(r.status, 200);
  assert.equal(r.json['protocolApplied'], false);
  assert.equal(r.json['protocolPending'], 'no-pem');
  assert.equal(settings['tlsCert'], PEM_SELF_LOCALHOST, 'protocol TLS unchanged');
  assert.equal(settingsReloads().length, 0);
});

test('PUT assigning the mail services to an expired certificate is refused; no stale label, nothing switches', async () => {
  const { le } = testServerState();
  const expired = addCert('old', { type: 'CUSTOM', status: 'EXPIRED', certPem: makeTestCertPem(['mail.heybuddies.de'], -1) });
  const r = await call('PUT', '/old', { services: ['SMTP', 'IMAP', 'POP3'] });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.equal(r.json['code'], 'CERT_NOT_VALID');
  assert.deepEqual(expired['services'], [], 'label not stored');
  assert.deepEqual(le['services'], ['SMTP', 'IMAP', 'POP3'], 'holder unchanged');
  assert.equal(settingsReloads().length, 0);
  // renaming a certificate that (legacy) already carries the label stays possible
  expired['services'] = ['SMTP', 'IMAP', 'POP3'];
  assert.equal((await call('PUT', '/old', { name: 'renamed', services: ['SMTP', 'IMAP', 'POP3'] })).status, 200);
});

test('staging certificates never get mail services (PUT 409, POST 400, activate-protocol 409)', async () => {
  const trusted = addCert('trusted', { type: 'CUSTOM', services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true });
  addCert('stg', { acmeStaging: true });
  const put = await call('PUT', '/stg', { services: ['SMTP'] });
  assert.equal(put.status, 409);
  assert.equal(put.json['code'], 'STAGING_NO_MAIL_SERVICES');
  assert.deepEqual(trusted['services'], ['SMTP', 'IMAP', 'POP3']);
  // switching a pending cert with mail services to staging is refused as well
  addCert('p2', { status: 'PENDING', certPem: null, keyPem: null, services: ['SMTP', 'IMAP', 'POP3'] });
  assert.equal((await call('PUT', '/p2', { acmeStaging: true })).status, 409);

  const post = await call('POST', '/letsencrypt', {
    name: 'stg', domains: ['mail.heybuddies.de'], email: 'a@heybuddies.de', staging: true, services: ['IMAP'],
  });
  assert.equal(post.status, 400);
  assert.equal(post.json['code'], 'STAGING_NO_MAIL_SERVICES');

  const act = await call('POST', '/stg/activate-protocol');
  assert.equal(act.status, 409);
  assert.equal(settingsReloads().length, 0);
});

test('activate-protocol (API compatibility) also sets SMTP/IMAP/POP3 as services', async () => {
  const { le, self } = testServerState();
  le['services'] = [];
  self['services'] = ['SMTP', 'IMAP', 'POP3'];
  const r = await call('POST', '/le/activate-protocol');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(le['services'], ['SMTP', 'IMAP', 'POP3']);
  assert.deepEqual(self['services'], []);
  assert.equal(le['isActiveProtocol'], true);
  assert.equal(settings['tlsCert'], PEM_LE);
  assert.equal((await call('POST', '/nope/activate-protocol')).status, 404);
});

test('DELETE of the protocol cert falls back to an existing self-signed default for the host name', async () => {
  const selfPem = makeTestCertPem(['mail.heybuddies.de']);
  const self = addCert('self', { type: 'SELF_SIGNED', domains: ['mail.heybuddies.de'], certPem: selfPem, keyPem: 'K' });
  addCert('le', { services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true });
  const r = await call('DELETE', '/le');
  assert.equal(r.status, 204);
  assert.equal(certs.has('le'), false);
  assert.equal(self['isActiveProtocol'], true, 'existing self-signed default reused');
  assert.equal(settings['tlsCert'], selfPem);
  assert.equal([...certs.values()].filter((c) => c['type'] === 'SELF_SIGNED').length, 1, 'no extra self-signed row');
});

// ── Startup reconciliation ───────────────────────────────────────────────────

test('startup reconciliation repairs the test-server state and is idempotent', async () => {
  const { le, self } = testServerState();
  const r = await pca.reconcileProtocolCertState();
  assert.equal(r.action, 'applied', JSON.stringify(r));
  assert.equal(r.certId, 'le');
  assert.equal(settings['tlsCert'], PEM_LE, 'server_settings.tlsCert now the LE cert');
  assert.equal(le['isActiveProtocol'], true);
  assert.equal(self['isActiveProtocol'], false);
  assert.equal(settingsReloads().length, 1);
  assert.equal(settings['publicHostname'], 'mail.heybuddies.de', 'host name untouched');
  assert.ok(certs.has('self'), 'the self-signed cert is kept (inactive)');

  published.length = 0;
  const again = await pca.reconcileProtocolCertState();
  assert.equal(again.action, 'consistent');
  assert.equal(published.length, 0, 'second run changes nothing');
});

test('reconciliation: isActiveProtocol and services disagree → services win', async () => {
  // A holds the services, B is flagged active and served
  const a = addCert('a', { type: 'CUSTOM', services: ['SMTP', 'IMAP', 'POP3'] });
  const b = addCert('b', { type: 'CUSTOM', certPem: makeTestCertPem(['mail.heybuddies.de']), isActiveProtocol: true });
  settings['tlsCert'] = b['certPem'];
  await pca.reconcileProtocolCertState();
  assert.equal(a['isActiveProtocol'], true);
  assert.equal(b['isActiveProtocol'], false);
  assert.equal(settings['tlsCert'], a['certPem']);
});

test('reconciliation: legacy activate-protocol install (no services anywhere) keeps serving its cert', async () => {
  const le = addCert('le', { isActiveProtocol: true });
  settings['tlsCert'] = PEM_LE;
  const r = await pca.reconcileProtocolCertState();
  assert.equal(r.certId, 'le');
  assert.equal(settings['tlsCert'], PEM_LE);
  assert.deepEqual(le['services'], ['SMTP', 'IMAP', 'POP3'], 'services aligned with what is served');
});

test('reconciliation: staging certs lose mail services; a pending LE keeps its pending assignment', async () => {
  const stg = addCert('stg', { acmeStaging: true, services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true });
  const pending = addCert('pend', { status: 'PENDING', certPem: null, keyPem: null, services: ['SMTP', 'IMAP', 'POP3'] });
  const r = await pca.reconcileProtocolCertState();
  assert.deepEqual(stg['services'], []);
  assert.equal(stg['isActiveProtocol'], false);
  assert.equal(r.action, 'fallback-self-signed');
  assert.deepEqual(pending['services'], ['SMTP', 'IMAP', 'POP3'], 'pending assignment kept');
  const self = [...certs.values()].find((c) => c['type'] === 'SELF_SIGNED')!;
  assert.equal(self['isActiveProtocol'], true);
  assert.deepEqual(self['domains'], ['mail.heybuddies.de']);
});

test('self-signed default for mail.localhost is regenerated for the public host name; a trusted cert never', async () => {
  const self = addCert('self', {
    name: 'mail.localhost', type: 'SELF_SIGNED', domains: ['mail.localhost'], services: ['SMTP', 'IMAP', 'POP3'],
    certPem: PEM_SELF_LOCALHOST, keyPem: 'KEY-SELF', isActiveProtocol: true,
  });
  settings['tlsCert'] = PEM_SELF_LOCALHOST;
  const r = await pca.reconcileProtocolCertState();
  assert.equal(r.action, 'regenerated-self-signed', JSON.stringify(r));
  assert.deepEqual(self['domains'], ['mail.heybuddies.de']);
  assert.equal(pca.certCommonName(String(self['certPem'])), 'mail.heybuddies.de');
  assert.equal(settings['tlsCert'], self['certPem']);
  assert.equal(self['isActiveProtocol'], true);

  // a trusted active certificate is never replaced, even with publicHostname set
  certs.clear(); published.length = 0;
  const le = addCert('le', { services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true, certPem: makeTestCertPem(['mail.localhost']) });
  settings['tlsCert'] = le['certPem'];
  const r2 = await pca.reconcileProtocolCertState();
  assert.equal(r2.action, 'consistent');
  assert.equal(settings['tlsCert'], le['certPem']);

  // no public host name configured → mail.localhost stays
  certs.clear();
  settings['publicHostname'] = 'mail.local';
  const s2 = addCert('s2', { type: 'SELF_SIGNED', domains: ['mail.localhost'], certPem: PEM_SELF_LOCALHOST, services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true });
  settings['tlsCert'] = PEM_SELF_LOCALHOST;
  assert.equal((await pca.reconcileProtocolCertState()).action, 'consistent');
  assert.equal(s2['certPem'], PEM_SELF_LOCALHOST);
});

test('reconciliation without any certificate: self-signed default for the host name is created and applied', async () => {
  settings['tlsCert'] = PEM_SELF_LOCALHOST; // generated by a protocol server, no row
  const r = await pca.reconcileProtocolCertState();
  assert.equal(r.action, 'fallback-self-signed');
  const self = [...certs.values()][0]!;
  assert.equal(self['type'], 'SELF_SIGNED');
  assert.equal(settings['tlsCert'], self['certPem']);
  assert.equal(pca.certCommonName(String(self['certPem'])), 'mail.heybuddies.de');
});

// ── Startup reconciliation lock ──────────────────────────────────────────────

function fakeLockRedis() {
  const kv = new Map<string, string>();
  return {
    kv,
    async set(k: string, v: string, _px: 'PX', _ttl: number, nx?: 'NX') {
      if (nx === 'NX' && kv.has(k)) return null;
      kv.set(k, v); return 'OK' as const;
    },
    async eval(_s: string, _n: number, ...args: string[]) {
      const [k, token] = args as [string, string];
      if (kv.get(k) === token) { kv.delete(k); return 1; }
      return 0;
    },
  };
}

test('startup reconciliation under the Redis lock: held lock → skipped silently, nothing written', async () => {
  const r = fakeLockRedis();
  r.kv.set(pca.RECONCILE_LOCK_KEY, 'other-instance');
  const res = await pca.reconcileProtocolCertStateLocked(new Date(), r);
  assert.equal(res, null);
  assert.equal(certs.size, 0, 'no self-signed row created');
  assert.equal(published.length, 0);
  assert.equal(r.kv.get(pca.RECONCILE_LOCK_KEY), 'other-instance', 'foreign lock untouched');
});

test('startup reconciliation under the Redis lock: concurrent instances create exactly one self-signed default', async () => {
  const r = fakeLockRedis();
  const results = await Promise.all([
    pca.reconcileProtocolCertStateLocked(new Date(), r),
    pca.reconcileProtocolCertStateLocked(new Date(), r),
    pca.reconcileProtocolCertStateLocked(new Date(), r),
  ]);
  assert.equal(results.filter((x) => x !== null).length, 1, 'one instance repairs');
  assert.equal(results.find((x) => x)!.action, 'fallback-self-signed');
  assert.equal([...certs.values()].filter((c) => c['type'] === 'SELF_SIGNED').length, 1, 'no duplicate rows');
  assert.equal(r.kv.has(pca.RECONCILE_LOCK_KEY), false, 'lock released after the run');
  // a later start finds the state consistent (idempotent) and takes the free lock
  const again = await pca.reconcileProtocolCertStateLocked(new Date(), r);
  assert.equal(again?.action, 'consistent');
});

test('startup reconciliation under the Redis lock: Redis unavailable → skipped, lock released on failure', async () => {
  const broken = { set: async () => { throw new Error('ECONNREFUSED'); }, eval: async () => 0 };
  assert.equal(await pca.reconcileProtocolCertStateLocked(new Date(), broken), null);
  assert.equal(certs.size, 0);

  // a failing repair still releases the lock
  const r = fakeLockRedis();
  failCertFindMany = true;
  try {
    await assert.rejects(pca.reconcileProtocolCertStateLocked(new Date(), r), /db down/);
  } finally {
    failCertFindMany = false;
  }
  assert.equal(r.kv.has(pca.RECONCILE_LOCK_KEY), false);
});

// ── ACME completion ──────────────────────────────────────────────────────────

test('ACME completion: a cert for the public host name is auto-assigned while self-signed is in use (+ HTTPS)', async () => {
  const self = addCert('self', { type: 'SELF_SIGNED', domains: ['mail.heybuddies.de'], certPem: makeTestCertPem(['mail.heybuddies.de']), services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true, isActiveHttps: true });
  const le = addCert('le', { domains: ['mail.heybuddies.de', 'autodiscover.heybuddies.de'] });
  assert.equal(await pca.afterAcmeIssued('le', { isRenewal: false }), 'auto-assigned');
  assert.equal(le['isActiveProtocol'], true);
  assert.deepEqual(le['services'], ['SMTP', 'IMAP', 'POP3']);
  assert.equal(self['isActiveProtocol'], false);
  assert.equal(le['isActiveHttps'], true, 'HTTPS activated (only a self-signed one was active)');
  assert.equal(self['isActiveHttps'], false);
  assert.equal(settings['tlsCert'], PEM_LE);
});

test('ACME completion: no auto-assign when a trusted cert serves the mail protocols or the name differs', async () => {
  const other = addCert('other', { type: 'CUSTOM', services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true, isActiveHttps: true });
  const le = addCert('le');
  assert.equal(await pca.afterAcmeIssued('le', { isRenewal: false }), 'none');
  assert.equal(le['isActiveProtocol'], false);
  assert.equal(other['isActiveProtocol'], true);

  certs.clear();
  addCert('self', { type: 'SELF_SIGNED', domains: ['mail.heybuddies.de'], services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true });
  addCert('www', { domains: ['www.heybuddies.de'] });
  assert.equal(await pca.afterAcmeIssued('www', { isRenewal: false }), 'none');
});

test('ACME completion: a renewal of the protocol cert re-applies it (host name kept); trusted HTTPS untouched', async () => {
  settings['publicHostname'] = 'mail.local';
  const https = addCert('https', { type: 'CUSTOM', domains: ['www.heybuddies.de'], isActiveHttps: true });
  const le = addCert('le', { services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true });
  assert.equal(await pca.afterAcmeIssued('le', { isRenewal: true }), 'applied');
  assert.equal(settings['tlsCert'], PEM_LE);
  assert.equal(settings['publicHostname'], 'mail.local', 'renewal never changes the host name');
  assert.equal(https['isActiveHttps'], true);
  assert.equal(le['isActiveHttps'], false);
});

// ── 10.9: front modes (standalone / terminated / passthrough) ────────────────

const phc = await import('./public-https-check.js');
const { preselectedServices } = await import('./acme-order.js');
const frontPeer = (cn: string, issuer: string) => ({
  subject: `CN=${cn}`, issuer, commonName: cn, altNames: [cn], validFrom: '2026-01-01T00:00:00.000Z', validTo: '2027-01-01T00:00:00.000Z',
  fingerprint256: 'AA', selfSigned: false, hostnameMatch: true, trusted: true, chainTrusted: true, trustError: null, expired: false,
});
/** Puts a public HTTPS check result for the mode into the cache. */
function setFrontMode(mode: 'standalone' | 'terminated' | 'passthrough'): void {
  const r = {
    hostname: 'mail.heybuddies.de', port: 443, checkedAt: new Date().toISOString(), outcome: 'valid' as const, reason: null, detail: null,
    peer: frontPeer('mail.heybuddies.de', 'C=US, O=Let\'s Encrypt, CN=R11'),
    servedBy: mode === 'terminated' ? 'upstream' as const : 'coremail' as const, certId: null, certName: null,
  };
  phc.setPublicHttpsResultForTests({ ...r, front: phc.frontOf(r, { deployment: 'kubernetes', proxyProtocolFrom: mode === 'passthrough' ? '10.42.0.0/16' : '' }) });
}

test('10.9 matrix: terminated skips CoreMail\'s own HTTPS (preselection, auto-assignment); standalone / passthrough do not', async () => {
  try {
    for (const mode of ['standalone', 'terminated', 'passthrough'] as const) {
      certs.clear();
      setFrontMode(mode);
      const terminated = mode === 'terminated';
      assert.equal(phc.httpsTerminatedByProxy(), terminated, mode);
      assert.deepEqual(preselectedServices(phc.httpsTerminatedByProxy()), terminated ? ['SMTP', 'IMAP', 'POP3'] : ['SMTP', 'IMAP', 'POP3', 'HTTPS'], mode);
      const self = addCert('self', { type: 'SELF_SIGNED', domains: ['mail.heybuddies.de'], certPem: makeTestCertPem(['mail.heybuddies.de']), services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true, isActiveHttps: true });
      const le = addCert('le', { domains: ['mail.heybuddies.de'] });
      assert.equal(await pca.afterAcmeIssued('le', { isRenewal: false }), 'auto-assigned', mode);
      assert.deepEqual(le['services'], ['SMTP', 'IMAP', 'POP3'], `${mode}: mail protocols always`);
      assert.equal(le['isActiveHttps'], !terminated, `${mode}: HTTPS ${terminated ? 'not ' : ''}auto-assigned`);
      assert.equal(self['isActiveHttps'], terminated, mode);
    }
  } finally {
    phc.resetPublicHttpsCache();
  }
});

test('10.9: an explicit HTTPS claim (manual selection) is still honoured when terminated', async () => {
  try {
    setFrontMode('terminated');
    addCert('self', { type: 'SELF_SIGNED', domains: ['mail.heybuddies.de'], certPem: makeTestCertPem(['mail.heybuddies.de']), isActiveHttps: true });
    const le = addCert('le', { services: ['SMTP', pca.PENDING_HTTPS] });
    assert.equal(await pca.afterAcmeIssued('le', { isRenewal: false }), 'applied');
    assert.equal(le['isActiveHttps'], true);
  } finally {
    phc.resetPublicHttpsCache();
  }
});

test('10.9 GET /admin/certificates: the HTTPS row carries `front` — https_assigned_but_proxy_answers when terminated', async () => {
  try {
    addCert('le', { isActiveHttps: true, services: ['SMTP'] });
    addCert('other', { domains: ['other.heybuddies.de'] });
    let list = (await call('GET', '')).json as unknown as Row[];
    assert.equal(list.find((r) => r['id'] === 'le')?.['front'], null, 'not checked yet');
    assert.equal('front' in list.find((r) => r['id'] === 'other')!, false, 'only the HTTPS row');

    setFrontMode('terminated');
    list = (await call('GET', '')).json as unknown as Row[];
    const f = list.find((r) => r['id'] === 'le')?.['front'] as Row;
    assert.equal(f['mode'], 'terminated');
    assert.deepEqual(f['hint'], { key: 'front.https_assigned_but_proxy_answers', params: { proxy: 'unknown', certName: 'le' } });

    setFrontMode('standalone');
    list = (await call('GET', '')).json as unknown as Row[];
    assert.deepEqual((list.find((r) => r['id'] === 'le')?.['front'] as Row)['hint'], { key: 'front.standalone', params: {} });

    // the self-signed default holding HTTPS is no admin assignment
    certs.clear();
    addCert('self', { type: 'SELF_SIGNED', isActiveHttps: true });
    setFrontMode('terminated');
    list = (await call('GET', '')).json as unknown as Row[];
    assert.equal(((list[0]!['front'] as Row)['hint'] as Row)['key'], 'front.terminated');
  } finally {
    phc.resetPublicHttpsCache();
  }
});

test('selfSignedHostnameFor: real public host names only (strict, shell-safe)', () => {
  assert.equal(pca.selfSignedHostnameFor('Mail.Example.com'), 'mail.example.com');
  assert.equal(pca.selfSignedHostnameFor('mail.local'), 'mail.localhost');
  assert.equal(pca.selfSignedHostnameFor(''), 'mail.localhost');
  assert.equal(pca.selfSignedHostnameFor('mail.example.com"; rm -rf /'), 'mail.localhost');
  assert.equal(pca.selfSignedHostnameFor('localhost'), 'mail.localhost');
});

// ── 10.9: one certificate per protocol ───────────────────────────────────────

const holder = (id: string, services: string[], over: Partial<{ isActiveHttps: boolean; isActiveProtocol: boolean; certPem: string | null }> = {}) => ({
  id, services, isActiveHttps: false, isActiveProtocol: services.length > 0, certPem: 'PEM', ...over,
});

test('planProtocolMove: one protocol moves alone, the others stay where they are', () => {
  const rows = [holder('a', ['SMTP', 'IMAP', 'POP3'], { isActiveHttps: true }), holder('b', [])];
  const { changes, moves } = pca.planProtocolMove(rows, 'b', ['IMAP']);
  assert.deepEqual(changes.get('a'), { services: ['SMTP', 'POP3'] });
  assert.deepEqual(changes.get('b'), { services: ['IMAP'], isActiveProtocol: true });
  assert.deepEqual(moves, [{ protocol: 'IMAP', from: ['a'] }]);
});

test('planProtocolMove: HTTPS is exclusive and independent of the mail protocols', () => {
  const rows = [holder('a', ['SMTP', 'IMAP', 'POP3'], { isActiveHttps: true }), holder('b', [])];
  const { changes, moves } = pca.planProtocolMove(rows, 'b', ['HTTPS']);
  assert.deepEqual(changes.get('a'), { isActiveHttps: false }, 'a keeps SMTP/IMAP/POP3');
  assert.deepEqual(changes.get('b'), { isActiveHttps: true }, 'b gets no mail protocol and no protocol flag');
  assert.deepEqual(moves, [{ protocol: 'HTTPS', from: ['a'] }]);
});

test('planProtocolMove: all four onto one certificate; the last mail protocol taken clears isActiveProtocol', () => {
  const rows = [holder('a', ['SMTP']), holder('b', ['IMAP', 'POP3'], { isActiveHttps: true }), holder('c', [])];
  const { changes, moves } = pca.planProtocolMove(rows, 'c', ['HTTPS', 'POP3', 'SMTP', 'IMAP']);
  assert.deepEqual(changes.get('a'), { services: [], isActiveProtocol: false });
  assert.deepEqual(changes.get('b'), { services: [], isActiveHttps: false, isActiveProtocol: false });
  assert.deepEqual(changes.get('c'), { services: ['SMTP', 'IMAP', 'POP3'], isActiveHttps: true, isActiveProtocol: true });
  assert.deepEqual(moves.map((m) => m.protocol), ['SMTP', 'IMAP', 'POP3', 'HTTPS'], 'canonical order');
});

test('planProtocolMove: nothing moves when the certificate already holds it; pending claims kept on request', () => {
  const same = pca.planProtocolMove([holder('a', ['SMTP', 'IMAP', 'POP3'])], 'a', ['IMAP']);
  assert.equal(same.changes.size, 0);
  assert.deepEqual(same.moves, []);

  const rows = [holder('a', ['SMTP', 'IMAP', 'POP3']), holder('p', ['IMAP', 'HTTPS'], { certPem: null, isActiveProtocol: false })];
  assert.deepEqual(pca.planProtocolMove(rows, 'a', ['IMAP', 'HTTPS'], { keepPendingClaims: true }).changes.get('p'), undefined);
  assert.deepEqual(pca.planProtocolMove(rows, 'a', ['IMAP', 'HTTPS']).changes.get('p'), { services: [] }, 'pending claim (incl. HTTPS marker) dropped');
});

test('diffProtocols / protocolsOf: the four switches', () => {
  assert.deepEqual(pca.diffProtocols(['SMTP', 'IMAP', 'POP3'], ['IMAP', 'HTTPS']), { add: ['HTTPS'], remove: ['SMTP', 'POP3'] });
  assert.deepEqual(pca.protocolsOf({ services: ['POP3', 'SMTP'], isActiveHttps: true }), ['SMTP', 'POP3', 'HTTPS']);
  assert.deepEqual(pca.protocolsOf({ services: ['HTTPS'], isActiveHttps: false }), ['HTTPS'], 'pending HTTPS claim');
});

test('PUT one mail protocol: only IMAP moves; SMTP stays (tlsCert = SMTP certificate); audit names IMAP', async () => {
  const a = addCert('a', { services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true });
  const b = addCert('b', { type: 'CUSTOM', certPem: makeTestCertPem(['imap.heybuddies.de']) });
  settings['tlsCert'] = PEM_LE;
  const r = await call('PUT', '/b', { services: ['IMAP'] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json['protocols'], ['IMAP']);
  assert.deepEqual(a['services'], ['SMTP', 'POP3']);
  assert.deepEqual(b['services'], ['IMAP']);
  assert.equal(a['isActiveProtocol'], true);
  assert.equal(b['isActiveProtocol'], true);
  assert.equal(settings['tlsCert'], PEM_LE, 'legacy copy stays the SMTP certificate');
  assert.equal(settingsReloads().length, 1, 'mail servers reload (IMAP picks up its new certificate)');
  await tick();
  const sw = audits.filter((x) => x['action'] === 'certificate.protocol.switch');
  assert.equal(sw.length, 1);
  assert.equal((sw[0]!['changes'] as Row)['protocol'], 'IMAP');
  assert.deepEqual((sw[0]!['changes'] as Row)['from'], [{ id: 'a', name: 'a' }]);

  // SMTP to b as well: now the legacy copy follows SMTP
  await call('PUT', '/b', { services: ['SMTP', 'IMAP'] });
  assert.deepEqual(a['services'], ['POP3']);
  assert.equal(settings['tlsCert'], b['certPem']);
});

test('PUT https: switching on takes HTTPS from the other certificate; off goes to the self-signed default', async () => {
  // a does not cover the public host name → no trusted fallback (S2), the self-signed default takes HTTPS
  const a = addCert('a', {
    domains: ['other.heybuddies.de'], certPem: makeTestCertPem(['other.heybuddies.de']),
    services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true, isActiveHttps: true,
  });
  const b = addCert('b', { type: 'CUSTOM' });
  const on = await call('PUT', '/b', { https: true });
  assert.equal(on.status, 200, JSON.stringify(on.json));
  assert.deepEqual(on.json['protocols'], ['HTTPS']);
  assert.equal(b['isActiveHttps'], true);
  assert.equal(a['isActiveHttps'], false);
  assert.deepEqual(a['services'], ['SMTP', 'IMAP', 'POP3'], 'mail protocols untouched');
  assert.equal(settingsReloads().length, 0, 'mail servers not reloaded for HTTPS');
  assert.ok(published.some(([c, m]) => c === 'coremail:tls:reload' && m === 'b'));
  await tick();
  assert.equal((audits.find((x) => x['action'] === 'certificate.protocol.switch')!['changes'] as Row)['protocol'], 'HTTPS');

  const off = await call('PUT', '/b', { https: false });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  assert.equal(b['isActiveHttps'], false);
  const fallback = [...certs.values()].find((c) => c['type'] === 'SELF_SIGNED')!;
  assert.equal(fallback['isActiveHttps'], true, 'HTTPS always keeps a certificate');
  assert.deepEqual(fallback['services'], [], 'the fallback takes HTTPS only');

  const refused = await call('PUT', `/${String(fallback['id'])}`, { https: false });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.json['protocols'], ['HTTPS']);
});

test('PUT switching one mail protocol off: only that one goes to the self-signed default', async () => {
  const le = addCert('le', { services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true });
  settings['tlsCert'] = PEM_LE;
  const r = await call('PUT', '/le', { services: ['SMTP', 'IMAP'] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(le['services'], ['SMTP', 'IMAP']);
  assert.equal(le['isActiveProtocol'], true);
  const fallback = [...certs.values()].find((c) => c['type'] === 'SELF_SIGNED')!;
  assert.deepEqual(fallback['services'], ['POP3']);
  assert.equal(settings['tlsCert'], PEM_LE, 'SMTP unchanged');
});

test('POST /self-signed with services + https: each requested protocol switched to it', async () => {
  addCert('a', { services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true, isActiveHttps: true });
  const r = await call('POST', '/self-signed', { name: 'pop', domains: ['pop.heybuddies.de'], services: ['POP3'], https: true });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.deepEqual(r.json['protocols'], ['POP3', 'HTTPS']);
  assert.deepEqual(certs.get('a')!['services'], ['SMTP', 'IMAP']);
  assert.equal(certs.get('a')!['isActiveHttps'], false);
});

test('DELETE: every protocol the certificate served goes to the self-signed default', async () => {
  // a does not cover the public host name → no trusted fallback (S2)
  addCert('a', { domains: ['smtp.heybuddies.de'], certPem: makeTestCertPem(['smtp.heybuddies.de']), services: ['SMTP'], isActiveProtocol: true });
  addCert('b', { type: 'CUSTOM', services: ['IMAP', 'POP3'], isActiveProtocol: true, isActiveHttps: true });
  settings['tlsCert'] = PEM_LE;
  assert.equal((await call('DELETE', '/b')).status, 204);
  const fallback = [...certs.values()].find((c) => c['type'] === 'SELF_SIGNED')!;
  assert.deepEqual(fallback['services'], ['IMAP', 'POP3']);
  assert.equal(fallback['isActiveHttps'], true);
  assert.deepEqual(certs.get('a')!['services'], ['SMTP'], 'SMTP keeps its certificate');
});

test('migration: an install from before 10.9 is consistent as it is (mail cert keeps SMTP/IMAP/POP3, HTTPS cert keeps HTTPS)', async () => {
  const le = addCert('le', { services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true });
  const web = addCert('web', { type: 'CUSTOM', domains: ['www.heybuddies.de'], isActiveHttps: true });
  settings['tlsCert'] = PEM_LE;
  const before = JSON.stringify([...certs.values()].map((c) => [c['services'], c['isActiveProtocol'], c['isActiveHttps']]));
  const r = await pca.reconcileProtocolCertState();
  assert.equal(r.action, 'consistent', JSON.stringify(r));
  assert.deepEqual(r.holders, { SMTP: 'le', IMAP: 'le', POP3: 'le' });
  assert.equal(published.length, 0, 'nothing reloaded');
  await tick();
  assert.equal(audits.length, 0, 'nothing switched');
  assert.equal(JSON.stringify([...certs.values()].map((c) => [c['services'], c['isActiveProtocol'], c['isActiveHttps']])), before);
  assert.equal(le['isActiveHttps'], false);
  assert.equal(web['isActiveHttps'], true);
  // protocols as the BCP shows them
  const list = await call('GET', '/');
  const byId = new Map((list.json as unknown as Row[]).map((c) => [c['id'], c['protocols']]));
  assert.deepEqual(byId.get('le'), ['SMTP', 'IMAP', 'POP3']);
  assert.deepEqual(byId.get('web'), ['HTTPS']);
});

test('reconciliation: a split assignment is consistent; a protocol held twice is repaired per protocol', async () => {
  const a = addCert('a', { services: ['SMTP', 'POP3'], isActiveProtocol: true });
  const b = addCert('b', { type: 'CUSTOM', services: ['IMAP'], isActiveProtocol: true, certPem: makeTestCertPem(['mail.heybuddies.de']) });
  settings['tlsCert'] = PEM_LE;
  assert.equal((await pca.reconcileProtocolCertState()).action, 'consistent');

  // IMAP on both, only b flagged as serving → b keeps IMAP, a loses it; SMTP/POP3 untouched
  a['services'] = ['SMTP', 'IMAP', 'POP3'];
  a['isActiveProtocol'] = false;
  b['isActiveProtocol'] = true;
  const r = await pca.reconcileProtocolCertState();
  assert.equal(r.action, 'applied', JSON.stringify(r));
  assert.deepEqual(r.holders, { SMTP: 'a', IMAP: 'b', POP3: 'a' });
  assert.deepEqual(a['services'], ['SMTP', 'POP3']);
  assert.deepEqual(b['services'], ['IMAP']);
  assert.equal(a['isActiveProtocol'], true);
  assert.equal(settings['tlsCert'], PEM_LE);
});

test('reconciliation: a protocol without a usable certificate goes to the self-signed default, the others stay', async () => {
  const a = addCert('a', { services: ['SMTP', 'IMAP'], isActiveProtocol: true });
  settings['tlsCert'] = PEM_LE;
  const r = await pca.reconcileProtocolCertState();
  assert.equal(r.action, 'fallback-self-signed', JSON.stringify(r));
  const fallback = [...certs.values()].find((c) => c['type'] === 'SELF_SIGNED')!;
  assert.deepEqual(fallback['services'], ['POP3']);
  assert.deepEqual(a['services'], ['SMTP', 'IMAP']);
  assert.equal(settings['tlsCert'], PEM_LE, 'SMTP certificate unchanged');
});

test('ACME completion: a pending HTTPS claim switches HTTPS to the issued certificate', async () => {
  const old = addCert('old', { type: 'CUSTOM', services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true, isActiveHttps: true });
  const le = addCert('le', { services: ['IMAP', pca.PENDING_HTTPS] });
  assert.equal(await pca.afterAcmeIssued('le', { isRenewal: false }), 'applied');
  assert.deepEqual(le['services'], ['IMAP'], 'marker removed');
  assert.equal(le['isActiveHttps'], true);
  assert.equal(old['isActiveHttps'], false);
  assert.deepEqual(old['services'], ['SMTP', 'POP3']);
});

// ── 10.9 release review S1: concurrent switches keep "one certificate per protocol" ──

/** Every mail protocol has exactly one holder; exactly one certificate holds HTTPS. */
function assertExclusive(label: string): void {
  for (const p of ['SMTP', 'IMAP', 'POP3']) {
    const holders = [...certs.values()].filter((c) => (c['services'] as string[]).includes(p)).map((c) => c['id']);
    assert.equal(holders.length, 1, `${label}: ${p} held by ${JSON.stringify(holders)}`);
  }
  const https = [...certs.values()].filter((c) => c['isActiveHttps'] === true).map((c) => c['id']);
  assert.equal(https.length, 1, `${label}: HTTPS held by ${JSON.stringify(https)}`);
}

test('S1: "IMAP to A" and "POP3 to A" at the same time — both land on A, B keeps SMTP only', async () => {
  const a = addCert('a', { type: 'CUSTOM', certPem: makeTestCertPem(['a.heybuddies.de']) });
  const b = addCert('b', { services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true, isActiveHttps: true });
  certReadDelayMs = 5;
  const [r1, r2] = await Promise.all([
    pca.assignProtocolCert('a', { reason: 't', protocols: ['IMAP'] }),
    pca.assignProtocolCert('a', { reason: 't', protocols: ['POP3'] }),
  ]);
  assert.ok(r1.applied && r2.applied);
  assert.deepEqual([...(a['services'] as string[])].sort(), ['IMAP', 'POP3']);
  assert.deepEqual(b['services'], ['SMTP']);
  assertExclusive('IMAP+POP3 to A');
  assert.equal(lockKv.size, 0, 'switch lock released');
});

test('S1: "HTTPS to A" and "HTTPS to B" at the same time — exactly one isActiveHttps row', async () => {
  addCert('a', { type: 'CUSTOM' });
  addCert('b', { type: 'CUSTOM' });
  addCert('c', { services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true, isActiveHttps: true });
  certReadDelayMs = 5;
  await Promise.all([
    pca.assignProtocolCert('a', { reason: 't', protocols: ['HTTPS'] }),
    pca.assignProtocolCert('b', { reason: 't', protocols: ['HTTPS'] }),
  ]);
  assertExclusive('HTTPS to A and B');
  assert.equal(certs.get('c')!['isActiveHttps'], false);
});

test('S1: an admin switch and a background ACME issuance at the same time stay exclusive', async () => {
  addCert('self', {
    type: 'SELF_SIGNED', domains: ['mail.heybuddies.de'], certPem: makeTestCertPem(['mail.heybuddies.de']),
    services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true, isActiveHttps: true,
  });
  addCert('b', { type: 'CUSTOM', certPem: makeTestCertPem(['imap.heybuddies.de']) });
  // issued with its claims (mail + pending HTTPS) → afterAcmeIssued switches them
  addCert('le', { services: ['SMTP', 'IMAP', 'POP3', pca.PENDING_HTTPS] });
  certReadDelayMs = 20;
  // the admin switch starts half a read later, so both read the holders before either writes
  await Promise.all([
    pca.afterAcmeIssued('le', { isRenewal: false }),
    new Promise((r) => setTimeout(r, 30)).then(() => pca.assignProtocolCert('b', { reason: 't', protocols: ['IMAP'] })),
  ]);
  assertExclusive('assign + afterAcmeIssued');
  assert.deepEqual(certs.get('b')!['services'], ['IMAP'], 'the later admin switch wins IMAP');
  assert.equal(certs.get('le')!['isActiveHttps'], true);
});

test('S1: concurrent PUT requests (IMAP+HTTPS to A, POP3+HTTPS to B) end consistent', async () => {
  addCert('a', { type: 'CUSTOM', certPem: makeTestCertPem(['a.heybuddies.de']) });
  addCert('b', { type: 'CUSTOM', certPem: makeTestCertPem(['b.heybuddies.de']) });
  addCert('c', { domains: ['c.heybuddies.de'], certPem: makeTestCertPem(['c.heybuddies.de']), services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true, isActiveHttps: true });
  certReadDelayMs = 20;
  const rs = await Promise.all([
    call('PUT', '/a', { services: ['IMAP'], https: true }),
    call('PUT', '/b', { services: ['POP3'], https: true }),
  ]);
  for (const r of rs) assert.equal(r.status, 200, JSON.stringify(r.json));
  assertExclusive('concurrent PUTs');
  assert.deepEqual(certs.get('a')!['services'], ['IMAP']);
  assert.deepEqual(certs.get('b')!['services'], ['POP3']);
  assert.deepEqual(certs.get('c')!['services'], ['SMTP']);
});

test('S1: the switch lock is bounded (busy → 409 PROTOCOL_SWITCH_BUSY) and not reentrant', async () => {
  addCert('a', { type: 'CUSTOM' });
  // another instance holds the cluster-wide lock
  lockKv.set(pca.PROTOCOL_SWITCH_LOCK_KEY, 'other-instance');
  await assert.rejects(
    pca.withProtocolSwitchLock(async () => 'never', { waitMs: 120 }),
    (e: unknown) => pca.isProtocolSwitchBusy(e),
  );
  assert.equal(lockKv.get(pca.PROTOCOL_SWITCH_LOCK_KEY), 'other-instance', 'foreign lock untouched');
  // the in-process mutex was released after the timeout: the next switch runs once the lock is free
  lockKv.clear();
  assert.equal(await pca.withProtocolSwitchLock(async () => 'ran'), 'ran');
  // nested acquisition fails fast instead of deadlocking
  await assert.rejects(
    pca.withProtocolSwitchLock(() => pca.assignProtocolCert('a', { reason: 't', protocols: ['HTTPS'] })),
    /not reentrant/,
  );
  assert.equal(lockKv.size, 0, 'released after the failure');

  // a switch running in this process: a waiter gives up after its bounded wait, the holder is unaffected
  let release!: () => void;
  let started!: () => void;
  const running = new Promise<void>((r) => { started = r; });
  const holding = pca.withProtocolSwitchLock(() => new Promise<string>((r) => { started(); release = () => r('done'); }));
  await running;
  const busy = await pca.withProtocolSwitchLock(async () => 'x', { waitMs: 50 }).catch((e: unknown) => e);
  assert.ok(pca.isProtocolSwitchBusy(busy), 'in-process waiter gives up after its bounded wait');
  release();
  assert.equal(await holding, 'done');
  assert.equal(await pca.withProtocolSwitchLock(async () => 'next'), 'next', 'queue continues after a timed-out waiter');
});

test('S1: a route that cannot get the switch lock answers 409 PROTOCOL_SWITCH_BUSY', async () => {
  addCert('a', { type: 'CUSTOM' });
  // another instance holds the cluster-wide lock longer than the request waits
  lockKv.set(pca.PROTOCOL_SWITCH_LOCK_KEY, 'other-instance');
  pca.setProtocolSwitchWaitForTests(150);
  try {
    for (const [method, path, body] of [['PUT', '/a', { https: true }], ['DELETE', '/a', undefined], ['DELETE', '/a/activate-https', undefined], ['POST', '/a/activate-https', undefined]] as const) {
      const r = await call(method, path, body);
      assert.equal(r.status, 409, `${method} ${path}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json['code'], 'PROTOCOL_SWITCH_BUSY');
    }
  } finally {
    pca.setProtocolSwitchWaitForTests(null);
  }
  assert.equal(certs.get('a')!['isActiveHttps'], false, 'nothing switched');
  assert.ok(certs.has('a'), 'nothing deleted');
});

test('busy lock on upload / self-signed: 409 PROTOCOL_SWITCH_BUSY and the new row is removed again', async () => {
  lockKv.set(pca.PROTOCOL_SWITCH_LOCK_KEY, 'other-instance');
  pca.setProtocolSwitchWaitForTests(150);
  try {
    const before = certs.size;
    const r = await call('POST', '/self-signed', { name: 'busy', domains: ['busy.heybuddies.de'], https: true });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.equal(r.json['code'], 'PROTOCOL_SWITCH_BUSY');
    assert.equal(certs.size, before, 'no orphan row left for a retry to duplicate');
  } finally {
    pca.setProtocolSwitchWaitForTests(null);
  }
});

test('background work waits longer than the lock TTL', () => {
  assert.ok(pca.PROTOCOL_SWITCH_BACKGROUND_WAIT_MS > pca.PROTOCOL_SWITCH_LOCK_TTL_MS);
});

// ── 10.9 release review S2: switching off / deleting prefers a trusted certificate ──

const PEM_WILDCARD = makeTestCertPem(['*.heybuddies.de']);

test('S2: PUT https:false — a trusted certificate covering the public host name takes HTTPS (not the switched-off one)', async () => {
  const x = addCert('x', { isActiveHttps: true });
  const t = addCert('t', { name: 'trusted', services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true });
  const r = await call('PUT', '/x', { https: false });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(x['isActiveHttps'], false, 'the certificate switched off is never chosen again');
  assert.equal(t['isActiveHttps'], true, 'the trusted certificate took HTTPS');
  assert.deepEqual(t['services'], ['SMTP', 'IMAP', 'POP3'], 'its mail protocols unchanged');
  assert.equal([...certs.values()].filter((c) => c['type'] === 'SELF_SIGNED').length, 0, 'no self-signed default created');
  assert.deepEqual(r.json['fallback'], { certId: 't', certName: 'trusted', kind: 'trusted-certificate', protocols: ['HTTPS'] });
  await tick();
  const a = audits.find((e) => e['action'] === 'certificate.protocol.switch')!;
  assert.equal((a['changes'] as Row)['fallback'], 'trusted-certificate');
  assert.deepEqual((a['changes'] as Row)['to'], { id: 't', name: 'trusted' });
  assertExclusive('https off');
});

test('S2: no trusted candidate → self-signed default; staging / expired / self-issued / pending / other-name candidates are skipped', async () => {
  const x = addCert('x', { isActiveHttps: true, services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true });
  addCert('stg', { acmeStaging: true });
  addCert('expired', { status: 'EXPIRED', certPem: makeTestCertPem(['mail.heybuddies.de'], -1) });
  addCert('selfissued', { type: 'CUSTOM' }); // CUSTOM with a self-issued PEM
  addCert('pending', { status: 'PENDING', certPem: null, keyPem: null });
  addCert('failed', { status: 'ERROR' });
  addCert('other', { domains: ['www.heybuddies.de'], certPem: makeTestCertPem(['www.heybuddies.de']) });
  addCert('deep', { certPem: makeTestCertPem(['*.mail.heybuddies.de']) }); // a wildcard one label too deep
  const r = await call('PUT', '/x', { https: false, services: [] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const fallback = [...certs.values()].find((c) => c['type'] === 'SELF_SIGNED')!;
  assert.ok(fallback, 'self-signed default');
  assert.equal(fallback['isActiveHttps'], true);
  assert.deepEqual(fallback['services'], ['SMTP', 'IMAP', 'POP3']);
  assert.equal((r.json['fallback'] as Row)['kind'], 'self-signed-default');
  assert.equal((r.json['fallback'] as Row)['certName'], 'mail.heybuddies.de');
  assert.deepEqual(x['services'], []);
  assertExclusive('no trusted candidate');
});

test('S2: a wildcard certificate covers the public host name; latest expiry wins', async () => {
  const x = addCert('x', { services: ['IMAP'], isActiveProtocol: true });
  addCert('short', { certPem: makeTestCertPem(['mail.heybuddies.de'], 10) });
  const wild = addCert('wild', { domains: ['*.heybuddies.de'], certPem: PEM_WILDCARD });
  const r = await call('PUT', '/x', { services: [] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(wild['services'], ['IMAP'], 'IMAP to the wildcard certificate (expires last)');
  assert.deepEqual(x['services'], []);
  assert.equal(x['isActiveProtocol'], false);
  // the pure rule
  const rows = [...certs.values()].filter((c) => c['id'] !== 'x') as unknown as Parameters<typeof pca.trustedFallbackCandidate>[0];
  assert.equal(pca.trustedFallbackCandidate(rows, 'mail.heybuddies.de', 'wild')?.id, 'short');
  assert.equal(pca.trustedFallbackCandidate(rows, 'mail.local'), null, 'no real public host name → self-signed');
});

test('S2: DELETE of the holder hands every protocol to the trusted certificate covering the name', async () => {
  addCert('x', { services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true, isActiveHttps: true });
  const t = addCert('t', { name: 'trusted' });
  settings['tlsCert'] = PEM_LE;
  assert.equal((await call('DELETE', '/x')).status, 204);
  assert.equal(certs.has('x'), false);
  assert.deepEqual(t['services'], ['SMTP', 'IMAP', 'POP3']);
  assert.equal(t['isActiveHttps'], true);
  assert.equal(t['isActiveProtocol'], true);
  assert.equal([...certs.values()].filter((c) => c['type'] === 'SELF_SIGNED').length, 0);
  assertExclusive('delete');
});

test('S2: DELETE /:id/activate-https names the certificate that serves HTTPS now', async () => {
  addCert('x', { isActiveHttps: true, services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true });
  const t = addCert('t', { name: 'trusted' });
  const r = await call('DELETE', '/x/activate-https');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(t['isActiveHttps'], true);
  assert.match(String(r.json['message']), /trusted certificate "trusted" serves HTTPS/);
  assert.equal((r.json['fallback'] as Row)['certId'], 't');

  // without a trusted candidate: the self-signed default, named as such
  certs.clear();
  addCert('x', { isActiveHttps: true, domains: ['x.heybuddies.de'], certPem: makeTestCertPem(['x.heybuddies.de']) });
  const r2 = await call('DELETE', '/x/activate-https');
  assert.equal(r2.status, 200);
  assert.match(String(r2.json['message']), /self-signed default "mail\.heybuddies\.de" serves HTTPS/);
});

// ── 10.9 release review N1: staging and the pending HTTPS marker ─────────────

test('N1: a staging issuance applies its pending HTTPS claim while no trusted certificate serves HTTPS', async () => {
  const self = addCert('self', { type: 'SELF_SIGNED', certPem: makeTestCertPem(['mail.heybuddies.de']), isActiveHttps: true });
  const stg = addCert('stg', { acmeStaging: true, services: [pca.PENDING_HTTPS] });
  assert.equal(await pca.afterStagingAcmeIssued('stg'), 'applied');
  assert.equal(stg['isActiveHttps'], true);
  assert.deepEqual(stg['services'], [], 'marker removed');
  assert.equal(self['isActiveHttps'], false);
});

test('N1: a staging issuance never replaces a trusted HTTPS certificate — the marker is cleared', async () => {
  const t = addCert('t', { isActiveHttps: true });
  const stg = addCert('stg', { acmeStaging: true, services: [pca.PENDING_HTTPS] });
  assert.equal(await pca.afterStagingAcmeIssued('stg'), 'cleared');
  assert.equal(t['isActiveHttps'], true);
  assert.equal(stg['isActiveHttps'], false);
  assert.deepEqual(stg['services'], [], 'marker never left behind');
  // nothing claimed → nothing to do
  assert.equal(await pca.afterStagingAcmeIssued('stg'), 'none');
  assert.equal(await pca.afterStagingAcmeIssued('missing'), 'none');
});

// ── 10.9: marker httpsAutoFallbackCertId (HTTP → HTTPS redirect) ─────────────

const { readHttpsAutoFallbackCertId, encodeHttpsAutoFallback } = await import('./https-auto-fallback.js');
const { redirectsToHttps } = await import('../tls-proxy.js');
/** The redirect decision tls-proxy.ts makes on the next reload (marker read from ServerSettings). */
const redirectNow = async () => redirectsToHttps(
  [...certs.values()].map((c) => ({ id: String(c['id']), isActiveHttps: c['isActiveHttps'] === true })),
  await readHttpsAutoFallbackCertId(),
);
const tlsReloads = () => published.filter(([c]) => c === 'coremail:tls:reload').map(([, m]) => m);

test('marker: switching HTTPS off on a trusted holder without a trusted candidate → marker = self-signed default, no redirect', async () => {
  const x = addCert('x', { isActiveHttps: true });
  assert.equal(await redirectNow(), true, 'trusted HTTPS certificate: redirect');
  const r = await call('DELETE', '/x/activate-https');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(x['isActiveHttps'], false);
  const self = [...certs.values()].find((c) => c['type'] === 'SELF_SIGNED')!;
  assert.equal(self['isActiveHttps'], true);
  assert.equal(await readHttpsAutoFallbackCertId(), self['id'], 'marker names the automatic self-signed default');
  assert.equal(await redirectNow(), false);
  assert.ok(tlsReloads().includes(String(self['id'])), 'TLS reload published (tls-proxy re-reads the marker)');

  // PUT https:false on a trusted holder (same automatic path)
  certs.clear(); settings['setupCertificateChoice'] = null;
  addCert('y', { isActiveHttps: true });
  assert.equal((await call('PUT', '/y', { https: false })).status, 200);
  const self2 = [...certs.values()].find((c) => c['type'] === 'SELF_SIGNED')!;
  assert.equal(await readHttpsAutoFallbackCertId(), self2['id']);
  assert.equal(await redirectNow(), false);
});

test('marker: an admin assigning HTTPS to that same self-signed certificate clears it → redirect', async () => {
  addCert('x', { isActiveHttps: true });
  assert.equal((await call('DELETE', '/x/activate-https')).status, 200);
  const self = [...certs.values()].find((c) => c['type'] === 'SELF_SIGNED')!;
  const selfId = String(self['id']);
  assert.equal(await readHttpsAutoFallbackCertId(), selfId);
  published.length = 0;
  const r = await call('POST', `/${selfId}/activate-https`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(self['isActiveHttps'], true, 'still the HTTPS certificate');
  assert.equal(await readHttpsAutoFallbackCertId(), null, 'marker cleared by the admin assignment');
  assert.equal(await redirectNow(), true);
  assert.ok(tlsReloads().includes(selfId), 'reload published although HTTPS did not move');
  assertExclusiveHttps('same self-signed');

  // assigning it again: marker already clear → nothing to write, no extra reload
  published.length = 0;
  assert.equal((await call('POST', `/${selfId}/activate-https`)).status, 200);
  assert.deepEqual(tlsReloads(), []);
});

test('marker: any admin HTTPS assignment (PUT https:true, create with https:true) clears it', async () => {
  addCert('x', { isActiveHttps: true });
  assert.equal((await call('DELETE', '/x/activate-https')).status, 200);
  assert.ok(await readHttpsAutoFallbackCertId());
  assert.equal((await call('PUT', '/x', { https: true })).status, 200);
  assert.equal(await readHttpsAutoFallbackCertId(), null);
  assert.equal(await redirectNow(), true);

  assert.equal((await call('DELETE', '/x/activate-https')).status, 200);
  assert.ok(await readHttpsAutoFallbackCertId());
  const created = await call('POST', '/self-signed', { name: 'intern', domains: ['mail.heybuddies.de'], https: true });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(await readHttpsAutoFallbackCertId(), null, 'admin-created self-signed with https:true → redirect');
  assert.equal(await redirectNow(), true);
});

test('marker: upgrade without a marker — HTTPS on a setup-shaped self-signed certificate keeps the redirect', async () => {
  // a pre-10.9 install: the setup self-signed row (name = only domain = public host name)
  // chosen for HTTPS, and the old 10.4 value in the reused column
  settings['setupCertificateChoice'] = 'later';
  addCert('setup', {
    name: 'mail.heybuddies.de', type: 'SELF_SIGNED', domains: ['mail.heybuddies.de'], autoRenew: false, acmeEmail: null,
    certPem: makeTestCertPem(['mail.heybuddies.de']), services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true, isActiveHttps: true,
  });
  settings['tlsCert'] = certs.get('setup')!['certPem'];
  assert.equal(await readHttpsAutoFallbackCertId(), null, 'legacy value = no marker');
  assert.equal(await redirectNow(), true);
  await pca.reconcileProtocolCertState();
  assert.equal(await readHttpsAutoFallbackCertId(), null, 'startup reconciliation never sets it');
  assert.equal(await redirectNow(), true);
  assert.equal(settings['setupCertificateChoice'], 'later', 'legacy value untouched');
});

test('marker: a trusted fallback clears it; deleting the holder without a candidate sets it', async () => {
  // the automatic self-signed default holds HTTPS (marker set) — deleting it hands HTTPS to a trusted certificate
  const ss = addCert('ss', { name: 'mail.heybuddies.de', type: 'SELF_SIGNED', certPem: makeTestCertPem(['mail.heybuddies.de']), isActiveHttps: true });
  settings['setupCertificateChoice'] = encodeHttpsAutoFallback('ss');
  const t = addCert('t', { name: 'trusted' });
  assert.equal(await redirectNow(), false);
  assert.equal((await call('DELETE', '/ss')).status, 204);
  assert.equal(certs.has(String(ss['id'])), false);
  assert.equal(t['isActiveHttps'], true);
  assert.equal(await readHttpsAutoFallbackCertId(), null, 'trusted fallback clears the marker');
  assert.equal(await redirectNow(), true);

  // deleting the trusted holder with no other trusted candidate → self-signed default, marker set
  assert.equal((await call('DELETE', '/t')).status, 204);
  const self = [...certs.values()].find((c) => c['type'] === 'SELF_SIGNED')!;
  assert.equal(self['isActiveHttps'], true);
  assert.equal(await readHttpsAutoFallbackCertId(), self['id']);
  assert.equal(await redirectNow(), false);
});

test('marker: the auto-assignment after a Let\'s Encrypt issuance clears it', async () => {
  const self = addCert('self', {
    type: 'SELF_SIGNED', certPem: makeTestCertPem(['mail.heybuddies.de']), services: ['SMTP', 'IMAP', 'POP3'],
    isActiveProtocol: true, isActiveHttps: true,
  });
  settings['setupCertificateChoice'] = encodeHttpsAutoFallback('self');
  addCert('le', { domains: ['mail.heybuddies.de'] });
  assert.equal(await pca.afterAcmeIssued('le', { isRenewal: false }), 'auto-assigned');
  assert.equal(self['isActiveHttps'], false);
  assert.equal(await readHttpsAutoFallbackCertId(), null);
  assert.equal(await redirectNow(), true);
});

function assertExclusiveHttps(label: string): void {
  const https = [...certs.values()].filter((c) => c['isActiveHttps'] === true).map((c) => c['id']);
  assert.equal(https.length, 1, `${label}: HTTPS held by ${JSON.stringify(https)}`);
}

test('marker: PUT {https:true} on the certificate that already holds HTTPS clears it — audited, TLS reload, redirect back', async () => {
  addCert('x', { isActiveHttps: true });
  assert.equal((await call('DELETE', '/x/activate-https')).status, 200);
  const self = [...certs.values()].find((c) => c['type'] === 'SELF_SIGNED')!;
  const selfId = String(self['id']);
  assert.equal(await readHttpsAutoFallbackCertId(), selfId);
  assert.equal(await redirectNow(), false);
  published.length = 0; audits.length = 0;
  const r = await call('PUT', `/${selfId}`, { https: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(self['isActiveHttps'], true);
  assert.equal(await readHttpsAutoFallbackCertId(), null, 'the admin keeps the self-signed certificate on purpose');
  assert.equal(settings['setupCertificateChoice'], null);
  assert.ok(tlsReloads().includes(selfId), 'TLS reload published');
  assert.equal(await redirectNow(), true);
  await tick();
  const a = audits.find((e) => e['action'] === 'certificate.protocol.switch')!;
  assert.ok(a, 'audited');
  assert.equal(a['targetId'], selfId);
  assert.equal((a['changes'] as Row)['protocol'], 'HTTPS');
  assert.equal((a['changes'] as Row)['reason'], 'admin-confirm');
  assertExclusiveHttps('admin-confirm');

  // again (no marker): nothing to confirm — no reload, no audit
  published.length = 0; audits.length = 0;
  assert.equal((await call('PUT', `/${selfId}`, { https: true })).status, 200);
  await tick();
  assert.deepEqual(tlsReloads(), []);
  assert.equal(audits.filter((e) => e['action'] === 'certificate.protocol.switch').length, 0);
});

test('marker: a legacy value ("letsencrypt") while HTTPS is on a self-signed certificate → redirect', async () => {
  settings['setupCertificateChoice'] = 'letsencrypt';
  addCert('ss', { name: 'mail.heybuddies.de', type: 'SELF_SIGNED', certPem: makeTestCertPem(['mail.heybuddies.de']), isActiveHttps: true });
  assert.equal(await readHttpsAutoFallbackCertId(), null);
  assert.equal(await redirectNow(), true);
  // a marker naming another certificate (or garbage) skips nothing either
  settings['setupCertificateChoice'] = encodeHttpsAutoFallback('other');
  assert.equal(await redirectNow(), true);
  settings['setupCertificateChoice'] = 'httpsAutoFallbackCertId';
  assert.equal(await redirectNow(), true);
});

test('marker: the first write or clear overwrites a legacy value', async () => {
  // clear: an admin HTTPS assignment sets the column to null even though it held "letsencrypt"
  settings['setupCertificateChoice'] = 'letsencrypt';
  const t = addCert('t', { isActiveHttps: true });
  published.length = 0;
  assert.equal((await call('POST', '/t/activate-https')).status, 200);
  assert.equal(settings['setupCertificateChoice'], null, 'legacy value cleared');
  assert.deepEqual(tlsReloads(), [], 'the effective marker did not change — no reload');
  assert.equal(t['isActiveHttps'], true);

  // write: the automatic fallback overwrites a legacy value with the marker
  certs.clear();
  settings['setupCertificateChoice'] = 'proxy';
  addCert('x', { isActiveHttps: true });
  assert.equal((await call('DELETE', '/x/activate-https')).status, 200);
  const self = [...certs.values()].find((c) => c['type'] === 'SELF_SIGNED')!;
  assert.equal(settings['setupCertificateChoice'], encodeHttpsAutoFallback(String(self['id'])));
  assert.equal(await redirectNow(), false);
});

test('10.9.9: per-name protocol switches — pre-selection from names, stored as the switched-off set', () => {
  assert.deepEqual(pca.preselectSniProtocols(['imap.a.de']), ['IMAP']);
  assert.deepEqual(pca.preselectSniProtocols(['imap.a.de', 'SMTP.a.de', 'pop3.a.de']), ['SMTP', 'IMAP', 'POP3']);
  assert.deepEqual(pca.preselectSniProtocols(['pop.a.de']), ['POP3']);
  for (const other of [['mail.a.de'], ['*.a.de'], ['a.de'], ['imap.a.de', 'webmail.a.de'], []]) {
    assert.deepEqual(pca.preselectSniProtocols(other), ['SMTP', 'IMAP', 'POP3', 'HTTPS'], other.join(','));
  }
  assert.deepEqual(pca.sniDisabledFor(['IMAP']), ['SMTP', 'POP3', 'HTTPS']);
  assert.deepEqual(pca.sniProtocolsOf({ sniDisabled: ['SMTP', 'POP3', 'HTTPS'] }), ['IMAP']);
  assert.deepEqual(pca.sniProtocolsOf({ sniDisabled: null }), ['SMTP', 'IMAP', 'POP3', 'HTTPS'], 'upgrade: empty = served everywhere');
});
