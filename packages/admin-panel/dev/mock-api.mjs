/**
 * Throwaway mock of the admin API for looking at the BCP edit panels in a real browser
 * (no database, no containers): `node dev/mock-api.mjs`, then `pnpm dev` in the same
 * package. Listens on 3000 (/api) and 3003 (/auth) — the ports the Vite dev proxy uses.
 * Everything lives in memory; PUTs echo/merge the body. Sign-in is automatic: /auth/refresh
 * always hands out an access token for an organisation admin.
 */
import { createServer } from 'node:http';
import { serverStatusMock } from './pages/serverStatus.mjs';
import { mfaPolicyMock } from './pages/mfaPolicy.mjs';
import { ldapMock } from './pages/ldap.mjs';
import { attackProtectionMock } from './pages/attackProtection.mjs';
import { globalSettingsMock } from './pages/globalSettings.mjs';

const PAGE_MOCKS = [serverStatusMock, mfaPolicyMock, ldapMock, attackProtectionMock, globalSettingsMock];

const DOMAIN = { id: 'd1', name: 'example.test', active: true, primary: true, dkimSelector: 'coremail', createdAt: '2026-01-01T00:00:00Z', _count: { users: 3 } };
const USERS = [
  { id: 'u1', email: 'anna@example.test', displayName: 'Anna Beispiel', role: 'USER', active: true, quotaBytes: 5 * 2 ** 30, usedBytes: 1.2 * 2 ** 30, domainId: 'd1', createdAt: '2026-01-02T00:00:00Z', lastLoginAt: null, quotaWarningBytes: null, quotaProhibitSendBytes: null },
  { id: 'u2', email: 'ben@example.test', displayName: 'Ben Muster', role: 'USER', active: true, quotaBytes: 5 * 2 ** 30, usedBytes: 2 ** 20, domainId: 'd1', createdAt: '2026-01-03T00:00:00Z', lastLoginAt: null },
];
// Permissions page: more domains, admins (limited / deactivated / without a second factor) and enough accounts to search
const MORE_DOMAINS = ['firma.test', 'verein.test', 'praxis.test', 'archiv.test'].map((name, i) => ({ ...DOMAIN, id: `d${i + 2}`, name, primary: false, _count: { users: 0 } }));
const roleAccount = (id, email, displayName, role = 'USER', extra = {}) => ({ ...USERS[0], id, email, displayName, role, ...extra });
USERS.push(
  roleAccount('admin1', 'admin@example.test', 'Alex Admin', 'ORGANIZATION_MANAGEMENT', { secondFactor: true }),
  roleAccount('r1', 'hilfe@example.test', 'Helga Hilfe', 'HELP_DESK', { secondFactor: false, scopeIds: ['d1', 'd2', 'd3', 'd4', 'd5'] }),
  roleAccount('r2', 'frueher@example.test', 'Fritz Früher', 'RECIPIENT_MANAGEMENT', { secondFactor: false, active: false }),
  ...Array.from({ length: 30 }, (_, i) => roleAccount(`n${i + 1}`, `konto${i + 1}@example.test`, `Konto ${i + 1}`)),
);
const SHARED = [
  { id: 's1', email: 'team@example.test', displayName: 'Team-Postfach', domainId: 'd1', quotaBytes: 2 ** 30, usedBytes: 0, active: true, createdAt: '2026-01-04T00:00:00Z', permissions: [] },
];

const FOLDERS = [
  { id: 'f-inbox', name: 'INBOX', parentId: null }, { id: 'f-sent', name: 'Sent', parentId: null },
  { id: 'f-drafts', name: 'Drafts', parentId: null }, { id: 'f-trash', name: 'Trash', parentId: null },
];
for (let i = 1; i <= 196; i += 1) FOLDERS.push({ id: `f-${i}`, name: `Projekt ${String(i).padStart(3, '0')}`, parentId: i % 7 === 0 ? 'f-inbox' : null });

const SYSTEM = (id) => ({ granteeKey: id, user: null, rights: 0, role: 'none', applyToSubfolders: false });
const folderEntries = (id) => (id === 'f-inbox'
  ? [{ granteeKey: 'default', user: null, rights: 0, role: 'none', applyToSubfolders: false },
     { granteeKey: 'anonymous', user: null, rights: 0, role: 'none', applyToSubfolders: false, fixed: true },
     { granteeKey: 'user:u2', user: { id: 'u2', email: 'ben@example.test', displayName: 'Ben Muster' }, rights: 0x47b, role: 'editor', applyToSubfolders: true }]
  : [SYSTEM('default'), { ...SYSTEM('anonymous'), fixed: true }]);
const folderOverview = (grants) => FOLDERS.map((f) => ({ ...f, entries: grants ? folderEntries(f.id) : [SYSTEM('default'), { ...SYSTEM('anonymous'), fixed: true }] }));

const PROTOCOLS = ['imap', 'pop3', 'smtp', 'activesync', 'jmap', 'dav', 'webmail', 'mapi'];
const FEATURES = ['calendar', 'contacts', 'tasks', 'notes', 'rules', 'signatures', 'categories', 'recoverItems', 'changePassword', 'themes', 'externalClients', 'appPasswords', 'sharedMailboxes', 'profilePhoto'];
const record = (keys, v) => Object.fromEntries(keys.map((k) => [k, v]));
const protocolView = (level, id) => ({
  level, id, protocols: PROTOCOLS, settings: record(PROTOCOLS, level === 'global' ? 'on' : 'inherit'),
  inherited: record(PROTOCOLS, true), inheritedFrom: record(PROTOCOLS, 'server'), effective: record(PROTOCOLS, true),
});
const policyView = (level, id) => ({
  level, id, features: FEATURES,
  settings: { features: record(FEATURES, 'inherit'), content: { blockedExtensions: null, downloadOnlyExtensions: null, maxUploadMb: null, externalImages: null } },
  inherited: { features: record(FEATURES, true), content: { blockedExtensions: ['exe'], downloadOnlyExtensions: [], maxUploadMb: 25, externalImages: 'ask' } },
  effective: { features: record(FEATURES, true), content: { blockedExtensions: ['exe'], downloadOnlyExtensions: [], maxUploadMb: 25, externalImages: 'ask' } },
  sources: { features: record(FEATURES, 'default'), content: { blockedExtensions: 'default', downloadOnlyExtensions: 'default', maxUploadMb: 'default', externalImages: 'default' } },
});
const listeners = [['SMTP_RECEIVE', 25, false], ['SMTP_RECEIVE', 465, true], ['SMTP_RECEIVE', 587, false], ['IMAP', 143, false], ['IMAP', 993, true], ['POP3', 110, false], ['POP3', 995, true]]
  .map(([service, port, ssl]) => ({ id: `l${port}`, service, port, ssl, address: port === 143 ? '10.0.0.9' : '0.0.0.0', active: true, allowLegacyTls: port === 110 }));
const access = { imap: 'on', pop3: 'on', smtp: 'on', activesync: 'on', jmap: 'off', dav: 'on', webmail: 'on', mapi: 'on' };
const protocolOverview = () => {
  const none = { total: 0, differing: 0, entries: [] };
  const ports = (service, keep) => listeners.filter((l) => l.service === service && keep(l.port)).map((l) => ({ ...l, tlsMode: l.ssl ? 'tls' : 'starttls' }));
  const submission = (p) => p === 465 || p === 587;
  const own = { smtp: ports('SMTP_RECEIVE', submission), imap: ports('IMAP', () => true), pop3: ports('POP3', () => true) };
  return {
    protocols: Object.keys(access).map((protocol) => ({
      protocol, transport: own[protocol] ? 'listener' : 'http', listenerService: { smtp: 'SMTP_RECEIVE', imap: 'IMAP', pop3: 'POP3' }[protocol] ?? null,
      server: access[protocol], ports: own[protocol] ?? [], activePorts: [], enabledAnywhere: true, warnings: [], notices: [],
      overrides: { domains: none, users: protocol === 'jmap' ? { total: 1, differing: 1, entries: [{ id: 'u1', name: 'anna@firma.test', setting: 'on', differs: true }] } : none },
    })),
    smtpInbound: { ports: ports('SMTP_RECEIVE', (p) => !submission(p)), activePorts: [] },
    https: { active: true, port: 443, cert: { id: 'c1', name: 'mail.firma.test', trusted: true } }, warnings: [], notices: [],
  };
};
const serviceOptions = { 'https-tls': { allowLegacyTls: false }, 'imap-namespaces': { sharedDotDelimiter: true } };
const webmailPolicy = { features: record(FEATURES, 'on'), content: { blockedExtensions: ['exe', 'js', 'bat'], downloadOnlyExtensions: [], maxUploadMb: null, externalImages: 'ask' } };
const globalPolicy = () => {
  const plain = { features: Object.fromEntries(FEATURES.map((k) => [k, webmailPolicy.features[k] === 'on'])), content: webmailPolicy.content };
  return { ...policyView('global'), settings: structuredClone(webmailPolicy), effective: plain };
};
const mailFlow = () => ({ hiddenFromGal: false, forwardTo: null, forwardKeepCopy: false, acceptFrom: [], rejectFrom: [], maxReceiveSizeMb: null, maxSendSizeMb: null, maxRecipients: null });

