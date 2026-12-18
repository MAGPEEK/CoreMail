/**
 * v7.1.0: JMAP push connections end after a credential change.
 *  - WebSocket: close code 1008 ("Credentials changed …"), no further requests;
 *  - EventSource: the stream ends (the reconnect then fails with 401);
 *  - Basic + app password: only connections with THAT app password end;
 *  - Bearer: follows the web session (session revoked / revoke-all mark), the
 *    session that changed the password keeps its connection;
 *  - other users and neutral events are left alone;
 *  - 9.4: JMAP switched off → WebSockets (Basic and Bearer) close with 1008
 *    "JMAP access has been disabled…", new upgrades/requests get 403.
 * Loopback HTTP server, fake Prisma, no Redis.
 * Run: node --import tsx --import ./src/test-env.ts --test src/push/live.test.ts
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { fakeProtocolPolicies } from '@coremail/storage/auth/testing';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

process.env['LOG_LEVEL'] ??= 'error';

const user = (id: string, email: string) => ({
  id, email, displayName: id, domainId: 'd1', role: 'USER', active: true,
  passwordHash: 'hash:secret', authSource: 'LOCAL', mailbox: null, mfa: null,
});
const users = [user('u1', 'bob@example.com'), user('u2', 'carol@example.com'), user('u3', 'dave@example.com')];
/** 9.4: ProtocolPolicy rows (protocol switches). */
const policies: Array<Record<string, unknown>> = [];
const sharedGrants = new Map<string, string[]>();
(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  ...fakeProtocolPolicies(policies),
  user: {
    findUnique: async () => null, // 10.6: the MFA policy lookup (unknown account → nothing enforced here)
    findFirst: async ({ where }: { where: { email?: string; id?: string } }) =>
      users.find((u) => (where.email ? u.email === where.email : u.id === where.id)) ?? null,
  },
  appPassword: {
    findMany: async ({ where }: { where: { userId: string } }) => (where.userId === 'u1'
      ? [{ id: 'ap1', userId: 'u1', hash: 'hash:A111-B111-C111-D111' }, { id: 'ap2', userId: 'u1', hash: 'hash:A222-B222-C222-D222' }] : []),
    update: async () => ({}),
  },
  domain: { findFirst: async () => ({ name: 'example.com' }) },
  serverSettings: { findUnique: async () => ({ jmapEnabled: true }) },
  mailbox: { findFirst: async () => null, findUnique: async () => ({ highestModSeq: 0n }) },
  // 10.12.1: FULL_ACCESS Shared Mailbox grants (userId → box ids) for the EventSource account tests
  sharedMailboxPerm: {
    findMany: async ({ where }: { where: { userId: string; permission: string | { in: string[] } } }) =>
      (typeof where.permission === 'string' ? [] : sharedGrants.get(where.userId) ?? []).map((box) => ({
        permission: 'FULL_ACCESS', autoMap: true, sharedMailboxId: box,
        sharedMailbox: { id: box, email: `${box}@example.com`, displayName: box, active: true, mailbox: { id: `mb-${box}` } },
      })),
  },
  mailboxDelegate: { findMany: async () => [] },
  message: { aggregate: async () => ({ _max: { modSeq: null, createdAt: null }, _count: { _all: 0 } }) },
  folder: { findMany: async () => [] },
};
const kv = new Map<string, string>();
(globalThis as Record<string, unknown>)['__authRedis'] = {
  async get(k: string) { return kv.get(k) ?? null; },
  async setex(k: string, _s: number, v: string) { kv.set(k, v); return 'OK'; },
};

const core = await import('@coremail/core');
const storage = await import('@coremail/storage');
(globalThis as Record<string, unknown>)['__mailAuthRedis'] = storage.createMemoryAuthRedis();
storage.configureMailAuth({
  verifyPassword: async (p: string, h: string) => h === `hash:${p}`,
  dummyHash: async () => 'hash:\0dummy',
  limits: { accountMaxFailures: 1000, ipMaxFailures: 1000 },
});
const express = (await import('express')).default;
const { WebSocket } = await import('ws');
const { jmapAuthMiddleware } = await import('../auth.js');
const { attachWebSocket } = await import('./websocket.js');
const { eventSourceHandler } = await import('./eventsource.js');
const { jmapLiveConnections, WS_CLOSE_CREDENTIALS_CHANGED } = await import('./live.js');
const { changeBus } = await import('./bus.js');

jmapLiveConnections.attachInvalidation();
const publish = (event: Parameters<typeof core.publishAuthInvalidation>[0]) => core.publishAuthInvalidation(event, { redis: null });

