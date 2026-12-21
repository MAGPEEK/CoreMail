/**
 * SMTP IP Rate Limiter & Brute-Force Lockout
 *
 * Protection goals (MITRE T1110 / OWASP A07):
 *
 * 1. Per-IP connection limit (in-memory)
 *    — Maximum concurrent connections per IP: MAX_CONNS_PER_IP
 *    — Counted per exact address (IPv6 too: large senders use many hosts of one /64)
 *    — Exempt: loopback + MAIL_CONN_EXEMPT_CIDRS (as IMAP/POP3). Private
 *      sources are counted: behind the Docker userland proxy every client
 *      arrives from the bridge gateway (172.x.0.1).
 *    — Protects against SMTP mail bombing / resource exhaustion (MITRE T1499)
 *
 * 2. Brute-force lockout — v7: shared by all mail protocols
 *    (verifyMailCredentials in @coremail/storage, Redis counters per IP and
 *    per account). Here only the connect-time check remains: a locked IP gets
 *    421 right away instead of a greeting.
 *
 * 3. New-connection rate (in-memory, per IP, sliding window)
 *    — At most NEW_CONN_PER_MIN new connections per minute per IP.
 *    — Protects against SYN flooding of the SMTP stack.
 */

import { createLogger } from '@coremail/core';
import {
  mailAuthIpLockedFor, isPrivateOrLoopbackIp, isLoopbackIp, normalizeIp as normalizeIpShared, recordSecurityEvent,
  createExemptIpMatcher,
} from '@coremail/storage';

const log = createLogger('smtp:ip-limiter');

// ── Configuration ─────────────────────────────────────────────────────────────

/** Maximum concurrent connections per IP */
const MAX_CONNS_PER_IP = parseInt(process.env['SMTP_MAX_CONNS_PER_IP'] ?? '10', 10);

/** Maximum new connections per minute per IP (sliding window) */
const NEW_CONN_PER_MIN = parseInt(process.env['SMTP_NEW_CONN_PER_MIN'] ?? '30', 10);

const RATE_WINDOW_MS = 60_000;

const exempt = createExemptIpMatcher(process.env['MAIL_CONN_EXEMPT_CIDRS']);
/** MAIL_CONN_EXEMPT_CIDRS entries that could not be parsed (logged at start). */
export const invalidExemptEntries = exempt.invalid;

/** Key of the per-IP counters: the exact address (as IMAP/POP3 — large senders use many hosts of one /64); null when exempt. */
function connKeyOf(rawIp: string): string | null {
  const ip = normalizeIp(rawIp);
  return exempt.isExempt(ip) ? null : ip;
}

// ── In-memory connection counters ─────────────────────────────────────────────

/** Active connections per IP (currently open sockets) */
const activeConns = new Map<string, number>();

/** New connections per IP: [{timestamp}] — sliding window */
const newConnTimestamps = new Map<string, number[]>();

let lastPrune = 0;

/** Returns the normalized IP (IPv4-mapped IPv6 → IPv4) */
export function normalizeIp(ip: string): string {
  return normalizeIpShared(ip);
}

/** Private / loopback per CIDR (net.BlockList) — 172.32.0.0+ and 172.2.x are public. */
export function isPrivateIp(ip: string): boolean {
  return isPrivateOrLoopbackIp(ip);
}

/**
 * Drops sliding-window entries whose newest timestamp is older than the
 * window, so the map does not grow with every IP that ever connected.
 */
export function pruneConnTimestamps(now = Date.now()): void {
  const windowStart = now - RATE_WINDOW_MS;
  for (const [ip, stamps] of newConnTimestamps) {
    const last = stamps[stamps.length - 1] ?? 0;
    if (last <= windowStart) newConnTimestamps.delete(ip);
  }
  lastPrune = now;
}

/** Number of IPs tracked by the new-connection limiter (tests/metrics). */
export function trackedConnRateIps(): number {
  return newConnTimestamps.size;
}

// ── Connection tracking ───────────────────────────────────────────────────────

/**
 * Checks whether a new connection from this IP is allowed.
 * Returns true if OK, false if it should be rejected.
 */