const jwt = () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64({ sub: 'admin1', email: 'admin@example.test', exp: Math.floor(Date.now() / 1000) + 86_400 })}.x`;
};

/** MOCK_NO_GRANTS=1 answers the folder overview without any grant (empty state of the folder list). */
const grants = process.env['MOCK_NO_GRANTS'] !== '1';
const mockToken = (id, name, status, days, extra = {}) => ({
  id, userId: 'me', name, prefix: 'cm_mcp_Ab12Cd', mode: 'read', mfaVerified: true,
  expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(), lastUsedAt: null, lastUsedIp: null,
  createdAt: '2026-11-01T00:00:00Z', revokedAt: null, revokedReason: null, status, owner: 'admin@example.test', ...extra,
});
const state = {
  users: structuredClone(USERS), shared: structuredClone(SHARED), domain: structuredClone(DOMAIN),
  selfReg: { enabled: false, domainIds: [], mode: 'approval', inviteOnly: false, domains: [
    { id: 'd1', name: 'example.test', active: true }, { id: 'd2', name: 'muster.example', active: true }, { id: 'd3', name: 'alt.example', active: false },
  ] },
  selfRegPending: [
    { id: 'r1', email: 'anna@example.test', displayName: 'Anna Beispiel', domain: 'example.test', createdAt: new Date(Date.now() - 3_600_000).toISOString(), ipAddress: '192.0.2.10', viaInvite: false },
    { id: 'r2', email: 'max@example.test', displayName: 'Max Mustermann', domain: 'example.test', createdAt: new Date(Date.now() - 90_000_000).toISOString(), ipAddress: '', viaInvite: false },
  ],
  mcp: { enabled: false, allowedIps: [] },
  mcpTokens: [
    mockToken('t0', 'Notebook', 'active', 200, { lastUsedAt: new Date().toISOString(), lastUsedIp: '192.0.2.10' }),
    mockToken('t1', 'Nightly report', 'active', 6),
    mockToken('t2', 'Old laptop', 'revoked', 100, { revokedAt: new Date().toISOString(), revokedReason: 'owner' }),
    mockToken('t3', 'Test client', 'expired', -20),
  ],
};

// 10.9: SSL/TLS page — one certificate per protocol (SMTP / IMAP / POP3 / HTTPS)
const MAIL = ['SMTP', 'IMAP', 'POP3'];
const certRow = (id, name, type, days, services, https, domains = [name]) => ({
  id, name, domains, services, type, status: 'ACTIVE',
  // example domains only: the last two labels are the group (the server uses the Public Suffix List)
  groupDomains: [...new Set(domains.map((d) => d.split('.').slice(-2).join('.')))], sniProtocols: ['SMTP', 'IMAP', 'POP3', 'HTTPS'], issuedAt: '2026-12-10T00:00:00Z',
  expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(), autoRenew: type === 'LETSENCRYPT',
  isActiveHttps: https, isActiveProtocol: services.length > 0, acmeEmail: type === 'LETSENCRYPT' ? 'admin@example.test' : null,
  acmeStaging: false, lastError: null, createdAt: '2026-12-10T00:00:00Z',
});
// 10.9.2: MOCK_CERTS=split — IMAP sits on its own Let's Encrypt certificate for imap.example.test
// (not the public host name): the IMAP badge stays green with an info line, no amber banner.
// 10.9.2: MOCK_CERTS=amber — IMAP sits on the self-signed default (993/143 serve it, amber IMAP badge):
// "Für IMAP verwenden" appears only in the row of mail.example.test, the self-signed row's IMAP tooltip
// names the suggestion; the banner button reads "„mail.example.test“ für IMAP verwenden".
const split = process.env['MOCK_CERTS'] === 'split';
const amber = process.env['MOCK_CERTS'] === 'amber';
// MOCK_CERTS=many — nine certificates over five domains: one expiring, one failed, one for two domains
const many = process.env['MOCK_CERTS'] === 'many';
const certs = many ? [
  certRow('le', 'mail.example.test', 'LETSENCRYPT', 88, ['SMTP', 'IMAP', 'POP3'], true),
  certRow('self', 'mail.example.test', 'SELF_SIGNED', 3648, [], false),
  certRow('www', 'www.example.org', 'LETSENCRYPT', 61, [], false),
  certRow('wild', 'Wildcard example.org', 'CUSTOM', 210, [], false, ['*.example.org', 'example.org']),
  { ...certRow('soon', 'mail.beispiel.example', 'LETSENCRYPT', 12, [], false), status: 'EXPIRING' },
  certRow('bimap', 'imap.beispiel.example', 'LETSENCRYPT', 70, [], false),
  { ...certRow('fail', 'mail.example.net', 'LETSENCRYPT', 0, [], false), status: 'ERROR', issuedAt: null, expiresAt: null,
    lastErrorCode: 'dns', lastError: 'DNS problem: NXDOMAIN looking up A for mail.example.net' },
  certRow('shop', 'shop.muster.example', 'LETSENCRYPT', 45, [], false, ['shop.muster.example', 'shop.example.org']),
  certRow('int', 'intern.muster.example', 'CUSTOM', 300, [], false),
] : split ? [
  certRow('le', 'mail.example.test', 'LETSENCRYPT', 88, ['SMTP', 'POP3'], true),
  certRow('imap', 'imap.example.test', 'LETSENCRYPT', 85, ['IMAP'], false),
  certRow('self', 'mail.example.test', 'SELF_SIGNED', 3648, [], false),
] : amber ? [
  certRow('le', 'mail.example.test', 'LETSENCRYPT', 88, ['SMTP', 'POP3'], true),
  certRow('self', 'mail.example.test', 'SELF_SIGNED', 3648, ['IMAP'], false),
] : [
  certRow('le', 'mail.example.test', 'LETSENCRYPT', 88, ['SMTP', 'IMAP', 'POP3'], true),
  certRow('self', 'mail.example.test', 'SELF_SIGNED', 3648, [], false),
];
const certView = (c) => ({ ...c, protocols: [...MAIL.filter((p) => c.services.includes(p)), ...(c.isActiveHttps ? ['HTTPS'] : [])] });
function setProtocols(cert, wanted) {
  const self = certs.find((c) => c.type === 'SELF_SIGNED');
  for (const p of [...MAIL, 'HTTPS']) {
    const has = p === 'HTTPS' ? cert.isActiveHttps : cert.services.includes(p);
    if (wanted.includes(p) === has) continue;
    const to = wanted.includes(p) ? cert : self;
    for (const c of certs) {
      if (p === 'HTTPS') c.isActiveHttps = c === to;
      else c.services = c === to ? MAIL.filter((x) => x === p || c.services.includes(x)) : c.services.filter((x) => x !== p);
    }
  }
  for (const c of certs) c.isActiveProtocol = c.services.length > 0;
}

// 10.9: what stands in front of CoreMail — MOCK_FRONT=standalone (default) | terminated | passthrough,
// or ?front=… on a request (e.g. /api/v1/admin/certificates/served?front=terminated).
const HOST = 'mail.example.test';
const EXPIRES = new Date(Date.now() + 70 * 86_400_000).toISOString();
function frontMode(url) {
  const q = new URLSearchParams(url.split('?')[1] ?? '').get('front');
  const mode = q ?? process.env['MOCK_FRONT'] ?? 'standalone';
  return ['standalone', 'terminated', 'passthrough'].includes(mode) ? mode : 'standalone';
}
function frontInfo(mode, { assigned = true } = {}) {
  if (mode === 'terminated') {
    const holder = certs.find((c) => c.isActiveHttps && c.type !== 'SELF_SIGNED');
    const hint = assigned && holder
      ? { key: 'front.https_assigned_but_proxy_answers', params: { proxy: 'traefik', certName: holder.name } }
      : { key: 'front.terminated', params: { proxy: 'traefik', issuer: 'R11', expiresAt: EXPIRES, hosts: [HOST] } };
    return { mode, proxy: 'traefik', deployment: 'kubernetes', hint, evidence: { port: 443, status: 200, certCn: HOST, issuerCn: 'R11' } };
  }
  if (mode === 'passthrough') return { mode, proxy: 'haproxy', deployment: 'docker', hint: { key: 'front.passthrough', params: { proxy: 'haproxy' } }, evidence: null };
  return { mode: 'standalone', proxy: null, deployment: 'bare', hint: { key: 'front.standalone', params: {} }, evidence: null };
}
function publicHttps(mode) {
  const terminated = mode === 'terminated';
  return {
    hostname: HOST, port: 443, checkedAt: new Date().toISOString(), outcome: 'valid', reason: null, detail: null,
    peer: { subject: `CN=${HOST}`, issuer: terminated ? 'C=US, O=Let\'s Encrypt, CN=R11' : 'C=US, O=Let\'s Encrypt, CN=E6', commonName: HOST, validTo: EXPIRES, selfSigned: false },
    servedBy: terminated ? 'upstream' : 'coremail', certId: terminated ? null : 'le', certName: terminated ? null : HOST,
    front: frontInfo(mode, { assigned: false }),
  };
}
// 10.9.2 (MOCK_CERTS=split): what the mail ports serve, judged like GET /served does —
// public host name + <protocol>.example.test (POP3, 10.9.2: pop. / pop3.example.test).
const MAIL_PORTS = [['imap', 993, true], ['smtp', 465, true], ['imap', 143, false], ['smtp', 587, false], ['pop3', 995, true]];
function servedPorts() {
  return MAIL_PORTS.map(([protocol, port, implicitTls]) => {
    const c = certs.find((x) => x.services.includes(protocol.toUpperCase())) ?? certs.find((x) => x.type === 'SELF_SIGNED');
    const names = [HOST, ...(protocol === 'pop3' ? ['pop.example.test', 'pop3.example.test'] : [`${protocol}.example.test`])];
    const coveredNames = names.filter((n) => c.domains.includes(n));
    const selfSigned = c.type === 'SELF_SIGNED';
    const note = !selfSigned && !coveredNames.includes(HOST) && coveredNames.length > 0 ? 'public-hostname-not-covered' : null;
    const problem = selfSigned ? 'self-signed' : coveredNames.includes(HOST) || note ? null : 'hostname-mismatch';
    return {
      protocol, port, implicitTls, mode: implicitTls ? 'tls' : 'starttls', ok: true,
      cert: {
        subject: `CN=${c.domains[0]}`, issuer: selfSigned ? `CN=${c.domains[0]}` : 'C=US, O=Let\'s Encrypt, CN=R11', commonName: c.domains[0],
        altNames: c.domains, validFrom: c.issuedAt, validTo: c.expiresAt, fingerprint256: c.id, selfSigned,
        hostnameMatch: coveredNames.includes(HOST), trusted: !selfSigned, trustError: null, expired: false,
      },
      problem, certId: c.id, certName: c.name,
      names, coveredNames, uncoveredNames: names.filter((n) => !coveredNames.includes(n)), note,
    };
  });
}
const providedBy = (mode) => (mode === 'terminated' ? { proxy: 'traefik', issuer: 'R11', expiresAt: EXPIRES } : null);
const PREFLIGHT_HINTS = {
  terminated: [{ key: 'proxy.not_forwarding', params: { proxy: 'traefik', deployment: 'kubernetes', hosts: ['autodiscover.example.test', 'autoconfig.example.test'], check: 'http-01', fix: 'helm_extra_hosts', status: 404, certCn: 'TRAEFIK DEFAULT CERT' } }],
  standalone: [{ key: 'standalone.port80_unreachable', params: { hosts: ['autodiscover.example.test'], deployment: 'bare', check: 'http-01', fix: 'nat_port80' } }],
  passthrough: [],
};
function preflight(mode, domains) {
  const hints = PREFLIGHT_HINTS[mode];
  const failing = new Set(hints.flatMap((h) => h.params.hosts));
  return {
    ok: failing.size === 0, deployment: frontInfo(mode).deployment, hints,
    domains: (domains ?? [HOST]).map((domain) => ({
      domain, ipv4: ['192.0.2.10'], ipv6: [],
      checks: [
        { id: 'dns', status: 'ok', message: `${domain} resolves to 192.0.2.10` },
        failing.has(domain)
          ? { id: 'public', status: 'error', message: `http://${domain}/.well-known/acme-challenge/… is not answered by CoreMail`,
            ...(mode === 'terminated' ? { proxy: 'traefik', evidence: { port: 80, status: 404, server: null }, evidence443: { port: 443, certCn: 'TRAEFIK DEFAULT CERT' } } : {}),
            hint: hints.map((h) => ({ ...h, params: { ...h.params, hosts: [domain] } }))[0] }
          : { id: 'public', status: 'ok', message: `http://${domain}/ reaches CoreMail` },
      ],
    })),
    external: { status: 'skip', message: 'Skipped (mock)' },
  };
}

