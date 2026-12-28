/**
 * BCP → Server → "Health & Status" (9.1.x review): real reachability checks
 * instead of a hard-coded "Online" list.
 *
 *  - internal HTTP services: TCP connect to the host:port of their *_URL env
 *    (same defaults as server.ts),
 *  - SMTP / IMAP / POP3: TCP connect to every ACTIVE listener port from
 *    ServiceListener (the protocol servers bind 0.0.0.0, probed on loopback),
 *  - PostgreSQL (`SELECT 1`), Redis (`PING`) and the object storage
 *    (last startup/periodic check of the gateway, see /healthz).
 *
 *  - spam filter / virus scanner (security filter capabilities + their switch)
 *    and the public HTTPS endpoint (cached result, never a fresh handshake).
 *
 * `status` says what the probe saw; `state` marks what is deliberately not
 * running. Every dependency is bounded by a timeout and runs in parallel; the
 * probe functions are injectable so the aggregation is unit-tested without sockets.
 */
import { Socket } from 'node:net';

export type HealthState = 'up' | 'down' | 'unknown';

/** off = switched off by an admin; absent = not set up in this installation. */
export type ServiceState = 'off' | 'absent';

export interface ServiceHealth {
  name: string;
  /** e.g. "3003" or "25/465/587" */
  ports: string;
  description: string;
  status: HealthState;
  detail?: string;
  state?: ServiceState;
  /** Machine-readable cause of a failed public HTTPS check. */
  reason?: string;
  /** Listener ports that did not answer. */
  downPorts?: number[];
}

export interface DependencyHealth {
  name: string;
  status: HealthState;
  detail?: string;
  /** Object storage driver. */
  driver?: string;
  /** Why the object storage is blocked (its check status). */
  reason?: string;
}

export interface HealthReport {
  checkedAt: string;
  services: ServiceHealth[];
  dependencies: DependencyHealth[];
}

export interface HttpServiceDef { name: string; description: string; url: string }

/** Internal HTTP services of the app container (defaults = server.ts). */
export function httpServiceDefs(env: NodeJS.ProcessEnv = process.env): HttpServiceDef[] {
  return [
    { name: 'auth-service',    description: 'Authentication + MFA',     url: env['AUTH_SERVICE_URL'] ?? 'http://localhost:3003' },
    { name: 'security-filter', description: 'Spam/virus filter, SPF/DKIM/DMARC', url: env['SECURITY_FILTER_URL'] ?? 'http://localhost:3002' },
    { name: 'backup-service',  description: 'Backups + retention',      url: env['BACKUP_SERVICE_URL'] ?? 'http://localhost:3004' },
    { name: 'activesync',      description: 'ActiveSync (mobile)',      url: env['EAS_SERVICE_URL'] ?? 'http://localhost:3005' },
    { name: 'jmap-server',     description: 'JMAP',                     url: env['JMAP_SERVICE_URL'] ?? 'http://localhost:3006' },
    { name: 'mapi-server',     description: 'MAPI over HTTP + free/busy', url: env['MAPI_SERVICE_URL'] ?? 'http://localhost:3007' },
    { name: 'autodiscover',    description: 'Autodiscover v1 + v2',     url: env['AUTODISCOVER_SERVICE_URL'] ?? 'http://localhost:8081' },
    { name: 'caldav-server',   description: 'CalDAV + CardDAV',         url: env['CALDAV_SERVICE_URL'] ?? 'http://localhost:8082' },
  ];
}

/** host + port of an http(s) URL (default ports 80/443); null when unparsable. */
export function hostPort(url: string): { host: string; port: number } | null {
  try {
    const u = new URL(url);
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    if (!u.hostname || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: u.hostname.replace(/^\[|\]$/g, ''), port };
  } catch {
    return null;
  }
}

