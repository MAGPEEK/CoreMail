/**
 * Integrated HTTPS reverse proxy (TLS termination) with SNI multi-cert support
 *
 * Starts a Node.js HTTPS server on port 443 (or HTTPS_PORT) as soon as at
 * least one certificate with a currently valid PEM exists in the database
 * (v6: selection by PEM validity, not by DB status). For each incoming TLS
 * connection an SNI callback selects the matching certificate based on the
 * server name sent by the client.
 *
 * v3.18.32: SNI multi-cert refactor — previously only the one cert with
 * `isActiveHttps=true` was loaded. Autodiscover (`autodiscover.<domain>`)
 * therefore always got the `mail.<domain>` cert → hostname mismatch →
 * certificate error. Now: ALL ACTIVE certs are loaded, one TLS context per
 * hostname (CN + all SANs + `domains[]`). SNICallback matches exact +
 * wildcard (`*.example.com`). The default cert (for unknown SNI) is the cert
 * with `isActiveHttps=true`, fallback: newest ACTIVE cert.
 *
 * Hot reload: the Redis channel "coremail:tls:reload" triggers a rebuild of
 * the SNI map. → No container restart needed when issuing / renewing.
 * 10.9: the rebuilt map and default certificate are swapped into the running
 * server (setSecureContext) — the port is never closed for a reload (before,
 * every reload closed it and listened again: new connections were refused
 * for a few milliseconds, or up to 5 s while a request was in flight).
 *
 * 10.9: PROXY protocol (v1/v2) for a reverse proxy that passes TLS through
 * (Traefik IngressRouteTCP passthrough, nginx stream, HAProxy mode tcp):
 *   HTTPS_PROXY_PROTOCOL_FROM  (empty = off)  IPs/CIDRs of those proxies.
 * Empty (default): the HTTPS server listens itself, exactly as before. Set: the
 * port is served by a plain TCP listener (createProxyProtocolFront) that
 * reads the first bytes of every connection before TLS: a TLS record goes to
 * the HTTPS server unchanged; a PROXY header from a listed peer is removed and
 * its source address becomes the TLS socket's remoteAddress — i.e. req.ip /
 * req.socket.remoteAddress for rate limits, login wait time, IP block list and
 * audit; a PROXY header from any other peer closes the connection. Parsing and
 * trust: lib/proxy-protocol.ts. Port 80 and the mail ports are not affected.
 *
 * Usage:
 *   import { startTlsProxy } from './tls-proxy.js';
 *   await startTlsProxy(app);  // after app.listen(HTTP_PORT)
 */
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { Application } from 'express';
import { createLogger, getRedisClient, stripForwardedHeaders, tlsProtocolOptions, refreshTlsPeriodically, type TlsProtocolOptions } from '@coremail/core';
import { prisma, decryptPrivateKey, selfSignedReplacement } from '@coremail/storage';
import {
  selectProxyCerts, planSni, matchSni, resolveSni, buildFullChainPem, needsHttpsReplacement, replacementProxyCert,
  type SelectedProxyCert, type SniPlan,
} from './lib/cert-lifecycle.js';
import { schedulePublicHttpsRecheck, setIntegratedServedCerts } from './lib/public-https-check.js';
import { readHttpsAutoFallbackCertId } from './lib/https-auto-fallback.js';
import { httpHardening, httpsServerOptions, hardenHttpServer, applyServerTimeouts } from './lib/http-hardening.js';
import {
  detectConnectionStart, parseProxyHeader, effectiveClientAddress, loadProxyProtocolTrust, createLogLimiter,
  PROXY_HEADER_TIMEOUT_MS, PROXY_HEADER_MAX_LENGTH, type ProxyAddress, type ProxyProtocolTrust,
} from './lib/proxy-protocol.js';

const log  = createLogger('tls-proxy');
const PORT = parseInt(process.env['HTTPS_PORT'] ?? '443', 10);
const REDIS_CHANNEL = 'coremail:tls:reload';
/** 10.9: reverse proxies allowed to send a PROXY header (HTTPS_PROXY_PROTOCOL_FROM; empty = off). */
const proxyTrust = loadProxyProtocolTrust();