function route(method, url, body) {
  const path = url.split('?')[0];
  const mode = frontMode(url);
  let m;
  for (const page of PAGE_MOCKS) {
    const answer = page(method, path, body, url);
    if (answer !== undefined) return answer;
  }
  if (path === '/admin/certificates') {
    return certs.map((c) => (c.isActiveHttps ? { ...certView(c), front: frontInfo(mode) } : certView(c)));
  }
  if (path === '/admin/certificates/tls-proxy-info') return { port: 443, activeCert: null };
  if (path === '/admin/certificates/served') {
    const ports = split || amber ? servedPorts() : [];
    const problem = ports.some((p) => p.problem !== null);
    const le = certs.find((c) => c.id === 'le');
    return {
      hostname: HOST, ports, problem, suggestedCert: problem ? { id: le.id, name: le.name } : null, unreadableKeys: [], https: undefined,
      ...(many ? {
        httpsNames: certs.filter((c) => c.status !== 'ERROR' && c.type !== 'SELF_SIGNED').flatMap((c) => c.domains.filter((d) => !d.startsWith('*.'))
          .map((hostname) => ({ hostname, outcome: 'valid', certId: c.id, certName: c.name }))),
      } : {}),
      publicHttps: publicHttps(mode), httpsTrust: 'ok', httpsHint: null, httpsSuggestedCert: null, front: frontInfo(mode),
    };
  }
  if (path === '/admin/certificates/https-check') return { ...publicHttps(mode), front: frontInfo(mode) };
  if (path === '/admin/certificates/preflight') return preflight(mode, body.domains);
  if (path === '/admin/certificates/acme-suggestions') {
    return {
      publicHostname: HOST, domain: 'example.test',
      sans: [{ name: 'autodiscover.example.test', resolvesHere: true, message: 'DNS points here' }, { name: 'autoconfig.example.test', resolvesHere: true, message: 'DNS points here' }],
      preselectServices: mode === 'terminated' ? ['SMTP', 'IMAP', 'POP3'] : ['SMTP', 'IMAP', 'POP3', 'HTTPS'],
      httpsProvidedBy: providedBy(mode),
    };
  }
  if (path === '/admin/setup-state') {
    return { certificateCard: mode !== 'terminated', publicHostname: HOST, hostname: HOST, acmeEmail: 'admin@example.test', httpsProvidedBy: providedBy(mode) };
  }
  if ((m = path.match(/^\/admin\/certificates\/([^/]+)$/)) && method === 'PUT') {
    const c = certs.find((x) => x.id === m[1]);
    if (body.name) c.name = body.name;
    if (body.sniProtocols) c.sniProtocols = body.sniProtocols;
    const mail = body.services ?? c.services;
    setProtocols(c, [...mail.filter((s) => MAIL.includes(s)), ...((body.https ?? c.isActiveHttps) ? ['HTTPS'] : [])]);
    return { ...certView(c), protocolApplied: true };
  }
  if (path === '/auth/refresh') return { accessToken: jwt() };
  // 10.13: roaming preferences — only the BCP display size is modelled
  if (path === '/user/preferences') {
    if (method === 'PATCH') state.bcpScale = body.preferences?.appearance?.bcpScale ?? state.bcpScale;
    return { preferences: { appearance: { background: null, bcpScale: state.bcpScale ?? 'small' } } };
  }
  if (path === '/admin/me/permissions') {
    const areas = Object.fromEntries(['dashboard', 'organisation', 'identity', 'servers', 'recipients', 'domains', 'hygiene', 'compliance'].map((a) => [a, 'write']));
    const actions = { recipients: ['resetPassword', 'toggleActive', 'revokeSessions'], servers: ['backupMailboxData'] };
    return { role: 'ORGANIZATION_MANAGEMENT', areas, actions, scope: { kind: 'organisation' }, mfaVerified: true };
  }
  if (path === '/admin/audit-log/filters') return { actions: [...new Set(AUDIT.map((e) => e.action))].sort(), actors: ['anna@firma.test', 'tom@firma.test'] };
  if (path === '/admin/audit-log') return audit(new URLSearchParams(url.split('?')[1]));
  if (path === '/admin/logs/levels') return { '*': 'info', smtp: 'debug' };
  if (path === '/admin/logs/services') return { services: ['api-gateway', 'autodiscover', 'smtp-server'] };
  if (path.startsWith('/admin/logs/') && path.endsWith('/acknowledge')) { state.acked = true; return { ok: true }; }
  if (path === '/admin/logs') return logs(new URLSearchParams(url.split('?')[1]));
  if (path === '/admin/mailboxes') return state.users;
  if ((m = path.match(/^\/admin\/mailboxes\/([^/]+)$/))) {
    const u = state.users.find((x) => x.id === m[1]);
    if (method === 'PUT') { Object.assign(u, body); return u; }
    return u;
  }
  if (path === '/admin/domains') {
    const q = (new URLSearchParams(url.split('?')[1]).get('search') ?? '').toLowerCase();
    const domains = [state.domain, ...MORE_DOMAINS].filter((d) => d.name.includes(q));
    return { domains, total: domains.length, page: 1, limit: 200 };
  }
  const roleView = ({ id, email, displayName, role, active, domainId, scopeIds = [], secondFactor = false }) => ({
    id, email, displayName, role, active, domainId,
    scope: scopeIds.length ? { kind: 'domains', domains: [state.domain, ...MORE_DOMAINS].filter((d) => scopeIds.includes(d.id)).map((d) => ({ id: d.id, name: d.name })) } : { kind: 'organisation' },
    ...(role === 'USER' ? {} : { secondFactor }),
  });
  if (path === '/admin/organisation/role-assignments') return state.users.map(roleView);
  if ((m = path.match(/^\/admin\/organisation\/role-assignments\/([^/]+)$/)) && method === 'PUT') {
    const u = state.users.find((x) => x.id === m[1]);
    Object.assign(u, { role: body.role, scopeIds: body.domainIds });
    return { ...roleView(u), changed: true };
  }
  if ((m = path.match(/^\/admin\/domains\/([^/]+)$/)) && method === 'PUT') { Object.assign(state.domain, body); return state.domain; }
  if (path === '/admin/shared-mailboxes') return { items: state.shared, total: state.shared.length };
  if ((m = path.match(/^\/admin\/shared-mailboxes\/([^/]+)$/)) && method === 'PUT') { Object.assign(state.shared[0], body); return state.shared[0]; }
  if (/\/folder-permissions$/.test(path)) return folderOverview(grants);
  if ((m = path.match(/\/folders\/([^/]+)\/permissions$/))) {
    const id = decodeURIComponent(m[1]);
    const f = FOLDERS.find((x) => x.id === id);
    return { folderId: id, folderName: f?.name ?? id, entries: folderEntries(id), inherited: [] };
  }
  if (/\/aliases$/.test(path)) return [];
  if (/\/delegates$/.test(path)) return [
    { id: 'd1', granteeId: 'g1', permission: 'FULL_ACCESS', autoMap: true, grantee: { id: 'g1', email: 'info@very-long-domain-name-example.test', displayName: 'Maximiliane Musterfrau' } },
    { id: 'd2', granteeId: 'g2', permission: 'SEND_ON_BEHALF', autoMap: false, grantee: { id: 'g2', email: 'max@example.test', displayName: 'Max' } },
  ];
  if (/\/mail-flow$/.test(path)) return method === 'PUT' ? { ...mailFlow(), ...body } : mailFlow();
  if (path === '/admin/protocol-access/overview') return protocolOverview();
  if (path === '/admin/protocol-access' && method === 'PUT') { Object.assign(access, body); return { changedUsers: 42 }; }
  if (path === '/admin/services/listening') return Object.fromEntries(listeners.filter((l) => l.active).map((l) => [l.id, { 143: 'fallback', 995: 'closed' }[l.port] ?? 'ok']));
  const option = serviceOptions[path.replace('/admin/services/', '')];
  if (option) return method === 'PUT' ? Object.assign(option, body) : option;
  if (path.startsWith('/admin/services/listeners/')) {
    const [slug, action] = path.replace('/admin/services/listeners/', '').split('/');
    const l = listeners.find((x) => x.id === slug);
    if (method === 'POST') listeners.push({ id: `l${body.port}`, service: slug.toUpperCase().replace(/-/g, '_'), active: true, ...body });
    else if (method === 'DELETE') listeners.splice(listeners.indexOf(l), 1);
    else if (action === 'toggle') l.active = body.active;
    else Object.assign(l, body);
    return {};
  }
  if (path.startsWith('/admin/protocol-access/')) return protocolView(path.includes('/users/') ? 'user' : 'domain', 'x');
  if (path === '/admin/webmail-policies') {
    if (method === 'PUT') { Object.assign(webmailPolicy.features, body.features); Object.assign(webmailPolicy.content, body.content); }
    return globalPolicy();
  }
  if (path === '/admin/webmail-policies/exceptions') {
    return { total: 2, items: [
      { level: 'domain', id: 'd1', name: 'firma.test', features: { profilePhoto: 'off' }, content: ['externalImages'] },
      { level: 'user', id: 'u1', name: 'anna@firma.test', features: { calendar: 'on', contacts: 'on', tasks: 'on', notes: 'on' }, content: [] },
    ] };
  }
  if (path.startsWith('/admin/webmail-policies/')) return policyView(path.includes('/users/') ? 'user' : 'domain', 'x');
  if (path === '/admin/self-registration/settings') {
    if (method === 'PUT') Object.assign(state.selfReg, body);
    return state.selfReg;
  }
  if (path === '/admin/self-registration/pending') return { pending: state.selfRegPending };
  if ((m = path.match(/^\/admin\/self-registration\/pending\/([^/]+)\/(approve|reject)$/))) {
    state.selfRegPending = state.selfRegPending.filter((x) => x.id !== m[1]);
    return { ok: true };
  }
  // 10.3: MCP interface page
  if (path === '/auth/passkeys') return { ready: true, passkeys: [{ id: 'p1', kind: 'passkey' }] };
  if (path === '/admin/mcp/settings') {
    if (method === 'PUT') Object.assign(state.mcp, body);
    return {
      enabled: state.mcp.enabled, endpointUrl: 'https://mail.example.test/mcp', allowedIps: state.mcp.allowedIps, openSessions: 0,
      canManage: true, canSeeAllTokens: true, canCreateWriteTokens: true,
      limits: { tokenDefaultDays: 90, tokenMaxDays: 365, tokensPerAdmin: 20, toolCallsPerMinute: 60 },
    };
  }
  if (path === '/admin/mcp/tokens' && method === 'POST') {
    const id = `t${state.mcpTokens.length + 1}`;
    const token = `cm_mcp_${'x'.repeat(43)}`;
    const now = new Date().toISOString();
    const row = { id, userId: 'me', name: body.name, prefix: token.slice(0, 13), mode: body.mode, mfaVerified: true,
      expiresAt: new Date(Date.now() + body.expiresInDays * 86_400_000).toISOString(), lastUsedAt: null, lastUsedIp: null,
      createdAt: now, revokedAt: null, revokedReason: null, status: 'active', owner: 'admin@example.test' };
    state.mcpTokens.push(row);
    return { ...row, token };
  }
  if (path === '/admin/mcp/tokens') return { tokens: state.mcpTokens };
  if ((m = path.match(/^\/admin\/mcp\/tokens\/([^/]+)$/)) && method === 'DELETE') {
    const t = state.mcpTokens.find((x) => x.id === m[1]);
    if (t) Object.assign(t, { status: 'revoked', revokedAt: new Date().toISOString() });
    return { ok: true, revoked: true };
  }
  if (path.startsWith('/admin/backups/')) return backups(method, path.slice('/admin/backups'.length), new URLSearchParams(url.split('?')[1]), body);
  if (path === '/admin/dashboard') return dashboard();
  if (path.startsWith('/admin/queues/')) return queues(method, path.slice('/admin/queues'.length), new URLSearchParams(url.split('?')[1]), body);
  if (path === '/admin/security/attacks/summary') {
    const ago = (h) => new Date(Date.now() - h * 3600_000).toISOString();
    const ev = (id, h, type, ip, country, protocol) => ({ id, timestamp: ago(h), type, ip, country, target: null, service: protocol, protocol, detail: {} });
    return {
      total24h: 12, total1h: 0,
      byType: [{ type: 'IP_RATE_LIMIT', count: 10 }, { type: 'AUTH_FAILURE', count: 2 }],
      byProtocol: [{ protocol: 'smtp', count: 10 }, { protocol: 'imap', count: 2 }],
      topIps: [{ ip: '203.0.113.7', count: 10, country: 'CA' }, { ip: '198.51.100.4', count: 1, country: 'KR' }, { ip: '192.0.2.97', count: 1, country: 'DE' }],
      latestEvents: [ev('e1', 2, 'AUTH_FAILURE', '198.51.100.4', 'KR', 'imap'), ev('e2', 6, 'AUTH_FAILURE', '192.0.2.97', 'DE', 'imap'), ev('e3', 17, 'IP_RATE_LIMIT', '203.0.113.7', 'CA', 'smtp'), ev('e4', 17, 'IP_RATE_LIMIT', '203.0.113.7', 'CA', 'smtp')],
      isUnderAttack: false,
    };
  }
  if (path === '/admin/security/protection/locks') {
    const now = new Date().toISOString();
    return { ips: [{ scope: 'ip', id: '185.220.101.1', ip: '185.220.101.1', country: 'DE', account: null, remainingSec: 540, strikes: 2, failures: 12, protocol: 'imap', lockedAt: now }], accounts: [], truncated: false, repeatWindowDays: 7 };
  }
  if (path === '/admin/security/protection/rules') {
    const now = new Date().toISOString();
    return {
      block: [
        { id: 'r1', kind: 'BLOCK', cidr: '8.8.8.8', country: 'US', note: 'Test', auto: true, expiresAt: null, createdBy: null, createdAt: now, expired: false },
        { id: 'r2', kind: 'BLOCK', cidr: '192.0.2.0/24', country: null, note: '', auto: false, expiresAt: null, createdBy: 'admin@example.test', createdAt: now, expired: false },
      ],
      allow: [], callerIp: '127.0.0.1', callerVerdict: 'none', envExempt: [], maxEntries: 1000,
    };
  }
  if (path === '/admin/security/protection/settings') {
    const lim = (min, max) => ({ min, max });
    return { notifyEnabled: true, notifyRecipient: '', failureAlertThreshold: 10, autoBlockEnabled: true, autoBlockThreshold: 3, autoBlockDays: 7, effectiveRecipients: ['admin@example.test'], limits: { failureAlertThreshold: lim(1, 1000), autoBlockThreshold: lim(1, 50), autoBlockDays: lim(1, 365) } };
  }
  return {};
}

