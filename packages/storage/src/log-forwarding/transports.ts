/**
 * 10.13.0: log forwarding transports.
 *
 *  - syslog: RFC 5424 messages (MSG = the ECS JSON document) over TLS (RFC 5425)
 *    or, only when explicitly allowed, plain TCP — both with octet-counting
 *    framing (RFC 6587 §3.4.1: `<length> <message>`, length in bytes). TLS always
 *    verifies the collector's certificate (system CAs or the configured CA PEM).
 *    TCP has no acknowledgement: a batch counts as sent once it is written.
 *  - webhook: HTTPS POST of a JSON array of documents, 2xx = delivered,
 *    redirects refused (the auth header must never follow one).
 *
 * Errors are reduced to coarse classes (ForwardError.code) — never response
 * bodies, header values or secrets.
 */
import net from 'node:net';
import tls from 'node:tls';
import type { EcsDoc } from './ecs.js';

export class ForwardError extends Error {
  constructor(readonly code: string) {
    super(`log forwarding failed: ${code}`);
    this.name = 'ForwardError';
  }
}

const TLS_CODE_RE = /^(ERR_TLS|ERR_SSL|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_OSSL|HOSTNAME_MISMATCH)/;

/** Pure: the coarse class of a socket / fetch error. */
export function errorClass(err: unknown): string {
  if (err instanceof ForwardError) return err.code;
  const e = err as { name?: string; code?: string; cause?: unknown; message?: string } | null;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'timeout';
  const code = typeof e?.code === 'string' ? e.code : '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns';
  if (code === 'ECONNREFUSED') return 'refused';
  if (code === 'ETIMEDOUT') return 'timeout';
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'reset';
  if (TLS_CODE_RE.test(code)) return 'tls';
  if (e?.cause) {
    const inner = errorClass(e.cause);
    if (inner !== 'network') return inner;
  }
  if (/redirect/i.test(e?.message ?? '')) return 'redirect';
  return 'network';
}

// ─── syslog ──────────────────────────────────────────────────────────────────

export interface SyslogHeader {
  facility: number;
  appName: string;
  hostname: string;
  procId: string;
}

/** Pure: RFC 5424 severity — 4 (warning) for failures, 6 (informational) otherwise. */
export function syslogSeverity(outcome: string | undefined): number {
  return outcome === 'failure' ? 4 : 6;
}

/** RFC 5424 header field: printable US-ASCII only, at most `max` characters, `-` when empty. */
function headerField(value: string, max: number): string {
  const v = value.replace(/[^\x21-\x7e]/g, '').slice(0, max);
  return v || '-';
}

/** Pure: one octet-counted RFC 5424 frame (`<len> <PRI>1 TS HOST APP PROCID MSGID - MSG`). */
export function syslogFrame(doc: EcsDoc, msgId: string, severity: number, h: SyslogHeader): string {
  const pri = h.facility * 8 + severity;
  const msg = `<${pri}>1 ${doc['@timestamp']} ${headerField(h.hostname, 255)} ${headerField(h.appName, 48)} `
    + `${headerField(h.procId, 128)} ${headerField(msgId, 32)} - ${JSON.stringify(doc)}`;
  return `${Buffer.byteLength(msg, 'utf8')} ${msg}`;
}

export interface SyslogTarget {
  host: string;
  port: number;
  tls: boolean;
  caPem: string | null;
}

/** One persistent connection to a syslog collector (reconnects on the next send after an error). */
export class SyslogConnection {
  private socket: net.Socket | null = null;

  constructor(private readonly target: SyslogTarget, private readonly timeoutMs = 10_000) {}

  async send(frames: readonly string[]): Promise<void> {
    const sock = await this.connect();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { this.close(); reject(new ForwardError('timeout')); }, this.timeoutMs);
      timer.unref();
      sock.write(frames.join(''), (err) => {
        clearTimeout(timer);
        if (err) { this.close(); reject(new ForwardError(errorClass(err))); } else resolve();
      });
    });
  }

  close(): void {
    this.socket?.destroy();
    this.socket = null;
  }

  private connect(): Promise<net.Socket> {
    const open = this.socket;
    if (open && !open.destroyed && open.writable) return Promise.resolve(open);
    const { host, port, caPem } = this.target;
    return new Promise<net.Socket>((resolve, reject) => {
      const sock: net.Socket = this.target.tls
        ? tls.connect({
          host, port, rejectUnauthorized: true,
          ...(net.isIP(host) === 0 ? { servername: host } : {}),
          ...(caPem ? { ca: caPem } : {}),
        })
        : net.connect({ host, port });
      const timer = setTimeout(() => { sock.destroy(); reject(new ForwardError('timeout')); }, this.timeoutMs);
      timer.unref();
      sock.once(this.target.tls ? 'secureConnect' : 'connect', () => {
        clearTimeout(timer);
        sock.setKeepAlive(true, 60_000);
        sock.unref();
        this.socket = sock;
        resolve(sock);
      });
      // an unhandled socket error would end the service process
      sock.on('error', (err) => {
        clearTimeout(timer);
        if (this.socket === sock) this.socket = null;
        sock.destroy();
        reject(new ForwardError(errorClass(err)));
      });
      sock.on('close', () => { if (this.socket === sock) this.socket = null; });
      sock.on('data', () => undefined); // collectors do not answer; drain anything they send
    });
  }
}

// ─── webhook ─────────────────────────────────────────────────────────────────

export interface WebhookTarget {
  url: string;
  /** Header name for the secret (default `Authorization`). */
  authHeader: string | null;
  secret: string | null;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** POSTs one batch; resolves on 2xx, rejects with a ForwardError otherwise. */
export async function postWebhook(
  t: WebhookTarget, docs: readonly unknown[], timeoutMs = 10_000, fetchFn: FetchLike = fetch,
): Promise<void> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (t.secret) headers[(t.authHeader || 'Authorization').toLowerCase()] = t.secret;
  let res: Response;
  try {
    res = await fetchFn(t.url, {
      method: 'POST', headers, body: JSON.stringify(docs), redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new ForwardError(errorClass(err));
  }
  try { await res.arrayBuffer(); } catch { /* body is not used */ }
  if (res.status < 200 || res.status >= 300) throw new ForwardError(`http_${res.status}`);
}