export function checkAndTrackConnection(rawIp: string, now = Date.now(), maxPerIp = MAX_CONNS_PER_IP): boolean {
  const ip = connKeyOf(rawIp);
  if (ip === null) return true;

  if (now - lastPrune > RATE_WINDOW_MS) pruneConnTimestamps(now);

  // 1. Concurrent-Connection-Limit
  // SmtpSettings.maxConnectionsPerIp (BCP) — falls back to SMTP_MAX_CONNS_PER_IP
  const limit = Number.isFinite(maxPerIp) && maxPerIp > 0 ? maxPerIp : MAX_CONNS_PER_IP;
  const current = activeConns.get(ip) ?? 0;
  if (current >= limit) {
    log.warn({ ip, current, limit }, 'SMTP: max concurrent connections exceeded');
    return false;
  }

  // 2. New-Connection-Rate (Sliding Window)
  const windowStart = now - RATE_WINDOW_MS;
  const timestamps = (newConnTimestamps.get(ip) ?? []).filter((t) => t > windowStart);
  newConnTimestamps.set(ip, timestamps);
  // A refused connect is not recorded: the list stays at most NEW_CONN_PER_MIN long.
  if (timestamps.length >= NEW_CONN_PER_MIN) {
    log.warn({ ip, rate: timestamps.length + 1, limit: NEW_CONN_PER_MIN }, 'SMTP: new-connection rate exceeded');
    return false;
  }
  timestamps.push(now);

  // Increment counters
  activeConns.set(ip, current + 1);
  return true;
}

// ── Global connection limit (SmtpSettings.maxConnections) ─────────────────────

export interface SmtpConnectionCaps {
  /** Global cap for this connection, or null when it is neither limited nor counted. */
  global: number | null;
  /** Per-IP cap (undefined → SMTP_MAX_CONNS_PER_IP, the pre-9.2 limit). */
  perIp: number | undefined;
}

/**
 * Pure: which connection caps apply to a new SMTP connection (9.2 review).
 *
 *  - The global cap (SmtpSettings.maxConnections) and the BCP per-IP cap
 *    (SmtpSettings.maxConnectionsPerIp) apply to inbound MX listeners (port 25)
 *    only. Otherwise a flood on port 25 — or many NATed office clients — would
 *    lock users out of submission (587/465).
 *  - Submission keeps the pre-9.2 behaviour: per-IP limit SMTP_MAX_CONNS_PER_IP,
 *    no global cap.
 *  - Loopback sources are exempt from the global cap (and not counted); the
 *    per-IP cap exempts loopback + MAIL_CONN_EXEMPT_CIDRS (checkAndTrackConnection).
 */
export function connectionCaps(opts: {
  submission: boolean;
  ip: string;
  maxConnections?: number | undefined;
  maxConnectionsPerIp?: number | undefined;
}): SmtpConnectionCaps {
  if (opts.submission) return { global: null, perIp: undefined };
  const global = isLoopbackIp(normalizeIp(opts.ip)) || opts.maxConnections === undefined ? null : opts.maxConnections;
  return { global, perIp: opts.maxConnectionsPerIp };
}

/** Open port-25 connections from non-loopback IPs (the ones the global limit counts). */
let totalActive = 0;

/**
 * Reserves a slot under the global limit. Returns false when `max` (> 0)
 * connections are already open. Every successful call must be paired with
 * releaseGlobalSlot() when the socket closes.
 */
export function acquireGlobalSlot(max: number | undefined): boolean {
  if (max !== undefined && Number.isFinite(max) && max > 0 && totalActive >= max) {
    log.warn({ open: totalActive, limit: max }, 'SMTP: global connection limit reached');
    return false;
  }
  totalActive++;
  return true;
}

export function releaseGlobalSlot(): void {
  if (totalActive > 0) totalActive--;
}

/** Open connections counted by the global limit (tests/metrics). */
export function openConnectionCount(): number {
  return totalActive;
}

/** Must be called when a connection is closed. */
export function releaseConnection(rawIp: string): void {
  const ip = connKeyOf(rawIp);
  if (ip === null) return;
  const current = activeConns.get(ip) ?? 1;
  if (current <= 1) {
    activeConns.delete(ip);
  } else {
    activeConns.set(ip, current - 1);
  }
}

// ── Brute-force auth lockout (shared mail-auth lockout) ───────────────────────

/** Checks whether an IP is currently locked by the shared mail-auth lockout. */
export async function isAuthBanned(rawIp: string): Promise<boolean> {
  const ip = normalizeIp(rawIp);
  const ttl = await mailAuthIpLockedFor(ip);
  if (ttl > 0) {
    log.info({ ip, expiresIn: ttl }, 'SMTP: connection rejected — IP is auth-locked');
    return true;
  }
  return false;
}

// ── Attack event publisher ────────────────────────────────────────────────────

/**
 * Records an attack event for the BCP dashboard (attack_events + the live
 * channel). 10.5: through the shared, sampled recorder of @coremail/storage.
 * Failed AUTH attempts are recorded by the shared lockout itself (every
 * protocol, verifyMailCredentials) — the former reportAuthFailure() is gone,
 * the SMTP server only reports its own connection-limit events here.
 */
function publishAttackEvent(ip: string, type: string, detail: Record<string, unknown>): void {
  recordSecurityEvent({ type, ip, protocol: 'smtp', detail });
}

/** Publishes a connection rate-limit event (for external callers). */
export function publishConnectionLimitEvent(ip: string, detail: Record<string, unknown>): void {
  publishAttackEvent(normalizeIp(ip), 'IP_RATE_LIMIT', detail);
}