// ─── Backup & Restore ───────────────────────────────────────────────────────
const DAY = 86_400_000;
const dayAt = (ago, h = 2) => new Date(Math.floor(Date.now() / DAY) * DAY - ago * DAY + h * 3600_000).toISOString();
const NO_KEEP = { keepLast: null, keepDaily: null, keepWeekly: null, keepMonthly: null, keepYearly: null };
const backupState = {
  // MOCK_MANUAL_DAYS=45 starts with automatic deletion of manual backups
  manualRetentionDays: Number(process.env.MOCK_MANUAL_DAYS) || null,
  storageBudgetBytes: null,
  importRun: null,
  importDryRun: null,
  schedules: [
    { id: 'bs1', name: 'Nightly full backup', cron: '0 2 * * *', enabled: true, scope: 'full', format: process.env.MOCK_BACKUP === 'ok' ? 'snapshot' : 'zip', targetUserId: null, retentionDays: 14, ...NO_KEEP, lastRunAt: dayAt(2), lastStatus: 'COMPLETED', lastJobId: 'full2' },
    { id: 'bs2', name: 'Nightly system backup', cron: '30 1 * * *', enabled: process.env.MOCK_BACKUP === 'ok', scope: 'system', format: 'pgdump', targetUserId: null, retentionDays: 30, ...NO_KEEP, keepDaily: 7, lastRunAt: dayAt(0, 0), lastStatus: 'FAILED', lastJobId: 'sysfail' },
    { id: 'bs3', name: 'Incremental (anna)', cron: '0 4 * * *', timeZone: 'Europe/Berlin', enabled: true, scope: 'user', format: 'snapshot', targetUserId: 'u1', retentionDays: 7, ...NO_KEEP, keepDaily: 7, keepWeekly: 4, keepMonthly: 6, lastRunAt: dayAt(2, 4), lastStatus: 'COMPLETED', lastJobId: 'snap1' },
    { id: 'bs4', name: 'Monthly ZIP copy', cron: '0 5 1 * *', enabled: true, scope: 'full', format: 'zip', secondCopy: true, targetUserId: null, retentionDays: 1, ...NO_KEEP, keepLast: 1, lastRunAt: null, lastStatus: null },
    { id: 'bs5', name: 'Paused export', cron: '*/30 6 * * *', enabled: false, scope: 'full', format: 'zip', targetUserId: null, retentionDays: 30, ...NO_KEEP, lastRunAt: dayAt(9), lastStatus: 'PARTIAL', lastJobId: 'full9' },
    { id: 'bs6', name: 'Weekly incremental', cron: '0 3 * * 1,4', enabled: true, scope: 'full', format: 'snapshot', targetUserId: null, retentionDays: 30, ...NO_KEEP, lastRunAt: null, lastStatus: null },
  ],
  runs: [],
};
/** Next start; a zone counts as UTC+1. */
function mockNextRun({ cron, timeZone }) {
  const [m, h, dom, , dow] = cron.split(' ');
  const off = timeZone && timeZone !== 'UTC' ? 3_600_000 : 0;
  for (let i = 0, at = Math.ceil((Date.now() + 1) / 60_000) * 60_000; i < 62 * 1440; i++, at += 60_000) {
    const d = new Date(at + off);
    if (Number.isNaN(Number(m)) ? d.getUTCMinutes() % 30 : d.getUTCMinutes() !== Number(m)) continue;
    if ((h === '*' || d.getUTCHours() === Number(h)) && (dom === '*' || d.getUTCDate() === Number(dom)) && (dow === '*' || dow.split(',').includes(String(d.getUTCDay())))) return new Date(at).toISOString();
  }
  return null;
}
const mockRun = (id, scope, createdAt, o = {}) => ({
  id, scope, scheduleId: null, scheduleName: null, userId: null, userEmail: null, triggeredBy: 'CRON', result: 'ok', expired: false,
  createdAt, completedAt: new Date(Date.parse(createdAt) + 95_000).toISOString(), durationMs: 95_000, progress: 100, errorMsg: null,
  mailboxes: null, messageCount: null, archives: 1, sizeBytes: 40e6, damaged: 0, failures: [], keepReasons: [], expiresAt: null, pin: null, lock: null, ...o,
});
for (let i = 1; i <= 24; i++) {
  const expired = i > 14;
  const partial = i === 1 || i === 9;
  const keep = { expired, keepReasons: expired ? [] : ['age'], expiresAt: expired ? null : dayAt(i - 14) };
  backupState.runs.push(
    mockRun(`full${i}`, 'full', dayAt(i), {
      scheduleId: 'bs1', scheduleName: 'Nightly full backup', ...keep, archives: expired ? 0 : partial ? 2 : 3, sizeBytes: expired ? 0 : 310e6 - i * 2e6,
      messageCount: 18234 - i * 40, mailboxes: { total: 3, failed: partial ? 1 : 0 }, result: partial ? 'partial' : 'ok',
      failures: partial ? [{ userId: 'u2', email: 'ben@example.test', error: 'Object store: read timeout' }] : [],
      ...(i === 6 ? { result: 'failed', archives: 0, sizeBytes: 0, errorMsg: 'Backup store not reachable', keepReasons: [], expiresAt: null, mailboxes: { total: 3, failed: 3 } } : {}),
      ...(i === 3 ? { pin: { at: dayAt(2, 9), by: 'admin@example.test', note: 'Before the migration' }, keepReasons: ['age', 'pinned'], expiresAt: null } : {}),
    }),
    mockRun(`sys${i}`, 'system', dayAt(i, 1.5), { scheduleId: 'bs2', scheduleName: 'Nightly system backup', keepReasons: ['age', 'daily'], expiresAt: i > 7 ? dayAt(i - 30, 1.5) : null }),
  );
}
backupState.runs.push(
  mockRun('man1', 'user', dayAt(4, 10), { userId: 'u1', userEmail: 'anna@example.test', triggeredBy: 'MANUAL', messageCount: 5120, sizeBytes: 95e6 }),
  mockRun('gone1', 'user', dayAt(5, 10), { userId: 'u8', triggeredBy: 'MANUAL', messageCount: 47, sizeBytes: 12e6 }), // mailbox deleted since
  mockRun('goneshared1', 'user', dayAt(6, 10), { triggeredBy: 'MANUAL', userEmail: 'old-team@example.test', messageCount: 283, sizeBytes: 9e6 }), // shared mailbox deleted since
  mockRun('mbox1', 'user', dayAt(7, 10), { userId: 'u1', userEmail: 'anna@example.test', triggeredBy: 'MANUAL', messageCount: 4990, sizeBytes: 88e6, format: 'mbox' }),
  mockRun('snap1', 'user', dayAt(2, 4), { userId: 'u1', userEmail: 'anna@example.test', scheduleId: 'bs3', scheduleName: 'Incremental (anna)', messageCount: 5200, sizeBytes: 3e6, logicalBytes: 96e6, format: 'snapshot' }),
  mockRun('res1', 'restore', dayAt(1, 11), { userId: 'u1', userEmail: 'anna@example.test', triggeredBy: 'RESTORE', archives: 0, sizeBytes: 0 }),
);

backupState.runs.push(mockRun('sysfail', 'system', dayAt(0, 0), { scheduleId: 'bs2', result: 'failed', archives: 0, sizeBytes: 0, errorMsg: 'pg_dump: connection to the database failed' }));
if (process.env.MOCK_BACKUP === 'ok') {
  for (const r of backupState.runs) Object.assign(r, { result: 'ok', errorMsg: null, failures: [], ...(r.mailboxes ? { mailboxes: { ...r.mailboxes, failed: 0 } } : {}) });
}

const MONTHLY = /^\d{1,2} \d{1,2} ([1-9]|1\d|2[0-8]) \* \*$/;

function backupObjects() {
  const out = [];
  for (const r of backupState.runs) {
    const day = r.createdAt.slice(0, 10);
    const add = (key, size) => out.push({ key, size, lastModified: r.completedAt ?? r.createdAt });
    if (!r.archives) continue;
    if (r.scope === 'full') {
      add(`full-backup/${day}/${r.id}/anna_at_example.test.zip.enc`, 180e6);
      if (r.archives > 2) add(`full-backup/${day}/${r.id}/ben_at_example.test.zip.enc`, 90e6);
      add(`full-backup/${day}/${r.id}/shared/team_at_example.test.zip.enc`, 40e6);
    } else if (r.scope === 'system') add(`system/${day}/${r.id}/coremail-db.dump.enc`, r.sizeBytes);
    else if (!r.userId) add(`full-backup/${day}/${r.id}/shared/${r.userEmail.replace('@', '_at_')}.zip.enc`, r.sizeBytes);
    else add(`mailbox/${r.userId}/${Date.parse(r.createdAt)}.${r.format === 'snapshot' ? 'snap' : r.format ?? 'zip'}.enc`, r.sizeBytes);
  }
  return out.sort((a, b) => b.lastModified.localeCompare(a.lastModified));
}

