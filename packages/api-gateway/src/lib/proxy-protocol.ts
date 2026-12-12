/**
 * 10.9: PROXY protocol (v1 text, v2 binary) in front of the integrated HTTPS
 * server — pure parsing and trust logic; the socket glue is in tls-proxy.ts.
 *
 *   HTTPS_PROXY_PROTOCOL_FROM  (empty = off)  comma/space separated IPs or CIDRs
 *                                             (IPv4 and IPv6) of the reverse proxies
 *                                             that pass TLS through to port 443 and
 *                                             put a PROXY header in front of it
 *                                             (Traefik IngressRouteTCP passthrough,
 *                                             nginx stream proxy_protocol, HAProxy
 *                                             send-proxy / send-proxy-v2).
 *
 * Only a peer whose SOCKET address lies in that list may send a header; its
 * source address then becomes the client address of the connection (rate
 * limits, login wait time, IP block list, audit). A header from any other peer
 * (or with the list empty) closes the connection. A connection that starts with
 * a TLS record (0x16) is plain TLS from any peer, as before.
 *
 * Trust: the strict CIDR matcher of @coremail/core (createCidrMatcher) — no
 * implicit loopback, an invalid entry is reported and ignored (never widens the
 * list), IPv4-mapped IPv6 peers (`::ffff:a.b.c.d`) are matched as IPv4.
 *
 * Spec: https://www.haproxy.org/download/2.9/doc/proxy-protocol.txt
 */
import { isIP } from 'node:net';
import { createCidrMatcher, normalizeClientIp, type CidrMatcher } from '@coremail/core';

/** v1: the longest possible header line including CRLF (spec section 2.1). */
export const PROXY_V1_MAX_LENGTH = 107;
/** v2: fixed part (signature, ver/cmd, family, length). */
export const PROXY_V2_HEADER_LENGTH = 16;
/** v2: the largest address block (AF_UNIX = 216 bytes; INET6 = 36). */
export const PROXY_V2_MAX_ADDRESS_BLOCK = 216;
/**
 * v2: TLVs accepted after the address block — HAProxy `send-proxy-v2-ssl-cn`
 * (SSL TLV with client CN / cipher / version sub-TLVs), AWS / Azure / GCP load
 * balancers (VPC endpoint / link ids) and Unique-ID TLVs fit comfortably.
 */
export const PROXY_V2_MAX_TLV_BYTES = 2_048;
/** v2: the largest address + TLV block accepted (216 + 2048 = 2264). Larger → refused. */
export const PROXY_V2_MAX_PAYLOAD = PROXY_V2_MAX_ADDRESS_BLOCK + PROXY_V2_MAX_TLV_BYTES;
/**
 * The longest PROXY header accepted (v2: 16 + 2264 = 2280 bytes; v1 is shorter).
 * The front never buffers more than this plus one socket read before deciding.
 */
export const PROXY_HEADER_MAX_LENGTH = PROXY_V2_HEADER_LENGTH + PROXY_V2_MAX_PAYLOAD;
/** Time a connection gets to send its first bytes / the complete PROXY header. */
export const PROXY_HEADER_TIMEOUT_MS = 5_000;

const V1_SIGNATURE = Buffer.from('PROXY ', 'ascii');
const V2_SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);
/** First byte of a TLS record of type handshake (ClientHello). */
const TLS_HANDSHAKE_RECORD = 0x16;

export interface ProxyAddress {
  address: string;
  port: number;
  family: 4 | 6;
}

export interface ProxyHeader {
  version: 1 | 2;
  /**
   * proxy   — `source` is the original client;
   * local   — v2 LOCAL (health check of the proxy itself): use the socket address;
   * unknown — v1 UNKNOWN / v2 PROXY with AF_UNSPEC: use the socket address.
   */
  command: 'proxy' | 'local' | 'unknown';
  source?: ProxyAddress;
  destination?: ProxyAddress;
}

export type ProxyParseResult =
  | { needMore: true }
  | { header: ProxyHeader; consumed: number }
  | { error: string };

/** What the first bytes of a connection are. `partial` = could still become a PROXY signature. */
export type ConnectionStart = 'tls' | 'v1' | 'v2' | 'partial' | 'other';

/** True when `buf` is a (possibly incomplete) prefix of `sig`. */
function prefixOf(buf: Buffer, sig: Buffer): boolean {
  const n = Math.min(buf.length, sig.length);
  return buf.subarray(0, n).equals(sig.subarray(0, n));
}

