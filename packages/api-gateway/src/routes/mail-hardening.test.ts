/**
 * 8.0.x OWASP wave — route-level regression tests on a loopback Express app:
 *  - requireAuth ignores ?token= (header only); /api/v1/events accepts a
 *    single-use ?ticket= only (10.9.6: ?token= removed)
 *  - PATCH /mail/folders/:id: parent in the caller's mailbox, no cycles
 *  - POST /mail/send: recipient count/syntax, per-user rate limit
 *  - GET /mail/image-proxy: authenticated, SSRF-checked
 * Prisma faked via globalThis.__prisma.
 * Run: node --import tsx --test --test-force-exit src/routes/mail-hardening.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';

setTestEnv();
process.env['MAIL_SEND_RATE_LIMIT'] = '3';

type Row = Record<string, unknown>;
const folders: Record<string, { id: string; name: string; parentId: string | null; mailboxId: string; owner: string }> = {
  inbox: { id: 'inbox', name: 'INBOX', parentId: null, mailboxId: 'mb1', owner: 'u1' },
  a: { id: 'a', name: 'A', parentId: null, mailboxId: 'mb1', owner: 'u1' },
  legacy: { id: 'legacy', name: 'Shared/old', parentId: null, mailboxId: 'mb1', owner: 'u1' },
  b: { id: 'b', name: 'B', parentId: 'a', mailboxId: 'mb1', owner: 'u1' },
  other: { id: 'other', name: 'X', parentId: null, mailboxId: 'mb2', owner: 'u2' },
  rec: { id: 'rec', name: 'Recoverable Items/Deletions', parentId: null, mailboxId: 'mb1', owner: 'u1' },
};
const folderUpdates: Row[] = [];
const fakeDb = installFakePrisma({
  folder: {
    findFirst: (a) => {
      const q = a as { where: { id?: string; mailbox?: { userId?: string }; mailboxId?: string; name?: string } };
      if (q.where.name) return null;
      const f = q.where.id ? folders[q.where.id] : undefined;
      if (!f) return null;
      if (q.where.mailbox?.userId && f.owner !== q.where.mailbox.userId) return null;
      return f;
    },
    findUnique: (a) => { const f = folders[(a as { where: { id: string } }).where.id]; return f ? { parentId: f.parentId, mailboxId: f.mailboxId } : null; },
    update: (a) => { const q = a as { where: { id: string }; data: Row }; folderUpdates.push(q.data); return { ...folders[q.where.id], ...q.data }; },
    updateMany: () => ({ count: 1 }), // 10.10.4: renewFolders on a rename
  },
  mailbox: { findFirst: () => null, update: () => ({ uidNext: 1, highestModSeq: 1n }), updateMany: () => ({ count: 0 }) },
  message: { aggregate: () => ({ _max: { uid: null, modSeq: null } }), updateMany: () => ({ count: 0 }) },
});

const kv = new Map<string, string>();
(globalThis as Record<string, unknown>)['__ticketRedis'] = {
  setex: async (k: string, _s: number, v: string) => { kv.set(k, v); return 'OK'; },
  get: async (k: string) => kv.get(k) ?? null,
  del: async (k: string) => (kv.delete(k) ? 1 : 0),
};
const counters = new Map<string, number>();
(globalThis as Record<string, unknown>)['__rateLimitRedis'] = {
  incr: async (k: string) => { const n = (counters.get(k) ?? 0) + 1; counters.set(k, n); return n; },
  expire: async () => 1,
};
// spam-training lock (SET NX PX + compare-and-delete), shared like Redis across gateway instances
const locks = new Map<string, string>();
const lockTtls: number[] = [];
(globalThis as Record<string, unknown>)['__spamTrainingRedis'] = {
  set: async (k: string, v: string, _px: string, ttl: number) => { lockTtls.push(ttl); if (locks.has(k)) return null; locks.set(k, v); return 'OK'; },
  eval: async (_s: string, _n: number, k: string, v: string) => { if (locks.get(k) !== v) return 0; locks.delete(k); return 1; },
};

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { mailRouter } = await import('./mail.js');
const { requireAuth, requireSseAuth } = await import('../middleware/auth.js');
const { eventTicketHandler } = await import('../lib/event-tickets.js');

const tok = (sub: string) => core.signAccessToken({ sub, email: `${sub}@ex.com`, role: 'USER', domainId: 'd1', sessionId: `s-${sub}`, mfaVerified: false });

let server: Server;
let base = '';
before(async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(express.json());
  app.post('/api/v1/events/ticket', requireAuth, eventTicketHandler);
  app.get('/api/v1/events', requireSseAuth, (req, res) => { const u = (req as unknown as { apiUser: { userId: string; sessionId?: string } }).apiUser; res.json({ userId: u.userId, sessionId: u.sessionId }); });
  app.use('/api/v1/mail', mailRouter);
  app.use(core.errorMiddleware({ error: () => undefined, warn: () => undefined }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());

async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}): Promise<{ status: number; json: Row }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
  const r = await fetch(`${base}${path}`, { method, headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) });
  const text = await r.text();
  let json: Row = {};
  try { json = JSON.parse(text) as Row; } catch { /* not JSON */ }
  return { status: r.status, json };
}