function startRun(scope, o = {}) {
  const r = mockRun(`run${backupState.runs.length}`, scope, new Date().toISOString(), { triggeredBy: 'MANUAL', result: 'running', progress: 35, completedAt: null, durationMs: null, archives: 0, sizeBytes: 0, ...o });
  backupState.runs.push(r);
  setTimeout(() => Object.assign(r, { result: 'ok', progress: 100, completedAt: new Date().toISOString(), durationMs: 8000, ...(scope === 'restore' ? {} : { archives: scope === 'full' ? 3 : 1, sizeBytes: 60e6 }) }), 8000);
  return { jobId: r.id };
}

const COPY_BYTES = 260e9;
/**
 * States to try. Detected (default): the storage reports 2 TB with 900 GB free. MOCK_STORAGE=unknown: it reports
 * nothing, only a limit gives a budget. Limit set: switch it on in the tab. Copy does not fit: a limit below 750 GB.
 */
const STORAGE_DETECTED = process.env.MOCK_STORAGE !== 'unknown';
let storageCheckedAt = new Date().toISOString();
function storageRoom() {
  const limit = backupState.storageBudgetBytes;
  const usedBytes = 410e9;
  const detected = STORAGE_DETECTED ? { totalBytes: 2000e9, freeBytes: 900e9, source: 'endpoint' } : { totalBytes: null, freeBytes: null, source: limit === null ? 'unknown' : 'manual', detail: 'endpoint:no-capacity-metrics' };
  const room = detected.freeBytes === null ? null : usedBytes + detected.freeBytes;
  const budget = room === null ? limit : limit === null ? room : Math.min(room, limit);
  const reserveBytes = Math.max((budget ?? 0) / 10, 9e9);
  const missingBytes = budget === null ? 0 : Math.max(0, usedBytes + COPY_BYTES + reserveBytes - budget);
  return {
    storageBudgetBytes: limit, budgetBytes: budget, usedBytes, reserveBytes, detection: { ...detected, usedBytes, detectedAt: storageCheckedAt },
    copy: { expectedBytes: COPY_BYTES, fits: missingBytes === 0, missingBytes, storedBytes: 240e9 }, peakBytes: usedBytes + COPY_BYTES,
    external: backupState.copyTarget ? { kind: backupState.copyTarget.kind, mode: backupState.copyTarget.mode, id: '0123456789', next: backupState.copyTarget.mode === 'always' || missingBytes > 0, storedBytes: MOCK_COPY ? 96e9 : 0, freeBytes: process.env.MOCK_COPY_FREE ? 1800e9 : backupState.copyTarget.sizeGb ? backupState.copyTarget.sizeGb * 2 ** 30 - (MOCK_COPY ? 96e9 : 0) : null } : null,
  };
}

/**
 * External storage. MOCK_COPY=ok|failed|nodelete|unchecked starts with an S3-compatible target in that state
 * (MOCK_COPY_FREE=1: it reports free space); a bucket named "fail" does not pass a check, "nodelete" cannot delete.
 */
const MOCK_COPY = process.env.MOCK_COPY;
/** MOCK_MOVE: all backups on the external storage. copying|rest|waiting|pausing|failed = on their way, done|cleaned|cleanfailed = there, back = on their way back; fixed|place = what is in the way. */
const MOCK_MOVE = process.env.MOCK_MOVE;
const MOVING = { copying: { state: 'copying', pass: 1 }, rest: { state: 'copying', pass: 3 }, waiting: { state: 'copying', pass: 4, waiting: true }, pausing: { state: 'pausing', pass: 5 }, failed: { state: 'failed', pass: 2, error: 'objects/4f/a1/…: AccessDenied' }, back: { state: 'copying', pass: 1, to: 'default' } };
if (MOCK_MOVE in MOVING) backupState.move = { id: 'm1', to: 'target', copied: 48211, bytes: 61.3 * 2 ** 30, ...MOVING[MOCK_MOVE] };
if (['done', 'cleaned', 'cleanfailed'].includes(MOCK_MOVE)) {
  backupState.move = {
    id: 'm1', to: 'target', state: 'done', pass: 5, copied: 51877, bytes: 64.9 * 2 ** 30, doneAt: dayAt(1, 4), others: ['photos/'],
    ...(MOCK_MOVE === 'cleaned' ? { cleanup: { state: 'done', deleted: 51862, kept: 3, at: dayAt(0, 9) } } : {}),
    ...(MOCK_MOVE === 'cleanfailed' ? { cleanup: { state: 'failed', deleted: 20110, kept: 0, at: dayAt(0, 9), error: 'ECONNRESET' } } : {}),
  };
}
function mainStore(s) {
  const done = s.move?.state === 'done';
  const where = (MOCK_MOVE === 'back' && !s.left) || (done && s.move.to === 'target') ? 'target' : 'default';
  const why = MOCK_MOVE === 'fixed' ? 'config' : !s.copyTarget ? undefined : s.copyTarget.kind === 'sftp' ? 'kind' : MOCK_MOVE === 'place' ? 'place' : !s.copyCheck?.ok ? 'check' : undefined;
  return { where, fixed: MOCK_MOVE === 'fixed', can: !!s.copyTarget && !why, ...(why ? { why } : {}), move: s.move ?? null };
}
if (MOCK_COPY) {
  backupState.copyTarget = { kind: 's3', mode: 'overflow', hostKey: '', endpoint: 'https://s3.example.net', region: 'eu-central-1', bucket: MOCK_COPY === 'failed' ? 'fail' : MOCK_COPY === 'nodelete' ? 'nodelete' : 'coremail-copies', accessKey: 'AKIAEXAMPLE', hasSecret: true };
  backupState.copyCheck = MOCK_COPY === 'unchecked' ? null : mockCheck(backupState.copyTarget);
}
function mockCheck(target) {
  const at = new Date().toISOString();
  if (target.bucket === 'fail') return { at, ok: false, write: false, read: null, delete: null, code: 'COPY_TARGET_FAILED' };
  if (target.bucket === 'nodelete') return { at, ok: false, write: true, read: true, delete: false, code: 'COPY_TARGET_NO_DELETE' };
  return { at, ok: true, write: true, read: true, delete: true };
}
function copyTargetView() {
  const s = backupState;
  return {
    target: s.copyTarget ?? null, folderPath: process.env.MOCK_COPY_PATH ?? null, elsewhere: 0, check: s.copyTarget ? s.copyCheck ?? null : null,
    lastTransfer: !s.copyTarget || MOCK_COPY === 'unchecked' ? null : { at: dayAt(3, 2), ok: s.copyTarget.bucket !== 'fail' },
    main: mainStore(s),
  };
}

/** Import of old ZIP backups: six archives, one second each; the counts of the skipped ones are fixed. */
function startMockImport(dryRun) {
  const at = (daysAgo) => dayAt(daysAgo, 2);
  const run = {
    id: `imp${Date.now()}`, status: 'RUNNING', startedAt: new Date().toISOString(), finishedAt: null, triggeredBy: 'MANUAL:mock', stopping: false, errorMsg: null,
    done: 0, total: 9, imported: 0, bytesBefore: 0, bytesFreed: 0, skipped: { locked: 1, 'case-reference': 1, 'key-missing': 1 }, pending: 1, current: 'anna@example.test',
    items: [
      { jobId: 'full2-m1', email: 'anna@example.test', createdAt: at(2), reason: 'locked' },
      { jobId: 'man1', email: 'anna@example.test', createdAt: at(4), reason: 'case-reference' },
      { jobId: 'old1', email: 'ben@example.test', createdAt: at(60), reason: 'key-missing', detail: 'a1b2c3d4' },
    ],
  };
  backupState[dryRun ? 'importDryRun' : 'importRun'] = run;
  const timer = setInterval(() => {
    if (run.stopping) Object.assign(run, { status: 'ABORTED' });
    else if (run.done < 9) Object.assign(run, { done: run.done + 1, ...(run.done >= 3 ? { imported: run.imported + 1, bytesBefore: run.bytesBefore + 90e9, bytesFreed: run.bytesFreed + 80e9 } : {}) });
    else Object.assign(run, { status: 'COMPLETED', ...(dryRun ? { bytesFreedMin: run.bytesFreed * 0.8 } : {}) });
    if (run.status !== 'RUNNING') { clearInterval(timer); Object.assign(run, { finishedAt: new Date().toISOString(), stopping: false, current: null }); }
  }, dryRun ? 300 : 1000);
  return new Reply(202, { runId: run.id, dryRun });
}

/** An answer that is not 200 with JSON; `raw` + `headers` = a file. */
class Reply {
  constructor(status, json, raw = null, headers = {}) { Object.assign(this, { status, json, raw, headers }); }
}

// Guided restore. To try: the newest backup is "prepared" first, anna has an MBOX backup, the mailbox u8
// is deleted (as is old-team, tab "Mailboxes" → all archive files), man1 (anna, manual) has unreadable
// messages, restoring everything is over quota, and every other mailbox as target has to be confirmed.
const MOCK_BOXES = { m1: ['u1', 'anna@example.test', 'anna_at'], m2: ['u2', 'ben@example.test', 'ben_at'], m3: [null, 'team@example.test', 'team_at'], m4: ['u9', 'new@example.test', 'new_at'] };
const MOCK_FOLDERS = [{ id: 0, name: 'INBOX', messages: 230 }, { id: 1, name: 'Sent', messages: 41 }, { id: 2, name: 'Projects/2026', messages: 12 }, { id: 3, name: 'Archive', messages: 0 }];
const MOCK_MAIL = MOCK_FOLDERS.flatMap((f) => Array.from({ length: f.messages }, (_, i) => ({
  path: `mail/${f.name}/${String(i).padStart(5, '0')}.eml`, folder: f.id, received: i === 7 ? null : new Date(Date.now() - DAY - i * 7 * 3600_000).toISOString(),
  from: [{ name: 'Ben Example', address: 'ben@example.test' }, { name: '', address: 'news@example.org' }][i % 2],
  subject: i === 5 ? '' : ['Quarterly figures', 'Re: Meeting on Thursday', 'Invoice 2026-' + (100 + i), 'A very long subject that goes on and on to show how the list wraps when a sender did not know when to stop'][i % 4],
  size: 4_000 + i * 1_733, attachments: i % 3 === 0,
}))).sort((a, b) => (b.received ?? '').localeCompare(a.received ?? ''));
const preparing = new Map(); // job → number of polls

const MOCK_ENTRIES = {
  contacts: Array.from({ length: 130 }, (_, i) => ({ path: `contacts/c${i}.vcf`, type: i ? 'contact' : 'group', title: i ? `Kontakt ${String(i).padStart(3, '0')}` : 'Alle Lieferanten', detail: i ? `kontakt${i}@example.org · Beispiel GmbH` : 'info@example.org', date: null, trashed: false, size: 420 })),
  notes: ['Besprechung', 'Einkaufsliste', 'Zugang Gebäude'].map((title, i) => ({ path: `notes/n${i}.json`, type: 'note', title, detail: 'Notizen', date: dayAt(3 + i), trashed: i === 1, size: 900 })),
  tasks: ['Angebot prüfen', 'Rechnung senden', 'Rückruf'].map((title, i) => ({ path: `tasks/t${i}.json`, type: 'task', title, detail: i ? 'Aufgaben' : 'Release · Version 11', date: i ? dayAt(-i) : null, trashed: false, size: 700 })),
};

