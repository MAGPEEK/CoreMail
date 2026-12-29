import nodemailer from 'nodemailer';
import { promises as dns } from 'dns';
import { isIP } from 'net';
import tls from 'node:tls';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createLogger, isBlockedAddress, normalizeIp } from '@coremail/core';
import { prisma } from '@coremail/storage/prisma';
import { hasDsnRequest, rcptDsn, type EnvelopeDsn } from '../core/dsn-params.js';
import { signProtectedMail } from './dkim-sign.js';
import { envelopeNeedsSmtputf8, toAsciiDomainAddress } from '../core/idn.js';

const log = createLogger('smtp:relay');

// ── Google RFC 5322 compliance ────────────────────────────────────────────────
//
// For Gmail delivery, outgoing messages must meet the following
// requirements (https://support.google.com/a/answer/81126):
//
//  ✓  From:        exactly one RFC 5322-compliant address
//  ✓  Message-ID:  <uuid@domain> — unique per message
//  ✓  Date:        RFC 5322-compliant date
//  ✓  MIME-Version: 1.0
//  ✓  SPF:         the server IP must be in the SPF record
//  ✓  DKIM:        at least a 1024-bit key (2048 recommended)
//  ✓  DMARC:       p=quarantine or p=reject recommended
//
// DKIM signing is done via nodemailer's built-in mechanism in the transport
// (option `dkim` in createTransport); signed and encrypted mail is signed in dkim-sign.ts.

// ── Timeouts (ms) ─────────────────────────────────────────────────────────────
const CONNECTION_TIMEOUT_MS = 30_000;
const GREETING_TIMEOUT_MS   = 15_000;
const SOCKET_TIMEOUT_MS     = 60_000;
const CONFIG_CACHE_MS       = 60_000;

/** MX hosts tried per domain and attempt, in order of preference. */
const MAX_MX_HOSTS = 5;

// ── DKIM configuration ────────────────────────────────────────────────────────

export interface DkimOptions {
  dkimDomain?:      string;
  dkimSelector?:    string;
  dkimPrivateKey?:  string;
}

type NmDkim = {
  domainName:  string;
  keySelector: string;
  privateKey:  string;
};

function buildDkim(opts: DkimOptions): NmDkim | undefined {
  if (opts.dkimDomain && opts.dkimSelector && opts.dkimPrivateKey) {
    return {
      domainName:  opts.dkimDomain,
      keySelector: opts.dkimSelector,
      privateKey:  opts.dkimPrivateKey,
    };
  }
  return undefined;
}

// ── Per-recipient result ──────────────────────────────────────────────────────

/** One recipient the remote side (or DNS) did not accept. */
export interface RecipientFailure {
  rcpt:       string;
  /** Basic reply code of the remote server, null for network/DNS errors. */
  code:       number | null;
  /** Enhanced status code (RFC 3463) — from the reply, else derived. */
  status:     string;
  /** Diagnostic text (remote reply or local reason, one line). */
  message:    string;
  /** 5yz / permanent DNS condition → bounce now; otherwise retry. */
  permanent:  boolean;
}

export interface RelayResult {
  delivered: string[];
  failures:  RecipientFailure[];
  /**
   * Delivered recipients whose next hop advertised DSN and received the
   * NOTIFY/ORCPT/RET/ENVID parameters — it now owns their notifications
   * (RFC 3461 §5.2). Delivered recipients not listed here were "relayed".
   */
  dsnPassedOn?: string[];
  /**
   * 10.2 message trace: the route of this relay call — per recipient domain the
   * MX records as resolved, then one entry per SMTP connection (host, address,
   * TLS, remote reply). Facts of the lookups and sends that ran anyway.
   */
  hops?: RelayHop[];
}

/** One step of an outbound route (10.2 message trace). */
export interface RelayHop {
  mode: 'mx' | 'smarthost';
  /** Recipient domain (MX mode). */
  domain?: string;
  /** MX records as resolved (empty = implicit MX: the domain itself). */
  mx?: Array<{ exchange: string; priority: number }>;
  /** MX lookup failure (NXDOMAIN, null MX, DNS error) — no connection follows. */
  mxError?: string;
  /** Host connected to (MX host or smarthost); absent for a lookup-only entry. */
  host?: string;
  /** IP address actually connected to (checked address or the socket's peer). */
  address?: string;
  port?: number;
  /** Transport security of the connection, when known. */
  tls?: 'starttls' | 'implicit' | 'none';
  /** 10.13: negotiated TLS protocol and cipher, when TLS was used. */
  tlsVersion?: string;
  tlsCipher?: string;
  /** Remote reply code (null = network/DNS error). */
  code?: number | null;
  /** Remote reply text (one line, capped). */
  response?: string;
  delivered: number;
  failed: number;
  permanent?: boolean;
  /** ISO start time and duration. */
  at: string;
  ms?: number;
}