const app = express();
app.get('/jmap/eventsource', jmapAuthMiddleware, eventSourceHandler);
const server = http.createServer(app);
attachWebSocket(server);
server.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const port = (server.address() as AddressInfo).port;
after(() => { server.closeAllConnections(); server.close(); });

const basic = (login: string, pw: string) => `Basic ${Buffer.from(`${login}:${pw}`).toString('base64')}`;
const bearer = (sub: string, sessionId: string) => `Bearer ${core.signAccessToken({
  sub, email: `${sub}@example.com`, role: 'USER', domainId: 'd1', sessionId, mfaVerified: false,
})}`;

interface WsConn { ws: InstanceType<typeof WebSocket>; closed: Promise<{ code: number; reason: string }> }
async function openWs(authorization: string): Promise<WsConn> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/jmap/ws`, 'jmap', { headers: { authorization } });
  const closed = new Promise<{ code: number; reason: string }>((r) => ws.once('close', (code, reason) => r({ code, reason: reason.toString() })));
  await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
  return { ws, closed };
}
async function stillOpen(c: WsConn, ms = 100): Promise<boolean> {
  return Promise.race([c.closed.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), ms))]);
}
async function expectClosedByChange(c: WsConn): Promise<void> {
  const { code, reason } = await c.closed;
  assert.equal(code, WS_CLOSE_CREDENTIALS_CHANGED);
  assert.match(reason, /Credentials changed/);
}

describe('JMAP WebSocket after credential changes', () => {
  for (const reason of ['password-change', 'password-reset', 'admin-password-reset', 'mfa-change', 'deactivated', 'deleted'] as const) {
    test(`${reason}: Basic (password) WebSocket closes with 1008, another user's stays`, async () => {
      const bob = await openWs(basic('bob@example.com', 'secret'));
      const carol = await openWs(basic('carol@example.com', 'secret'));
      await publish({ userId: 'u1', reason });
      await expectClosedByChange(bob);
      assert.equal(await stillOpen(carol), true);
      carol.ws.close();
    });
  }

  test('app password revoked: only the WebSocket with that app password closes', async () => {
    const one = await openWs(basic('bob@example.com', 'A111-B111-C111-D111'));
    const two = await openWs(basic('bob@example.com', 'A222-B222-C222-D222'));
    await publish({ userId: 'u1', reason: 'app-password-revoked', appPasswordId: 'ap1' });
    await expectClosedByChange(one);
    assert.equal(await stillOpen(two), true);
    // MFA enabled: app-password connections stay as well.
    await publish({ userId: 'u1', reason: 'mfa-change' });
    assert.equal(await stillOpen(two), true);
    two.ws.close();
  });

  test('Bearer WebSocket follows its web session', async () => {
    const s1 = await openWs(bearer('u1', 's1'));
    const s2 = await openWs(bearer('u1', 's2'));
    const s3 = await openWs(bearer('u1', 's3'));
    await publish({ userId: 'u1', reason: 'mfa-change' });           // web sessions stay valid
    await publish({ userId: 'u1', reason: 'app-password-revoked' });
    assert.equal(await stillOpen(s1), true);
    await publish({ userId: 'u1', reason: 'sessions-revoked', sessionIds: ['s2'] }); // logout of s2
    await expectClosedByChange(s2);
    assert.equal(await stillOpen(s1), true);
    // Password change from session s1: every other session ends, s1 stays.
    await publish({ userId: 'u1', reason: 'password-change', revokeBefore: { before: Math.floor(Date.now() / 1000) + 5, except: 's1', expires: Date.now() + 60_000 } });
    await expectClosedByChange(s3);
    assert.equal(await stillOpen(s1), true);
    // Role change revokes all web sessions (v7.1.0) → s1 ends too.
    await publish({ userId: 'u1', reason: 'role-change', revokeBefore: { before: Math.floor(Date.now() / 1000) + 5, except: null, expires: Date.now() + 60_000 } });
    await expectClosedByChange(s1);
  });

  test('neutral events keep the WebSocket open', async () => {
    const bob = await openWs(basic('bob@example.com', 'secret'));
    for (const reason of ['role-change', 'app-password-created', 'reactivated'] as const) await publish({ userId: 'u1', reason });
    await publish({ userId: 'u1', reason: 'sessions-revoked', sessionIds: ['web'] });
    assert.equal(await stillOpen(bob), true);
    bob.ws.close();
    await bob.closed;
    for (let i = 0; i < 20 && jmapLiveConnections.count('u1') > 0; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(jmapLiveConnections.count('u1'), 0, 'closed connections leave the registry');
  });
});