/** System log page (12.2): one entry of every kind, rejections grouped unless they are asked for. */
function logs(params) {
  const ago = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
  const e = (id, h, level, category, message, metadata, service = 'smtp-server') => ({
    id, timestamp: ago(h), level, service, category, message, metadata, acknowledgedAt: null, acknowledgedBy: null });
  const mail = (from, to, status, subject) => ({ status, envelope: { from }, email: { to: { address: [to] }, subject }, trace: { id: '0f3c9a' } });
  const all = [
    e('l1', 0.2, 'INFO', 'MAIL_FLOW', 'delivered', mail('anna@example.org', 'info@firma.test', 'DELIVERED', 'Angebot für das zweite Quartal')),
    { ...e('l2', 0.6, 'ERROR', 'SYSTEM', 'Log retention run failed: connection terminated unexpectedly', null, 'api-gateway'), ...(state.acked ? { acknowledgedAt: ago(0), acknowledgedBy: 'admin@firma.test' } : {}) },
    e('l3', 1.1, 'WARN', 'SECURITY', 'Address 203.0.113.9 locked for 60 minutes after 12 failed sign-ins', { client: { ip: '203.0.113.9' } }),
    e('l4', 26, 'INFO', 'MAIL_FLOW', 'accepted', mail('newsletter-with-a-very-long-local-part@mailing.some-long-domain.example', 'buchhaltung-und-rechnungswesen@firma.test', 'JUNK', 'Newsletter')),
    e('l5', 27, 'INFO', 'AUTODISCOVER_AUTH', 'Sign-in refused for info@firma.test', { ip: '198.51.100.4' }, 'autodiscover'),
    ...[50, 51, 52].map((h, i) => e(`r${i}`, h, 'INFO', 'SMTP_REJECT', '421 4.7.0 Service not available', { reason: 'connect-block', reply: '421 4.7.0 Service not available', source: { ip: '192.0.2.77' }, helo: 'mail.example.net' })),
  ];
  const view = params.get('view'), reason = params.get('reason'), q = (params.get('q') ?? '').toLowerCase();
  const cats = { rejected: ['SMTP_REJECT'], mail: ['MAIL_FLOW'], security: ['SECURITY', 'AUTODISCOVER_AUTH'] }[view];
  const grouped = !q && !reason && (!view || view === 'rejected') && params.has('groupTz');
  const list = all.filter((x) => (!cats || cats.includes(x.category)) && (view !== 'problems' || x.level !== 'INFO')
    && (!grouped || x.category !== 'SMTP_REJECT') && (!q || JSON.stringify(x).toLowerCase().includes(q)));
  const day = (h) => new Date(Date.now() - h * 3_600_000).toLocaleDateString('sv-SE');
  const group = (h, why, count, reply) => ({ day: day(h), reason: why, count, first: ago(h), last: ago(h), ips: 9, ip: '192.0.2.77', reply });
  return { logs: list, total: list.length, ...(grouped ? { rejections: [
    group(0.4, 'connect-block', 38, '421 4.7.0 Service not available'), group(0.9, 'greylisting', 6, '451 4.7.1 Try again later'),
    group(25, 'connect-block', 1204, '421 4.7.0 Service not available'), group(50, 'suppressed', 312, null)] } : {}) };
}