let activeServer: https.Server | null = null;
/** 10.9: the TCP listener on PORT in front of activeServer (see createProxyProtocolFront). */
let activeFront: net.Server | null = null;

/** Hostname → certificate assignment (exact, wildcard, default) — lib/cert-lifecycle.ts planSni. */
let sniPlan: SniPlan = { exact: new Map(), wildcards: [], defaultId: null };
/** Certificate id → SecureContext for every certificate in the plan. */
let contextsById: Map<string, tls.SecureContext> = new Map();

// ── Public entry point ───────────────────────────────────────────────────────

/** v5.7.1: upgrade handler (JMAP over WebSocket) — set by the api-gateway. */
type UpgradeHandler = (req: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => void;
let upgradeHandler: UpgradeHandler | null = null;
export function setTlsUpgradeHandler(h: UpgradeHandler): void { upgradeHandler = h; }

export async function startTlsProxy(app: Application): Promise<void> {
  if (proxyTrust.invalid.length > 0) {
    log.error({ invalid: proxyTrust.invalid }, 'HTTPS_PROXY_PROTOCOL_FROM: invalid entries ignored (expected IP addresses or CIDRs)');
  }
  if (proxyTrust.entries.length > 0) {
    log.info({ from: proxyTrust.entries }, 'HTTPS: PROXY protocol accepted from these reverse proxies');
  }
  // 10.9: every (re)load goes through one serial runner — reloadServer starts or
  // stops the server (stopping waits up to 5 s) or swaps its certificates, so two
  // overlapping runs could fail with EADDRINUSE or leave activeServer / activeFront
  // pointing at the wrong server. One admin action may publish two reloads milliseconds
  // apart (per-protocol assignment): a burst during a run is coalesced into one
  // follow-up run. A failed reload is logged; the next request still runs.
  // A failed initial load rejects (server.ts logs "TLS proxy startup failed")
  // after the Redis subscription is in place, so a later reload can recover.
  await startSerialReloads(
    () => reloadServer(app),
    (err) => log.error({ err }, 'TLS reload failed'),
    (reload) => {
      // Redis subscription for hot reload (own connection, no subscriber conflict)
      const sub = getRedisClient().duplicate();
      void sub.subscribe(REDIS_CHANNEL);
      sub.on('message', (_channel, _msg) => {
        log.info('TLS hot-reload triggered via Redis');
        // 10.8.2: certificates changed — check the public endpoint again shortly after
        void reload().then(() => schedulePublicHttpsRecheck());
      });
      // 10.9.6: catch up on a certificate change whose reload message was missed (Redis down, reconnect)
      refreshTlsPeriodically(sub, () => void reload());
    },
  );
}

/**
 * Runs the initial load through a serial runner (createSerialRunner), then
 * calls `subscribe` with the runner's request function for later reloads.
 * The initial load's failure is not passed to `onReloadError`: once
 * `subscribe` has run, the returned promise rejects with it (the caller
 * reports the startup failure). Failures of later reloads go to
 * `onReloadError` only. A throwing `subscribe` rejects as well.
 */
export async function startSerialReloads(
  load: () => Promise<void>,
  onReloadError: (err: unknown) => void,
  subscribe: (reload: () => Promise<void>) => void,
): Promise<void> {
  let initial = true;
  let initialFailure: { err: unknown } | null = null;
  const reloads = createSerialRunner(load, (err) => {
    if (initial) initialFailure = { err };
    else onReloadError(err);
  });
  // Nothing else can request a run before subscribe(): the initial drain is this one run.
  await reloads.request();
  initial = false;
  subscribe(() => reloads.request());
  const failed = initialFailure as { err: unknown } | null;
  if (failed) throw failed.err;
}

/** Runs requests strictly one after another (see createSerialRunner). */
export interface SerialRunner {
  /**
   * Starts a run when none is running; otherwise marks one follow-up run.
   * Resolves once a run that started after this request has finished
   * (never rejects — errors go to onError).
   */
  request(): Promise<void>;
}

/**
 * Serializes `fn`: never two runs at once. Requests while a run is in progress
 * set a pending flag; when the run finishes (success or failure) exactly one
 * more run follows if the flag was set, however many requests arrived. A run
 * that throws or rejects is passed to `onError` and does not stop the queue.
 */
export function createSerialRunner(fn: () => Promise<void>, onError: (err: unknown) => void): SerialRunner {
  // `busy` (not the promise) marks a run in progress: a run that completes
  // synchronously (fn throws before its first await) clears it before
  // request() has stored the promise.
  let busy = false;
  let pending = false;
  let current: Promise<void> = Promise.resolve();

  async function drain(): Promise<void> {
    try {
      do {
        pending = false;
        try {
          await fn();
        } catch (err) {
          try { onError(err); } catch { /* a failing error handler must not break the queue */ }
        }
      } while (pending);
    } finally {
      busy = false;
    }
  }

  return {
    request(): Promise<void> {
      if (busy) {
        pending = true;
        return current;
      }
      busy = true;
      current = drain();
      return current;
    },
  };
}

// ── Cert loading & SNI map construction ──────────────────────────────────────

type LoadedCert = SelectedProxyCert;

/**
 * Loads every certificate whose PEM is currently valid (notBefore <= now <=
 * notAfter), independent of its DB status — an EXPIRING, RENEWING or ERROR
 * (failed renewal) cert with a still-valid PEM keeps serving HTTPS.
 * Ordered by priority (switched on for HTTPS, trusted, CA-issued, newest) — the
 * first cert wins per hostname (see selectProxyCerts / planSni in lib/cert-lifecycle.ts).
 */
async function loadCerts(): Promise<{ certs: LoadedCert[]; unreadableKeys: number }> {
  const rows = await prisma.certificate.findMany({
    where: { certPem: { not: null }, keyPem: { not: null } },
    select: {
      id: true, name: true, certPem: true, keyPem: true, chainPem: true,
      domains: true, isActiveHttps: true, createdAt: true, acmeStaging: true, type: true, sniDisabled: true,
    },
    orderBy: { createdAt: 'desc' },
  });
  const plain = rows.map(withPlainKey);
  return { certs: selectProxyCerts(plain), unreadableKeys: plain.filter((r) => r.keyPem === null).length };
}

/**
 * keyPem is stored encrypted (private-key-crypto in @coremail/storage). A key that
 * cannot be decrypted (key material lost) removes only that certificate from the
 * SNI map; the error names the certificate, never the key. When none is left,
 * reloadServer() serves the self-signed replacement so 443 keeps TLS.
 */
function withPlainKey<T extends { id: string; name: string; keyPem: string | null }>(row: T): T {
  if (!row.keyPem) return row;
  try {
    return { ...row, keyPem: decryptPrivateKey(row.keyPem) };
  } catch (err) {
    log.error({ certId: row.id, name: row.name, error: err instanceof Error ? err.message : String(err) },
      `Private key of certificate "${row.name}" is unreadable — certificate not served on HTTPS; re-issue or upload the certificate`);
    return { ...row, keyPem: null };
  }
}

/** The self-signed replacement as the only proxy certificate (null when it cannot be created). */
async function replacementCerts(): Promise<LoadedCert[]> {
  try {
    const cert = replacementProxyCert(await selfSignedReplacement());
    if (cert) log.warn({ certName: cert.name }, 'HTTPS: no readable certificate left — serving the self-signed replacement certificate');
    return cert ? [cert] : [];
  } catch (err) {
    log.error({ err }, 'HTTPS: self-signed replacement certificate could not be created');
    return [];
  }
}

/**
 * BCP → Dienste → HTTPS: "Zusätzlich veraltete TLS-Versionen 1.0/1.1 zulassen (optional)"
 * (ServerSettings.httpsAllowLegacyTls). Read on every reload; an unreadable
 * setting keeps the secure default (TLS 1.2+).
 */
async function loadHttpsLegacyTls(): Promise<boolean> {
  try {
    const s = await prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: { httpsAllowLegacyTls: true } });
    return s?.httpsAllowLegacyTls === true;
  } catch (err) {
    log.error({ err }, 'HTTPS legacy-TLS setting not readable — TLS 1.2+ only');
    return false;
  }
}