/** Pure: classifies the first bytes of a connection (empty → partial). */
export function detectConnectionStart(buf: Buffer): ConnectionStart {
  if (buf.length === 0) return 'partial';
  if (buf[0] === TLS_HANDSHAKE_RECORD) return 'tls';
  const v1 = prefixOf(buf, V1_SIGNATURE);
  const v2 = prefixOf(buf, V2_SIGNATURE);
  if (v1 && buf.length >= V1_SIGNATURE.length) return 'v1';
  if (v2 && buf.length >= V2_SIGNATURE.length) return 'v2';
  return v1 || v2 ? 'partial' : 'other';
}

/**
 * Pure: parses a PROXY header at the start of `buf`. `needMore` while the
 * header is incomplete (never beyond the size limits); `consumed` = header
 * length, the bytes after it belong to the TLS stream.
 */
export function parseProxyHeader(buf: Buffer): ProxyParseResult {
  const start = detectConnectionStart(buf);
  if (start === 'partial') return { needMore: true };
  if (start === 'v1') return parseV1(buf);
  if (start === 'v2') return parseV2(buf);
  return { error: 'not a PROXY protocol header' };
}

// ── v1 ────────────────────────────────────────────────────────────────────────

const V1_PORT = /^(?:0|[1-9]\d{0,4})$/;

function parseV1(buf: Buffer): ProxyParseResult {
  const window = buf.subarray(0, PROXY_V1_MAX_LENGTH);
  const cr = window.indexOf(0x0d);
  if (cr === -1 || cr === window.length - 1) {
    return buf.length >= PROXY_V1_MAX_LENGTH ? { error: 'v1 header longer than 107 bytes' } : { needMore: true };
  }
  if (window[cr + 1] !== 0x0a) return { error: 'v1 header: CR without LF' };
  const consumed = cr + 2;
  const lineBytes = buf.subarray(0, cr);
  for (const b of lineBytes) if (b < 0x20 || b > 0x7e) return { error: 'v1 header: invalid character' };
  const parts = lineBytes.toString('ascii').split(' ');
  const proto = parts[1];
  if (proto === 'UNKNOWN') return { header: { version: 1, command: 'unknown' }, consumed };
  if (proto !== 'TCP4' && proto !== 'TCP6') return { error: 'v1 header: unsupported protocol' };
  if (parts.length !== 6) return { error: 'v1 header: wrong field count' };
  const family = proto === 'TCP4' ? 4 : 6;
  const [, , src, dst, sport, dport] = parts as [string, string, string, string, string, string];
  if (isIP(src) !== family || isIP(dst) !== family) return { error: 'v1 header: invalid address' };
  if (!V1_PORT.test(sport) || !V1_PORT.test(dport)) return { error: 'v1 header: invalid port' };
  const sp = Number(sport);
  const dp = Number(dport);
  if (sp > 65_535 || dp > 65_535) return { error: 'v1 header: invalid port' };
  return {
    header: {
      version: 1,
      command: 'proxy',
      source: address(src, sp),
      destination: address(dst, dp),
    },
    consumed,
  };
}

// ── v2 ────────────────────────────────────────────────────────────────────────

const V2_CMD_LOCAL = 0x0;
const V2_CMD_PROXY = 0x1;
const V2_AF_UNSPEC = 0x0;
const V2_AF_INET = 0x1;
const V2_AF_INET6 = 0x2;
const V2_TRANSPORT_STREAM = 0x1;