/** What a send observed about its connection (peer address, TLS) — see nodemailerConnectionLogger. */
export interface SendConnection {
  address?: string;
  port?: number;
  tls?: 'starttls' | 'implicit' | 'none';
  /** 10.13: negotiated TLS protocol / cipher (observeTlsSockets). */
  tlsVersion?: string;
  tlsCipher?: string;
}

const tlsObserver = new AsyncLocalStorage<SendConnection>();
let tlsHooked = false;

/**
 * 10.13: records protocol and cipher of the TLS socket a send opens.
 * shortcut: nodemailer exposes neither the socket nor the cipher, so
 * tls.connect is wrapped once; the wrapper only listens (same socket, same
 * arguments) and only inside the async context of a send. Upgrade when
 * nodemailer reports the negotiated TLS parameters itself.
 */
export function observeTlsSockets(): void {
  if (tlsHooked) return;
  tlsHooked = true;
  const original = tls.connect;
  const wrapped = function (this: unknown, ...args: unknown[]): tls.TLSSocket {
    const socket = (original as (...a: unknown[]) => tls.TLSSocket).apply(this, args);
    const conn = tlsObserver.getStore();
    if (conn) {
      socket.once('secureConnect', () => {
        const version = socket.getProtocol();
        const cipher = socket.getCipher()?.name;
        if (version) conn.tlsVersion = version;
        if (cipher) conn.tlsCipher = cipher;
      });
    }
    return socket;
  };
  (tls as { connect: unknown }).connect = wrapped;
}

/** Runs `fn` with TLS observation into `conn` (see observeTlsSockets). */
export function withTlsObserver<T>(conn: SendConnection, fn: () => Promise<T>): Promise<T> {
  observeTlsSockets();
  return tlsObserver.run(conn, fn);
}

/**
 * nodemailer `logger` that only records the connection facts nodemailer
 * reports (peer address on connect, a STARTTLS upgrade) — nothing is logged.
 * The transcript (debug) is never enabled.
 */
export function nodemailerConnectionLogger(conn: SendConnection): Record<'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal', (...args: unknown[]) => void> {
  const noop = (): void => undefined;
  return {
    trace: noop, debug: noop, warn: noop, error: noop, fatal: noop,
    info: (entry: unknown, message: unknown) => {
      const e = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
      if (e['tnx'] === 'network' && typeof e['remoteAddress'] === 'string') {
        conn.address = e['remoteAddress'];
        if (typeof e['remotePort'] === 'number') conn.port = e['remotePort'];
      }
      if (typeof message === 'string' && message.startsWith('Connection upgraded with STARTTLS')) conn.tls = 'starttls';
    },
  };
}

/** Per-message envelope extras for one relay call. */
export interface RelayOptions {
  /** RFC 3461 DSN request of the transaction (passed on when the next hop supports DSN). */
  dsn?: EnvelopeDsn;
}

/** nodemailer `dsn` message option (applies to MAIL FROM and every RCPT TO of the transaction). */
export interface NmDsn { ret?: string; envid?: string; notify?: string; orcpt?: string }

/** RFC 6531 §3.2: the next hop must support SMTPUTF8 for a UTF-8 envelope. */
export const SMTPUTF8_UNSUPPORTED: Omit<RecipientFailure, 'rcpt'> = {
  code: null,
  status: '5.6.7',
  message: 'Next-hop server does not support SMTPUTF8; the address requires it (RFC 6531)',
  permanent: true,
};

/**
 * Pure: splits recipients into SMTP transactions with one NOTIFY/ORCPT each —
 * nodemailer applies its `dsn` option to every RCPT of a transaction, so
 * recipients with different requests (or an ORCPT of their own) need their
 * own transaction. Without a DSN request: one group, no `dsn`.
 */
export function dsnGroups(rcpts: string[], dsn?: EnvelopeDsn): Array<{ rcpts: string[]; dsn?: NmDsn }> {
  if (!hasDsnRequest(dsn)) return [{ rcpts }];
  const groups = new Map<string, { rcpts: string[]; dsn: NmDsn }>();
  for (const rcpt of rcpts) {
    const r = rcptDsn(dsn, rcpt);
    const notify = r?.notify ? (r.notify.length > 0 ? r.notify.join(',') : 'NEVER') : undefined;
    const orcpt = r?.orcpt ? `${r.orcpt.type};${r.orcpt.address}` : undefined;
    const key = `${notify ?? ''}\0${orcpt ?? ''}`;
    const group = groups.get(key) ?? {
      rcpts: [],
      dsn: {
        ...(dsn?.ret ? { ret: dsn.ret } : {}),
        ...(dsn?.envid !== undefined ? { envid: dsn.envid } : {}),
        ...(notify ? { notify } : {}),
        ...(orcpt ? { orcpt } : {}),
      },
    };
    group.rcpts.push(rcpt);
    groups.set(key, group);
  }
  return [...groups.values()].map((g) => (Object.keys(g.dsn).length > 0 ? g : { rcpts: g.rcpts }));
}