describe('JMAP EventSource after credential changes', () => {
  async function openEs(authorization: string): Promise<{ ended: Promise<void>; abort: () => void }> {
    const ctrl = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/jmap/eventsource?types=*&closeafter=no&ping=0`, { headers: { authorization }, signal: ctrl.signal });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const ended = (async () => { try { for (;;) { const { done } = await reader.read(); if (done) return; } } catch { /* aborted */ } })();
    return { ended, abort: () => ctrl.abort() };
  }
  const pendingFor = (p: Promise<void>, ms = 100) =>
    Promise.race([p.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), ms))]);

  test('password reset ends the stream; another user\'s stream continues', async () => {
    const bob = await openEs(basic('bob@example.com', 'secret'));
    const carol = await openEs(basic('carol@example.com', 'secret'));
    await publish({ userId: 'u1', reason: 'password-reset' });
    await bob.ended;
    assert.equal(await pendingFor(carol.ended), true);
    carol.abort();
  });

  test('app password revoked: only the stream with that app password ends', async () => {
    const one = await openEs(basic('bob@example.com', 'A111-B111-C111-D111'));
    const two = await openEs(basic('bob@example.com', 'A222-B222-C222-D222'));
    await publish({ userId: 'u1', reason: 'app-password-revoked', appPasswordId: 'ap1' });
    await one.ended;
    assert.equal(await pendingFor(two.ended), true);
    two.abort();
  });

  test('10.12.1: a revoked account\'s state changes stop; a newly granted one is pushed after its permission-change', async () => {
    sharedGrants.set('u2', ['team']);
    const ctrl = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/jmap/eventsource?types=*&closeafter=no&ping=0`, { headers: { authorization: basic('carol@example.com', 'secret') }, signal: ctrl.signal });
    assert.equal(res.status, 200);
    let text = '';
    const reader = res.body!.getReader();
    void (async () => { try { for (;;) { const { done, value } = await reader.read(); if (done) return; text += Buffer.from(value).toString(); } } catch { /* aborted */ } })();
    const states = async (accountId: string): Promise<string[]> => {
      changeBus.emit('change', accountId);
      await new Promise((r) => setTimeout(r, 450)); // the 300 ms flush debounce
      const frames = text.split('\n\n').filter((f) => f.startsWith('event: state'));
      text = '';
      return frames.flatMap((f) => Object.keys((JSON.parse(f.slice(f.indexOf('data: ') + 6)) as { changed: Record<string, unknown> }).changed));
    };
    try {
      assert.deepEqual(await states('shared-team'), ['shared-team']);
      // revoked: the admin API publishes permission-change to the grantee (also for an owner's deactivation)
      sharedGrants.set('u2', []);
      await publish({ userId: 'u2', reason: 'permission-change' });
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(await states('shared-team'), []);
      sharedGrants.set('u2', ['sales']);
      assert.deepEqual(await states('shared-sales'), [], 'not yet known to the stream');
      await publish({ userId: 'u2', reason: 'permission-change' });
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(await states('shared-sales'), ['shared-sales']);
    } finally {
      sharedGrants.clear();
      ctrl.abort();
    }
  });
});

describe('JMAP protocol switch (9.4)', () => {
  // carol (u2): bob's web sessions were revoked by the tests above.
  test('JMAP off: Basic and Bearer WebSockets close, new upgrades and requests get 403; inherit → works', async () => {
    const pw = await openWs(basic('carol@example.com', 'secret'));
    const web = await openWs(bearer('u2', 'c1'));
    const bob = await openWs(basic('bob@example.com', 'A222-B222-C222-D222'));
    policies.push({ id: 'p-u2', userId: 'u2', domainId: null, jmap: 'OFF' });
    try {
      // What @coremail/storage updateProtocolSettings() publishes for carol.
      await publish({ userId: 'u2', reason: 'protocol-access-change', disabledProtocols: ['jmap', 'mapi'] });
      for (const c of [pw, web]) {
        const { code, reason } = await c.closed;
        assert.equal(code, WS_CLOSE_CREDENTIALS_CHANGED);
        assert.equal(reason, 'JMAP access has been disabled for this account');
      }
      assert.equal(await stillOpen(bob), true);
      await assert.rejects(openWs(basic('carol@example.com', 'secret')), /Unexpected server response: 403/);
      const es = await fetch(`http://127.0.0.1:${port}/jmap/eventsource?types=*&closeafter=no&ping=0`, { headers: { authorization: bearer('u2', 'c1') } });
      assert.equal(es.status, 403);
      const wrong = await fetch(`http://127.0.0.1:${port}/jmap/eventsource`, { headers: { authorization: basic('carol@example.com', 'nope') } });
      assert.equal(wrong.status, 401, 'a wrong password never learns the switch');
    } finally {
      policies.length = 0;
      bob.ws.close();
    }
    await publish({ userId: 'u2', reason: 'protocol-access-change', disabledProtocols: ['mapi'] });
    const again = await openWs(basic('carol@example.com', 'secret'));
    again.ws.close();
  });
});