test('?token= is no longer accepted on regular API routes', async () => {
  const t = tok('u1');
  assert.equal((await call('GET', `/api/v1/mail/folders?token=${encodeURIComponent(t)}`)).status, 401);
  assert.equal((await call('GET', '/api/v1/mail/folders', { token: t })).status, 200);
});

test('SSE: single-use ticket bound to the session; 10.9.6: ?token= is refused', async () => {
  const t = tok('u1');
  assert.equal((await call('POST', '/api/v1/events/ticket')).status, 401, 'ticket needs the Authorization header');
  const issued = await call('POST', '/api/v1/events/ticket', { token: t });
  assert.equal(issued.status, 200);
  const ticket = String(issued.json['ticket']);
  assert.equal(issued.json['expiresIn'], 60);
  const first = await call('GET', `/api/v1/events?ticket=${ticket}`);
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { userId: 'u1', sessionId: 's-u1' });
  assert.equal((await call('GET', `/api/v1/events?ticket=${ticket}`)).status, 401, 'single use');
  assert.equal((await call('GET', '/api/v1/events?ticket=bogus')).status, 401);
  assert.equal((await call('GET', `/api/v1/events?token=${encodeURIComponent(t)}`)).status, 401, 'no access token in the URL');
  assert.equal((await call('GET', '/api/v1/events')).status, 401);

  // a revoked session also invalidates its unredeemed tickets
  const t2 = tok('u3');
  const tk2 = String((await call('POST', '/api/v1/events/ticket', { token: t2 })).json['ticket']);
  const storage = await import('@coremail/storage/auth');
  await storage.markSessionsRevoked(['s-u3'], 'u3');
  assert.equal((await call('GET', `/api/v1/events?ticket=${tk2}`)).status, 401);
});

test('PATCH /mail/folders/:id: parent must be in the own mailbox, no cycles, system folders stay', async () => {
  const t = tok('u1');
  assert.equal((await call('PATCH', '/api/v1/mail/folders/a', { token: t, body: { parentId: 'other' } })).status, 404, 'foreign parent');
  assert.equal((await call('PATCH', '/api/v1/mail/folders/a', { token: t, body: { parentId: 'b' } })).status, 400, 'cycle');
  assert.equal((await call('PATCH', '/api/v1/mail/folders/a', { token: t, body: { parentId: 'a' } })).status, 400, 'self');
  assert.equal((await call('PATCH', '/api/v1/mail/folders/inbox', { token: t, body: { parentId: 'a' } })).status, 400, 'system folder');
  folderUpdates.length = 0;
  assert.equal((await call('PATCH', '/api/v1/mail/folders/b', { token: t, body: { parentId: null } })).status, 200);
  assert.equal((await call('PATCH', '/api/v1/mail/folders/b', { token: t, body: { parentId: 'a' } })).status, 200);
  assert.deepEqual(folderUpdates, [{ parentId: null }, { parentId: 'a' }]);
});