/**
 * 10.9: the marker httpsAutoFallbackCertId (lib/https-auto-fallback.ts). Read on
 * every reload — every HTTPS move publishes one. Unreadable → null: the
 * redirect follows isActiveHttps alone (as before 10.9).
 */
async function loadHttpsAutoFallbackCertId(): Promise<string | null> {
  try {
    return await readHttpsAutoFallbackCertId();
  } catch (err) {
    log.error({ err }, 'HTTPS auto-fallback marker not readable — HTTP → HTTPS redirect follows isActiveHttps');
    return null;
  }
}

/** A built SNI map — applied with commitSniMaps (the running server reads it per handshake). */
interface SniMaps { usable: LoadedCert[]; plan: SniPlan; contexts: Map<string, tls.SecureContext> }

/** The TLS policy is applied to every SNI context and to the server itself. */
function buildSniMaps(certs: LoadedCert[], policy: TlsProtocolOptions): SniMaps {
  const contexts = new Map<string, tls.SecureContext>();
  const usable: LoadedCert[] = [];
  for (const cert of certs) {
    try {
      // Leaf + intermediates in `cert` (9.2.x: the chain used to go to `ca`,
      // which is the trust store, not the chain sent to clients).
      contexts.set(cert.id, tls.createSecureContext({
        cert: buildFullChainPem(cert.certPem, cert.chainPem),
        key:  cert.keyPem,
        ...policy,
      }));
      usable.push(cert);
    } catch (err) {
      log.error({ err, certId: cert.id, name: cert.name },
        'Failed to create SecureContext for cert — skipping');
    }
  }

  // Hostnames: CN + SANs from the PEM + the DB `domains[]` field; the first cert
  // in priority order claiming a hostname wins. Default: isActiveHttps, else the first.
  return { usable, plan: planSni(usable), contexts };
}

