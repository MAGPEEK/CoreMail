/**
 * EventSource push (RFC 8620 §7.3): GET /jmap/eventsource?types=…&closeafter=…&ping=…
 *
 * 10.12.1: the accounts are resolved again on every flush (a revoked account's
 * state changes stop, as on the WebSocket) and on a `permission-change` of the
 * user (a newly granted account is pushed without a reconnect).
 */
import type { Request, Response } from 'express';
import { createLogger, onAuthInvalidation } from '@coremail/core';
import { resolveAccounts } from '../accounts.js';
import { accountsOf, buildStateChange, changeBus } from './bus.js';
import { registerPushConnection } from './live.js';
import { MAX_PUSH_CONNECTIONS, pushConnectionGate } from '../request-limits.js';

const log = createLogger('jmap:eventsource');

export async function eventSourceHandler(req: Request, res: Response): Promise<void> {
  const user = req.jmapUser!;
  const release = pushConnectionGate.tryAcquire(user.userId, MAX_PUSH_CONNECTIONS);
  if (!release) {
    res.status(429).type('application/problem+json').send(JSON.stringify({
      type: 'urn:ietf:params:jmap:error:limit', status: 429, limit: 'maxPushConnections', detail: 'Too many push connections',
    }));
    return;
  }
  res.once('close', release); // every end of the stream (client gone, closeafter, credential change, error)
  if (req.socket.destroyed) { release(); return; } // client left during authentication: 'close' already fired
  /** Accounts of the user at the last resolution: changes of other accounts are dropped without a query (10.9.6). */
  let mineIds = new Set<string>();
  const refresh = async (): Promise<Array<{ accountId: string; mailboxId: string | null }>> => {
    const mine = accountsOf(await resolveAccounts(user));
    mineIds = new Set(mine.map((a) => a.accountId));
    return mine;
  };
  await refresh();

  const typesParam = String(req.query['types'] ?? '*');
  const types = typesParam === '*' || !typesParam ? undefined : new Set(typesParam.split(',').map((t) => t.trim()).filter(Boolean));
  const closeAfterState = String(req.query['closeafter'] ?? 'no') === 'state';
  const pingSec = Math.min(300, Math.max(0, parseInt(String(req.query['ping'] ?? '0'), 10) || 0));

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  let timer: NodeJS.Timeout | null = null;
  const dirty = new Set<string>();
  const flush = async (): Promise<void> => {
    timer = null;
    const ids = new Set(dirty);
    dirty.clear();
    if (!ids.size) return;
    const list = (await refresh()).filter((a) => ids.has(a.accountId));
    if (!list.length) return;
    const change = await buildStateChange(list, types);
    if (!Object.keys(change.changed).length) return;
    res.write(`event: state\nid: ${change.pushState}\ndata: ${JSON.stringify(change)}\n\n`);
    if (closeAfterState) cleanup();
  };
  const onChange = (accountId: string): void => {
    if (!mineIds.has(accountId)) return;
    dirty.add(accountId);
    if (!timer) timer = setTimeout(() => void flush().catch((err) => log.warn({ err }, 'flush')), 300);
  };
  changeBus.on('change', onChange);

  const ping = pingSec > 0 ? setInterval(() => res.write(`event: ping\ndata: {"interval":${pingSec}}\n\n`), pingSec * 1000) : null;

  // v7.1.0: the stream ends when its credentials become invalid (the client's
  // reconnect then fails with 401).
  const unregister = registerPushConnection(user, () => cleanup());
  const unwatchGrants = onAuthInvalidation((e) => {
    if (e.userId === user.userId && e.reason === 'permission-change') void refresh().catch((err) => log.warn({ err }, 'accounts refresh'));
  });
  const cleanup = (): void => {
    unregister();
    unwatchGrants();
    changeBus.off('change', onChange);
    if (ping) clearInterval(ping);
    if (timer) clearTimeout(timer);
    if (!res.writableEnded) res.end();
  };
  req.on('close', cleanup);
  log.debug({ userId: user.userId, types: typesParam }, 'EventSource connected');
}