/** True when an EHLO keyword list advertises `keyword`. */
export function ehloHas(lines: string[] | undefined, keyword: string): boolean {
  return !!lines?.some((l) => l.trim().split(/\s+/)[0]?.toUpperCase() === keyword);
}

/** Error properties nodemailer sets on SMTP failures. */
interface SmtpError extends Error {
  code?:         string;
  responseCode?: number;
  response?:     string;
  recipient?:    string;
  rejectedErrors?: SmtpError[];
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Classifies an SMTP/network error. Only a real reply code counts — a number in
 * a network error ("connect ETIMEDOUT 10.0.0.5:587") never makes a failure
 * permanent; errors without a reply code are transient.
 */
export function classifySmtpError(err: unknown): Omit<RecipientFailure, 'rcpt'> {
  const e = (err ?? {}) as SmtpError;
  const response = typeof e.response === 'string' ? e.response : '';
  const code = typeof e.responseCode === 'number' && e.responseCode >= 200 && e.responseCode < 600 ? e.responseCode : null;
  const message = oneLine(response || (err instanceof Error ? err.message : String(err)));
  if (code === null) {
    return { code: null, status: '4.4.1', message, permanent: false };
  }
  const enhanced = /^\d{3}[ -]([245]\.\d{1,3}\.\d{1,3})\b/.exec(response)?.[1];
  const klass = Math.floor(code / 100);
  const status = enhanced && enhanced.startsWith(`${klass}.`) ? enhanced : `${klass}.0.0`;
  return { code, status, message, permanent: klass === 5 };
}

function failuresFor(rcpts: string[], err: unknown): RecipientFailure[] {
  const e = err as SmtpError;
  // "all recipients were rejected": every recipient has its own reply.
  if (Array.isArray(e?.rejectedErrors) && e.rejectedErrors.length > 0) {
    const byRcpt = new Map(e.rejectedErrors.map((r) => [r.recipient ?? '', r] as const));
    return rcpts.map((rcpt) => ({ rcpt, ...classifySmtpError(byRcpt.get(rcpt) ?? err) }));
  }
  const c = classifySmtpError(err);
  return rcpts.map((rcpt) => ({ rcpt, ...c }));
}

// ── Cached outbound settings ─────────────────────────────────────────────────
// Loaded from DB on first call, cached for 60 seconds — no DB lookup per mail.

interface OutboundConfig {
  mode:                 'mx' | 'smarthost';
  smarthostHost:        string;
  smarthostPort:        number;
  smarthostTls:         boolean;     // STARTTLS
  smarthostImplicitTls: boolean;     // implicit TLS (port 465)
  smarthostUsername:    string;
  smarthostPassword:    string;
  /** FQDN for EHLO (RFC 5321 §4.1.1.1) — ServerSettings.publicHostname. */
  heloName:             string;
}

let _cachedConfig: OutboundConfig | null = null;
let _cacheExpiresAt = 0;

function fallbackHeloName(): string {
  return process.env['SMTP_HOSTNAME']?.trim() || process.env['MAIL_HOSTNAME']?.trim() || 'mail.localhost';
}

async function getOutboundConfig(): Promise<OutboundConfig> {
  const now = Date.now();
  if (_cachedConfig && now < _cacheExpiresAt) return _cachedConfig;

  try {
    const [s, server] = await Promise.all([
      prisma.smtpSettings.findUnique({ where: { id: 'singleton' } }),
      prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: { publicHostname: true } }),
    ]);
    _cachedConfig = {
      mode:                  (s?.outboundMode ?? 'mx') as 'mx' | 'smarthost',
      smarthostHost:         s?.smarthostHost         ?? '',
      smarthostPort:         s?.smarthostPort         ?? 587,
      smarthostTls:          s?.smarthostTls          ?? true,
      smarthostImplicitTls:  s?.smarthostImplicitTls  ?? false,
      smarthostUsername:     s?.smarthostUsername     ?? '',
      smarthostPassword:     s?.smarthostPassword     ?? '',
      heloName:              server?.publicHostname || fallbackHeloName(),
    };
  } catch (err) {
    log.warn({ err }, 'Outbound config not loadable — falling back to MX delivery');
    _cachedConfig = {
      mode: 'mx', smarthostHost: '', smarthostPort: 587,
      smarthostTls: true, smarthostImplicitTls: false,
      smarthostUsername: '', smarthostPassword: '',
      heloName: fallbackHeloName(),
    };
  }
  _cacheExpiresAt = now + CONFIG_CACHE_MS;
  return _cachedConfig;
}