/** Makes `maps` the one sniCallback (and the redirect's coversHost) uses — from the next handshake on. */
function commitSniMaps(maps: SniMaps): void {
  sniPlan = maps.plan;
  contextsById = maps.contexts;
}

/**
 * SNI callback: selects the TLS context of the certificate the plan names for
 * the server name sent by the client — exact → wildcard (one sub-label level)
 * → default (resolveSni); without one the connection is dropped.
 */
function sniCallback(
  servername: string,
  cb: (err: Error | null, ctx?: tls.SecureContext) => void,
): void {
  const certId = resolveSni(sniPlan, servername);
  const ctx = certId ? contextsById.get(certId) : undefined;
  if (ctx) cb(null, ctx);
  else cb(new Error('No matching certificate'));
}

/** true while the HTTPS server listens with a certificate the admin chose for HTTPS (redirect only; see httpsServerState / redirectsToHttps). */
let httpsActive = false;

/** The fields of a certificate row the redirect decision reads. */
export interface RedirectCandidate {
  id: string;
  isActiveHttps: boolean;
}

/**
 * Pure: HTTP → HTTPS redirect on? Only when a served certificate is marked for
 * HTTPS (opt-in, as before 10.9) and it is not the certificate named by the
 * marker httpsAutoFallbackCertId (`autoFallbackCertId`, lib/https-auto-fallback.ts):
 * the self-signed default an automatic path gave HTTPS to (HTTPS switched off,
 * its certificate deleted). Any certificate an admin assigned — the same
 * self-signed one included, which clears the marker — keeps the redirect, and
 * so does every install without a marker (before 10.9).
 */
export function redirectsToHttps(certs: readonly RedirectCandidate[], autoFallbackCertId: string | null): boolean {
  return certs.some((c) => c.isActiveHttps && c.id !== autoFallbackCertId);
}

/** Does one of the loaded certificates cover `host` (exact or one-level wildcard)? */
function coversHost(host: string): boolean {
  return matchSni(sniPlan, host) !== null;
}