test('9.1: folder names under "Shared/" / "Other Users/" are reserved; renaming away stays possible', async () => {
  const t = tok('u1');
  for (const name of ['Shared/x', 'shared/x', 'Other Users/bob@ex.com', 'OTHER USERS/y']) {
    const c = await call('POST', '/api/v1/mail/folders', { token: t, body: { name } });
    assert.equal(c.status, 400, name);
    assert.equal(c.json['code'], 'RESERVED_FOLDER_NAME', name);
    assert.match(String(c.json['error']), /reserved for shared and delegated mailboxes/);
  }
  folderUpdates.length = 0;
  const r = await call('PATCH', '/api/v1/mail/folders/a', { token: t, body: { name: 'Shared/A' } });
  assert.equal(r.status, 400);
  assert.equal(r.json['code'], 'RESERVED_FOLDER_NAME');
  assert.deepEqual(folderUpdates, []);
  // A legacy folder named "Shared/old" can be renamed away from the prefix.
  const away = await call('PATCH', '/api/v1/mail/folders/legacy', { token: t, body: { name: 'Old shared stuff' } });
  assert.equal(away.status, 200, JSON.stringify(away.json));
  assert.deepEqual(folderUpdates, [{ name: 'Old shared stuff', displayName: 'Old shared stuff' }]);
});

test('"Recoverable Items…" names (skipped by quota and retention) are refused on create and rename', async () => {
  const t = tok('u1');
  for (const name of ['Recoverable Items', 'recoverable items', 'RECOVERABLE ITEMSx']) {
    const c = await call('POST', '/api/v1/mail/folders', { token: t, body: { name } });
    assert.equal(c.status, 400, name);
    assert.equal(c.json['code'], 'RESERVED_FOLDER_NAME', name);
  }
  folderUpdates.length = 0;
  const r = await call('PATCH', '/api/v1/mail/folders/a', { token: t, body: { name: 'Recoverable Items' } });
  assert.equal(r.status, 400);
  assert.match(String(r.json['error']), /reserved for the system/);
  assert.deepEqual(folderUpdates, []);
});

test('POST /mail/send: recipient limits + per-user rate limit', async () => {
  const t = tok('u4');
  const many = Array.from({ length: 501 }, (_, i) => `r${i}@ex.com`);
  const tooMany = await call('POST', '/api/v1/mail/send', { token: t, body: { to: many.slice(0, 300), cc: many.slice(300), subject: 's' } });
  assert.equal(tooMany.status, 400);
  assert.match(String(tooMany.json['error']), /Too many recipients/);
  const bad = await call('POST', '/api/v1/mail/send', { token: t, body: { to: ['ok@ex.com', 'x@y.z\r\nBcc: v@x.com'], subject: 's' } });
  assert.equal(bad.status, 400);
  // limit 3 per window (MAIL_SEND_RATE_LIMIT=3): the 4th request is refused before any processing
  await call('POST', '/api/v1/mail/send', { token: t, body: { to: [], subject: 's' } });
  const limited = await call('POST', '/api/v1/mail/send', { token: t, body: { to: ['a@ex.com'], subject: 's' } });
  assert.equal(limited.status, 429);
  assert.equal(limited.json['code'], 'RATE_LIMITED');
  // other users are not affected
  assert.equal((await call('POST', '/api/v1/mail/send', { token: tok('u5'), body: { to: [], subject: 's' } })).status, 400);
});

test('POST /mail/send: an invalid client references list is a 400 (JSON and multipart field)', async () => {
  const t = tok('u6');
  const crlf = await call('POST', '/api/v1/mail/send', { token: t, body: { to: ['a@ex.com'], subject: 's', references: ['<a@x>\r\nBcc: v@x.com'] } });
  assert.equal(crlf.status, 400);
  assert.match(String(crlf.json['error']), /references/);
  const tooMany = Array.from({ length: 51 }, (_, i) => `<m${i}@x>`).join(' ');
  assert.equal((await call('POST', '/api/v1/mail/send', { token: t, body: { to: ['a@ex.com'], subject: 's', references: tooMany } })).status, 400);
});