test('10.9.6: WebSocket push drops changes of accounts the user does not see without resolving accounts', async () => {
  const { changeBus } = await import('./bus.js');
  const fake = (globalThis as Record<string, Record<string, { findMany: (...a: unknown[]) => Promise<unknown[]> }>>)['__prisma']!;
  const original = fake['sharedMailboxPerm']!.findMany;
  let lookups = 0;
  fake['sharedMailboxPerm']!.findMany = async (...a: unknown[]) => { lookups++; return original(...a); };
  const c = await openWs(basic('bob@example.com', 'secret'));
  try {
    const answered = new Promise((r) => c.ws.once('message', r));
    c.ws.send(JSON.stringify({ '@type': 'WebSocketPushEnable', dataTypes: null, pushState: 'x' }));
    await answered; // the StateChange for pushState: accounts resolved once
    const before = lookups;
    for (let i = 0; i < 20; i++) changeBus.emit('change', `other-${i}`);
    await new Promise((r) => setTimeout(r, 450)); // past the 300 ms flush delay
    assert.equal(lookups, before, 'no account lookup for foreign changes');
  } finally {
    c.ws.close();
    fake['sharedMailboxPerm']!.findMany = original;
  }
});

const { pushConnectionGate, MAX_PUSH_CONNECTIONS } = await import('../request-limits.js');
describe('10.10.11: push connection limits', () => {
  const dave = basic('dave@example.com', 'secret');
  const es = () => fetch(`http://127.0.0.1:${port}/jmap/eventsource?types=*&closeafter=no&ping=0`, { headers: { authorization: dave } });
  const until = async (cond: () => boolean): Promise<void> => {
    for (let i = 0; i < 80 && !cond(); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(cond());
  };

  test('at most 10 push connections per user (EventSource + WebSocket); a closed one frees its slot', async () => {
    assert.equal(MAX_PUSH_CONNECTIONS, 10);
    const sockets: WsConn[] = [];
    const streams: Response[] = [];
    try {
      for (let i = 0; i < 5; i++) sockets.push(await openWs(dave));
      for (let i = 0; i < 5; i++) { const r = await es(); assert.equal(r.status, 200); streams.push(r); }
      assert.equal(pushConnectionGate.count('u3'), 10);
      const over = await es();
      assert.equal(over.status, 429);
      assert.equal(((await over.json()) as { type: string }).type, 'urn:ietf:params:jmap:error:limit');
      await assert.rejects(openWs(dave), /Unexpected server response: 429/);
      // another user is not affected
      const carol = await openWs(basic('carol@example.com', 'secret'));
      carol.ws.close();
      // one closes → a new one is accepted
      sockets.pop()!.ws.close();
      await until(() => pushConnectionGate.count('u3') === 9);
      sockets.push(await openWs(dave));
      await streams.pop()!.body!.cancel();
      await until(() => pushConnectionGate.count('u3') === 9);
      const again = await es();
      assert.equal(again.status, 200);
      streams.push(again);
    } finally {
      for (const s of sockets) s.ws.close();
      for (const s of streams) await s.body!.cancel().catch(() => undefined);
    }
    await until(() => pushConnectionGate.count('u3') === 0);
  });

  test('a WebSocket that does not answer the ping is terminated after two heartbeats and cleaned up', async () => {
    const srv = http.createServer();
    attachWebSocket(srv, async () => [], '/jmap/ws', 50);
    srv.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    try {
      const url = `ws://127.0.0.1:${(srv.address() as AddressInfo).port}/jmap/ws`;
      const started = Date.now();
      const dead = new WebSocket(url, 'jmap', { headers: { authorization: dave }, autoPong: false });
      const live = new WebSocket(url, 'jmap', { headers: { authorization: dave } });
      const closed = new Promise<number>((r) => dead.once('close', (code) => r(code)));
      await Promise.all([dead, live].map((w) => new Promise((r, j) => { w.once('open', r); w.once('error', j); })));
      assert.equal(await closed, 1006, 'terminated, no close frame');
      assert.ok(Date.now() - started >= 90, 'not before the second tick');
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(live.readyState, WebSocket.OPEN, 'a peer that answers stays');
      live.close();
      await until(() => pushConnectionGate.count('u3') === 0 && jmapLiveConnections.count('u3') === 0);
    } finally {
      srv.closeAllConnections();
      srv.close();
    }
  });
});