/**
 * State for the HTTP → HTTPS redirect (lib/https-redirect.ts): `active` only
 * while a certificate is explicitly marked isActiveHttps — the redirect stays
 * opt-in, a listening server alone does not start redirecting.
 */
export function httpsRedirectState(): { active: boolean; port: number; covers: (host: string) => boolean } {
  return { active: httpsActive && activeServer !== null, port: PORT, covers: coversHost };
}

/** Whether the integrated HTTPS server listens, and on which port. */
export interface HttpsServerState { listening: boolean; port: number }

/**
 * Whether the integrated HTTPS server actually listens (any loaded certificate,
 * with or without isActiveHttps — the proxy then serves by SNI / newest ACTIVE).
 * Used for the BCP state (protocol overview, served-certificate probe), not for
 * the redirect. Test seam: globalThis.__httpsServerState.
 */
export function httpsServerState(): HttpsServerState {
  const seam = (globalThis as { __httpsServerState?: HttpsServerState }).__httpsServerState;
  if (seam) return seam;
  return { listening: activeServer !== null, port: PORT };
}

// ── Server lifecycle ──────────────────────────────────────────────────────────

/**
 * (Re)loads the HTTPS server from the certificates in the database (one run at
 * a time — startSerialReloads):
 *   - no server yet and a usable certificate → create it and listen;
 *   - server running and a usable certificate → swap the SNI map and the
 *     default certificate (setSecureContext, incl. the legacy-TLS policy) into
 *     the RUNNING server: new handshakes use them at once, open connections keep
 *     their session, the port is never closed (10.9 release fix — before, every
 *     reload closed it and listened again, refusing new connections for a few
 *     milliseconds, or up to 5 s while a request was in flight);
 *   - no usable certificate left → stop the server.
 * Exported for tests.
 */
