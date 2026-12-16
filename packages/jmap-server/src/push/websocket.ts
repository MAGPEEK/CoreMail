/**
 * JMAP over WebSocket (RFC 8887): subprotocol "jmap", request/response
 * framing with "@type", RequestError, push via WebSocketPushEnable/Disable.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { createLogger } from '@coremail/core';
import { clientIpInfoFromRequest } from '@coremail/storage';
import { authenticateCredentials, JmapDisabledError } from '../auth.js';
import { isWsOriginAllowed } from '../cors.js';
import { resolveAccounts } from '../accounts.js';
import { parseRequest, processRequest } from '../dispatcher.js';
import { RequestError } from '../errors.js';
import { sessionStateFor } from '../session.js';
import { isJmapEnabled } from '../feature-flag.js';
import { LIMITS } from '../settings.js';
import { apiRequestGate, limitError, MAX_PUSH_CONNECTIONS, pushConnectionGate } from '../request-limits.js';
import { accountsOf, buildStateChange, changeBus } from './bus.js';
import { registerPushConnection, WS_CLOSE_CREDENTIALS_CHANGED, wsCloseReason } from './live.js';
import type { JmapUser, JsonObject } from '../types.js';

const log = createLogger('jmap:ws');

export function attachWebSocket(
  server: Server,
  allowedOrigins: () => Promise<string[]> = async () => [],
  path = '/jmap/ws',
  heartbeatMs = 30_000,
): void {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: LIMITS.maxSizeRequest,
    handleProtocols: (protocols) => (protocols.has('jmap') ? 'jmap' : false),
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== path) return; // ignore other upgrades (socket stays open for other handlers)
    void (async () => {
      if (!(await isJmapEnabled())) { socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); return; }
      // An empty query token counts as absent (it must neither authenticate nor
      // lift the Origin check).
      const token = (url.searchParams.get('access_token') ?? url.searchParams.get('token') ?? '').trim() || undefined;
      const authorization = req.headers.authorization;
      if (!isWsOriginAllowed(req.headers.origin, await allowedOrigins(), { authorization, queryToken: token })) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      let user: JmapUser | null;
      try {
        // 10.5 review: the gateway marks a forwarded IP it could verify (IP_VERIFIED_HEADER)
        const client = clientIpInfoFromRequest(req.socket.remoteAddress, req.headers);
        user = await authenticateCredentials(authorization ?? '', token, client.ip, client.trusted);
      } catch (err) {
        if (!(err instanceof JmapDisabledError)) throw err;
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); // 9.4: JMAP switched off for the account
        socket.destroy();
        return;
      }
      if (!user) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="CoreMail JMAP", Bearer realm="CoreMail JMAP"\r\n\r\n');
        socket.destroy();
        return;
      }
      const release = pushConnectionGate.tryAcquire(user.userId, MAX_PUSH_CONNECTIONS);
      if (!release) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
        return;
      }
      socket.once('close', release); // also when handleUpgrade aborts without a connection
      if (socket.destroyed) release(); // reset during authentication: 'close' already fired
      wss.handleUpgrade(req, socket, head, (ws) => handleConnection(ws, user, heartbeatMs));
    })().catch((err) => { log.error({ err }, 'WS upgrade failed'); socket.destroy(); });
  });
}

function handleConnection(ws: WebSocket, user: JmapUser, heartbeatMs: number): void {
  let pushTypes: Set<string> | undefined;
  let pushEnabled = false;
  /** Accounts of the user when push was enabled — 10.9.6: changes of other accounts are dropped without a query. */
  let mine = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  const dirty = new Set<string>();

  const send = (obj: unknown): void => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };

  const flush = async (): Promise<void> => {
    timer = null;
    if (!pushEnabled) return;
    const accounts = await resolveAccounts(user);
    const list = accountsOf(accounts).filter((a) => dirty.has(a.accountId));
    dirty.clear();
    if (!list.length) return;
    const change = await buildStateChange(list, pushTypes);
    if (Object.keys(change.changed).length) send(change);
  };
  const onChange = (accountId: string): void => {
    if (!pushEnabled || !mine.has(accountId)) return;
    dirty.add(accountId);
    if (!timer) timer = setTimeout(() => void flush().catch((err) => log.warn({ err }, 'ws flush')), 300);
  };
  changeBus.on('change', onChange);

  let ticks = Math.floor(Math.random() * 10); // jitter: reconnect storms do not refresh in step
  // 10.10.11: a peer that missed the last pong (gone without a close) is cut off; terminate → 'close' cleans up
  let isAlive = true;
  ws.on('pong', () => { isAlive = true; });
  const alive = setInterval(() => {
    if (ws.readyState !== ws.OPEN) return;
    if (!isAlive) { ws.terminate(); return; }
    isAlive = false;
    ws.ping();
    // 10.9.7: a mailbox shared with the user meanwhile is pushed within ~5 min, without a reconnect
    if (pushEnabled && ++ticks % 10 === 0) void resolveAccounts(user).then((a) => { mine = new Set(a.keys()); }).catch((err) => log.warn({ err }, 'ws accounts refresh'));
  }, heartbeatMs);

  // v7.1.0: the connection ends when its credentials become invalid.
  let revoked = false;
  const unregister = registerPushConnection(user, (event) => {
    revoked = true;
    pushEnabled = false;
    ws.close(WS_CLOSE_CREDENTIALS_CHANGED, wsCloseReason(event));
    // A peer that does not answer the close handshake is cut off.
    setTimeout(() => ws.terminate(), 5000).unref();
  });

  ws.on('message', (data) => {
    if (revoked) return; // nothing runs on revoked credentials
    void (async () => {
      let msg: JsonObject;
      try {
        msg = JSON.parse(data.toString()) as JsonObject;
        if (!msg || typeof msg !== 'object') throw new Error('not an object');
      } catch {
        send({ '@type': 'RequestError', requestId: null, type: 'urn:ietf:params:jmap:error:notJSON', status: 400, detail: 'Message is not valid JSON' });
        return;
      }
      const requestId = typeof msg['id'] === 'string' ? msg['id'] : null;
      switch (msg['@type']) {
        case 'Request': {
          // v8.1: maxConcurrentRequests is shared with HTTP /jmap/api (per user).
          const release = apiRequestGate.tryAcquire(user.userId, LIMITS.maxConcurrentRequests);
          if (!release) {
            send({ '@type': 'RequestError', requestId, ...limitError('maxConcurrentRequests').toJson() });
            return;
          }
          try {
            const req = parseRequest({ using: msg['using'], methodCalls: msg['methodCalls'], ...(msg['createdIds'] ? { createdIds: msg['createdIds'] } : {}) });
            const accounts = await resolveAccounts(user);
            const resp = await processRequest(req, user, accounts, sessionStateFor(accounts));
            send({ '@type': 'Response', requestId, ...resp });
          } catch (err) {
            if (err instanceof RequestError) send({ '@type': 'RequestError', requestId, ...err.toJson() });
            else { log.error({ err }, 'WS request failed'); send({ '@type': 'RequestError', requestId, type: 'urn:ietf:params:jmap:error:serverFail', status: 500 }); }
          } finally {
            release();
          }
          return;
        }
        case 'WebSocketPushEnable': {
          const dt = msg['dataTypes'];
          pushTypes = Array.isArray(dt) && dt.length ? new Set((dt as unknown[]).map(String)) : undefined;
          const accounts = await resolveAccounts(user);
          mine = new Set(accounts.keys());
          pushEnabled = !revoked;
          // pushState: client has state → send the current StateChange immediately
          if (typeof msg['pushState'] === 'string') send(await buildStateChange(accountsOf(accounts), pushTypes));
          return;
        }
        case 'WebSocketPushDisable':
          pushEnabled = false;
          return;
        default:
          send({ '@type': 'RequestError', requestId, type: 'urn:ietf:params:jmap:error:notRequest', status: 400, detail: 'Unknown @type' });
      }
    })().catch((err) => log.error({ err }, 'WS message handler error'));
  });

  ws.on('close', () => {
    unregister();
    changeBus.off('change', onChange);
    clearInterval(alive);
    if (timer) clearTimeout(timer);
  });
  ws.on('error', (err) => log.debug({ err }, 'WS error'));
}
