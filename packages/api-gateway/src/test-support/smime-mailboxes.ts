/**
 * Test-only: two users, a shared mailbox and a deployed set of mail routes in memory
 * (Prisma, object store, outbound queue), for S/MIME from compose to reader. Import first.
 */
import { before, after } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Readable } from 'node:stream';
import { installFakePrisma, setTestEnv, type ModelOverrides } from './fake-prisma.js';
import { resetSmime, smimeModels } from './smime-tables.js';
import { createFake, emptyDb } from '@coremail/storage/smime/testing/mailbox-fake';

setTestEnv();
process.env['MAIL_SEND_RATE_LIMIT'] = '0';
process.env['DRAFT_WRITE_RATE_LIMIT'] = '0';
type Row = Record<string, unknown>;
type Args = { where: Row; include?: Row; data: Row };
const g = globalThis as Record<string, unknown>;

export const db = emptyDb();
/** smimeSettings by user id */
export const settings = new Map<string, Row>();
/** MailFlowPolicy by user id */
export const policies = new Map<string, Row>();
export const auditRows: Row[] = [];
const fake = createFake(db) as Record<string, Record<string, (a: unknown) => Promise<unknown>>>;
const attachmentsOf = (id: unknown): Row[] => db.attachments.filter((a) => a['messageId'] === id);
const perms = [{ userId: 'alice', permission: 'SEND_AS', sharedMailboxId: 'team', sharedMailbox: { id: 'team', email: 'team@x.test', displayName: 'Team', active: true, mailbox: { id: 'mb-team' } } }];

export const { models } = installFakePrisma({
  ...Object.fromEntries(['user', 'folder', 'serverSettings', 'userSettings'].map((m) => [m, fake[m]!])),
  attachment: {
    ...fake['attachment']!,
    findFirst: async (a) => {
      const row = await fake['attachment']!['findFirst']!({ where: (a as Args).where }) as Row | null;
      return row && { ...row, message: db.messages.find((m) => m['id'] === row['messageId']) };
    },
  } as ModelOverrides[string],
  ...smimeModels as unknown as ModelOverrides,
  mailbox: {
    ...fake['mailbox']!,
    findFirst: async (a) => {
      const row = await fake['mailbox']!['findFirst']!({ where: (a as Args).where }) as Row | null;
      return row && { ...row, folders: db.folders.filter((f) => f['mailboxId'] === row['id']) };
    },
  } as ModelOverrides[string],
  message: {
    ...fake['message']!,
    findFirst: async (a) => {
      const row = await fake['message']!['findFirst']!({ where: (a as Args).where }) as Row | null;
      if (!row) return null;
      const folder = db.folders.find((f) => f['id'] === row['folderId'])!;
      return { ...row, attachments: attachmentsOf(row['id']), folder: { ...folder, mailbox: db.mailboxes.find((m) => m['id'] === folder['mailboxId']) } };
    },
    create: async (a) => {
      const { attachments, ...data } = (a as Args).data;
      const row = await fake['message']!['create']!({ data: { scheduledStatus: null, scheduledAt: null, scheduledJobId: null, bodyText: '', bodyHtml: '', ...data } }) as Row;
      for (const att of (attachments as { create: Row[] } | undefined)?.create ?? []) await fake['attachment']!['create']!({ data: { ...att, messageId: row['id'] } });
      return row;
    },
  } as ModelOverrides[string],
  domain: { findMany: () => [{ name: 'x.test' }] },
  smimeSettings: {
    findUnique: (a) => settings.get(String((a as Args).where['userId'])) ?? null,
    upsert: (a) => {
      const q = a as { where: Row; create: Row; update: Row };
      const id = String(q.where['userId']);
      const row = settings.has(id) ? { ...settings.get(id), ...q.update } : { signDefault: null, ...q.create };
      settings.set(id, row);
      return row;
    },
  },
  mailFlowPolicy: { findUnique: (a) => policies.get(String((a as Args).where['userId'])) ?? null },
  sharedMailboxPerm: {
    findFirst: (a) => {
      const w = (a as Args).where as { userId: string; permission: string | { in: string[] }; sharedMailbox: { email: string } };
      return perms.find((p) => p.userId === w.userId && [w.permission].flatMap((x) => (typeof x === 'string' ? [x] : x.in)).includes(p.permission) && p.sharedMailbox.email === w.sharedMailbox.email) ?? null;
    },
  },
  auditLog: { create: (a) => { auditRows.push((a as Args).data); return {}; } },
});

