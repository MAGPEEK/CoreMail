import { test } from 'node:test';
import assert from 'node:assert/strict';
import { certState, groupCerts, servedProtocols } from './certGroups.ts';

const NOW = Date.parse('2026-12-28T00:00:00Z');
const cert = (name: string, over: Record<string, unknown> = {}) => ({
  id: name, name, domains: [name], services: [] as string[], groupDomains: [name.split('.').slice(-2).join('.')],
  type: 'LETSENCRYPT', status: 'ACTIVE', expiresAt: '2027-03-01T00:00:00Z' as string | null, updatedAt: '2026-12-28T00:00:00Z', ...over,
});

test('certState: a stale run counts as failed', () => {
  assert.equal(certState(cert('a', { status: 'PENDING' }), NOW), 'running');
  assert.equal(certState(cert('a', { status: 'PENDING', updatedAt: '2026-12-01T00:00:00Z' }), NOW), 'failed');
});

test('groupCerts: worst state first, then alphabetically; the summary covers the whole group while searching', () => {
  const certs = [
    cert('b.fine.test'), cert('a.fine.test'), cert('a.bad.test'), cert('z.bad.test', { status: 'ERROR' }),
    cert('m.soon.test', { status: 'EXPIRING' }), cert('n.run.test', { status: 'RENEWING' }), cert('a.also.test'),
  ];
  const groups = groupCerts(certs, '', NOW);
  assert.deepEqual(groups.map((g) => g.domain), ['bad.test', 'soon.test', 'run.test', 'also.test', 'fine.test']);
  assert.deepEqual(groups[0]!.certs.map((c) => c.name), ['z.bad.test', 'a.bad.test']);
  assert.deepEqual(groups[4]!.certs.map((c) => c.name), ['a.fine.test', 'b.fine.test']);
  assert.deepEqual(groups[0]!.counts, [{ state: 'failed', n: 1 }]);
  const hit = groupCerts(certs, 'a.bad', NOW);
  assert.equal(hit.length, 1);
  assert.deepEqual([hit[0]!.certs.length, hit[0]!.total, hit[0]!.state], [1, 2, 'failed']);
});

test('servedProtocols: defaults and by-name protocols the certificate really wins', () => {
  const all = ['SMTP', 'IMAP', 'POP3', 'HTTPS'];
  const served = (c: ReturnType<typeof cert>, others = [c]) => servedProtocols(c, others, NOW);
  const le = cert('mail.a.test', { services: ['SMTP'], sniProtocols: all, issuedAt: '2026-12-01T00:00:00Z' });
  assert.deepEqual(served(le), all);
  assert.deepEqual(served(cert('p.a.test', { status: 'PENDING', expiresAt: null, protocols: ['IMAP'], sniProtocols: all })), []);
  assert.deepEqual(served(cert('e.a.test', { status: 'ERROR', expiresAt: null, sniProtocols: all })), []);
  // superseded: same name, older or self-signed
  const old = { ...le, id: 'old', services: [], issuedAt: '2026-01-01T00:00:00Z' };
  const self = { ...le, id: 'self', services: [], type: 'SELF_SIGNED', issuedAt: '2026-12-20T00:00:00Z' };
  assert.deepEqual(served(old, [le, old]), []);
  assert.deepEqual(served(self, [le, self]), []);
  assert.deepEqual(served(self), all);
  // an exact name beats a wildcard on HTTPS only; the mail ports take the newest that covers it
  const wild = cert('wild', { domains: ['*.a.test'], sniProtocols: all, issuedAt: '2026-12-15T00:00:00Z' });
  const exact = { ...old, sniProtocols: all };
  assert.deepEqual(served(exact, [exact, wild]), ['HTTPS']);
  assert.deepEqual(served(cert('s.a.test', { acmeStaging: true, sniProtocols: all })), ['HTTPS']);
});