export async function reloadServer(app: Application): Promise<void> {
  const loaded = await loadCerts();
  const autoFallbackCertId = await loadHttpsAutoFallbackCertId();
  const legacyTls = await loadHttpsLegacyTls();
  const policy = tlsProtocolOptions(legacyTls);
  let maps = buildSniMaps(loaded.certs, policy);
  if (needsHttpsReplacement(maps.usable.length, loaded.unreadableKeys)) {
    maps = buildSniMaps(await replacementCerts(), policy);
  }
  const certs = maps.usable;
  // From here to the listener decision nothing is awaited: the SNI map, the
  // default certificate and the redirect state change together.
  commitSniMaps(maps);
  setIntegratedServedCerts(certs); // 10.8.2: public HTTPS check — "served by CoreMail"
  if (certs.length === 0) {
    httpsActive = false;
    if (activeServer) {
      const server = activeServer;
      const front = activeFront;
      activeServer = null;
      activeFront = null;
      await stopHttpsServer(server, front); // graceful — max 5 s
    }
    log.info('No certificate with a currently valid PEM — HTTPS server not started');
    return;
  }

  log.info(
    {
      certs: certs.length,
      hostnames: maps.plan.exact.size + maps.plan.wildcards.length,
      names: Array.from(maps.plan.exact.keys()),
      wildcards: maps.plan.wildcards.map((w) => `*${w.suffix}`),
    },
    'TLS SNI map built',
  );

  // HTTPS server: no primary cert/key, SNICallback instead. We still set a
  // cert/key pair as fallback (Node requires it in the TLS server in some
  // versions) — also the certificate for clients without SNI.
  const fallbackCert = certs.find((c) => c.isActiveHttps) ?? certs[0]!;
  const defaultContext = { cert: buildFullChainPem(fallbackCert.certPem, fallbackCert.chainPem), key: fallbackCert.keyPem, ...policy };
  // 10.9: HTTPS switched off goes to the automatic self-signed default — no
  // redirect to it (marker httpsAutoFallbackCertId); a certificate the admin
  // chose (self-signed too) keeps it.
  const redirect = redirectsToHttps(certs, autoFallbackCertId);

  if (activeServer) {
    activeServer.setSecureContext(defaultContext);
    httpsActive = redirect;
    log.info(
      { port: PORT, defaultCert: fallbackCert.name, defaultId: fallbackCert.id, allowLegacyTls: legacyTls, proxyProtocol: activeFront !== null },
      'HTTPS certificates reloaded on the running server',
    );
    return;
  }

  // 10.5: TLS handshake + header/request/keep-alive timeouts, and the per-IP /
  // global connection cap shared with port 3000 (counted on the raw TCP socket,
  // before the handshake; TRUST_PROXY never applies here) — lib/http-hardening.ts.
  // 10.9: with HTTPS_PROXY_PROTOCOL_FROM set, the PROXY protocol front applies
  // the cap instead (attachHttpsListener).
  const hardening = httpHardening();
  const server = https.createServer(
    {
      ...httpsServerOptions(hardening.config),
      ...defaultContext,
      SNICallback: sniCallback,
    },
    // v6: TLS clients connect directly — any X-Forwarded-*/Forwarded header
    // is client-forged here, whatever TRUST_PROXY says for port 3000.
    (req, res) => {
      stripForwardedHeaders(req);
      app(req, res);
    },
  );
  // null = standalone (no PROXY protocol): the HTTPS server listens itself, as before 10.9.
  const front = attachHttpsListener(server, proxyTrust, hardening);
  const listener: net.Server = front ?? server;

  // v5.7.1: forward WebSocket upgrades (JMAP /jmap/ws) to the gateway handler
  server.on('upgrade', (req, socket, head) => {
    stripForwardedHeaders(req);
    if (upgradeHandler) upgradeHandler(req, socket, head);
    else socket.destroy();
  });

  const onListenError = (err: NodeJS.ErrnoException) => {
    if (err.code === 'EACCES') {
      log.error(
        { port: PORT },
        'HTTPS: Port 443 requires root or CAP_NET_BIND_SERVICE. ' +
        'Check docker-compose "cap_add: [NET_BIND_SERVICE]" or use HTTPS_PORT=8443.',
      );
    } else if (err.code === 'EADDRINUSE') {
      log.error({ port: PORT }, 'HTTPS: Port already in use');
    } else {
      log.error({ err }, 'HTTPS server error');
    }
  };
  server.on('error', onListenError);
  front?.on('error', onListenError);

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    listener.once('error', onError);
    listener.listen(PORT, () => {
      listener.off('error', onError);
      log.info(
        { port: PORT, defaultCert: fallbackCert.name, defaultId: fallbackCert.id, allowLegacyTls: legacyTls, proxyProtocol: front !== null },
        'HTTPS server started with SNI',
      );
      resolve();
    });
  });

  activeServer = server;
  activeFront = front;
  httpsActive = redirect;
}

// ── Graceful Shutdown ─────────────────────────────────────────────────────────

/**
 * Stops accepting and waits (max `timeoutMs`) until the busy connections are
 * done; idle keep-alive connections are closed by server.close().
 * 10.9 front mode: the TCP connections belong to the front (the HTTPS server
 * never listened — its close() returns at once), so the front's close() is
 * what waits for them; server.close() still closes the idle ones.
 */
export function stopHttpsServer(server: https.Server, front: net.Server | null, timeoutMs = 5_000): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      log.warn(`HTTPS server did not close in ${Math.round(timeoutMs / 1000)} s — forcing shutdown`);
      resolve();
    }, timeoutMs);
    const stopped = (): void => {
      clearTimeout(timer);
      log.info('HTTPS server stopped');
      resolve();
    };

    if (!front) {
      server.close(stopped);
      return;
    }
    front.close(stopped);
    server.close();
  });
}

// ── PROXY protocol front (10.9) ───────────────────────────────────────────────