test('GET /mail/image-proxy: authenticated and SSRF-checked', async () => {
  assert.equal((await call('GET', '/api/v1/mail/image-proxy?url=https%3A%2F%2Fexample.com%2Fa.png')).status, 401);
  const t = tok('u1');
  assert.equal((await call('GET', `/api/v1/mail/image-proxy?url=${encodeURIComponent('http://127.0.0.1:3000/api')}`, { token: t })).status, 403);
  assert.equal((await call('GET', `/api/v1/mail/image-proxy?url=${encodeURIComponent('file:///etc/passwd')}`, { token: t })).status, 400);
  assert.equal((await call('GET', '/api/v1/mail/image-proxy', { token: t })).status, 400);
});

test('spam training: one running job per user, a second spam/notSpam request is 429 until it ends', async () => {
  const t = tok('u7');
  let release!: () => void;
  const gate = new Promise<null>((r) => { release = () => r(null); });
  const saved = { ...fakeDb.models };
  fakeDb.models['message'] = {
    ...saved['message'],
    findMany: () => [{ id: 'm1', folderId: 'inbox', flags: [], fromAddr: 'x@spam.test' }],
    findFirst: () => gate, // rspamdLearnBatch loads the message: held until release()
  };
  fakeDb.models['mailbox'] = { ...saved['mailbox'], findFirst: () => ({ id: 'mb7' }) };
  fakeDb.models['folder'] = { ...saved['folder'], findFirst: (a) => ((a as { where: { name?: string } }).where.name ? { id: 'sys', name: 'x', mailboxId: 'mb7' } : null) };
  try {
    const first = await call('POST', '/api/v1/mail/messages/bulk', { token: t, body: { ids: ['m1'], action: 'spam' } });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const second = await call('POST', '/api/v1/mail/messages/bulk', { token: t, body: { ids: ['m1'], action: 'notSpam' } });
    assert.deepEqual([second.status, second.json['code']], [429, 'SPAM_TRAINING_RUNNING']);
    assert.ok(locks.has('spam-training:u7'), 'held in Redis (holds across gateway instances)');
    assert.equal(lockTtls[0], 10 * 60_000, 'a crashed training frees the user after 10 min');
    assert.equal((await call('POST', '/api/v1/mail/messages/bulk', { token: tok('u8'), body: { ids: ['m1'], action: 'spam' } })).status, 200, 'other users are not blocked');
    release();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(locks.has('spam-training:u7'), false, 'released when the training ends');
    assert.equal((await call('POST', '/api/v1/mail/messages/bulk', { token: t, body: { ids: ['m1'], action: 'notSpam' } })).status, 200, 'free again');
  } finally {
    release();
    Object.assign(fakeDb.models, saved);
  }
});

test('moving mail into a "Recoverable Items…" folder (bulk and single) is refused: 400, nothing moved', async () => {
  const t = tok('u1');
  const saved = { ...fakeDb.models };
  const moves: unknown[] = [];
  fakeDb.models['message'] = {
    ...saved['message'],
    findMany: () => [{ id: 'm1', folderId: 'inbox', flags: [] }],
    findFirst: () => ({ id: 'm1', folderId: 'inbox', flags: [] }),
    update: (a) => { moves.push(a); return {}; },
  };
  fakeDb.models['mailbox'] = { ...saved['mailbox'], findFirst: () => ({ id: 'mb1' }) };
  try {
    const bulk = await call('POST', '/api/v1/mail/messages/bulk', { token: t, body: { ids: ['m1'], action: 'move', folderId: 'rec' } });
    assert.deepEqual([bulk.status, bulk.json['code']], [400, 'RECOVERABLE_ITEMS_TARGET']);
    const single = await call('PATCH', '/api/v1/mail/messages/m1', { token: t, body: { folderId: 'rec' } });
    assert.deepEqual([single.status, single.json['code']], [400, 'RECOVERABLE_ITEMS_TARGET']);
    assert.deepEqual(moves, []);
    assert.equal((await call('POST', '/api/v1/mail/messages/bulk', { token: t, body: { ids: ['m1'], action: 'move', folderId: 'a' } })).status, 200, 'other folders still work');
  } finally {
    Object.assign(fakeDb.models, saved);
  }
});

