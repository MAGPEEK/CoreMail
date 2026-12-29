// Mock of /api/v1/admin/smime for looking at the page and the mailbox section (dev/mock-api.mjs).
const cert = (id, extra = {}) => ({
  id, fingerprint: 'ab12'.repeat(16), addresses: ['anna@example.test'], notBefore: '2026-03-12T00:00:00Z', notAfter: '2028-03-12T00:00:00Z',
  source: 'ISSUED', status: 'ACTIVE', exportedAt: null, hasKey: true, ...extra,
});
const overview = {
  ca: { name: 'Beispiel GmbH', fingerprint: '3fa9'.repeat(16), notAfter: '2036-12-29T00:00:00Z', domains: ['example.test'], uncoveredDomains: ['firma.test'] },
  autoIssue: true, signDefault: 'internal', keys: 'ok', rsaV15: true, mailboxes: { total: 40, withCertificate: 37 }, running: false,
};

export function smimeMock(method, path) {
  if (!path.startsWith('/admin/smime')) return undefined;
  if (method === 'GET' && /\/(shared-)?mailboxes\/[^/]+$/.test(path)) {
    return { active: cert('k1'), earlier: [cert('k0', { status: 'SUPERSEDED', notAfter: '2026-04-11T00:00:00Z' })], uncoveredAddresses: ['anna@firma.test'] };
  }
  return { ...overview };
}