/**
 * Connection hardening of the HTTPS server, and the PROXY protocol front when
 * `trust` lists at least one proxy.
 *   - No entry (HTTPS_PROXY_PROTOCOL_FROM empty or only invalid): exactly the
 *     pre-10.9 path — hardenHttpServer() admits on 'connection', the HTTPS
 *     server listens itself (a PROXY header simply fails the TLS handshake).
 *     Returns null.
 *   - Otherwise: timeouts + write-stall watcher as hardenHttpServer() sets them,
 *     the admission moves to the front (before any byte is read; a listed proxy
 *     is, like a TRUST_PROXY peer on port 3000, exempt from the per-IP / prefix
 *     caps only — the global cap applies). Once its PROXY header names a client,
 *     the connection is counted for that client instead (guard.readmit): the
 *     per-IP / prefix caps and the reserve apply per client again, the global
 *     count stays one per connection. Returns the front, which must listen.
 */
export function attachHttpsListener(
  server: https.Server,
  trust: Pick<ProxyProtocolTrust, 'isTrusted' | 'entries'>,
  hardening: ReturnType<typeof httpHardening>,
  headerTimeoutMs?: number,
): net.Server | null {
  if (trust.entries.length === 0) {
    hardenHttpServer(server, { kind: 'https', guard: hardening.guard, config: hardening.config, stallWatcher: hardening.stallWatcher });
    return null;
  }
  applyServerTimeouts(server, hardening.config);
  const stallWatcher = hardening.stallWatcher;
  if (stallWatcher) server.on('secureConnection', (socket: net.Socket) => stallWatcher.watch(socket));
  return createProxyProtocolFront(server, {
    isTrusted: trust.isTrusted,
    enabled: true,
    admit: (socket, trustedPeer) => hardening.guard.admit(socket, 'https', !trustedPeer),
    admitClient: (socket, client) => hardening.guard.readmit(socket, client.address, 'https'),
    ...(headerTimeoutMs !== undefined ? { headerTimeoutMs } : {}),
  });
}

export interface ProxyProtocolFrontOptions {
  /** Socket peers that may send a PROXY header (HTTPS_PROXY_PROTOCOL_FROM). */
  isTrusted: (socketAddress: string) => boolean;
  /** true when at least one proxy is configured. */
  enabled: boolean;
  /**
   * Connection admission on the raw socket before anything is read (the
   * http-hardening guard). Returns false after it has closed the socket.
   */
  admit?: (socket: net.Socket, trustedPeer: boolean) => boolean;
  /**
   * Admission of the client address a trusted peer's PROXY header names, before
   * the connection is handed to TLS (the http-hardening guard's readmit: per-IP /
   * prefix caps for that client). Returns false after it has closed the socket.
   */
  admitClient?: (socket: net.Socket, client: ProxyAddress) => boolean;
  /** Time for the first bytes / the complete header (default PROXY_HEADER_TIMEOUT_MS; tests). */
  headerTimeoutMs?: number;
}

/** One warning per reason and peer per minute (port scanners, misconfigured proxies). */
const warnLimiter = createLogLimiter();

/**
 * The TCP listener in front of the HTTPS server. For each connection it reads
 * the first bytes (within headerTimeoutMs; never more than one socket read
 * beyond the header size limits) and then:
 *   - TLS record (0x16) or anything that is not a PROXY signature → hands the
 *     untouched bytes to the HTTPS server (as before: anything else fails in TLS);
 *   - PROXY v1/v2 header from a trusted peer → admits its client address
 *     (admitClient; over a per-IP / prefix cap → closed), removes the header and
 *     hands the rest to the HTTPS server; the header source becomes the TLS
 *     socket's remote address;
 *   - PROXY header from any other peer, malformed or oversized header, timeout
 *     → closes the connection.
 * The returned server must be listened on; `server` itself is not.
 */
