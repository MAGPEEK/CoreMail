/**
 * Throwaway mock of the admin API for looking at the BCP edit panels in a real browser
 * (no database, no containers): `node dev/mock-api.mjs`, then `pnpm dev` in the same
 * package. Listens on 3000 (/api) and 3003 (/auth) — the ports the Vite dev proxy uses.
 * Everything lives in memory; PUTs echo/merge the body. Sign-in is automatic: /auth/refresh
 * always hands out an access token for an organisation admin.
 */
import { createServer } from 'node:http';

const DOMAIN = { id: 'd1', name: 'example.test', active: true, primary: true, dkimSelector: 'coremail', createdAt: '2026-01-01T00:00:00Z', _count: { users: 3 } };
const USERS = [
  { id: 'u1', email: 'anna@example.test', displayName: 'Anna Beispiel', role: 'USER', active: true, quotaBytes: 5 * 2 ** 30, usedBytes: 1.2 * 2 ** 30, domainId: 'd1', createdAt: '2026-01-02T00:00:00Z', lastLoginAt: null, quotaWarningBytes: null, quotaProhibitSendBytes: null },
  { id: 'u2', email: 'ben@example.test', displayName: 'Ben Muster', role: 'USER', active: true, quotaBytes: 5 * 2 ** 30, usedBytes: 2 ** 20, domainId: 'd1', createdAt: '2026-01-03T00:00:00Z', lastLoginAt: null },
];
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
const FEATURES = ['calendar', 'contacts', 'tasks', 'notes', 'rules', 'signatures', 'categories', 'recoverItems', 'changePassword', 'themes', 'externalClients', 'appPasswords', 'sharedMailboxes'];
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
const mailFlow = () => ({ hiddenFromGal: false, forwardTo: null, forwardKeepCopy: false, acceptFrom: [], rejectFrom: [], maxReceiveSizeMb: null, maxSendSizeMb: null, maxRecipients: null });

const jwt = () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64({ sub: 'admin1', email: 'admin@example.test', exp: Math.floor(Date.now() / 1000) + 86_400 })}.x`;
};

/** MOCK_NO_GRANTS=1 answers the folder overview without any grant (empty state of the folder list). */
const grants = process.env['MOCK_NO_GRANTS'] !== '1';
const state = {
  users: structuredClone(USERS), shared: structuredClone(SHARED), domain: structuredClone(DOMAIN),
  mcp: { enabled: false, allowedIps: [] },
  mcpTokens: [{
    id: 't0', userId: 'me', name: 'Notebook', prefix: 'cm_mcp_Ab12Cd', mode: 'read', mfaVerified: true,
    expiresAt: '2027-02-01T00:00:00Z', lastUsedAt: '2026-11-19T09:12:00Z', lastUsedIp: '192.0.2.10',
    createdAt: '2026-11-01T00:00:00Z', revokedAt: null, revokedReason: null, status: 'active', owner: 'admin@example.test',
  }],
};

// 10.9: SSL/TLS page — one certificate per protocol (SMTP / IMAP / POP3 / HTTPS)
const MAIL = ['SMTP', 'IMAP', 'POP3'];
const certRow = (id, name, type, days, services, https) => ({
  id, name, domains: [name], services, type, status: 'ACTIVE', issuedAt: '2026-12-10T00:00:00Z',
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
const certs = split ? [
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
    return { role: 'ORGANIZATION_MANAGEMENT', areas, scope: { kind: 'organisation' }, mfaVerified: true };
  }
  if (path === '/admin/mailboxes') return state.users;
  if ((m = path.match(/^\/admin\/mailboxes\/([^/]+)$/))) {
    const u = state.users.find((x) => x.id === m[1]);
    if (method === 'PUT') { Object.assign(u, body); return u; }
    return u;
  }
  if (path === '/admin/domains') return { domains: [state.domain], total: 1, page: 1, limit: 200 };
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
  if (/\/delegates$/.test(path)) return [];
  if (/\/mail-flow$/.test(path)) return method === 'PUT' ? { ...mailFlow(), ...body } : mailFlow();
  if (path.startsWith('/admin/protocol-access/')) return protocolView(path.includes('/users/') ? 'user' : 'domain', 'x');
  if (path.startsWith('/admin/webmail-policies/')) return policyView(path.includes('/users/') ? 'user' : 'domain', 'x');
  // 10.3: MCP interface page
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
  if (path === '/admin/dashboard') return dashboard();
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
    queues: { waiting: 2, active: 0, failed: 1, delayed: 0, completed: 980 },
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
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(route(req.method ?? 'GET', path, body)));
    });
  }).listen(port, () => console.log(`mock api on ${port}`));
}

serve(3000);
serve(3003);