/** Invalidates the config cache — called after PUT /admin/smtp-config/settings. */
export function invalidateOutboundConfigCache(): void {
  _cachedConfig = null;
  _cacheExpiresAt = 0;
}

// ── Transport options (pure) ──────────────────────────────────────────────────

/**
 * Smarthost transport. Whenever TLS is required (STARTTLS or implicit TLS) or
 * credentials are sent, the certificate is verified against the host name
 * (RFC 8314 §4.1, RFC 3207 §4.1) — otherwise an on-path attacker could harvest
 * the provider credentials. `SMARTHOST_TLS_INSECURE=true` is the explicit
 * opt-out for smarthosts with self-signed certificates.
 */
export function smarthostTransportOptions(
  cfg: OutboundConfig,
  dkimCfg?: NmDkim,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const auth = cfg.smarthostUsername ? { user: cfg.smarthostUsername, pass: cfg.smarthostPassword } : undefined;
  const tlsWanted = cfg.smarthostTls || cfg.smarthostImplicitTls || !!auth;
  const insecure = env['SMARTHOST_TLS_INSECURE'] === 'true';
  const requireStartTls = (cfg.smarthostTls || !!auth) && !cfg.smarthostImplicitTls;
  return {
    host:             cfg.smarthostHost,
    port:             cfg.smarthostPort,
    name:             cfg.heloName,
    secure:           cfg.smarthostImplicitTls,
    // Credentials are never sent over a connection whose STARTTLS could be
    // stripped: with auth, STARTTLS is mandatory even when the TLS box is off.
    // opportunisticTLS would let nodemailer continue in plaintext after a failed
    // STARTTLS reply (an attacker's "454") — only where TLS is not required.
    requireTLS:       requireStartTls,
    opportunisticTLS: !requireStartTls && !cfg.smarthostImplicitTls,
    ...(auth ? { auth } : {}),
    tls: tlsWanted && !insecure
      ? { rejectUnauthorized: true, servername: cfg.smarthostHost, minVersion: 'TLSv1.2' }
      : { rejectUnauthorized: false },
    connectionTimeout: CONNECTION_TIMEOUT_MS,
    greetingTimeout:   GREETING_TIMEOUT_MS,
    socketTimeout:     SOCKET_TIMEOUT_MS,
    ...(dkimCfg ? { dkim: dkimCfg } : {}),
  };
}

/** Remedy shown when the smarthost certificate is rejected (since v8.0 verified by default). */
export const SMARTHOST_TLS_HINT =
  'smarthost TLS certificate verification failed: install a certificate valid for the smarthost host name, '
  + 'or set SMARTHOST_TLS_INSECURE=true for a smarthost with a self-signed certificate or an IP address';

const CERT_ERROR_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_UNTRUSTED', 'CERT_SIGNATURE_FAILURE',
]);

/** True for TLS certificate verification failures (also wrapped by nodemailer as ESOCKET/ETLS). */
export function isCertificateError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== 'object' || depth > 3) return false;
  const e = err as { code?: unknown; message?: unknown; cause?: unknown };
  if (typeof e.code === 'string' && CERT_ERROR_CODES.has(e.code)) return true;
  if (typeof e.message === 'string'
    && /self[- ]signed certificate|unable to verify the first certificate|certificate has expired|does not match certificate's altnames|unable to get (local )?issuer certificate/i.test(e.message)) {
    return true;
  }
  return isCertificateError(e.cause, depth + 1);
}

let lastCertWarning = 0;

/**
 * Smarthost sends whose certificate is rejected fail with a message that names
 * the remedy (it ends up in the queue/mail-flow log), plus a throttled ERROR log
 * line — an upgrade from ≤ 7.0.0 (no verification) otherwise only shows mail
 * piling up in the queue.
 */
function withCertificateHint(deps: RelayDeps, host: string): RelayDeps {
  return {
    ...deps,
    // 10.2: the trace observer is passed on (the DSN argument is not passed here, unchanged).
    send: async (options, envelope, raw, _dsn, observe) => {
      try {
        return await deps.send(options, envelope, raw, undefined, observe);
      } catch (err) {
        if (!isCertificateError(err)) throw err;
        const now = Date.now();
        if (now - lastCertWarning > 10 * 60_000) {
          lastCertWarning = now;
          log.error({ err, smarthost: host }, SMARTHOST_TLS_HINT);
        }
        const message = `${err instanceof Error ? err.message : String(err)} (${SMARTHOST_TLS_HINT})`;
        throw Object.assign(new Error(message), { code: (err as { code?: unknown }).code });
      }
    },
  };
}