export const objects = new Map<string, Buffer>();
const object = (k: string): Buffer => { const o = objects.get(k); if (!o) throw Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey' }); return o; };
g['__objectStore'] = {
  driver: 'memory', location: 'memory',
  put: async (k: string, d: Buffer) => { objects.set(k, Buffer.from(d)); },
  putStream: async (k: string, s: Readable) => { const c: Buffer[] = []; for await (const x of s) c.push(Buffer.from(x as Buffer)); objects.set(k, Buffer.concat(c)); },
  get: async (k: string) => object(k), getStream: async (k: string) => Readable.from([object(k)]),
  stat: async (k: string) => (objects.has(k) ? { size: object(k).length, lastModified: new Date() } : null),
  exists: async (k: string) => objects.has(k), delete: async (k: string) => { objects.delete(k); },
};

export interface Job { id: string; data: Row & { rawMessage?: string; message?: Row; to: string[] }; opts: Row; state: string; attemptsMade: number; getState(): Promise<string>; remove(): Promise<void> }
export const jobs = new Map<string, Job>();
g['__outboundQueue'] = {
  add: async (_n: string, data: Job['data'], opts: Row) => {
    const job: Job = {
      id: String(opts['jobId']), data, opts, state: opts['delay'] ? 'delayed' : 'waiting', attemptsMade: 0,
      getState: async () => job.state, remove: async () => { jobs.delete(job.id); },
    };
    jobs.set(job.id, job);
    return job;
  },
  getJob: async (id: string) => jobs.get(id),
};
const kv = new Map<string, string>();
g['__draftStateRedis'] = { get: async (k: string) => kv.get(k) ?? null, set: async (k: string, v: string) => { kv.set(k, v); return 'OK'; }, del: async (k: string) => (kv.delete(k) ? 1 : 0) };
const counts = new Map<string, number>();
g['__rateLimitRedis'] = { incr: async (k: string) => { counts.set(k, (counts.get(k) ?? 0) + 1); return counts.get(k); }, expire: async () => 1 };
g['__realtimeRedis'] = null;

/** Mailboxes `mb-<user>` with folders `<user>-INBOX`, `-Drafts`, `-Sent`, `-Trash`. */
export async function reset(): Promise<void> {
  await resetSmime();
  const { resetMessageStoreCache } = await import('@coremail/storage') as unknown as { resetMessageStoreCache?: () => void };
  resetMessageStoreCache?.();
  for (const t of Object.values(db)) (t as Row[]).length = 0;
  for (const m of [settings, policies, objects, jobs, kv, counts]) m.clear();
  auditRows.length = 0;
  for (const id of ['alice', 'bob', 'team']) {
    const user = id !== 'team';
    if (user) db.users.push({ id, email: `${id}@x.test`, displayName: id[0]!.toUpperCase() + id.slice(1), active: true, role: 'USER', domainId: 'd1', domain: { name: 'x.test' } });
    else db.sharedMailboxes.push({ id, email: 'team@x.test', active: true });
    db.mailboxes.push({ id: `mb-${id}`, userId: user ? id : null, sharedBoxId: user ? null : id, uidNext: 1, highestModSeq: 0n });
    for (const name of ['INBOX', 'Drafts', 'Sent', 'Trash']) db.folders.push({ id: `${id}-${name}`, mailboxId: `mb-${id}`, name, displayName: name, parentId: null, totalCount: 0, unreadCount: 0 });
  }
}

const express = (await import('express')).default;
const core = await import('@coremail/core');
const { draftsRouter } = await import('../routes/drafts.js');
const { readReceiptRouter } = await import('../routes/read-receipts.js');
const { mailRouter } = await import('../routes/mail.js');
const { smimeRouter } = await import('../routes/smime.js');

let server: Server;
let base = '';
before(async () => {
  core.installAsyncErrorHandling(express);
  const app = express();
  app.use(express.json({ limit: '60mb' }));
  app.use('/api/v1/mail/drafts', draftsRouter);
  app.use('/api/v1/mail', readReceiptRouter);
  app.use('/api/v1/mail', mailRouter);
  app.use('/api/v1/smime', smimeRouter);
  app.use(core.errorMiddleware({ error: () => undefined, warn: () => undefined }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());

export interface Answer { status: number; json: Row; body: Buffer; headers: Headers }
export async function call(user: string, method: string, path: string, body?: object): Promise<Answer> {
  const form = body instanceof FormData;
  const r = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${core.signAccessToken({ sub: user, email: `${user}@x.test`, role: 'USER', domainId: 'd1', sessionId: `s-${user}`, mfaVerified: false })}`,
      ...(form ? {} : { 'content-type': 'application/json' }),
    },
    ...(body ? { body: form ? body : JSON.stringify(body) } : {}),
  });
  const bytes = Buffer.from(await r.arrayBuffer());
  let json: Row = {};
  try { json = JSON.parse(bytes.toString('utf8')) as Row; } catch { /* not JSON */ }
  return { status: r.status, json, body: bytes, headers: r.headers };
}

export const live = (folder: string): Row[] => db.messages.filter((m) => m['folderId'] === folder && m['deletedAt'] === null);
export const rawOf = (m: Row): Buffer => object(String(m['storagePath']));
