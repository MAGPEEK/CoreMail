const HOUR = 3_600_000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const run = (hours, result) => ({ lastSyncAt: ago(hours * HOUR), lastSyncResult: { ok: true, finishedAt: ago(hours * HOUR), conflicts: [], ...result } });
const DOMAINS = [['d1', 'example.test'], ['d2', 'filiale.example.test'], ['d3', 'alt.example.test'], ['d4', 'pause.example.test'], ['d5', 'neu.example.test'], ['d6', 'lab.example.test']]
  .map(([id, name]) => ({ id, name }));

const config = (id, extra) => ({
  domainId: id, domainName: DOMAINS.find((d) => d.id === id).name, host: 'dc.example.test', port: 636, ssl: true, startTls: false, tlsVerify: true, tlsCaCert: null,
  baseDN: 'DC=example,DC=test', bindDN: 'CN=coremail,OU=Dienste,DC=example,DC=test', hasBindPassword: true, userDN: 'OU=Benutzer,DC=example,DC=test',
  userFilter: '(sAMAccountName={{username}})', groupFilter: null, attributeMap: {}, enabled: true, syncEnabled: true, syncIntervalMinutes: 1440,
  allowLocalTakeover: false, transportRefused: false, lastSyncAt: null, lastSyncResult: null, ...extra,
});
// one row per state: fine, stopped by the limit, unencrypted and failing, sign-in off
let configs = [
  config('d1', run(5, { found: 48, created: 2, updated: 0, deactivated: 0 })),
  config('d2', {
    ssl: false, startTls: true, port: 389, userFilter: '(&(objectClass=user)(|(mail={{email}})(uid={{username}})))', syncIntervalMinutes: 720,
    ...run(2, { found: 28, blocked: { wouldDeactivate: 12, activeLdapUsers: 40 } }),
  }),
  config('d3', {
    ssl: false, port: 389, transportRefused: true, lastSyncAt: ago(900 * HOUR),
    lastSyncResult: { ok: false, error: 'LDAP without TLS is refused', finishedAt: ago(0.05 * HOUR) },
  }),
  config('d4', { enabled: false, attributeMap: { mail: 'proxyAddresses' } }),
];

/** Mock answers of the LDAP page (12.6.0); undefined = not handled here. `path` starts after /api/v1. */
export function ldapMock(method, path, body) {
  if (path === '/admin/sso/domains' && method === 'GET') return DOMAINS;
  if (path === '/admin/ldap' && method === 'GET') return configs;
  const [, id, action] = /^\/admin\/ldap\/(\w+)(?:\/(test|sync))?$/.exec(path) ?? [];
  if (!id) return undefined;
  const found = configs.find((c) => c.domainId === id);
  if (action === 'test') {
    // address "falsch…" = refused
    if (body.config?.host.startsWith('falsch')) {
      return { success: false, message: 'Connection failed', steps: [{ step: 'connect/bind', ok: false, detail: 'getaddrinfo ENOTFOUND falsch.example.test' }] };
    }
    return { success: true, message: 'ok', usersFound: 18, steps: [], ...(body.email ? { lookup: { email: body.email, found: true, mailMatches: true, ambiguous: false } } : {}) };
  }
  if (action === 'sync') {
    Object.assign(found, run(0, { found: 48, created: 1, deactivated: body.force ? 12 : 0 }));
    return { ok: true, syncedAt: found.lastSyncAt, result: found.lastSyncResult };
  }
  if (method === 'PUT') {
    const { bindPassword: _never, ...values } = body;
    const next = config(id, { ...found, ...values, transportRefused: false });
    configs = [...configs.filter((c) => c.domainId !== id), next].sort((a, b) => a.domainId.localeCompare(b.domainId));
    return next;
  }
  if (method === 'DELETE') { configs = configs.filter((c) => c.domainId !== id); return {}; }
  return found;
}