/** Direct MX transport: opportunistic STARTTLS without verification (RFC 7435). */
export function mxTransportOptions(host: string, heloName: string, dkimCfg?: NmDkim): Record<string, unknown> {
  return {
    host,
    port: 25,
    name: heloName,
    secure: false,
    requireTLS: false,
    opportunisticTLS: true,
    tls: { rejectUnauthorized: false },
    connectionTimeout: CONNECTION_TIMEOUT_MS,
    greetingTimeout:   GREETING_TIMEOUT_MS,
    socketTimeout:     SOCKET_TIMEOUT_MS,
    ...(dkimCfg ? { dkim: dkimCfg } : {}),
  };
}

// ── Injectable I/O (tests) ────────────────────────────────────────────────────

/** `ehlo`: the next hop's EHLO keywords (nodemailer reports them on success). */
export interface SendInfo { accepted?: unknown[]; rejected?: unknown[]; rejectedErrors?: SmtpError[]; ehlo?: string[]; response?: string }

export interface RelayDeps {
  config(): Promise<OutboundConfig>;
  resolveMx(domain: string): Promise<Array<{ exchange: string; priority: number }>>;
  /** `observe` (10.2 trace) receives the connection facts once the send ended (success or failure). */
  send(transportOptions: Record<string, unknown>, envelope: { from: string; to: string[] }, raw: Buffer, dsn?: NmDsn, observe?: (c: SendConnection) => void): Promise<SendInfo>;
  /** A/AAAA of an MX host (SSRF check before connecting); absent = no check. */
  resolveHost?: (host: string) => Promise<string[]>;
  /**
   * EHLO keywords of a next hop (connect + EHLO + QUIT), used only before
   * sending a UTF-8 envelope; null when unknown. Absent = no check.
   */
  probe?: (transportOptions: Record<string, unknown>) => Promise<string[] | null>;
}

/** Connects, reads the EHLO keywords (after STARTTLS when offered) and quits. */
async function probeEhlo(options: Record<string, unknown>): Promise<string[] | null> {
  const { default: SMTPConnection } = await import('nodemailer/lib/smtp-connection/index.js');
  const { dkim: _dkim, ...connOptions } = options;
  const conn = new SMTPConnection(connOptions as ConstructorParameters<typeof SMTPConnection>[0]);
  return new Promise<string[] | null>((resolve) => {
    let done = false;
    const finish = (lines: string[] | null): void => {
      if (done) return;
      done = true;
      try { if (lines) conn.quit(); else conn.close(); } catch { /* already closed */ }
      resolve(lines);
    };
    conn.once('error', () => finish(null));
    conn.connect((err?: unknown) => {
      if (err) { finish(null); return; }
      const lines = (conn as unknown as { _ehloLines?: unknown })._ehloLines;
      finish(Array.isArray(lines) ? lines.map(String) : null);
    });
  });
}

const defaultRelayDeps: RelayDeps = {
  config: getOutboundConfig,
  resolveMx: (domain) => dns.resolveMx(domain),
  resolveHost: async (host) => (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address),
  probe: probeEhlo,
  send: async (options, envelope, raw, dsn, observe) => {
    const conn: SendConnection = { tls: options['secure'] === true ? 'implicit' : 'none' };
    const transporter = nodemailer.createTransport({
      ...options,
      ...(observe ? { logger: nodemailerConnectionLogger(conn) } : {}),
    } as Parameters<typeof nodemailer.createTransport>[0]);
    try {
      // `dsn`: nodemailer adds RET/ENVID/NOTIFY/ORCPT only when the next hop advertises DSN.
      const send = () => transporter.sendMail({ envelope, raw, ...(dsn ? { dsn } : {}) }) as Promise<SendInfo>;
      return await (observe ? withTlsObserver(conn, send) : send());
    } finally {
      observe?.(conn);
    }
  },
};

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Delivers an outgoing message and reports the outcome per recipient.
 * Never throws for delivery failures: every recipient ends up in `delivered`
 * or in `failures` (permanent → bounce, transient → retry). A recipient that
 * the remote server rejects while others are accepted is never lost.
 *
 * @param message    Complete RFC 5322 message (incl. From, Message-ID, Date).
 * @param from       SMTP envelope sender (MAIL FROM), '' = null sender
 * @param to         SMTP envelope recipients (RCPT TO) — external addresses only
 * @param dkim       Optional DKIM key data of the sender domain
 * @param opts       DSN request to pass on (RFC 3461)
 *
 * v8.1: IDN domains go out as A-labels (MX lookup + envelope); an envelope
 * that still needs SMTPUTF8 (UTF-8 local-part) is only sent to a next hop
 * that advertises SMTPUTF8 — otherwise the recipients fail with 5.6.7
 * (RFC 6531 §3.2). With a DSN request the parameters are passed on when the
 * next hop advertises DSN (`dsnPassedOn`).
 */