// ── Message guards: tombstones, concurrent flag changes, cancel of a scheduled send ──
/** In-memory message rows of mailbox mb1 (folders above) for the tests below. */
function installMessages(rows: Row[], hooks: { onAllocate?: () => void } = {}): { rows: Map<string, Row>; restore: () => void } {
  const map = new Map(rows.map((r) => [String(r['id']), { deletedAt: null, scheduledStatus: null, scheduledJobId: null, modSeq: 1n, uid: 1, ...r }]));
  const match = (m: Row, w: Row = {}): boolean => Object.entries(w).every(([k, v]) => {
    if (k === 'NOT') return !match(m, v as Row);
    if (k === 'folder') return folders[String(m['folderId'])]?.owner === ((v as Row)['mailbox'] as Row | undefined)?.['userId'];
    if (v && typeof v === 'object' && !(v instanceof Date) && 'in' in (v as Row)) return (v as { in: unknown[] }).in.includes(m[k]);
    return (m[k] ?? null) === v;
  });
  const withFolder = (m: Row) => ({ ...m, flags: [...(m['flags'] as string[])], folder: { mailboxId: 'mb1' } });
  const saved = { ...fakeDb.models };
  fakeDb.models['message'] = {
    ...saved['message'],
    findFirst: (a) => { const m = [...map.values()].find((x) => match(x, (a as { where: Row }).where)); return m ? withFolder(m) : null; },
    findMany: (a) => [...map.values()].filter((x) => match(x, (a as { where: Row }).where)).map(withFolder),
    update: (a) => { const q = a as { where: { id: string }; data: Row }; Object.assign(map.get(q.where.id)!, q.data); return map.get(q.where.id); },
    updateMany: (a) => {
      const q = a as { where: Row; data: Row };
      let count = 0;
      for (const m of map.values()) if (match(m, q.where)) { Object.assign(m, q.data); count++; }
      return { count };
    },
  };
  fakeDb.models['mailbox'] = {
    ...saved['mailbox'],
    findFirst: () => ({ id: 'mb1' }),
    update: () => { hooks.onAllocate?.(); return { uidNext: 100, highestModSeq: 5n }; },
  };
  return { rows: map, restore: () => Object.assign(fakeDb.models, saved) };
}

test('an expunged message (tombstone) answers 404 on PATCH, DELETE, snooze, retention tag and bulk — nothing changes', async () => {
  const t = tok('u1');
  const db = installMessages([{ id: 'gone', folderId: 'inbox', flags: [], deletedAt: new Date() }]);
  try {
    assert.equal((await call('PATCH', '/api/v1/mail/messages/gone', { token: t, body: { read: true } })).status, 404);
    assert.equal((await call('PATCH', '/api/v1/mail/messages/gone', { token: t, body: { folderId: 'a' } })).status, 404);
    assert.equal((await call('DELETE', '/api/v1/mail/messages/gone?hard=true', { token: t })).status, 404);
    assert.equal((await call('POST', '/api/v1/mail/messages/gone/snooze', { token: t, body: { until: new Date(Date.now() + 3_600_000).toISOString() } })).status, 404);
    assert.equal((await call('DELETE', '/api/v1/mail/messages/gone/snooze', { token: t })).status, 404);
    assert.equal((await call('PATCH', '/api/v1/mail/messages/gone/retention-tag', { token: t, body: { tagId: null } })).status, 404);
    assert.equal((await call('POST', '/api/v1/mail/messages/bulk', { token: t, body: { ids: ['gone'], action: 'read' } })).status, 404);
    const row = db.rows.get('gone')!;
    assert.deepEqual([row['flags'], row['folderId'], row['modSeq']], [[], 'inbox', 1n]);
  } finally {
    db.restore();
  }
});