export function createProxyProtocolFront(server: tls.Server, opts: ProxyProtocolFrontOptions): net.Server {
  const timeoutMs = opts.headerTimeoutMs ?? PROXY_HEADER_TIMEOUT_MS;
  /** Raw socket → client address from its PROXY header (until the TLS socket exists). */
  const clientOf = new WeakMap<net.Socket, ProxyAddress>();

  // Before Node's HTTP connection listener (prepend): the TLS socket reports the
  // header's client address — req.socket.remoteAddress and req.ip (X-Forwarded-*
  // are stripped on this server) for every middleware, rate limit and audit entry.
  server.prependListener('secureConnection', (tlsSocket: tls.TLSSocket) => {
    // Node keeps the wrapped raw socket in `_parent` (no public accessor). Without
    // it the client address could silently fall back to the proxy's — fail closed.
    const parent = (tlsSocket as unknown as { _parent?: unknown })._parent;
    if (!(parent instanceof net.Socket)) {
      if (opts.enabled) {
        log.error('HTTPS: TLS socket without its TCP socket — connection closed (PROXY protocol client address unknown)');
        tlsSocket.destroy();
      }
      return;
    }
    const client = clientOf.get(parent);
    if (!client) return;
    clientOf.delete(parent);
    Object.defineProperty(tlsSocket, 'remoteAddress', { value: client.address, configurable: true });
    Object.defineProperty(tlsSocket, 'remoteFamily', { value: client.family === 6 ? 'IPv6' : 'IPv4', configurable: true });
    Object.defineProperty(tlsSocket, 'remotePort', { value: client.port, configurable: true });
  });

  const front = net.createServer((raw) => {
    const peer = raw.remoteAddress ?? '';
    const trustedPeer = peer !== '' && opts.isTrusted(peer);
    if (opts.admit && !opts.admit(raw, trustedPeer)) return;

    let buf: Buffer = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => {
      cleanup();
      log.debug({ ip: peer, received: buf.length }, 'HTTPS: no TLS handshake / PROXY header in time — connection closed');
      raw.destroy();
    }, timeoutMs);
    function cleanup(): void {
      done = true;
      clearTimeout(timer);
      raw.off('readable', onReadable);
      raw.off('error', onError);
      raw.off('close', cleanup);
    }
    function onError(): void { cleanup(); raw.destroy(); }
    function refuse(reason: string): void {
      cleanup();
      const suppressed = warnLimiter(`${reason}|${peer}`);
      if (suppressed !== null) {
        log.warn({ ip: peer, reason, suppressed }, 'HTTPS: PROXY protocol header refused — connection closed');
      }
      raw.destroy();
    }
    function handOff(rest: Buffer, client: ProxyAddress | null): void {
      cleanup();
      if (raw.destroyed) return;
      if (client && opts.admitClient && !opts.admitClient(raw, client)) return;
      if (client) clientOf.set(raw, client);
      if (rest.length > 0) raw.unshift(rest);
      server.emit('connection', raw);
    }
    /** true when the connection was decided (handed off or closed). */
    function decide(): boolean {
      const start = detectConnectionStart(buf);
      if (start === 'partial') return false;
      if (start === 'tls' || start === 'other') { handOff(buf, null); return true; }
      if (!trustedPeer) {
        refuse(opts.enabled ? 'PROXY header from a peer not in HTTPS_PROXY_PROTOCOL_FROM' : 'PROXY header while HTTPS_PROXY_PROTOCOL_FROM is empty');
        return true;
      }
      const parsed = parseProxyHeader(buf);
      if ('needMore' in parsed) return false;
      if ('error' in parsed) { refuse(parsed.error); return true; }
      handOff(buf.subarray(parsed.consumed), effectiveClientAddress(parsed.header));
      return true;
    }
    function onReadable(): void {
      if (done) return;
      let chunk: Buffer | null;
      while ((chunk = raw.read() as Buffer | null) !== null) {
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
        if (decide()) return;
        // Unreachable while the parser bounds the header (it decides at the latest
        // once PROXY_HEADER_MAX_LENGTH bytes are in) — kept as a hard memory bound.
        if (buf.length > PROXY_HEADER_MAX_LENGTH) { refuse('PROXY header too large'); return; }
      }
    }
    raw.on('error', onError);
    raw.on('close', cleanup);
    raw.on('readable', onReadable);
  });
  // The HTTPS server never listens itself, but Node starts its connection
  // tracking on 'listening': the headersTimeout / requestTimeout checks
  // (slowloris, slow POST) and closeIdleConnections() in server.close() depend
  // on it — so the front's 'listening' is passed on.
  front.on('listening', () => { server.emit('listening'); });
  return front;
}