export async function relayMessage(
  message: Buffer,
  from: string,
  to: string[],
  dkim: DkimOptions,
  deps: RelayDeps = defaultRelayDeps,
  opts: RelayOptions = {},
): Promise<RelayResult> {
  const cfg     = await deps.config();
  const dkimKey = buildDkim(dkim);
  const signed  = dkimKey ? signProtectedMail(message, dkimKey) : null;
  const rawBuffer = signed ?? message;
  const dkimCfg = signed ? undefined : dkimKey; // signed once

  if (dkimKey) {
    log.debug({ domain: dkimKey.domainName, selector: dkimKey.keySelector }, 'DKIM signing active');
  } else {
    log.warn({ from }, 'No DKIM key configured — sending message unsigned');
  }

  // Wire form: A-label domains; results are reported with the original spelling.
  const original = new Map<string, string>();
  const wireFrom = toAsciiDomainAddress(from);
  const wire = (rcpt: string): string => {
    const w = toAsciiDomainAddress(rcpt);
    if (!original.has(w)) original.set(w, rcpt);
    return w;
  };
  const back = (r: RelayResult): RelayResult => ({
    delivered: r.delivered.map((w) => original.get(w) ?? w),
    failures: r.failures.map((f) => ({ ...f, rcpt: original.get(f.rcpt) ?? f.rcpt })),
    ...(r.dsnPassedOn ? { dsnPassedOn: r.dsnPassedOn.map((w) => original.get(w) ?? w) } : {}),
    ...(r.hops ? { hops: r.hops } : {}),
  });

  const result: RelayResult = { delivered: [], failures: [] };
  const add = (r: RelayResult): void => {
    result.delivered.push(...r.delivered);
    result.failures.push(...r.failures);
    if (r.dsnPassedOn?.length) (result.dsnPassedOn ??= []).push(...r.dsnPassedOn);
    if (r.hops?.length) (result.hops ??= []).push(...r.hops.slice(0, Math.max(0, MAX_RELAY_HOPS - (result.hops?.length ?? 0))));
  };

  for (const group of dsnGroups(to, opts.dsn)) {
    const rcpts = group.rcpts.map(wire);
    const extra: SendExtra = {
      ...(group.dsn ? { dsn: group.dsn } : {}),
      needsUtf8: envelopeNeedsSmtputf8(wireFrom, rcpts),
    };
    if (cfg.mode === 'smarthost' && cfg.smarthostHost) {
      const r = await sendAndCollect(withCertificateHint(deps, cfg.smarthostHost), smarthostTransportOptions(cfg, dkimCfg), wireFrom, rcpts, rawBuffer, extra,
        { mode: 'smarthost', host: cfg.smarthostHost, port: cfg.smarthostPort });
      log.info({ smarthost: cfg.smarthostHost, port: cfg.smarthostPort, dkim: !!dkimKey, delivered: r.delivered, failed: r.failures.length },
        'Delivered via smarthost');
      add(back(r));
      continue;
    }
    // Direct MX delivery — group recipients by domain
    for (const [domain, recipients] of groupByDomain(rcpts)) {
      add(back(await deliverToDomain(deps, rawBuffer, wireFrom, recipients, domain, cfg.heloName, dkimCfg, extra)));
    }
  }
  return result;
}

interface SendExtra {
  dsn?: NmDsn;
  /** The envelope has a UTF-8 local-part: the next hop must advertise SMTPUTF8. */
  needsUtf8?: boolean;
}

/** Most route entries one relay call reports (10.2 trace; many domains × MX hosts). */
const MAX_RELAY_HOPS = 24;

/** The connection part of a route entry, known before the send. */
type HopBase = Pick<RelayHop, 'mode' | 'host'> & Partial<Pick<RelayHop, 'domain' | 'address' | 'port'>>;