function itemRoutes(method, path, query, body) {
  const error = (status, code, extra = {}) => new Reply(status, { error: `Mock: ${code}`, code, ...extra });
  if (path === '/restore-points') {
    const box = MOCK_BOXES[query.get('mailboxId')];
    const userId = box ? box[0] : query.get('mailboxId');
    const objects = backupObjects();
    const runs = backupState.runs.filter((r) => r.archives && (r.scope === 'full' ? box && objects.some((o) => o.key.includes(`/${r.id}/`) && o.key.includes(box[2])) : r.scope === 'user' && r.userId === userId));
    return {
      mailbox: box ? { id: query.get('mailboxId'), userId: box[0], email: box[1] } : null,
      items: runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((r) => ({
        jobId: r.scope === 'full' ? `${r.id}-${query.get('mailboxId')}` : r.id, createdAt: r.createdAt, sizeBytes: r.scope === 'full' ? 90e6 : r.sizeBytes, logicalBytes: r.logicalBytes ?? null, messageCount: r.scope === 'full' ? null : r.messageCount, format: r.format ?? 'zip',
        browsable: r.format !== 'mbox', indexed: r.id !== 'full1', triggeredBy: r.triggeredBy, scheduleId: r.scheduleId, pinned: !!r.pin,
      })),
    };
  }
  const isItemRoute = path.startsWith('/archives/browse/') || path === '/restore-items' || path === '/archives/download-items';
  if (!isItemRoute) return null;
  const key = method === 'GET' ? query.get('key') : body.key;
  const jobId = (method === 'GET' ? query.get('job') : body.job) ?? null;
  const run = backupState.runs.find((r) => (jobId ? r.id === jobId.split('-')[0] : key?.includes(`/${r.id}/`) || key?.includes(`/${Date.parse(r.createdAt)}.`)));
  if (!run?.archives) return error(404, 'ARCHIVE_NOT_FOUND');
  if (run.format === 'mbox') return error(409, 'BACKUP_NOT_BROWSABLE');
  const archive = { jobId: jobId ?? (run.scope === 'full' ? null : run.id), key: key ?? `mailbox/${run.userId}/x.zip.enc`, createdAt: run.createdAt };
  if (run.id === 'full1') {
    const polls = (preparing.get(run.id) ?? 0) + 1;
    preparing.set(run.id, polls);
    if (polls <= 4) return new Reply(202, { status: 'preparing', jobId: 'idx1', progress: (polls - 1) * 25 });
  }
  // the mailbox: named by the job of a full backup, by the key or by the run
  const ownerId = Object.keys(MOCK_BOXES).find((id) => jobId?.endsWith(`-${id}`) || key?.includes(`/${MOCK_BOXES[id][2]}`) || (run.userId && MOCK_BOXES[id][0] === run.userId)) ?? null;
  const owner = { email: ownerId ? MOCK_BOXES[ownerId][1] : run.userEmail, mailboxId: ownerId, exists: ownerId !== null };
  const unreadable = run.id === 'man1' ? 3 : 0;
  const skipped = body.paths ? 0 : unreadable;
  const restoreFolder = `Wiederhergestellt ${run.createdAt.slice(0, 10)}`;
  if (path === '/archives/browse/folders') {
    return { status: 'ready', archive, owner, restoreFolder, messages: MOCK_MAIL.length, skipped: unreadable, folders: MOCK_FOLDERS };
  }
  const kind = method === 'GET' ? query.get('kind') : body.kind;
  if (path === '/archives/browse/messages' && kind) {
    const q = (query.get('q') ?? '').toLowerCase();
    const hits = MOCK_ENTRIES[kind].filter((e) => `${e.title} ${e.detail}`.toLowerCase().includes(q));
    const at = Number(query.get('cursor') ?? 0);
    return { status: 'ready', archive: { ...archive, owner: owner.email }, kind, items: hits.slice(at, at + 100), total: hits.length, totalBytes: hits.reduce((n, e) => n + e.size, 0), nextCursor: at + 100 < hits.length ? String(at + 100) : null, skipped: unreadable };
  }
  if (path === '/archives/browse/messages') {
    const [folder, q, from, to] = ['folder', 'q', 'from', 'to'].map((k) => query.get(k));
    const hits = MOCK_MAIL.filter((m) => (folder === null || m.folder === Number(folder)) && (!q || `${m.subject} ${m.from.name} ${m.from.address}`.toLowerCase().includes(q.toLowerCase()))
      && (!from || (m.received ?? '').slice(0, 10) >= from) && (!to || (m.received !== null && m.received.slice(0, 10) <= to)));
    const at = Number(query.get('cursor') ?? 0);
    return { status: 'ready', archive: { ...archive, owner: owner.email }, items: hits.slice(at, at + 100), total: hits.length, totalBytes: hits.reduce((n, m) => n + m.size, 0), nextCursor: at + 100 < hits.length ? String(at + 100) : null };
  }
  const all = kind ? MOCK_ENTRIES[kind] : MOCK_MAIL;
  const chosen = body.all ? all : all.filter((m) => (body.paths ? body.paths.includes(m.path) : m.folder === body.folder));
  if (!chosen.length) return error(400, 'ITEMS_NOT_FOUND');
  if (path === '/archives/download-items') {
    const eml = Buffer.from(`From: ${chosen[0].from.address}\r\nSubject: ${chosen[0].subject}\r\n\r\nMock message\r\n`);
    return chosen.length === 1
      ? new Reply(200, null, eml, { 'X-Backup-Skipped': String(skipped), 'Content-Type': 'message/rfc822', 'Content-Disposition': 'attachment; filename="message.eml"' })
      : new Reply(200, null, Buffer.from('504b0506000000000000000000000000000000000000', 'hex'), { 'X-Backup-Skipped': String(skipped), 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="messages.zip"' });
  }
  if (!owner.exists && body.target !== 'mailbox') return error(409, 'ORIGINAL_MAILBOX_GONE');
  const mailboxId = body.target === 'mailbox' ? body.mailboxId : ownerId;
  if (!MOCK_BOXES[mailboxId]) return new Reply(404, { error: 'Zielpostfach nicht gefunden' });
  const [userId, email] = MOCK_BOXES[mailboxId];
  const id = userId ?? mailboxId;
  if (mailboxId !== ownerId && ![id, mailboxId, email].includes(body.confirmTarget)) return error(409, 'RESTORE_TARGET_MISMATCH', { archiveOwner: owner.email ?? 'unbekannt', target: email, id });
  if (body.all && body.force !== true) return error(409, 'RESTORE_OVER_QUOTA');
  return new Reply(202, {
    ...startRun('restore', { triggeredBy: 'RESTORE', userEmail: email, skipped }), count: chosen.length, bytes: chosen.reduce((n, m) => n + m.size, 0),
    target: body.target, targetUserId: userId, targetMailboxId: mailboxId, targetEmail: email, targetFolder: body.target === 'original' ? null : restoreFolder, skipped, archive,
  });
}

function backups(method, path, query, body) {
  const s = backupState;
  let m;
  const byDate = [...s.runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const emailOf = (id) => USERS.find((u) => u.id === id)?.email ?? null;
  if (path === '/runs') {
    const day = query.get('day');
    if (day) return { items: byDate.filter((r) => r.createdAt.startsWith(day)), nextCursor: null };
    const all = byDate.filter((r) => r.scope !== 'restore' && (!query.get('scheduleId') || r.scheduleId === query.get('scheduleId')));
    const from = Number(query.get('cursor') ?? 0);
    return { items: all.slice(from, from + 20), nextCursor: from + 20 < all.length ? String(from + 20) : null };
  }
  if (path === '/overview') {
    const month = query.get('month') ?? new Date().toISOString().slice(0, 7);
    const own = byDate.filter((r) => r.scope !== 'restore' && r.result !== 'running');
    const days = new Map();
    for (const r of own.filter((x) => x.createdAt.startsWith(month))) {
      const date = r.createdAt.slice(0, 10);
      const d = days.get(date) ?? { date, result: 'ok', runs: 0, failed: 0 };
      d.runs++;
      if (r.result === 'failed') { d.failed++; d.result = 'failed'; } else if (r.result === 'partial' && d.result === 'ok') d.result = 'partial';
      days.set(date, d);
    }
    const box = (mailboxId, userId, email, shared, n, error = null) => ({ mailboxId, userId, email, shared, backups: n, lastBackupAt: n ? dayAt(1) : null, lastBackupBytes: n ? 90e6 : null, lastError: error });
    // MOCK_BACKUP=ok: nothing to report
    const fine = process.env.MOCK_BACKUP === 'ok';
    const reasons = fine ? [] : [
      ...['full', 'system'].filter((scope) => !s.schedules.some((x) => x.enabled && x.scope === scope && !x.secondCopy))
        .map((scope) => ({ level: scope === 'full' ? 'error' : 'warning', code: `no-${scope}-schedule` })),
      { level: 'warning', code: 'mailboxes-without-backup', count: 1 }, { level: 'warning', code: 'key-derived' },
      ...(storageRoom().copy.fits ? [] : [{ level: 'warning', code: 'copy-missing', missingBytes: storageRoom().copy.missingBytes }]),
    ];
    return {
      health: { state: reasons.some((r) => r.level === 'error') ? 'error' : reasons.length ? 'warning' : 'ok', lastFullBackupAt: dayAt(2), reasons },
      mailboxes: { total: 4, protected: fine ? 4 : 3, items: [
        box('m1', 'u1', 'anna@example.test', false, 14), box('m2', 'u2', 'ben@example.test', false, 11, fine ? null : 'Object store: read timeout'),
        box('m3', null, 'team@example.test', true, 13), box('m4', 'u9', 'new@example.test', false, fine ? 9 : 0),
      ] },
      storage: { bytes: storageRoom().usedBytes, runs: own.filter((r) => r.archives).length, copyBytes: 0, budgetBytes: storageRoom().budgetBytes, store: {
        bytes: 310e6, objects: 5120, dedupFactor: 7.4, lastCheckAt: dayAt(1), checkFailed: false, lastGc: { at: dayAt(1), status: 'COMPLETED', deletedBytes: 12e6, braked: false },
      } },
      lastRun: own[0] ? { id: own[0].id, scope: own[0].scope, at: own[0].createdAt, result: own[0].result } : null,
      nextRunAt: dayAt(-1, 1.5), failedRuns: { days: 7, failed: fine ? 0 : 1, partial: fine ? 0 : 1 },
      calendar: { month, days: [...days.values()] },
    };
  }
  if (path === '/jobs') {
    return byDate.map((r) => ({
      id: r.id, userId: r.userId, scope: r.scope, format: r.scope === 'system' ? 'pgdump' : r.format ?? 'zip',
      status: { running: 'RUNNING', failed: 'FAILED' }[r.result] ?? 'COMPLETED', createdAt: r.createdAt, sizeBytes: String(r.sizeBytes), logicalBytes: r.logicalBytes ? String(r.logicalBytes) : null, errorClass: null, errorMsg: r.errorMsg,
      downloadUrl: backupObjects().find((o) => r.scope !== 'full' && r.archives && (o.key.includes(`/${r.id}/`) || o.key.includes(`/${Date.parse(r.createdAt)}.`)))?.key ?? null,
      caseReference: r.id === 'man1' ? 'CASE-2026-14' : null, progressMeta: r.scope === 'restore' ? { phase: 'done', imported: 42, duplicates: 3, ...(r.skipped ? { skipped: r.skipped } : {}) } : null,
    }));
  }
  if (path === '/list') return backupObjects();
  if (path === '/users') return USERS.map(({ id, email, displayName }) => ({ id, email, displayName }));
  if (/^\/users\/[^/]+\/folders$/.test(path)) return [{ id: 'f1', name: 'INBOX', displayName: 'Inbox' }, { id: 'f2', name: 'Archive', displayName: 'Archive' }];
  // Tab "Schutz". MOCK_BACKUP_KEY=own (default) | fallback | off; ?key=… switches it while the mock runs.
  if (path === '/encryption') {
    const p = (s.protection ??= { key: process.env['MOCK_BACKUP_KEY'] ?? 'own' });
    if (query.get('key')) p.key = query.get('key');
    const stored = p.key === 'own' ? { total: 42, unencrypted: 0, newestUnencryptedAt: null } : { total: 42, unencrypted: 3, newestUnencryptedAt: dayAt(400) };
    if (p.key === 'off') return { encrypted: false, keySource: null, error: 'BACKUP_ENCRYPTION_KEY must be 32 bytes: 64 hex characters (openssl rand -hex 32) or base64 (openssl rand -base64 32)', stored };
    return { encrypted: true, cipher: 'AES-256-GCM', keySource: p.key === 'own' ? 'env' : 'derived', keyId: p.key === 'own' ? 'fc7f9e7e04b1d2a6' : 'a1b2c3d4e5f60718', decryptKeys: p.key === 'own' ? 2 : 1, stored };
  }
  if (path === '/settings/retention') {
    if (method === 'PUT') s.manualRetentionDays = body.manualRetentionDays;
    return { manualRetentionDays: s.manualRetentionDays };
  }
  if (path === '/settings/storage') {
    if (method === 'PUT') s.storageBudgetBytes = body.storageBudgetBytes;
    return storageRoom();
  }
  if (path === '/settings/store-move/cleanup') {
    if (!s.move || s.move.state !== 'done') return new Reply(409, { error: 'Mock: no move', code: 'STORE_MOVE_NONE' });
    s.move.cleanup = { state: 'done', deleted: 18234, kept: 3, at: new Date().toISOString() };
    return copyTargetView();
  }
  if (path === '/settings/store-move/leave') {
    if (s.copyCheck?.ok) return new Reply(409, { error: 'Mock: answers', code: 'STORE_MOVE_ANSWERS' });
    s.move = null;
    s.left = true; // MOCK_MOVE=back would still say 'target'
    return copyTargetView();
  }
  if (path === '/settings/store-move') {
    if (method === 'DELETE') {
      if (s.move?.state === 'pausing') return new Reply(409, { error: 'Mock: switching', code: 'STORE_MOVE_LATE' });
      s.move = null;
      return copyTargetView();
    }
    s.move = { id: 'm1', to: body.to, state: 'copying', pass: 1, copied: 1200, bytes: 3.4 * 2 ** 30 };
    return copyTargetView();
  }
  if (path === '/settings/copy-target/check') {
    if (!s.copyTarget) return new Reply(404, { error: 'Mock: none', code: 'COPY_TARGET_NONE' });
    s.copyCheck = mockCheck(s.copyTarget);
    return copyTargetView();
  }
  if (path === '/settings/copy-target') {
    if (method === 'DELETE') { s.copyTarget = null; s.copyCheck = null; }
    if (method === 'PUT') {
      if (body.kind === 'sftp' && body.host === 'changed.ex.test' && !body.hostKey) return new Reply(409, { error: 'Mock: host key changed', code: 'COPY_TARGET_HOST_CHANGED', id: 'SHA256:AAAAg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8' });
      if (body.kind === 'sftp' && !body.hostKey) return new Reply(409, { error: 'Mock: host key', id: 'SHA256:nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8' });
      if (body.kind === 's3' && body.bucket === 'fail') return new Reply(422, { error: 'Mock: not reachable or access denied', code: 'COPY_TARGET_FAILED' });
      const { secret, ...shown } = body;
      s.copyTarget = { hostKey: '', ...shown, hasSecret: !!secret || !!s.copyTarget?.hasSecret };
      s.copyCheck = { at: new Date().toISOString(), ok: true, write: true, read: true, delete: true };
    }
    return copyTargetView();
  }
  if (path === '/settings/storage/detect') {
    storageCheckedAt = new Date().toISOString();
    return storageRoom();
  }
  if (path === '/store/import') {
    const busy = s.importRun?.status === 'RUNNING' || s.importDryRun?.status === 'RUNNING';
    if (method === 'POST') return busy ? new Reply(409, { error: 'Mock: import running', code: 'STORE_IMPORT_RUNNING' }) : startMockImport(query.has('dryRun'));
    if (method === 'DELETE') {
      if (s.importRun?.status !== 'RUNNING') return new Reply(409, { error: 'Mock: no import', code: 'STORE_IMPORT_IDLE' });
      s.importRun.stopping = true;
      return new Reply(202, { stopping: true });
    }
    return { run: s.importRun, dryRun: s.importDryRun, available: process.env.MOCK_BACKUP !== 'ok' };
  }
  if (path === '/schedules') {
    if (method !== 'POST') return s.schedules.map((x) => ({ timeZone: null, ...x, nextRunAt: mockNextRun(x) }));
    if (body.secondCopy) {
      if (s.schedules.some((x) => x.secondCopy)) return new Reply(409, { error: 'Mock: copy exists', code: 'BACKUP_COPY_EXISTS' });
      if (['scope', 'format', 'targetUserId', 'retentionDays', 'keepLast'].some((k) => body[k] !== undefined)) return new Reply(400, { error: 'Mock: fixed values', code: 'BACKUP_COPY_FIXED' });
      if (!MONTHLY.test(body.cron)) return new Reply(400, { error: 'Mock: not monthly', code: 'BACKUP_COPY_MONTHLY' });
      Object.assign(body, { scope: 'full', format: 'zip', targetUserId: null, retentionDays: 1, keepLast: 1 });
    }
    const created = { ...NO_KEEP, retentionDays: 30, lastRunAt: null, lastStatus: null, ...body, id: `bs${Date.now()}` };
    s.schedules.push(created);
    return created;
  }
  if ((m = path.match(/^\/schedules\/([^/]+)(\/run-now|\/retention-preview)?$/))) {
    const schedule = s.schedules.find((x) => x.id === m[1]);
    if (!schedule) return new Reply(404, { error: 'Schedule not found' });
    if (m[2] === '/run-now') {
      const started = startRun(schedule.scope, { scheduleId: schedule.id, scheduleName: schedule.name });
      Object.assign(schedule, { lastJobId: started.jobId, lastStatus: 'RUNNING' });
      setTimeout(() => Object.assign(schedule, { lastRunAt: new Date().toISOString(), lastStatus: 'COMPLETED' }), 8000);
      return started;
    }
    if (m[2]) {
      const days = body.retentionDays ?? schedule.retentionDays;
      const runs = byDate.filter((r) => r.scheduleId === m[1] && r.archives).map((r, i) => {
        const reasons = [...(Date.now() - Date.parse(r.createdAt) < days * DAY ? ['age'] : []), ...(i < (body.keepDaily ?? schedule.keepDaily ?? 0) ? ['daily'] : []), ...(r.pin ? ['pinned'] : []), ...(i === 0 ? ['newest'] : [])];
        const gone = reasons.length === 0;
        return { id: r.id, createdAt: r.createdAt, keepReasons: reasons, due: gone, expiresAt: null, archives: r.archives, sizeBytes: r.sizeBytes, expiringArchives: gone ? r.archives : 0, expiringBytes: gone ? r.sizeBytes : 0 };
      });
      const gone = runs.filter((r) => r.due);
      return { runs, expiring: { runs: gone.length, archives: gone.reduce((n, r) => n + r.archives, 0), bytes: gone.reduce((n, r) => n + r.sizeBytes, 0) }, ...(schedule.format === 'snapshot' ? { lastRunBytes: null, growth: { storeBytes: 310e6, dailyBytes: 4e6 } } : { lastRunBytes: runs[0]?.sizeBytes ?? null, growth: null }) };
    }
    if (method === 'PUT') {
      if (body.secondCopy !== undefined && body.secondCopy !== !!schedule.secondCopy) return new Reply(400, { error: 'Mock: cannot switch', code: 'BACKUP_COPY_SWITCH' });
      if (schedule.secondCopy && body.cron !== undefined && body.cron !== schedule.cron && !MONTHLY.test(body.cron)) return new Reply(400, { error: 'Mock: not monthly', code: 'BACKUP_COPY_MONTHLY' });
      Object.assign(schedule, body);
    }
    if (method === 'DELETE') s.schedules = s.schedules.filter((x) => x !== schedule);
    return schedule;
  }
  if ((m = path.match(/^\/jobs\/([^/]+)\/pin$/))) {
    const r = s.runs.find((x) => x.id === m[1]);
    if (r) r.pin = method === 'PUT' ? { at: new Date().toISOString(), by: 'admin@example.test', note: body.note ?? null } : null;
    return { jobId: m[1], pinned: method === 'PUT', note: body.note ?? null };
  }
  if ((m = path.match(/^\/jobs\/([^/]+)$/)) && method === 'DELETE') { s.runs = s.runs.filter((r) => r.id !== m[1]); return { ok: true }; }
  if (path === '/full') return startRun('full', { mailboxes: { total: 3, failed: 0 }, format: body.format ?? 'zip' });
  if ((m = path.match(/^\/mailbox\/([^/]+)$/))) return { ...startRun('user', { userId: m[1], userEmail: emailOf(m[1]), format: body.format ?? 'zip' }), userEmail: emailOf(m[1]) };
  const item = itemRoutes(method, path, query, body);
  if (item) return item;
  if (path === '/restore' || path.startsWith('/import/')) return { ...startRun('restore', { triggeredBy: 'RESTORE', userId: 'u1', userEmail: 'anna@example.test' }), targetFolder: 'Restored', format: 'zip' };
  return { ok: true };
}

// MOCK_QUEUE=many: one job per state plus one with several recipients; MOCK_QUEUE=error: the queue is unreadable.
const queueAt = (min) => new Date(Date.now() + min * 60_000).toISOString();
const queueJob = (id, state, age, more = {}) => ({ id, state, messageId: `<${id}@example.test>`, from: 'anna@example.test', to: ['ben@example.net'], attemptsMade: 0, createdAt: queueAt(-age), dkimDomain: 'example.test', ...more });
let queueJobs = process.env.MOCK_QUEUE === 'many' ? [
  queueJob('q1', 'active', 1, { processedAt: queueAt(0) }),
  queueJob('q2', 'waiting', 2),
  queueJob('q6', 'waiting', 3, { to: ['team@example.org', 'carla@example.net', 'dora@example.net'] }),
  queueJob('q3', 'retry', 40, { attemptsMade: 3, processedAt: queueAt(-12), nextRunAt: queueAt(18), failedReason: '451 4.7.1 Greylisting in action, please try again later' }),
  queueJob('q4', 'scheduled', 90, { nextRunAt: queueAt(60 * 20) }),
  queueJob('q5', 'failed', 60 * 26, { to: ['unknown.person.with.a.very.long.address@subdomain.example.net'], attemptsMade: 12, processedAt: queueAt(-30), failedReason: '550 5.1.1 The email account that you tried to reach does not exist', stacktrace: ['Error: 550 5.1.1\n    at relayMessage (relay.js:120:11)'] }),
] : [];
const queueSettings = { maxRetryAttempts: 10, retryBackoffDelaySec: 60, deadLetterRetentionDays: 7, outboundRetentionHours: 48, completedRetentionHours: 24, autoFlushDead: false, notifyOnDeadLetter: true };

function queues(method, path, query, body) {
  if (path === '/settings') return Object.assign(queueSettings, method === 'PUT' ? body : {});
  if (process.env.MOCK_QUEUE === 'error') return new Reply(503, { error: 'Warteschlange nicht erreichbar' });
  let m;
  if (path === '/jobs') {
    const wanted = (query.get('state') ?? 'all').split(',');
    const jobs = queueJobs.filter((j) => wanted.includes('all') || wanted.includes(j.state));
    const counts = Object.fromEntries(['waiting', 'active', 'retry', 'scheduled', 'failed'].map((s) => [s, queueJobs.filter((j) => j.state === s).length]));
    return { jobs, total: jobs.length, page: 1, limit: 50, counts: { ...counts, delayed: counts.retry + counts.scheduled, completed: 57 }, delivered: { hours: queueSettings.completedRetentionHours, capped: false } };
  }
  if (path === '/retry-failed') { const failed = queueJobs.filter((j) => j.state === 'failed'); failed.forEach((j) => { j.state = 'waiting'; }); return { retried: failed.length }; }
  if (path === '/flush') { queueJobs = queueJobs.filter((j) => j.state !== body.state); return { ok: true }; }
  if ((m = path.match(/^\/jobs\/([^/]+)\/retry$/))) { const job = queueJobs.find((j) => j.id === m[1]); if (job) Object.assign(job, { state: 'waiting', nextRunAt: undefined }); return { ok: true }; }
  if ((m = path.match(/^\/jobs\/([^/]+)$/)) && method === 'DELETE') { queueJobs = queueJobs.filter((j) => j.id !== m[1]); return { ok: true }; }
  return new Reply(404, { error: 'Not found' });
}

function dashboard() {
  const now = Date.now();
  const iso = (minAgo) => new Date(now - minAgo * 60_000).toISOString();
  const days = Array.from({ length: 7 }, (_, i) => ({ day: new Date(now - (6 - i) * 86_400_000).toISOString().slice(0, 10), count: 20 + i * 7 }));
  return {
    users: { total: 42, active: 40, inactive: 2, newWeek: 3 },
    domains: { total: 2, list: [{ id: 'd1', name: 'example.test', active: true, userCount: 30 }, { id: 'd2', name: 'example.org', active: true, userCount: 12 }] },
    messages: { total: 18234, newDay: 57, newWeek: 410, mailsChart: days },
    storage: { totalUsedBytes: 12.4 * 2 ** 30, topUsers: USERS.map((u) => ({ id: u.id, email: u.email, displayName: u.displayName, domainName: 'example.test', usedBytes: u.usedBytes, quotaBytes: u.quotaBytes, usedPercent: Math.round((u.usedBytes / u.quotaBytes) * 100) })) },
    groups: 0, sharedMailboxes: 1,
    queues: { waiting: 2, active: 0, failed: 1, delayed: 0, completed: 980, ...(process.env['MOCK_QUEUE'] === 'error' ? { unreadable: true } : {}) },
    recentErrors: [{ id: 'e1', timestamp: iso(12), level: 'error', service: 'smtp-server', message: 'Relay to mx.example.net failed: 451 try again later' }],
    recentAuditEvents: [{ id: 'a1', timestamp: iso(30), actorEmail: 'admin@example.test', action: 'settings.put', targetType: 'settings', targetName: 'server', success: true }],
    server: { version: '10.12.1', hostname: 'mail.example.test', platform: 'linux', arch: 'x64', nodeVersion: 'v22', pid: 1, uptimeSeconds: 86_400 * 3 + 3600, startedAt: iso(4380),
      memory: { heapUsed: 180e6, heapTotal: 220e6, heapLimit: 2e9, rss: 400e6, systemTotal: 8e9, systemFree: 3e9 },
      cpu: { cores: 4, model: 'Mock CPU', load1: 0.6, load5: 0.5, load15: 0.4 } },
    activeSessions: 5,
    recentLogins: [{ id: 'l1', timestamp: iso(5), actorEmail: 'anna@example.test', ipAddress: '198.51.100.4', userAgent: 'Mozilla/5.0' }],
    securityHits24h: 3,
    generatedAt: new Date(now).toISOString(),
  };
}

function serve(port) {
  createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* not JSON */ }
      const url = req.url ?? '/';
      const path = url.replace(/^\/api\/v1/, '');
      const answer = route(req.method ?? 'GET', path, body);
      const reply = answer instanceof Reply ? answer : new Reply(answer?.__status ?? 200, answer);
      res.writeHead(reply.status, { 'Content-Type': 'application/json', ...reply.headers });
      res.end(reply.raw ?? JSON.stringify(reply.json));
    });
  }).listen(port, () => console.log(`mock api on ${port}`));
}