function parseV2(buf: Buffer): ProxyParseResult {
  if (buf.length < PROXY_V2_HEADER_LENGTH) return { needMore: true };
  const verCmd = buf[12]!;
  const famTransport = buf[13]!;
  const payload = buf.readUInt16BE(14);
  if (verCmd >> 4 !== 2) return { error: 'v2 header: unsupported version' };
  if (payload > PROXY_V2_MAX_PAYLOAD) return { error: 'v2 header too large' };
  const command = verCmd & 0x0f;
  if (command !== V2_CMD_LOCAL && command !== V2_CMD_PROXY) return { error: 'v2 header: unsupported command' };
  const consumed = PROXY_V2_HEADER_LENGTH + payload;
  if (buf.length < consumed) return { needMore: true };

  // LOCAL: sent by the proxy itself (health check) — addresses (if any) are ignored.
  if (command === V2_CMD_LOCAL) return { header: { version: 2, command: 'local' }, consumed };

  const family = famTransport >> 4;
  const transport = famTransport & 0x0f;
  if (family === V2_AF_UNSPEC) return { header: { version: 2, command: 'unknown' }, consumed };
  if (transport !== V2_TRANSPORT_STREAM || (family !== V2_AF_INET && family !== V2_AF_INET6)) {
    return { error: 'v2 header: unsupported address family or transport' };
  }
  const body = buf.subarray(PROXY_V2_HEADER_LENGTH, consumed);
  // TLVs after the address block are skipped (not needed here).
  if (family === V2_AF_INET) {
    if (body.length < 12) return { error: 'v2 header: address block too short' };
    return {
      header: {
        version: 2,
        command: 'proxy',
        source: address([...body.subarray(0, 4)].join('.'), body.readUInt16BE(8)),
        destination: address([...body.subarray(4, 8)].join('.'), body.readUInt16BE(10)),
      },
      consumed,
    };
  }
  if (body.length < 36) return { error: 'v2 header: address block too short' };
  return {
    header: {
      version: 2,
      command: 'proxy',
      source: address(ipv6Text(body.subarray(0, 16)), body.readUInt16BE(32)),
      destination: address(ipv6Text(body.subarray(16, 32)), body.readUInt16BE(34)),
    },
    consumed,
  };
}

function ipv6Text(b: Buffer): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(b.readUInt16BE(i).toString(16));
  return groups.join(':');
}

/** Canonical form; an IPv4-mapped IPv6 source becomes IPv4 (like every other client address). */
function address(raw: string, port: number): ProxyAddress {
  const a = normalizeClientIp(raw);
  return { address: a, port, family: isIP(a) === 4 ? 4 : 6 };
}

// ── Effective client address ──────────────────────────────────────────────────

/** Loopback (127/8, ::1) and unspecified (0.0.0.0, ::) — never taken from a header. */
function isLoopbackOrUnspecified(ip: string): boolean {
  return ip === '::1' || ip === '::' || ip === '0.0.0.0' || (isIP(ip) === 4 && ip.startsWith('127.'));
}

/**
 * Pure: the client address a parsed header stands for, or null = keep the
 * socket address (v2 LOCAL, v1 UNKNOWN, AF_UNSPEC). A loopback or unspecified
 * source is never adopted: loopback peers get service privileges in CoreMail
 * (internal routes without INTERNAL_API_TOKEN, rate-limit exemption) and a
 * client of the proxy is never CoreMail's own loopback — the socket address
 * (the proxy) is used instead, exactly as without the PROXY protocol.
 */
export function effectiveClientAddress(header: ProxyHeader): ProxyAddress | null {
  if (header.command !== 'proxy' || !header.source) return null;
  if (isLoopbackOrUnspecified(header.source.address)) return null;
  return header.source;
}

// ── Trust ─────────────────────────────────────────────────────────────────────

export interface ProxyProtocolTrust {
  /** True when the socket peer may send a PROXY header. */
  isTrusted: (socketAddress: string | null | undefined) => boolean;
  /** Valid entries (canonical); empty = feature off. */
  entries: string[];
  /** Entries that are not an IP/CIDR — ignored (the caller logs them). */
  invalid: string[];
}

/** Pure: the trust list from HTTPS_PROXY_PROTOCOL_FROM (comma/space separated). */
export function loadProxyProtocolTrust(env: NodeJS.ProcessEnv = process.env): ProxyProtocolTrust {
  const matcher: CidrMatcher = createCidrMatcher(env['HTTPS_PROXY_PROTOCOL_FROM'] ?? '');
  return { isTrusted: (ip) => matcher.contains(ip), entries: matcher.entries, invalid: matcher.invalid };
}

/** Pure: is `socketAddress` in `cidrs` (list or comma-separated string)? Empty list → false. */
export function isTrustedProxySource(socketAddress: string | null | undefined, cidrs: readonly string[] | string): boolean {
  return createCidrMatcher(cidrs).contains(socketAddress);
}

// ── Log rate limit ────────────────────────────────────────────────────────────

/**
 * One log line per key and window; returns null while suppressed, else the
 * number of lines suppressed since the last one. Bounded (cleared at 10 000 keys).
 */
export function createLogLimiter(windowMs = 60_000, now: () => number = Date.now): (key: string) => number | null {
  const last = new Map<string, { at: number; suppressed: number }>();
  return (key) => {
    const t = now();
    const entry = last.get(key);
    if (entry && t - entry.at < windowMs) { entry.suppressed++; return null; }
    if (last.size >= 10_000) last.clear();
    last.set(key, { at: t, suppressed: 0 });
    return entry?.suppressed ?? 0;
  };
}