/** Pure: the route entry of one finished SMTP transaction. */
export function hopOf(base: HopBase, r: Pick<RelayResult, 'delivered' | 'failures'>, conn: SendConnection, startedAt: Date, ms: number, response?: string): RelayHop {
  const first = r.failures[0];
  const address = base.address ?? conn.address;
  const port = base.port ?? conn.port;
  const reply = first ? first.message : response;
  const code = first ? first.code : response && /^\d{3}/.test(response) ? Number(response.slice(0, 3)) : undefined;
  return {
    ...base,
    ...(address ? { address } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(conn.tls ? { tls: conn.tls } : {}),
    ...(conn.tlsVersion ? { tlsVersion: conn.tlsVersion } : {}),
    ...(conn.tlsCipher ? { tlsCipher: conn.tlsCipher } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(reply ? { response: oneLine(reply).slice(0, 300) } : {}),
    delivered: r.delivered.length,
    failed: r.failures.length,
    ...(r.failures.some((f) => f.permanent) ? { permanent: true } : {}),
    at: startedAt.toISOString(),
    ms,
  };
}

/** One SMTP transaction; accepted/rejected recipients are taken from the reply. */
async function sendAndCollect(
  deps: RelayDeps,
  options: Record<string, unknown>,
  from: string,
  to: string[],
  raw: Buffer,
  extra: SendExtra = {},
  hop?: HopBase,
): Promise<RelayResult> {
  const startedAt = new Date();
  let conn: SendConnection = {};
  const withHop = (r: RelayResult, response?: string): RelayResult => (hop
    ? { ...r, hops: [hopOf(hop, r, conn, startedAt, Date.now() - startedAt.getTime(), response)] }
    : r);
  if (extra.needsUtf8 && deps.probe) {
    const ehlo = await deps.probe(options).catch(() => null);
    if (ehlo && !ehloHas(ehlo, 'SMTPUTF8')) {
      log.warn({ host: options['host'], to }, 'Next hop does not support SMTPUTF8 — UTF-8 envelope not sent');
      return withHop({ delivered: [], failures: to.map((rcpt) => ({ rcpt, ...SMTPUTF8_UNSUPPORTED })) });
    }
  }
  try {
    const info = await deps.send(options, { from, to }, raw, extra.dsn, (c) => { conn = c; });
    const rejected = new Set((info.rejected ?? []).map(String));
    const errors = new Map((info.rejectedErrors ?? []).map((e) => [e.recipient ?? '', e] as const));
    const delivered = to.filter((r) => !rejected.has(r));
    return withHop({
      delivered,
      failures: to.filter((r) => rejected.has(r)).map((rcpt) => ({ rcpt, ...classifySmtpError(errors.get(rcpt) ?? new Error('Recipient rejected')) })),
      ...(extra.dsn && ehloHas(info.ehlo, 'DSN') ? { dsnPassedOn: delivered } : {}),
    }, typeof info.response === 'string' ? info.response : undefined);
  } catch (err) {
    return withHop({ delivered: [], failures: failuresFor(to, err) });
  }
}

// ── Direct MX delivery ────────────────────────────────────────────────────────

type MxLookup =
  | { kind: 'hosts'; hosts: string[] }
  | { kind: 'fail'; failure: Omit<RecipientFailure, 'rcpt'> };

/**
 * RFC 5321 §5.1: MX records sorted by preference; without MX records the
 * domain itself is the implicit MX (A/AAAA). RFC 7505: a null MX ("." / "")
 * means the domain accepts no mail → permanent 5.1.10. NXDOMAIN → 5.1.2.
 * Any other DNS error (SERVFAIL, timeout) is temporary.
 */
export async function lookupMx(domain: string, resolve: RelayDeps['resolveMx']): Promise<MxLookup> {
  try {
    const records = await resolve(domain);
    if (records.length === 0) return { kind: 'hosts', hosts: [domain] };
    const sorted = [...records].sort((a, b) => a.priority - b.priority);
    if (sorted.length === 1 && (sorted[0]!.exchange === '' || sorted[0]!.exchange === '.')) {
      return { kind: 'fail', failure: { code: 556, status: '5.1.10', message: `${domain} does not accept mail (null MX)`, permanent: true } };
    }
    return { kind: 'hosts', hosts: sorted.map((r) => r.exchange).filter((h) => h !== '' && h !== '.') };
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'ENODATA') return { kind: 'hosts', hosts: [domain] };
    if (code === 'ENOTFOUND') {
      return { kind: 'fail', failure: { code: null, status: '5.1.2', message: `Domain ${domain} does not exist`, permanent: true } };
    }
    return { kind: 'fail', failure: { code: null, status: '4.4.3', message: `DNS lookup for ${domain} failed (${code ?? 'error'})`, permanent: false } };
  }
}

type MxTarget =
  | { kind: 'ok'; address: string | null }
  | { kind: 'fail'; failure: Omit<RecipientFailure, 'rcpt'> };

/**
 * Resolves an MX (or implicit MX) host and refuses loopback / private /
 * link-local / reserved targets (RFC 3463 5.4.4 — unroutable): a remote domain
 * must not make us connect to an internal port 25. The connection then goes
 * to the checked address (no second DNS answer — no rebinding). Without a
 * resolver (unit tests) or with `OUTBOUND_ALLOW_PRIVATE_MX=true` (lab setups
 * with internal MX hosts) the host name is used as before. The admin-set
 * smarthost is not subject to this check.
 */
export async function resolveMxTarget(
  host: string,
  resolveHost: RelayDeps['resolveHost'],
  env: Record<string, string | undefined> = process.env,
): Promise<MxTarget> {
  if (!resolveHost || (env['OUTBOUND_ALLOW_PRIVATE_MX'] ?? '').toLowerCase() === 'true') return { kind: 'ok', address: null };
  let addrs: string[];
  if (isIP(normalizeIp(host)) !== 0) {
    addrs = [normalizeIp(host)];
  } else {
    try {
      addrs = await resolveHost(host);
    } catch (err) {
      const code = (err as { code?: string }).code;
      return { kind: 'fail', failure: { code: null, status: '4.4.3', message: `DNS lookup for MX ${host} failed (${code ?? 'error'})`, permanent: false } };
    }
  }
  if (addrs.length === 0) {
    return { kind: 'fail', failure: { code: null, status: '4.4.3', message: `MX ${host} has no address`, permanent: false } };
  }
  if (addrs.some((a) => isBlockedAddress(a))) {
    return { kind: 'fail', failure: { code: null, status: '5.4.4', message: `MX ${host} resolves to a non-public address`, permanent: true } };
  }
  return { kind: 'ok', address: addrs[0]! };
}

async function deliverToDomain(
  deps: RelayDeps,
  rawBuffer: Buffer,
  from: string,
  recipients: string[],
  domain: string,
  heloName: string,
  dkimCfg: NmDkim | undefined,
  extra: SendExtra = {},
): Promise<RelayResult> {
  // 10.2 trace: the records as resolved (captured from the lookup that runs anyway).
  const lookupAt = new Date();
  let records: Array<{ exchange: string; priority: number }> | undefined;
  const mx = await lookupMx(domain, async (d) => {
    const r = await deps.resolveMx(d);
    records = [...r].sort((a, b) => a.priority - b.priority).slice(0, 10).map((x) => ({ exchange: x.exchange, priority: x.priority }));
    return r;
  });
  const hops: RelayHop[] = [{
    mode: 'mx', domain, ...(records ? { mx: records } : { mx: [] }),
    ...(mx.kind === 'fail' ? { mxError: mx.failure.message, ...(mx.failure.permanent ? { permanent: true } : {}) } : {}),
    delivered: 0, failed: mx.kind === 'fail' ? recipients.length : 0,
    at: lookupAt.toISOString(), ms: Date.now() - lookupAt.getTime(),
  }];
  if (mx.kind === 'fail') {
    return { delivered: [], failures: recipients.map((rcpt) => ({ rcpt, ...mx.failure })), hops };
  }

  let last: RelayResult | null = null;
  // A hostile domain may list hundreds of MX hosts: only the 5 most preferred are tried.
  for (const host of mx.hosts.slice(0, MAX_MX_HOSTS)) {
    // SSRF guard: never connect to an internal address chosen by remote DNS.
    const target = await resolveMxTarget(host, deps.resolveHost);
    if (target.kind === 'fail') {
      log.warn({ domain, mx: host, reason: target.failure.message }, 'MX host refused');
      const refused: RelayResult = { delivered: [], failures: recipients.map((rcpt) => ({ rcpt, ...target.failure })) };
      hops.push(hopOf({ mode: 'mx', domain, host }, refused, {}, new Date(), 0));
      // A refused (private) host never turns an earlier temporary failure into a bounce.
      if (!last || !target.failure.permanent) last = refused;
      continue;
    }
    const options = mxTransportOptions(target.address ?? host, heloName, dkimCfg);
    if (target.address) options['tls'] = { ...(options['tls'] as object), servername: host };
    const result = await sendAndCollect(deps, options, from, recipients, rawBuffer, extra,
      { mode: 'mx', domain, host, port: 25, ...(target.address ? { address: target.address } : {}) });
    hops.push(...(result.hops ?? []));
    // A permanent reply or a (partial) acceptance is authoritative. When
    // nothing was accepted and every failure is temporary (connection error,
    // 421 greeting, 4yz), the next MX is tried (§5.1).
    const tryNext = result.delivered.length === 0 && result.failures.every((f) => !f.permanent);
    if (!tryNext) {
      log.info({ domain, mx: host, delivered: result.delivered, failed: result.failures.length }, 'Delivered via MX');
      return { ...result, hops };
    }
    log.warn({ domain, mx: host, reason: result.failures[0]?.message }, 'MX delivery failed — trying next MX');
    last = result;
  }
  return {
    ...(last ?? { delivered: [], failures: recipients.map((rcpt) => ({ rcpt, code: null, status: '4.4.1', message: `Delivery failed for ${domain}`, permanent: false })) }),
    hops,
  };
}

// ── Helper functions ──────────────────────────────────────────────────────────

function groupByDomain(addresses: string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const addr of addresses) {
    const domain = addr.slice(addr.lastIndexOf('@') + 1).toLowerCase();
    const existing = map.get(domain) ?? [];
    existing.push(addr);
    map.set(domain, existing);
  }
  return map;
}