serve(3000);
serve(3003);

// 12.3: audit log
const AUDIT = [
  [12, 'backup.budget.update', null, 'anna', { storageBudgetBytes: 16106127360 }],
  [40, 'backups.settings.copy-target.put', null, 'anna', null, 'Zugangsdaten abgelehnt'],
  [65, 'settings.protocol-access.update', 'firma.test', 'anna', { switches: { mapi: { before: 'off', after: 'on' } }, changedUsers: 3 }],
  [130, 'mailbox.foreign.open', 'support@firma.test', 'tom', { source: 'webmail', count: 4 }],
  [1500, 'user.role.change', 'tom@firma.test', 'anna', { before: { role: 'USER' }, after: { role: 'HELP_DESK' } }],
  [1560, 'certificate.protocol.switch', 'imap.firma.test', 'anna', { from: [{ id: 'c1', name: 'mail.firma.test' }], to: { id: 'c2', name: 'imap.firma.test' } }],
  [1600, 'mcp.tool.list_mailboxes', null, 'anna', null],
  [1700, 'retention.batch.delete', 'eine-sehr-lange-adresse-mit-vielen-zeichen@unterabteilung.firma.test', null, { tag: 'Papierkorb 30 Tage', count: 1314, mode: 'recoverable' }],
  [4400, 'queues.jobs.api-564a6733.retry.post', null, 'tom', null],
  [4500, 'etwas.unbekanntes', null, 'tom', null],
].map(([min, action, targetName, actor, changes, errorMsg], i) => ({
  id: `a${i}`, timestamp: new Date(Date.now() - min * 60_000).toISOString(), action, targetType: action.split('.')[0], targetId: targetName ? 'cmxxa9vu90002n6b2h21s0t2l' : null, targetName,
  actorId: actor ? 'cmxhs30kc000txgry46xr51vd' : null, actorEmail: actor ? `${actor}@firma.test` : null, changes, success: !errorMsg, errorMsg: errorMsg ?? null,
  ipAddress: actor ? '192.0.2.14' : null, userAgent: actor ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' : null,
}));
function audit(p) {
  const text = (p.get('searchText') ?? '').toLowerCase();
  const codes = (p.get('searchActions') ?? '').split(',');
  const prefix = { ai: 'mcp.', 'mailbox-access': 'mailbox.foreign.' }[p.get('category')] ?? '';
  const entries = AUDIT.filter((e) => e.action.startsWith(prefix) && (!p.get('success') || !e.success) && (!p.get('actor') || e.actorEmail === p.get('actor'))
    && (!p.get('from') || e.timestamp >= p.get('from')) && (!p.get('to') || e.timestamp <= p.get('to'))
    && (!text || codes.includes(e.action) || [e.action, e.targetName, e.actorEmail, e.ipAddress].some((v) => v?.toLowerCase().includes(text))));
  return { total: entries.length, limit: 100, offset: 0, entries };
}
