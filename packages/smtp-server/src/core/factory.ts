/**
 * SMTP Server Factory — creates net.Server or tls.Server and wires SmtpSession.
 */

import net from 'node:net';
import tls from 'node:tls';
import { createLogger, tlsServerOptions } from '@coremail/core';
import { logTlsSocketError } from '@coremail/core/tls-errors';
import { SmtpSession } from './session.js';
import type { SmtpSessionConfig } from './types.js';
import { connectGuard, type ConnectGuard, type TraceStage } from '@coremail/storage';
import {
  checkAndTrackConnection,
  releaseConnection,
  acquireGlobalSlot,
  releaseGlobalSlot,
  connectionCaps,
  isAuthBanned,
  publishConnectionLimitEvent,
} from './ip-limiter.js';

const log = createLogger('smtp:factory');

export interface SmtpServerHandle {
  listen(port: number, cb?: () => void): void;
  close(cb?: () => void): void;
  /** Underlying net.Server or tls.Server — for socket tracking in server.ts */
  readonly server: net.Server | tls.Server;
}

/** 10.5: the permanent block list (BCP → Angriffsschutz) — checked before anything else. */
/** Upper bound for each pre-session check (auth-ban lookup, connection filter). */
const PRE_SESSION_TIMEOUT_MS = 30_000;

export const SMTP_BLOCKED_REPLY = '554 5.7.1 Access denied — your IP address is blocked\r\n';

/**
 * Refuses a connection before the session starts: reply, half-close, and destroy
 * after `graceMs`. 10.10.8: `end()` alone is not enough — nothing reads a
 * pre-session socket, so on Linux a peer that resets never surfaces as 'close',
 * the fd stays open and the connection-limit slots it holds are never released.
 */
export function refuseConnection(socket: net.Socket, reply: string | null, graceMs = 2000): void {
  if (reply && socket.writable) socket.write(reply);
  socket.end();
  setTimeout(() => socket.destroy(), graceMs).unref();
}