/** Resolves true when a TCP connection to host:port opens within `timeoutMs`. */
export function tcpProbe(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const s = new Socket();
    let done = false;
    const finish = (ok: boolean) => { if (done) return; done = true; s.destroy(); resolve(ok); };
    s.setTimeout(timeoutMs, () => finish(false));
    s.once('connect', () => finish(true));
    s.once('error', () => finish(false));
    s.connect(port, host);
  });
}

export interface HealthDeps {
  /** Active listener ports per protocol service (from ServiceListener). */
  listenerPorts: () => Promise<Record<'SMTP_RECEIVE' | 'IMAP' | 'POP3', Array<{ port: number; address: string }>>>;
  probe: (host: string, port: number) => Promise<boolean>;
  db: () => Promise<void>;
  redis: () => Promise<void>;
  /** null = no storage check result yet */
  storage: () => { driver: string; status: string; blocking: boolean } | null;
  /** Is the protocol switched on anywhere (server, domain or user level)? */
  enabled: (protocol: SwitchedProtocol) => Promise<boolean>;
  /** The security filter's view of rspamd / ClamAV (GET /capabilities). */
  scanners: () => Promise<Record<Scanner, { state: 'absent' | 'unavailable' | 'available'; reason: string }>>;
  /** The scanner switches of the security settings. */
  scannerSwitches: () => Promise<Record<Scanner, boolean>>;
  /** Cached check of the public HTTPS endpoint; null = not checked yet. */
  publicHttps: () => Promise<{ outcome: 'valid' | 'invalid' | 'unverifiable'; reason: string | null } | null>;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Host the protocol listeners are probed on (default 127.0.0.1). */
  protocolHost?: string;
}

export type Scanner = 'rspamd' | 'clamav';
export type SwitchedProtocol = 'imap' | 'pop3' | 'activesync' | 'jmap' | 'dav' | 'mapi';

// no switch for SMTP (it covers submission only, port 25 keeps receiving) and none
// for webmail (the gateway still serves the admin console)
const SWITCH_OF: Record<string, SwitchedProtocol> = {
  'imap-server': 'imap', 'pop3-server': 'pop3', activesync: 'activesync',
  'jmap-server': 'jmap', 'mapi-server': 'mapi', 'caldav-server': 'dav',
};

const PROTOCOLS: Array<{ key: 'SMTP_RECEIVE' | 'IMAP' | 'POP3'; name: string; description: string }> = [
  { key: 'SMTP_RECEIVE', name: 'smtp-server', description: 'SMTP inbound + submission' },
  { key: 'IMAP',         name: 'imap-server', description: 'IMAP' },
  { key: 'POP3',         name: 'pop3-server', description: 'POP3' },
];

const SCANNERS: Array<{ name: Scanner; description: string }> = [
  { name: 'rspamd', description: 'Spam filter' },
  { name: 'clamav', description: 'Virus scanner' },
];

/** Wildcard / empty bind address → probe host; a concrete address is probed directly. */
export function probeHost(address: string | undefined, fallback: string): string {
  const a = (address ?? '').trim();
  return !a || a === '0.0.0.0' || a === '::' ? fallback : a;
}