test('bulk read/flag and PATCH change only their own flag: a concurrent keyword / \\Flagged change is kept', async () => {
  const t = tok('u1');
  let concurrent: (() => void) | null = null;
  const db = installMessages([
    { id: 'm1', folderId: 'inbox', flags: [] },
    { id: 'm2', folderId: 'inbox', flags: ['\\Seen'] },
  ], { onAllocate: () => { concurrent?.(); concurrent = null; } });
  const flagsOf = (id: string) => [...(db.rows.get(id)!['flags'] as string[])].sort();
  try {
    // another writer (IMAP STORE) adds $Work between the route's read and its write
    concurrent = () => { (db.rows.get('m1')!['flags'] as string[]).push('$Work'); };
    assert.equal((await call('POST', '/api/v1/mail/messages/bulk', { token: t, body: { ids: ['m1', 'm2'], action: 'read' } })).status, 200);
    assert.deepEqual(flagsOf('m1'), ['$Work', '\\Seen']);
    assert.deepEqual(flagsOf('m2'), ['\\Seen']);

    concurrent = () => { db.rows.get('m2')!['flags'] = []; }; // marked unread meanwhile
    assert.equal((await call('POST', '/api/v1/mail/messages/bulk', { token: t, body: { ids: ['m2'], action: 'flag' } })).status, 200);
    assert.deepEqual(flagsOf('m2'), ['\\Flagged']);

    concurrent = () => { (db.rows.get('m1')!['flags'] as string[]).push('\\Flagged'); };
    assert.equal((await call('PATCH', '/api/v1/mail/messages/m1', { token: t, body: { read: false } })).status, 200);
    assert.deepEqual(flagsOf('m1'), ['$Work', '\\Flagged']);
    // an explicit list still replaces all flags
    assert.equal((await call('PATCH', '/api/v1/mail/messages/m1', { token: t, body: { flags: ['\\Seen'] } })).status, 200);
    assert.deepEqual(flagsOf('m1'), ['\\Seen']);
  } finally {
    db.restore();
  }
});

test('cancel-scheduled: only a job that has not started is cancelled; a running or gone job → 409, still PENDING', async () => {
  const t = tok('u1');
  const jobs = new Map<string, { state: string; data: Row; getState(): Promise<string>; remove(): Promise<void> }>();
  const addJob = (id: string, state: string) => {
    const job = {
      state, data: {},
      getState: async () => job.state,
      remove: async () => { if (job.state === 'active') throw new Error('locked'); jobs.delete(id); },
    };
    jobs.set(id, job);
    return job;
  };
  (globalThis as Record<string, unknown>)['__outboundQueue'] = { getJob: async (id: string) => jobs.get(id) };
  const db = installMessages([
    { id: 's1', folderId: 'inbox', flags: ['\\Seen'], scheduledStatus: 'PENDING', scheduledJobId: 'j1' },
    { id: 's2', folderId: 'inbox', flags: ['\\Seen'], scheduledStatus: 'PENDING', scheduledJobId: 'j2' },
    { id: 's3', folderId: 'inbox', flags: ['\\Seen'], scheduledStatus: 'PENDING', scheduledJobId: 'j3' },
  ]);
  try {
    // the worker already holds the job: remove() would throw — never reported cancelled
    const running = addJob('j1', 'active');
    const r1 = await call('POST', '/api/v1/mail/messages/s1/cancel-scheduled', { token: t });
    assert.equal(r1.status, 409);
    assert.equal(db.rows.get('s1')!['scheduledStatus'], 'PENDING');
    // state read as delayed, but the worker takes it before remove() → 409 as well
    running.state = 'delayed';
    running.remove = async () => { throw new Error('locked'); };
    assert.equal((await call('POST', '/api/v1/mail/messages/s1/cancel-scheduled', { token: t })).status, 409);
    assert.equal(db.rows.get('s1')!['scheduledStatus'], 'PENDING');

    // no job any more (processed and removed): the mail may be out → 409
    assert.equal((await call('POST', '/api/v1/mail/messages/s3/cancel-scheduled', { token: t })).status, 409);
    assert.equal(db.rows.get('s3')!['scheduledStatus'], 'PENDING');

    addJob('j2', 'delayed');
    const r2 = await call('POST', '/api/v1/mail/messages/s2/cancel-scheduled', { token: t });
    assert.deepEqual([r2.status, r2.json['jobRemoved']], [200, true]);
    assert.ok(!jobs.has('j2'), 'job removed');
    assert.equal(db.rows.get('s2')!['scheduledStatus'], 'CANCELLED');
    assert.equal(db.rows.get('s2')!['scheduledJobId'], 'j2', 'kept for the audit trail');
    assert.equal((await call('POST', '/api/v1/mail/messages/s2/cancel-scheduled', { token: t })).status, 409, 'not twice');
  } finally {
    delete (globalThis as Record<string, unknown>)['__outboundQueue'];
    db.restore();
  }
});