export function createSmtpServer(config: SmtpSessionConfig, implicitTls = false, guard: ConnectGuard = connectGuard): SmtpServerHandle {
  function onConnection(socket: net.Socket): void {
    const ip = socket.remoteAddress ?? '0.0.0.0';

    socket.on('error', (err) => {
      log.debug({ ip, err }, 'Pre-session socket error');
    });

    // 0a. 10.5: permanent block list (plaintext listeners; 465 is refused on the raw socket below).
    //     10.5 review: inbound MX (port 25, no AUTH required) applies manual entries only —
    //     an automatic repeat-offender entry must never bounce mail with a permanent 554.
    if (guard.isBlocked(ip, config.requireAuth ? 'client' : 'mx')) {
      refuseConnection(socket, SMTP_BLOCKED_REPLY);
      guard.refused(ip, 'smtp', 'blocked', { port: socket.localPort ?? 0 });
      return;
    }

    // ── IP-Level-Checks (synchron + async) ─────────────────────────────────
    // Submission listeners (requireAuth: 587/465) and private/loopback clients are
    // exempt from the global cap; the BCP per-IP cap is for port 25 only (connectionCaps).
    const caps = connectionCaps({
      submission: config.requireAuth,
      ip,
      maxConnections: config.maxConnections,
      maxConnectionsPerIp: config.maxConnectionsPerIp,
    });

    // 0. Per-IP connection limit + new-connection rate (in-memory, synchronous).
    //    First, so a refused socket never holds a global slot. Implicit TLS (465)
    //    counts on the raw socket before the handshake instead (below).
    const trackIp = !implicitTls;
    if (trackIp && !checkAndTrackConnection(ip, Date.now(), caps.perIp)) {
      refuseConnection(socket, '421 4.7.1 Too many connections from your IP\r\n');
      publishConnectionLimitEvent(ip, { reason: 'connection_limit', port: (socket.localPort ?? 0) });
      return;
    }

    // 1. Global connection limit for inbound MX traffic (SmtpSettings.maxConnections)
    if (caps.global !== null && !acquireGlobalSlot(caps.global)) {
      if (trackIp) releaseConnection(ip);
      refuseConnection(socket, '421 4.3.2 Too many connections, try again later\r\n');
      return;
    }

    // Both slots are held: release them on socket close
    socket.once('close', () => {
      if (trackIp) releaseConnection(ip);
      if (caps.global !== null) releaseGlobalSlot();
    });

    // 10.10.8: each pre-session check is bounded. Nothing reads the socket while they
    // run, so a hanging Redis or filter call would otherwise hold the slots forever.
    let checkTimer: NodeJS.Timeout | undefined;
    const armCheckTimer = (): void => {
      clearTimeout(checkTimer);
      checkTimer = setTimeout(() => {
        log.warn({ ip }, 'Pre-session check timed out — refusing connection');
        refuseConnection(socket, '421 4.4.2 Temporary failure, try again later\r\n');
      }, PRE_SESSION_TIMEOUT_MS);
      checkTimer.unref();
    };
    /** Stops the timer; false when the socket was refused or closed meanwhile. */
    const stillOpen = (): boolean => { clearTimeout(checkTimer); return !socket.destroyed && socket.writable; };
    socket.once('close', () => clearTimeout(checkTimer));

    // 2. Auth-ban check (Redis, async) — runs before onConnect handler
    armCheckTimer();
    isAuthBanned(ip)
      .then((banned) => {
        if (!stillOpen()) return;
        if (banned) {
          refuseConnection(socket, '421 4.7.1 Your IP is temporarily blocked due to too many failed authentication attempts\r\n');
          guard.refused(ip, 'smtp', 'locked', { port: socket.localPort ?? 0 });
          return;
        }
        // 10.2: the connect-stage verdict travels with the session into the message trace.
        const connectedAt = new Date();
        const notes: TraceStage[] = [];
        armCheckTimer();
        return config.handlers.onConnect(ip, (n) => { if (notes.length < 4) notes.push(n); }).then((allowed) => {
          if (!stillOpen()) return;
          if (!allowed) {
            refuseConnection(socket, '421 4.7.1 Access denied\r\n');
            log.info({ ip }, 'Connection rejected by onConnect');
            return;
          }
          new SmtpSession(socket, config, { connectedAt, connectNotes: notes }).start();
        });
      })
      .catch((err) => {
        if (!stillOpen()) return;
        log.error({ ip, err }, 'onConnect handler threw — rejecting connection');
        refuseConnection(socket, '421 4.3.0 Temporary failure\r\n');
      });
  }

  let server: net.Server | tls.Server;

  if (implicitTls) {
    if (!config.tls) {
      throw new Error('createSmtpServer: implicitTls=true but config.tls is not set');
    }
    // TLS 1.2+ unless this listener allows old clients (TLS 1.0/1.1).
    // A silent client may hold the handshake for 10 s, not Node's default 120 s.
    server = tls.createServer({ ...tlsServerOptions(config.tls, config.allowLegacyTls === true), handshakeTimeout: 10_000 }, onConnection);
    // 10.5: a blocked IP is dropped on the raw TCP socket — before the TLS handshake.
    server.on('connection', (raw: net.Socket) => {
      if (guard.isBlocked(raw.remoteAddress, config.requireAuth ? 'client' : 'mx')) {
        raw.destroy();
        guard.refused(raw.remoteAddress, 'smtp', 'blocked', { port: raw.localPort ?? 0 });
        return;
      }
      // The per-IP limit is checked here too, so handshakes cannot pile up (no 421 before TLS).
      const ip = raw.remoteAddress ?? '0.0.0.0';
      const { perIp } = connectionCaps({ submission: config.requireAuth, ip, maxConnectionsPerIp: config.maxConnectionsPerIp });
      if (!checkAndTrackConnection(ip, Date.now(), perIp)) {
        raw.destroy();
        publishConnectionLimitEvent(ip, { reason: 'connection_limit', port: raw.localPort ?? 0 });
        return;
      }
      raw.once('close', () => releaseConnection(ip));
    });
    // 9.3: handshake failures on 465 (e.g. the client rejects the certificate)
    server.on('tlsClientError', (err: Error, s: tls.TLSSocket) => {
      logTlsSocketError(log, err, { service: 'SMTP', ip: s.remoteAddress, port: s.localPort });
    });
  } else {
    server = net.createServer(onConnection);
  }

  return {
    get server() {
      return server;
    },
    listen(port: number, cb?: () => void): void {
      server.listen(port, '0.0.0.0', cb);
    },
    close(cb?: () => void): void {
      server.close(cb);
    },
  };
}