/** `fn` with a deadline; a failure or timeout gives `fallback`. */
async function bounded<T, F>(fn: () => Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([fn(), new Promise<F>((res) => { timer = setTimeout(() => res(fallback), ms); })]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

export async function collectHealth(deps: HealthDeps): Promise<HealthReport> {
  const protoHost = deps.protocolHost ?? '127.0.0.1';
  const ms = deps.timeoutMs ?? 2_000;
  // the security filter re-checks its scanners on demand (DNS + ping, 3 s each)
  const scannerMs = deps.timeoutMs ?? 8_000;
  const portsLoad = bounded(deps.listenerPorts, ms, null);

  const protocolChecks = PROTOCOLS.map(async (p): Promise<ServiceHealth> => {
    const ports = await portsLoad;
    const raw = ports ? ports[p.key] : null;
    const list = raw ? [...new Set(raw.map((l) => l.port))].sort((a, b) => a - b) : null;
    if (!list) return { name: p.name, ports: '—', description: p.description, status: 'unknown', detail: 'listener configuration unavailable' };
    if (list.length === 0) return { name: p.name, ports: '—', description: p.description, status: 'unknown', state: 'off', detail: 'no active listener' };
    const results = await Promise.all(list.map((port) => deps.probe(probeHost(raw!.find((l) => l.port === port)?.address, protoHost), port)));
    const down = list.filter((_, i) => !results[i]);
    return {
      name: p.name, ports: list.join('/'), description: p.description,
      status: down.length === 0 ? 'up' : 'down',
      ...(down.length ? { detail: `not reachable: ${down.join(', ')}`, downPorts: down } : {}),
    };
  });

  const httpChecks = httpServiceDefs(deps.env).map(async (s): Promise<ServiceHealth> => {
    const hp = hostPort(s.url);
    if (!hp) return { name: s.name, ports: '—', description: s.description, status: 'unknown', detail: 'invalid service URL' };
    const ok = await deps.probe(hp.host, hp.port);
    return { name: s.name, ports: String(hp.port), description: s.description, status: ok ? 'up' : 'down' };
  });

  // a failed switch lookup never reports "off"
  const switched = Promise.all([...protocolChecks, ...httpChecks].map(async (check): Promise<ServiceHealth> => {
    const service = await check;
    const protocol = SWITCH_OF[service.name];
    if (!protocol || (await bounded(() => deps.enabled(protocol), ms, true))) return service;
    return { ...service, state: 'off' };
  }));

  const scannerChecks = Promise.all([
    bounded(deps.scanners, scannerMs, null),
    bounded(deps.scannerSwitches, ms, null),
  ]).then(([caps, on]) => SCANNERS.map(({ name, description }): ServiceHealth => {
    const base = { name, ports: '—', description };
    const cap = caps?.[name];
    if (cap?.state === 'absent') return { ...base, status: 'unknown', state: 'absent' };
    if (on && !on[name]) return { ...base, status: 'unknown', state: 'off' };
    if (!cap || cap.reason === 'not-checked') return { ...base, status: 'unknown' };
    return { ...base, status: cap.state === 'available' ? 'up' : 'down' };
  }));

  const httpsCheck = bounded(deps.publicHttps, ms, null).then((r): ServiceHealth => {
    const base = { name: 'public-https', ports: '443', description: 'Public HTTPS endpoint' };
    if (!r) return { ...base, status: 'unknown' };
    if (r.reason === 'no-hostname') return { ...base, status: 'unknown', state: 'absent' };
    // unverifiable (hairpin NAT, split DNS) is no alarm
    if (r.outcome !== 'invalid') return { ...base, status: r.outcome === 'valid' ? 'up' : 'unknown' };
    return { ...base, status: 'down', ...(r.reason ? { reason: r.reason } : {}) };
  });

  const [services, scanners, https, db, redis] = await Promise.all([
    switched,
    scannerChecks,
    httpsCheck,
    bounded(async () => { await deps.db(); return true; }, ms, false),
    bounded(async () => { await deps.redis(); return true; }, ms, false),
  ]);
  const st = deps.storage();
  const dependencies: DependencyHealth[] = [
    db ? { name: 'PostgreSQL', status: 'up' } : { name: 'PostgreSQL', status: 'down', detail: 'query failed' },
    redis ? { name: 'Redis', status: 'up' } : { name: 'Redis', status: 'down', detail: 'ping failed' },
    st
      ? { name: 'Object storage', status: st.blocking ? 'down' : st.status === 'pending' ? 'unknown' : 'up', detail: `${st.driver}: ${st.status}`, driver: st.driver, ...(st.blocking ? { reason: st.status } : {}) }
      : { name: 'Object storage', status: 'unknown', detail: 'not checked yet' },
  ];

  return {
    checkedAt: new Date().toISOString(),
    services: [
      { name: 'api-gateway', ports: '3000', description: 'REST API + web frontends', status: 'up' },
      ...services,
      ...scanners,
      https,
    ],
    dependencies,
  };
}
