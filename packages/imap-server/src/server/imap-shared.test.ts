/**
 * v9.1: shared and delegated mailboxes over IMAP — NAMESPACE (RFC 2342), LIST/LSUB/
 * LIST-STATUS, SELECT/EXAMINE/STATUS/FETCH/STORE/SEARCH/COPY/MOVE/EXPUNGE/APPEND on
 * foreign folders, read-only permissions (NOPERM), quota of the target mailbox,
 * live revocation, IDLE push, ACL rights (RFC 4314) and IDOR checks on every command.
 *
 * The real createImapServer() runs on a loopback port with an in-memory multi-mailbox
 * database (test-hooks.mjs replaces @coremail/core / @coremail/storage; the message
 * store and the access policy are the real modules).
 *
 * Fixture (user bob@example.test, password "secret"):
 *   own mailbox mb-bob (uidValidity 777): INBOX (UID 1), Sent, Work
 *   Shared/team@example.test     FULL_ACCESS   mb-team (555): INBOX (UID 1 seen, 2 unseen), Sent, Projects, Projects.2026
 *   Shared/ro@example.test       READ_ONLY     mb-ro   (556): INBOX (UID 3 unseen)
 *   Shared/sendonly@example.test SEND_AS only  → no mailbox access
 *   Shared/secret@example.test   no grant for bob (carol has FULL_ACCESS)
 *   Other Users/alice@example.test  delegated FULL_ACCESS  mb-alice (600): INBOX (UID 1), Archive
 *   Other Users/carol@example.test  delegated READ_ONLY    mb-carol (601): INBOX (UID 4)
 *   Other Users/dave@example.test   delegated to carol only → no access for bob
 *
 * Run (in packages/imap-server, Node >= 22.15): node src/run-protocol-tests.mjs
 */
import { test, describe, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { applyAuthInvalidation, createImapServer } from './index.js';
import { setIdlePollInterval } from '../commands/index.js';
import {
  invalidateAccessCaches, loadNamespaceConfig, parseForeignName, parseNamespacePrefix, setNamespaceConfig,
  namespaceResponse, namespaceConfig, setForeignDotDelimiter, dotLabel, assignDotLevels, dotFolderName,
} from '../commands/namespaces.js';
import { selfSignedTestCert } from '../test-cert.js';
import { fakeFolderPermissionModels, grant, type FakeFolderPermission } from './fake-folder-permissions.js';

// ─── In-memory database ──────────────────────────────────────────────────────

type Row = Record<string, unknown>;

interface Msg {
  id: string; uid: number; modSeq: bigint; folderId: string; flags: string[]; subject: string;
  fromAddr: string; fromName: string; toAddrs: string[]; ccAddrs: string[]; bccAddrs: string[];
  replyTo: string | null; messageId: string | null; inReplyTo: string | null; date: Date; createdAt: Date;
  bodyText: string; bodyHtml: string; rawSize: number; storagePath: string | null; deletedAt: Date | null;
  attachments: unknown[];
}
interface Folder { id: string; mailboxId: string; name: string; displayName: string }
interface Mailbox { id: string; uidNext: number; uidValidity: number; highestModSeq: bigint; userId: string | null; sharedBoxId: string | null }
interface SharedBox { id: string; email: string; displayName: string; active: boolean }
interface User {
  id: string; email: string; displayName: string | null; active: boolean; passwordHash: string; mailbox: { id: string }; quotaBytes: bigint;
  /** w3 scope leaks: the address list of a domain decides whom SETACL resolves */
  domainId: string; mailFlowPolicy: { hiddenFromGal: boolean } | null;
}

interface Db {
  mailboxes: Mailbox[];
  folders: Folder[];
  messages: Msg[];
  users: User[];
  shared: SharedBox[];
  sharedPerms: Array<{ userId: string; sharedMailboxId: string; permission: string; autoMap?: boolean }>;
  /** 9.4: UserSettings.addedSharedMailboxes of bob. */
  added: string[];
  delegates: Array<{ mailboxId: string; granteeId: string; permission: string }>;
  /** w3: folder permissions (FolderPermission rows) and their audit rows. */
  permissions: FakeFolderPermission[];
  audit: Row[];
  msg(id: string): Msg;
  folder(id: string): Folder;
  mailbox(id: string): Mailbox;
  deliver(folderId: string, subject: string): Msg;
  /** Number of permission lookups (sharedMailboxPerm.findMany calls). */
  accessReads: number;
  /** Runs at the start of every transaction (simulates a concurrent writer). */
  beforeTransaction?: (() => void) | undefined;
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Row[]).some((c) => matches(row, c));
    if (key === 'AND') return (cond as Row[]).every((c) => matches(row, c));
    if (key === 'NOT') return !matches(row, cond as Row);
    const value = row[key];
    if (cond === null) return value === null || value === undefined;
    if (typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as { has?: unknown; in?: unknown[]; gte?: number; lte?: number; lt?: unknown; is?: Row };
      if ('has' in c) return (value as unknown[]).includes(c.has);
      if ('is' in c) return value !== null && value !== undefined && matches(value as Row, c.is);
      if ('in' in c) return (c.in ?? []).includes(value);
      if ('gt' in c) return (value as bigint) > (c as { gt: bigint }).gt; // 10.9.6 view sync: modSeq > last
      if ('gte' in c || 'lte' in c) {
        return (c.gte === undefined || (value as number) >= c.gte) && (c.lte === undefined || (value as number) <= c.lte);
      }
      throw new Error(`fake prisma: unsupported condition on "${key}": ${JSON.stringify(cond, (_k, v) => (typeof v === 'bigint' ? String(v) : v))}`);
    }
    return value === cond;
  });
}

function applyData(target: Row, data: Row): void {
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === 'object' && value !== null && 'increment' in value) {
      const inc = (value as { increment: number | bigint }).increment;
      const current = target[key];
      target[key] = typeof current === 'bigint' ? current + BigInt(inc) : (current as number) + Number(inc);
    } else {
      target[key] = value;
    }
  }
}

function install(): Db {
  let nextId = 1;
  const message = (id: string, uid: number, folderId: string, over: Partial<Msg> = {}): Msg => ({
    id, uid, modSeq: 10n, folderId, flags: [], subject: `Subject ${id}`,
    fromAddr: 'someone@example.test', fromName: 'Someone', toAddrs: ['x@example.test'], ccAddrs: [], bccAddrs: [],
    replyTo: null, messageId: `<${id}@example.test>`, inReplyTo: null,
    date: new Date('2026-02-03T10:20:30Z'), createdAt: new Date('2026-02-03T10:20:31Z'),
    bodyText: `Body of ${id}`, bodyHtml: '', rawSize: 1000, storagePath: null, deletedAt: null, attachments: [],
    ...over,
  });
  const mb = (id: string, uidValidity: number, uidNext: number, owner: { userId?: string; sharedBoxId?: string }): Mailbox =>
    ({ id, uidValidity, uidNext, highestModSeq: 10n, userId: owner.userId ?? null, sharedBoxId: owner.sharedBoxId ?? null });
  const f = (id: string, mailboxId: string, name: string): Folder => ({ id, mailboxId, name, displayName: name });
  const user = (id: string, email: string, mailboxId: string): User =>
    ({ id, email, displayName: null, active: true, passwordHash: 'hash:secret', mailbox: { id: mailboxId }, quotaBytes: 1024n * 1024n, domainId: 'd1', mailFlowPolicy: null });

  const db: Db = {
    mailboxes: [
      mb('mb-bob', 777, 2, { userId: 'u1' }), mb('mb-alice', 600, 2, { userId: 'u2' }), mb('mb-carol', 601, 5, { userId: 'u3' }),
      mb('mb-dave', 602, 2, { userId: 'u4' }), mb('mb-team', 555, 3, { sharedBoxId: 's1' }), mb('mb-ro', 556, 4, { sharedBoxId: 's2' }),
      mb('mb-secret', 557, 2, { sharedBoxId: 's3' }), mb('mb-sendonly', 558, 1, { sharedBoxId: 's4' }),
    ],
    folders: [
      f('f-bob-inbox', 'mb-bob', 'INBOX'), f('f-bob-sent', 'mb-bob', 'Sent'), f('f-bob-work', 'mb-bob', 'Work'),
      f('f-team-inbox', 'mb-team', 'INBOX'), f('f-team-sent', 'mb-team', 'Sent'), f('f-team-proj', 'mb-team', 'Projects'),
      f('f-team-proj26', 'mb-team', 'Projects.2026'), f('f-team-slash', 'mb-team', 'A/B'),
      f('f-ro-inbox', 'mb-ro', 'INBOX'),
      f('f-alice-inbox', 'mb-alice', 'INBOX'), f('f-alice-archive', 'mb-alice', 'Archive'),
      f('f-carol-inbox', 'mb-carol', 'INBOX'), f('f-dave-inbox', 'mb-dave', 'INBOX'),
      f('f-secret-inbox', 'mb-secret', 'INBOX'), f('f-sendonly-inbox', 'mb-sendonly', 'INBOX'),
    ],
    messages: [
      message('m-bob-1', 1, 'f-bob-inbox', { subject: 'Bob own mail' }),
      message('m-team-1', 1, 'f-team-inbox', { subject: 'Team one', flags: ['\\Seen'] }),
      message('m-team-2', 2, 'f-team-inbox', { subject: 'Team two' }),
      message('m-ro-3', 3, 'f-ro-inbox', { subject: 'Readonly three' }),
      message('m-alice-1', 1, 'f-alice-inbox', { subject: 'Alice private' }),
      message('m-carol-4', 4, 'f-carol-inbox', { subject: 'Carol private' }),
      message('m-dave-1', 1, 'f-dave-inbox', { subject: 'TOPSECRET dave' }),
      message('m-secret-1', 1, 'f-secret-inbox', { subject: 'TOPSECRET shared' }),
    ],
    users: [
      user('u1', 'bob@example.test', 'mb-bob'), user('u2', 'alice@example.test', 'mb-alice'),
      user('u3', 'carol@example.test', 'mb-carol'), user('u4', 'dave@example.test', 'mb-dave'),
    ],
    shared: [
      { id: 's1', email: 'team@example.test', displayName: 'Team', active: true },
      { id: 's2', email: 'ro@example.test', displayName: 'RO', active: true },
      { id: 's3', email: 'secret@example.test', displayName: 'Secret', active: true },
      { id: 's4', email: 'sendonly@example.test', displayName: 'Send only', active: true },
    ],
    sharedPerms: [
      { userId: 'u1', sharedMailboxId: 's1', permission: 'FULL_ACCESS' },
      { userId: 'u1', sharedMailboxId: 's1', permission: 'SEND_AS' },
      { userId: 'u1', sharedMailboxId: 's2', permission: 'READ_ONLY' },
      { userId: 'u1', sharedMailboxId: 's4', permission: 'SEND_AS' },
      { userId: 'u3', sharedMailboxId: 's3', permission: 'FULL_ACCESS' },
    ],
    delegates: [
      { mailboxId: 'mb-alice', granteeId: 'u1', permission: 'FULL_ACCESS' },
      { mailboxId: 'mb-carol', granteeId: 'u1', permission: 'READ_ONLY' },
      { mailboxId: 'mb-dave', granteeId: 'u3', permission: 'FULL_ACCESS' },
    ],
    msg: (id) => db.messages.find((m) => m.id === id)!,
    folder: (id) => db.folders.find((x) => x.id === id)!,
    mailbox: (id) => db.mailboxes.find((x) => x.id === id)!,
    deliver(folderId, subject) {
      const box = db.mailbox(db.folder(folderId).mailboxId);
      box.highestModSeq++;
      const m = message(`m-new-${nextId++}`, box.uidNext++, folderId, { subject, modSeq: box.highestModSeq });
      db.messages.push(m);
      return m;
    },
    accessReads: 0,
    added: [],
    permissions: [],
    audit: [],
  };

  const withMailbox = (x: Folder | undefined): Row | null => (x ? { ...x, mailbox: { ...db.mailbox(x.mailboxId) } } : null);
  const msgMailbox = (m: Msg): string => db.folder(m.folderId)?.mailboxId ?? '';
  const principal = (p: { id: string; email: string; displayName: string | null; active: boolean }) =>
    ({ id: p.id, email: p.email, displayName: p.displayName, active: p.active });
  const prisma: Row = {
    domain: { findFirst: async () => ({ name: 'example.test' }) },
    user: {
      findFirst: async ({ where }: { where: Row }) => { await tick(); return db.users.find((u) => matches(u as unknown as Row, where)) ?? null; },
      findUnique: async ({ where }: { where: { id: string } }) => db.users.find((u) => u.id === where.id) ?? null,
      findMany: async ({ where }: { where: Row }) => db.users.filter((u) => matches(u as unknown as Row, where)).map(principal),
    },
    sharedMailbox: { findMany: async ({ where }: { where: Row }) => db.shared.filter((s) => matches(s as unknown as Row, where)).map(principal) },
    // w3: folder permissions
    ...fakeFolderPermissionModels(db.permissions, db.audit),
    appPassword: { findMany: async () => [], update: async () => ({}) },
    userSettings: { findUnique: async () => ({ addedSharedMailboxes: [...db.added] }) },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => { db.beforeTransaction?.(); return fn(prisma); },
    // 10.9.4: row locks of the folder delete (SELECT … FOR UPDATE) — nothing to lock here.
    $queryRaw: async (): Promise<unknown[]> => [],
    sharedMailboxPerm: {
      findMany: async ({ where }: { where: { userId: string; permission: { in: string[] } } }) => {
        db.accessReads++;
        await tick();
        return db.sharedPerms
          .filter((p) => p.userId === where.userId && where.permission.in.includes(p.permission))
          .map((p) => {
            const box = db.shared.find((s) => s.id === p.sharedMailboxId)!;
            const mbx = db.mailboxes.find((m) => m.sharedBoxId === box.id);
            return { permission: p.permission, autoMap: p.autoMap, sharedMailbox: { ...box, mailbox: mbx ? { id: mbx.id } : null } };
          });
      },
    },
    mailboxDelegate: {
      findMany: async ({ where }: { where: { granteeId: string; permission: { in: string[] } } }) => {
        await tick();
        return db.delegates
          .filter((d) => d.granteeId === where.granteeId && where.permission.in.includes(d.permission))
          .map((d) => {
            const owner = db.users.find((u) => u.mailbox.id === d.mailboxId) ?? null;
            return { permission: d.permission, mailbox: { id: d.mailboxId, user: owner && { id: owner.id, email: owner.email, displayName: owner.displayName, active: owner.active } } };
          });
      },
    },
    mailbox: {
      findMany: async ({ where }: { where: Row }) => db.mailboxes.filter((m) => matches(m as unknown as Row, where)).map((m) => ({ ...m })),
      findUnique: async ({ where }: { where: { id: string } }) => { const m = db.mailboxes.find((x) => x.id === where.id); return m ? { ...m } : null; },
      update: async ({ where, data }: { where: { id: string }; data: Row }) => {
        await tick();
        const box = db.mailbox(where.id);
        applyData(box as unknown as Row, data);
        return { ...box };
      },
      updateMany: async ({ where, data }: { where: { id: string }; data: { highestModSeq?: bigint; uidNext?: number } }) => {
        const box = db.mailbox(where.id);
        if (data.highestModSeq !== undefined && box.highestModSeq < data.highestModSeq) box.highestModSeq = data.highestModSeq;
        if (data.uidNext !== undefined && box.uidNext < data.uidNext) box.uidNext = data.uidNext;
        return { count: 1 };
      },
    },
    folder: {
      findMany: async ({ where }: { where: Row }) => {
        await tick();
        return db.folders.filter((x) => matches(x as unknown as Row, where)).sort((a, b) => a.name.localeCompare(b.name));
      },
      findFirst: async ({ where }: { where: Row }) => { await tick(); return withMailbox(db.folders.find((x) => matches(x as unknown as Row, where))); },
      findUnique: async ({ where }: { where: { id: string } }) => withMailbox(db.folders.find((x) => x.id === where.id)),
      create: async ({ data }: { data: { mailboxId: string; name: string; displayName: string } }) => {
        const created = { id: `f-new-${nextId++}`, ...data };
        db.folders.push(created);
        return created;
      },
      update: async ({ where, data }: { where: { id: string }; data: Row }) => {
        const target = db.folder(where.id);
        applyData(target as unknown as Row, data);
        return target;
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const targets = db.folders.filter((x) => matches(x as unknown as Row, where));
        for (const target of targets) applyData(target as unknown as Row, data);
        return { count: targets.length };
      },
      delete: async ({ where }: { where: { id: string } }) => { db.folders = db.folders.filter((x) => x.id !== where.id); return {}; },
    },
    message: {
      findMany: async ({ where, orderBy }: { where: Row; orderBy?: unknown }) => {
        await tick();
        const rows = db.messages.filter((m) => matches(m as unknown as Row, where));
        rows.sort((a, b) => a.uid - b.uid);
        if (orderBy && !Array.isArray(orderBy) && (orderBy as { uid?: string }).uid === 'desc') rows.reverse();
        return rows.map((m) => ({ ...m, flags: [...m.flags] }));
      },
      // 10.9.3: FETCH reads bodyText/bodyHtml of a legacy row (no storagePath) by id (legacyBodies)
      findUnique: async ({ where, select }: { where: { id: string }; select?: Record<string, boolean> }) => {
        await tick();
        const m = db.messages.find((x) => x.id === where.id) as unknown as Row | undefined;
        if (!m) return null;
        return select ? Object.fromEntries(Object.keys(select).map((k) => [k, m[k]])) : { ...m };
      },
      count: async ({ where }: { where: Row }) => { await tick(); return db.messages.filter((m) => matches(m as unknown as Row, where)).length; },
      aggregate: async ({ where }: { where: { folder: { mailboxId: string } } }) => {
        const rows = db.messages.filter((m) => msgMailbox(m) === where.folder.mailboxId);
        return {
          _max: {
            modSeq: rows.length ? rows.reduce((a, m) => (m.modSeq > a ? m.modSeq : a), 0n) : null,
            uid: rows.length ? Math.max(...rows.map((m) => m.uid)) : null,
          },
        };
      },
      update: async ({ where, data }: { where: { id: string }; data: Row }) => {
        await tick();
        const target = db.msg(where.id);
        applyData(target as unknown as Row, data);
        return { ...target };
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        await tick();
        const targets = db.messages.filter((m) => matches(m as unknown as Row, where));
        for (const t of targets) applyData(t as unknown as Row, data);
        return { count: targets.length };
      },
      create: async ({ data }: { data: Row }) => {
        await tick();
        const { attachments: _a, ...rest } = data;
        const created = { ...message(`m-new-${nextId++}`, 0, ''), ...rest } as Msg;
        db.messages.push(created);
        return created;
      },
    },
    attachment: { create: async () => ({}) },
  };

  const globals = (globalThis as unknown as { __coremailTest: Row }).__coremailTest;
  globals['prisma'] = prisma;
  globals['overQuota'] = undefined;
  let onMessage: ((channel: string, message: string) => void) | null = null;
  globals['redis'] = {
    duplicate: () => ({ subscribe: async () => 1, on: (e: string, l: typeof onMessage) => { if (e === 'message') onMessage = l; } }),
    publish: async (channel: string, message: string) => { onMessage?.(channel, message); return 1; },
  };
  // 9.4: the message store's mailbox:changes event for new mail in a folder
  (db as unknown as { emit: (e: Row) => void }).emit = (e) => {
    const folder = db.folders.find((f) => f['id'] === e['folderId']);
    onMessage?.('mailbox:changes', JSON.stringify({ mailboxId: folder?.['mailboxId'], kinds: ['messages'], folderIds: [e['folderId']] }));
  };
  invalidateAccessCaches();
  return db;
}

// ─── Client ──────────────────────────────────────────────────────────────────

interface Response { tagged: string; status: string; lines: string[]; raw: string }

class Client {
  private buffer = '';
  private wake: (() => void) | null = null;
  private n = 0;
  closed = false;
  constructor(private readonly socket: net.Socket) {
    socket.setEncoding('utf8');
    socket.on('data', (c: string) => { this.buffer += c; this.wake?.(); });
    socket.on('close', () => { this.closed = true; this.wake?.(); });
    socket.on('error', () => undefined);
  }
  write(raw: string): void { this.socket.write(raw, 'utf8'); }
  async line(timeoutMs = 2000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const i = this.buffer.indexOf('\r\n');
      if (i !== -1) { const l = this.buffer.slice(0, i); this.buffer = this.buffer.slice(i + 2); return l; }
      if (this.closed) throw new Error('connection closed');
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timeout (buffered: ${JSON.stringify(this.buffer)})`);
      await new Promise<void>((r) => { const t = setTimeout(r, left); this.wake = () => { clearTimeout(t); r(); }; });
    }
  }
  async completion(tag: string): Promise<Response> {
    const lines: string[] = [];
    for (;;) {
      const l = await this.line();
      if (l.startsWith(`${tag} `)) return { tagged: l, status: l.split(' ')[1] ?? '', lines, raw: lines.join('\r\n') };
      lines.push(l);
    }
  }
  async cmd(command: string): Promise<Response> {
    const tag = `A${++this.n}`;
    this.write(`${tag} ${command}\r\n`);
    return this.completion(tag);
  }
  /** APPEND with a synchronizing literal; returns the response (continuation or refusal). */
  async append(mailbox: string, message: string): Promise<Response> {
    const tag = `A${++this.n}`;
    this.write(`${tag} APPEND ${mailbox} {${Buffer.byteLength(message)}}\r\n`);
    const first = await this.line();
    if (first.startsWith(`${tag} `)) return { tagged: first, status: first.split(' ')[1] ?? '', lines: [], raw: '' };
    assert.match(first, /^\+/);
    this.write(`${message}\r\n`);
    return this.completion(tag);
  }
  destroy(): void { this.socket.destroy(); }
}

let cert: { cert: Buffer; key: Buffer } | null = null;

async function login(t: TestContext): Promise<{ client: Client; db: Db; loginAs(email: string): Promise<Client> }> {
  const db = install();
  const server = createImapServer((cert ??= selfSignedTestCert()));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as net.AddressInfo;
  t.after(() => server.close());
  /** w3: another session on the same server and database (every fixture user's password is "secret"). */
  const loginAs = async (email: string): Promise<Client> => {
    const socket = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false });
    await new Promise<void>((resolve, reject) => { socket.once('secureConnect', resolve); socket.once('error', reject); });
    const c = new Client(socket);
    t.after(() => c.destroy());
    await c.line();
    const r = await c.cmd(`LOGIN ${email} secret`);
    assert.equal(r.status, 'OK', r.tagged);
    return c;
  };
  const client = await loginAs('bob@example.test');
  return { client, db, loginAs };
}

const TEAM = '"Shared/team@example.test/INBOX"';
const RO = '"Shared/ro@example.test/INBOX"';
const ALICE = '"Other Users/alice@example.test/INBOX"';
const CAROL = '"Other Users/carol@example.test/INBOX"';
const SECRET = '"Shared/secret@example.test/INBOX"';
const DAVE = '"Other Users/dave@example.test/INBOX"';
const SENDONLY = '"Shared/sendonly@example.test/INBOX"';
const NOBODY = '"Shared/nobody@example.test/INBOX"';

const untagged = (r: Response, re: RegExp): string[] => r.lines.filter((l) => l.startsWith('* ') && re.test(l));

// ─── Configuration and name parsing (unit) ───────────────────────────────────

describe('namespace configuration and names', () => {
  test('prefixes come from the environment, can be disabled, and invalid values fall back to the defaults', () => {
    assert.equal(parseNamespacePrefix(undefined, 'Shared'), 'Shared');
    assert.equal(parseNamespacePrefix('Public/', 'Shared'), 'Public');
    assert.equal(parseNamespacePrefix('off', 'Shared'), null);
    assert.equal(parseNamespacePrefix('', 'Shared'), null);
    for (const bad of ['a.b', 'a*', '%', 'x"y', 'inbox', 'a\\b', 'ü']) assert.equal(parseNamespacePrefix(bad, 'Shared'), 'Shared', bad);
    const cfg = loadNamespaceConfig({ IMAP_NAMESPACE_OTHER_USERS: 'Users', IMAP_NAMESPACE_SHARED: 'users', IMAP_SHARED_ACCESS_CACHE_MS: '999999' });
    assert.deepEqual(cfg, { otherUsers: 'Users', shared: null, cacheMs: 30_000, dotDelimiter: false });
    assert.equal(loadNamespaceConfig({ IMAP_SHARED_ACCESS_CACHE_MS: '-5' }).cacheMs, 0);
  });

  test('NAMESPACE follows the configuration', () => {
    const saved = namespaceConfig();
    try {
      setNamespaceConfig({ otherUsers: null, shared: 'Public', cacheMs: 0, dotDelimiter: false });
      assert.equal(namespaceResponse(), 'NAMESPACE (("" ".")) NIL (("Public/" "/"))');
      setNamespaceConfig({ otherUsers: null, shared: 'Public', cacheMs: 0, dotDelimiter: true });
      assert.equal(namespaceResponse(), 'NAMESPACE (("" ".")) NIL (("Public." "."))');
    } finally {
      setNamespaceConfig(saved);
    }
  });

  test('foreign names: case-insensitive prefix, address and INBOX; "." inside a level is invalid', () => {
    assert.deepEqual(parseForeignName('shared/TEAM@Example.test/inbox/Sub'), { kind: 'shared', email: 'team@example.test', path: 'INBOX.Sub' });
    assert.deepEqual(parseForeignName('Other Users/alice@example.test/Archive/2025'), { kind: 'delegated', email: 'alice@example.test', path: 'Archive.2025' });
    assert.deepEqual(parseForeignName('Shared/team@example.test'), { kind: 'shared', email: 'team@example.test', path: null });
    assert.deepEqual(parseForeignName('Shared/'), { kind: 'shared', email: '', path: null });
    assert.equal(parseForeignName('Shared/team@example.test/a.b')?.path, undefined);
    assert.equal(parseForeignName('Shared/team@example.test/a//b')?.path, undefined);
    assert.equal(parseForeignName('Shared'), null);
    assert.equal(parseForeignName('Work.Sub'), null);
  });
});

// ─── LIST / LSUB / STATUS ────────────────────────────────────────────────────

describe('LIST, LSUB and STATUS show shared and delegated folders', () => {
  test('LIST "" "*" lists the accessible foreign folders with "/" and no SPECIAL-USE', async (t) => {
    const { client } = await login(t);
    const r = await client.cmd('LIST "" "*"');
    assert.equal(r.status, 'OK');
    const names = r.lines.map((l) => /"([^"]*)"$/.exec(l)?.[1]);
    for (const n of [
      'Shared/team@example.test/INBOX', 'Shared/team@example.test/Sent', 'Shared/team@example.test/Projects',
      'Shared/team@example.test/Projects/2026', 'Shared/ro@example.test/INBOX',
      'Other Users/alice@example.test/INBOX', 'Other Users/alice@example.test/Archive', 'Other Users/carol@example.test/INBOX',
    ]) assert.ok(names.includes(n), `${n} missing in ${r.raw}`);
    // No access, SEND_AS only, or a name that cannot be expressed with "/".
    assert.equal(untagged(r, /secret|dave|sendonly|A\/B/).length, 0, r.raw);
    assert.deepEqual(untagged(r, /"Shared\/team@example.test\/Sent"$/), ['* LIST (\\HasNoChildren) "/" "Shared/team@example.test/Sent"']);
    assert.deepEqual(untagged(r, /"Sent"$/), ['* LIST (\\HasNoChildren \\Sent) "." "Sent"']);
    assert.deepEqual(untagged(r, /"Shared\/team@example.test\/Projects"$/), ['* LIST (\\HasChildren) "/" "Shared/team@example.test/Projects"']);
  });

  test('"%" shows the namespace roots; LIST under a prefix walks the hierarchy', async (t) => {
    const { client } = await login(t);
    const top = await client.cmd('LIST "" "%"');
    assert.deepEqual(untagged(top, /Shared|Other Users/), [
      '* LIST (\\Noselect \\HasChildren) "/" "Other Users"',
      '* LIST (\\Noselect \\HasChildren) "/" "Shared"',
    ]);
    const accounts = await client.cmd('LIST "Shared/" "%"');
    assert.deepEqual(accounts.lines, [
      '* LIST (\\Noselect \\HasChildren) "/" "Shared/ro@example.test"',
      '* LIST (\\Noselect \\HasChildren) "/" "Shared/team@example.test"',
    ]);
    const folders = await client.cmd('LIST "" "Shared/team@example.test/%"');
    assert.equal(folders.lines.length, 3, folders.raw); // INBOX, Projects, Sent — not Projects/2026
    const delim = await client.cmd('LIST "Shared/" ""');
    assert.deepEqual(delim.lines, ['* LIST (\\Noselect) "/" "Shared"']);
  });

  test('LSUB and LIST (SUBSCRIBED) include the foreign folders; SPECIAL-USE selection does not', async (t) => {
    const { client } = await login(t);
    const lsub = await client.cmd('LSUB "" "*"');
    assert.ok(lsub.lines.includes('* LSUB (\\HasNoChildren) "/" "Shared/team@example.test/INBOX"'), lsub.raw);
    const sub = await client.cmd('LIST (SUBSCRIBED) "" "Other Users/*"');
    assert.ok(sub.lines.some((l) => l.includes('\\Subscribed') && l.endsWith('"Other Users/alice@example.test/INBOX"')), sub.raw);
    const special = await client.cmd('LIST (SPECIAL-USE) "" "*"');
    assert.equal(untagged(special, /Shared|Other Users/).length, 0, special.raw);
  });

  test('STATUS and LIST-STATUS report the foreign mailbox counters', async (t) => {
    const { client } = await login(t);
    const s = await client.cmd(`STATUS ${TEAM} (MESSAGES UNSEEN UIDNEXT UIDVALIDITY HIGHESTMODSEQ)`);
    assert.deepEqual(s.lines, ['* STATUS "Shared/team@example.test/INBOX" (MESSAGES 2 UNSEEN 1 UIDNEXT 3 UIDVALIDITY 555 HIGHESTMODSEQ 10)']);
    const l = await client.cmd('LIST "" "Other Users/alice@example.test/INBOX" RETURN (STATUS (MESSAGES))');
    assert.deepEqual(untagged(l, /^\* STATUS/), ['* STATUS "Other Users/alice@example.test/INBOX" (MESSAGES 1)']);
  });

  test('10.24 dot mode: foreign folders use "." and a dot-free label; the "/" names no longer resolve', async (t) => {
    setForeignDotDelimiter(true);
    t.after(() => setForeignDotDelimiter(false));
    const { client } = await login(t);
    const ns = await client.cmd('NAMESPACE');
    assert.deepEqual(ns.lines, ['* NAMESPACE (("" ".")) (("Other Users." ".")) (("Shared." "."))']);
    const r = await client.cmd('LIST "" "*"');
    const names = r.lines.map((l) => /"([^"]*)"$/.exec(l)?.[1]);
    for (const n of ['Shared.Team.Posteingang', 'Shared.Team.Projects.2026', 'Shared.RO.Posteingang', 'Other Users.alice@example_test.Posteingang']) {
      assert.ok(names.includes(n), `${n} missing in ${r.raw}`);
    }
    assert.deepEqual(untagged(r, /"Shared\.Team\.Gesendete Elemente"$/), ['* LIST (\\HasNoChildren) "." "Shared.Team.Gesendete Elemente"']);
    assert.equal(untagged(r, /"Shared\.Team\.(INBOX|Sent)"$/).length, 0, r.raw);
    const levels = await client.cmd('LIST "" "Shared.%"');
    assert.deepEqual(levels.lines, ['* LIST (\\Noselect \\HasChildren) "." "Shared.RO"', '* LIST (\\Noselect \\HasChildren) "." "Shared.Team"']);
    assert.equal(untagged(r, /"\//).length, 0, r.raw);
    // clients that walk the tree level by level ("%") reach the folders below the label
    const below = await client.cmd('LIST "Shared.Team." "%"');
    assert.ok(below.lines.includes('* LIST (\\HasNoChildren) "." "Shared.Team.Posteingang"'), below.raw);
    const s = await client.cmd('STATUS "shared.team.posteingang" (MESSAGES)');
    assert.deepEqual(s.lines, ['* STATUS "shared.team.posteingang" (MESSAGES 2)']);
    const sel = await client.cmd('SELECT "Shared.Team.Projects.2026"');
    assert.equal(sel.status, 'OK', sel.tagged);
    const old = await client.cmd(`STATUS ${TEAM} (MESSAGES)`);
    assert.equal(old.status, 'NO', old.tagged);
  });

  test('10.24.13 dot mode: a plain LIST "*" names the levels above the shared folders, once and before them', async (t) => {
    const { client } = await login(t);
    assert.equal((await client.cmd('CREATE "Solo.Child"')).status, 'OK');
    const parents = (r: { lines: string[] }): string[] => r.lines.filter((l) => /\\No(select|nExistent)/i.test(l));
    assert.deepEqual(parents(await client.cmd('LIST "" "*"')), []); // "/" mode unchanged
    setForeignDotDelimiter(true);
    t.after(() => setForeignDotDelimiter(false));
    const r = await client.cmd('LIST "" "*"');
    // the personal parent "Solo" stays unlisted
    assert.deepEqual(parents(r).filter((l) => l.includes('Shared')), ['Shared', 'Shared.RO', 'Shared.Team'].map((n) => `* LIST (\\Noselect \\HasChildren) "." "${n}"`));
    assert.ok(parents(r).every((l) => /"(Shared|Other Users)[."]/.test(l)), r.raw);
    assert.ok(r.lines.includes('* LIST (\\Noselect \\HasChildren) "." "Other Users"'), r.raw);
    const at = (n: string): number => r.lines.findIndex((l) => l.endsWith(`"${n}"`));
    assert.ok(at('Shared') < at('Shared.Team') && at('Shared.Team') < at('Shared.Team.Posteingang'), r.raw);
    // extended LIST and LSUB as before
    assert.deepEqual(parents(await client.cmd('LIST "" "*" RETURN (CHILDREN)')), []);
    assert.equal(untagged(await client.cmd('LIST (SPECIAL-USE) "" "*"'), /Shared|Other Users/).length, 0);
    assert.equal(untagged(await client.cmd('LSUB "" "*"'), /"Shared(\.Team)?"$/).length, 0);
    for (const cmd of ['SELECT "Shared.Team"', 'SELECT "Shared"', 'STATUS "Shared.Team" (MESSAGES)']) {
      assert.equal((await client.cmd(cmd)).status, 'NO', cmd);
    }
    await client.cmd('ENABLE IMAP4rev2');
    assert.deepEqual(parents(await client.cmd('LIST "" "*"')), []); // RFC 9051 §7.3.1
  });

  test('10.24.15: sync helper folders of a desktop client are not listed (own and shared), but stay selectable', async (t) => {
    const { client, db } = await login(t);
    const own = db.folders.find((f) => f.name === 'INBOX' && f.mailboxId === 'mb-bob')!;
    const hidden = [
      { ...own, id: 'f-sync', name: 'Sync Issues', displayName: 'Sync Issues', clientHidden: true },
      { ...own, id: 'f-sync-c', name: 'Sync Issues.Conflicts', displayName: 'Conflicts', clientHidden: true },
      { ...own, id: 'f-team-sync', mailboxId: 'mb-team', name: 'Sync Issues', displayName: 'Sync Issues', clientHidden: true },
    ];
    db.folders.push(...(hidden as never[]));
    for (const cmd of ['LIST "" "*"', 'LSUB "" "*"', 'LIST "" "%"', 'LIST "" "*" RETURN (CHILDREN)']) {
      assert.equal(untagged(await client.cmd(cmd), /Sync Issues/).length, 0, cmd);
    }
    assert.equal((await client.cmd('SELECT "Sync Issues"')).status, 'OK');
    assert.equal((await client.cmd('CREATE "Sync Issues"')).status, 'NO');
    // a normal folder below a helper folder keeps its (existing) parent listed
    db.folders.push({ ...own, id: 'f-sync-mine', name: 'Sync Issues.Mine', displayName: 'Mine' } as never);
    assert.deepEqual(untagged(await client.cmd('LIST "" "*"'), /Sync Issues/).map((l) => l.replace(/^.*" /, '')), ['"Sync Issues"', '"Sync Issues.Mine"']);
    assert.equal(untagged(await client.cmd('LIST "" "Sync Issues"'), /Noselect|NonExistent/).length, 0);
  });

  test('10.24 dot mode labels: display name without dots, else the address; equal labels get the address', () => {
    const a = (email: string, displayName: string, kind: 'shared' | 'delegated' = 'shared') => ({ email, displayName, kind }) as never;
    assert.equal(dotLabel(a('support@heybuddy.fit', 'HEYBUDDY-Support')), 'HEYBUDDY-Support');
    assert.equal(dotLabel(a('x@y.de', 'Team v1.2 / Nord')), 'Team v1 2 Nord');
    assert.equal(dotLabel(a('x@y.de', 'x@y.de')), 'x@y_de');
    assert.equal(dotLabel(a('x@y.de', 'Ali\u200Bce\u202E Smith')), 'Ali ce Smith');
    const m = (email: string, displayName: string, mailboxId: string, kind: 'shared' | 'delegated' = 'shared') => ({ email, displayName, kind, mailboxId }) as never;
    const one = m('a@x.de', 'Team', 'mb-a'), two = m('b@x.de', 'team', 'mb-b'), other = m('c@x.de', 'Team', 'mb-c', 'delegated');
    const levels = assignDotLevels([one, two, other]);
    assert.deepEqual([levels.get(one), levels.get(two), levels.get(other)], ['Team (a@x_de)', 'team (b@x_de)', 'Team']);
    // a.b@ and a_b@ without display names, and a display name copying a suffixed label: still unique
    const p = m('a.b@x.de', 'a.b@x.de', 'mb-00000001'), q = m('a_b@x.de', 'a_b@x.de', 'mb-00000002');
    const r1 = m('alice@x.de', 'Alice', 'mb-r1'), r2 = m('al@x.de', 'Alice', 'mb-r2'), fake = m('aaron@x.de', 'Alice (alice@x_de)', 'mb-r3');
    const all = [p, q, r1, r2, fake];
    const labels = assignDotLevels(all);
    const shown = all.map((x) => labels.get(x)!.toLowerCase());
    assert.equal(new Set(shown).size, all.length, shown.join(' | '));
    assert.notEqual(labels.get(fake), labels.get(r1));
  });

  test('10.24 dot mode: the "/" spelling stays reserved (no personal folder that would vanish after a switch back)', async (t) => {
    setForeignDotDelimiter(true);
    t.after(() => setForeignDotDelimiter(false));
    const { client } = await login(t);
    const r = await client.cmd('CREATE "Shared/team@example.test/INBOX"');
    assert.equal(r.status, 'NO', r.tagged);
  });

  test('the prefix, the address and INBOX are case-insensitive', async (t) => {
    const { client } = await login(t);
    const s = await client.cmd('STATUS "shared/TEAM@example.test/inbox" (MESSAGES)');
    assert.equal(s.status, 'OK', s.tagged);
  });
});

// ─── SELECT / FETCH / STORE / SEARCH / EXPUNGE ───────────────────────────────

describe('SELECT and message commands on foreign folders', () => {
  test('SELECT on a FULL_ACCESS shared mailbox is read-write with that mailbox\'s UIDVALIDITY and counters', async (t) => {
    const { client } = await login(t);
    const r = await client.cmd(`SELECT ${TEAM}`);
    assert.match(r.tagged, /OK \[READ-WRITE\]/);
    assert.ok(r.lines.includes('* 2 EXISTS'));
    assert.ok(r.lines.includes('* OK [UIDVALIDITY 555] UIDs valid'));
    assert.ok(r.lines.includes('* OK [UIDNEXT 3] Predicted next UID'));
    const f = await client.cmd('FETCH 1:* (UID FLAGS ENVELOPE)');
    assert.equal(untagged(f, /FETCH/).length, 2);
    assert.match(f.raw, /Team one/);
    assert.doesNotMatch(f.raw, /Bob own mail|TOPSECRET/);
  });

  test('STORE writes through the message store of the target mailbox (its modSeq, not the own one)', async (t) => {
    const { client, db } = await login(t);
    await client.cmd('ENABLE CONDSTORE');
    await client.cmd(`SELECT ${TEAM}`);
    const r = await client.cmd('UID STORE 2 +FLAGS (\\Flagged)');
    assert.equal(r.status, 'OK', r.tagged);
    assert.deepEqual(db.msg('m-team-2').flags, ['\\Flagged']);
    assert.equal(db.mailbox('mb-team').highestModSeq, 11n);
    assert.equal(db.mailbox('mb-bob').highestModSeq, 10n);
    assert.match(r.raw, /MODSEQ \(11\)/);
  });

  test('FETCH BODY[] sets \\Seen in a read-write foreign mailbox, SEARCH works on its messages', async (t) => {
    const { client, db } = await login(t);
    await client.cmd(`SELECT ${ALICE}`);
    const s = await client.cmd('UID SEARCH UNSEEN');
    assert.ok(s.lines.includes('* SEARCH 1'), s.raw);
    await client.cmd('FETCH 1 BODY[]');
    assert.deepEqual(db.msg('m-alice-1').flags, ['\\Seen']);
  });

  test('EXPUNGE removes \\Deleted messages of the foreign folder only', async (t) => {
    const { client, db } = await login(t);
    await client.cmd(`SELECT ${TEAM}`);
    await client.cmd('STORE 1 +FLAGS.SILENT (\\Deleted)');
    const r = await client.cmd('EXPUNGE');
    assert.ok(r.lines.includes('* 1 EXPUNGE'), r.raw);
    assert.ok(db.msg('m-team-1').deletedAt);
    assert.equal(db.msg('m-bob-1').deletedAt, null);
  });

  test('read-only permission: SELECT is [READ-ONLY] and every write is NO [NOPERM]', async (t) => {
    const { client, db } = await login(t);
    const sel = await client.cmd(`SELECT ${RO}`);
    assert.match(sel.tagged, /OK \[READ-ONLY\] SELECT completed/);
    assert.ok(sel.lines.includes('* OK [PERMANENTFLAGS ()] No permanent flags permitted'));
    for (const cmd of ['STORE 1 +FLAGS (\\Seen)', 'UID STORE 3 +FLAGS (\\Deleted)', 'EXPUNGE', 'UID EXPUNGE 3', 'MOVE 1 INBOX', 'UID MOVE 3 INBOX']) {
      const r = await client.cmd(cmd);
      assert.match(r.tagged, /NO \[NOPERM\]/, `${cmd}: ${r.tagged}`);
    }
    // Reading does not set \Seen; copying out is allowed.
    await client.cmd('FETCH 1 BODY[]');
    assert.deepEqual(db.msg('m-ro-3').flags, []);
    const copy = await client.cmd('COPY 1 Work');
    assert.match(copy.tagged, /OK \[COPYUID 777 3 2\]/);
    assert.equal(db.messages.filter((m) => m.folderId === 'f-bob-work').length, 1);
    assert.equal(db.msg('m-ro-3').deletedAt, null);
  });

  test('read-only delegation behaves the same (Other Users)', async (t) => {
    const { client } = await login(t);
    const sel = await client.cmd(`SELECT ${CAROL}`);
    assert.match(sel.tagged, /\[READ-ONLY\]/);
    assert.match((await client.cmd('STORE 1 +FLAGS (\\Seen)')).tagged, /NO \[NOPERM\]/);
  });

  test('EXAMINE on a FULL_ACCESS mailbox keeps the EXAMINE semantics', async (t) => {
    const { client } = await login(t);
    const r = await client.cmd(`EXAMINE ${TEAM}`);
    assert.match(r.tagged, /\[READ-ONLY\] EXAMINE/);
    assert.match((await client.cmd('STORE 1 +FLAGS (\\Seen)')).tagged, /NO \[READ-ONLY\]/);
  });

  test('THREAD REFERENCES uses the References of the selected shared folder', async (t) => {
    const { client, db } = await login(t);
    Object.assign(db.msg('m-team-2'), { subject: 'Other subject', inReplyTo: '<gone@example.test>', references: '<m-team-1@example.test> <gone@example.test>' });
    await client.cmd(`SELECT ${TEAM}`);
    const r = await client.cmd('UID THREAD REFERENCES UTF-8 ALL');
    assert.deepEqual(r.lines, ['* THREAD (1 2)']);
  });

  test('IMAP4rev2 SELECT names the foreign mailbox with its "/" delimiter', async (t) => {
    const { client } = await login(t);
    await client.cmd('ENABLE IMAP4rev2');
    const r = await client.cmd(`SELECT ${TEAM}`);
    assert.ok(r.lines.includes('* LIST () "/" "Shared/team@example.test/INBOX"'), r.raw);
  });

  test('QRESYNC resynchronises against the foreign mailbox\'s modSeq', async (t) => {
    const { client, db } = await login(t);
    db.msg('m-team-2').modSeq = 12n;
    db.mailbox('mb-team').highestModSeq = 12n;
    await client.cmd('ENABLE QRESYNC');
    const r = await client.cmd(`SELECT ${TEAM} (QRESYNC (555 11))`);
    assert.ok(r.lines.includes('* OK [HIGHESTMODSEQ 12] Highest'), r.raw);
    assert.deepEqual(untagged(r, /FETCH/), ['* 2 FETCH (UID 2 FLAGS () MODSEQ (12))']);
  });

  test('a delivery into a selected shared folder is pushed to an IDLE session of another user', async (t) => {
    setIdlePollInterval(60_000);
    const { client, db } = await login(t);
    await client.cmd(`SELECT ${TEAM}`);
    client.write('I1 IDLE\r\n');
    assert.match(await client.line(), /^\+ /);
    const m = db.deliver('f-team-inbox', 'Pushed');
    (db as unknown as { emit: (e: Row) => void }).emit({ userId: 'someone-else', folderId: 'f-team-inbox', messageId: m.id, uid: m.uid, subject: 'Pushed' });
    assert.equal(await client.line(), '* 3 EXISTS');
    client.write('DONE\r\n');
    assert.match(await client.line(), /^I1 OK/);
  });
});

// ─── COPY / MOVE / APPEND across mailboxes, quota ────────────────────────────

describe('COPY, MOVE and APPEND between the own and foreign mailboxes', () => {
  test('COPY from a shared folder into the own INBOX and back uses each target\'s UIDs', async (t) => {
    const { client, db } = await login(t);
    await client.cmd(`SELECT ${TEAM}`);
    const out = await client.cmd('UID COPY 2 INBOX');
    assert.match(out.tagged, /OK \[COPYUID 777 2 2\]/);
    assert.equal(db.messages.filter((m) => m.folderId === 'f-bob-inbox').length, 2);
    await client.cmd('SELECT INBOX');
    const back = await client.cmd(`UID COPY 1 ${TEAM}`);
    assert.match(back.tagged, /OK \[COPYUID 555 1 3\]/);
    assert.equal(db.mailbox('mb-team').uidNext, 4);
  });

  test('MOVE from the own INBOX into a delegated mailbox', async (t) => {
    const { client, db } = await login(t);
    await client.cmd('SELECT INBOX');
    const r = await client.cmd('UID MOVE 1 "Other Users/alice@example.test/Archive"');
    assert.equal(r.status, 'OK', r.tagged);
    assert.ok(r.lines.some((l) => l.includes('[COPYUID 600 1 2]')), r.raw);
    assert.equal(db.msg('m-bob-1').folderId, 'f-alice-archive');
    assert.equal(db.msg('m-bob-1').uid, 2);
  });

  test('COPY / MOVE / APPEND into a read-only foreign mailbox are NO [NOPERM]', async (t) => {
    const { client, db } = await login(t);
    await client.cmd('SELECT INBOX');
    assert.match((await client.cmd(`COPY 1 ${RO}`)).tagged, /NO \[NOPERM\]/);
    assert.match((await client.cmd(`MOVE 1 ${CAROL}`)).tagged, /NO \[NOPERM\]/);
    const a = await client.append(RO, 'Subject: x\r\n\r\nbody');
    assert.match(a.tagged, /NO \[NOPERM\]/);
    assert.equal(db.messages.filter((m) => m.folderId === 'f-ro-inbox').length, 1);
  });

  test('APPEND into a FULL_ACCESS shared mailbox allocates its UID', async (t) => {
    const { client, db } = await login(t);
    const a = await client.append(TEAM, 'Subject: appended\r\n\r\nbody');
    assert.match(a.tagged, /OK \[APPENDUID 555 3\]/);
    assert.equal(db.messages.find((m) => m.subject === 'appended')?.folderId, 'f-team-inbox');
  });

  test('quota is the target mailbox\'s own: a full shared mailbox refuses APPEND/COPY, a full own one does not matter', async (t) => {
    const { client } = await login(t);
    const g = (globalThis as unknown as { __coremailTest: Row }).__coremailTest;
    g['overQuota'] = (mailboxId: string) => mailboxId === 'mb-team';
    assert.match((await client.append(TEAM, 'Subject: q\r\n\r\nx')).tagged, /NO \[OVERQUOTA\]/);
    await client.cmd('SELECT INBOX');
    assert.match((await client.cmd(`COPY 1 ${TEAM}`)).tagged, /NO \[OVERQUOTA\]/);
    g['overQuota'] = (mailboxId: string) => mailboxId === 'mb-bob';
    assert.match((await client.append(ALICE, 'Subject: q\r\n\r\nx')).tagged, /OK \[APPENDUID 600/);
    g['overQuota'] = undefined;
  });
});

// ─── Folder management and ACL ───────────────────────────────────────────────

describe('CREATE/DELETE/RENAME and ACL rights', () => {
  test('FULL_ACCESS may manage folders inside the foreign mailbox; read-only may not', async (t) => {
    const { client, db } = await login(t);
    assert.equal((await client.cmd('CREATE "Shared/team@example.test/New/Sub"')).status, 'OK');
    assert.ok(db.folders.some((x) => x.mailboxId === 'mb-team' && x.name === 'New.Sub'));
    assert.equal((await client.cmd('RENAME "Shared/team@example.test/New/Sub" "Shared/team@example.test/Renamed"')).status, 'OK');
    assert.ok(db.folders.some((x) => x.mailboxId === 'mb-team' && x.name === 'Renamed'));
    assert.match((await client.cmd('RENAME "Shared/team@example.test/Renamed" "Mine"')).tagged, /NO \[CANNOT\]/);
    assert.equal((await client.cmd('DELETE "Shared/team@example.test/Renamed"')).status, 'OK');
    assert.match((await client.cmd('CREATE "Shared/ro@example.test/New"')).tagged, /NO \[NOPERM\]/);
    assert.match((await client.cmd(`DELETE "Other Users/carol@example.test/INBOX"`)).tagged, /NO/);
    // 10.15.1: system folders of a foreign mailbox stay, even with FULL_ACCESS
    assert.match((await client.cmd('DELETE "Other Users/alice@example.test/Archive"')).tagged, /NO \[CANNOT\] Archive is a system folder/);
    assert.match((await client.cmd('RENAME "Other Users/alice@example.test/Archive" "Other Users/alice@example.test/Alt"')).tagged, /NO \[CANNOT\] Archive is a system folder/);
    assert.match((await client.cmd('CREATE "Shared/team@example.test"')).tagged, /NO \[NOPERM\]/);
    assert.match((await client.cmd('CREATE "Shared/team@example.test/a.b"')).tagged, /NO \[NOPERM\]/);
  });

  test('personal folders under a reserved prefix are hidden from LIST; CREATE/RENAME into a prefix say it is reserved', async (t) => {
    const { client, db } = await login(t);
    // Legacy personal folders (created before 9.1) whose names start with a namespace prefix.
    db.folders.push(
      { id: 'f-bob-legacy1', mailboxId: 'mb-bob', name: 'Shared/old', displayName: 'Shared/old' },
      { id: 'f-bob-legacy2', mailboxId: 'mb-bob', name: 'other users/x', displayName: 'other users/x' },
      { id: 'f-bob-legacy3', mailboxId: 'mb-bob', name: 'Shared/team@example.test/INBOX', displayName: 'Shared/team@example.test/INBOX' },
    );
    const r = await client.cmd('LIST "" "*"');
    assert.equal(r.status, 'OK');
    assert.equal(untagged(r, /Shared\/old|other users\/x/i).length, 0, r.raw);
    // The real shared entry is listed once, with the "/" delimiter (not shadowed by the personal one).
    assert.deepEqual(untagged(r, /"Shared\/team@example.test\/INBOX"$/), ['* LIST (\\HasNoChildren) "/" "Shared/team@example.test/INBOX"']);
    assert.ok(untagged(r, /"Work"$/).length === 1, 'ordinary personal folders stay listed');

    const c = await client.cmd('CREATE "Shared/nobody@example.test/New"');
    assert.match(c.tagged, /NO \[NOPERM\].*reserved/, c.tagged);
    const c2 = await client.cmd('CREATE "shared/Whatever"');
    assert.match(c2.tagged, /NO \[NOPERM\].*"Shared\/" are reserved/, c2.tagged);
    const rn = await client.cmd('RENAME Work "Other Users/zed@example.test/Work"');
    assert.match(rn.tagged, /NO \[NOPERM\].*"Other Users\/" are reserved/, rn.tagged);
    assert.ok(db.folders.some((x) => x.id === 'f-bob-work' && x.name === 'Work'), 'nothing renamed');
    assert.equal(db.folders.filter((x) => x.mailboxId === 'mb-bob' && /^shared\//i.test(x.name)).length, 2, 'nothing created');
  });

  test('MYRIGHTS maps the permission; GETACL/LISTRIGHTS of others and SETACL are NOPERM', async (t) => {
    const { client } = await login(t);
    assert.deepEqual((await client.cmd(`MYRIGHTS ${TEAM}`)).lines, ['* MYRIGHTS "Shared/team@example.test/INBOX" lrswipkxtecd']);
    assert.deepEqual((await client.cmd(`MYRIGHTS ${RO}`)).lines, ['* MYRIGHTS "Shared/ro@example.test/INBOX" lr']);
    assert.deepEqual((await client.cmd(`MYRIGHTS ${ALICE}`)).lines, ['* MYRIGHTS "Other Users/alice@example.test/INBOX" lrswipkxtecd']);
    assert.deepEqual((await client.cmd(`MYRIGHTS ${CAROL}`)).lines, ['* MYRIGHTS "Other Users/carol@example.test/INBOX" lr']);
    assert.deepEqual((await client.cmd('MYRIGHTS INBOX')).lines, ['* MYRIGHTS "INBOX" lrswipkxteacd']);
    assert.match((await client.cmd(`GETACL ${TEAM}`)).tagged, /NO \[NOPERM\]/);
    assert.deepEqual((await client.cmd(`LISTRIGHTS ${RO} bob@example.test`)).lines, ['* LISTRIGHTS "Shared/ro@example.test/INBOX" "bob@example.test" lr']);
    assert.match((await client.cmd(`LISTRIGHTS ${TEAM} carol@example.test`)).tagged, /NO \[NOPERM\]/);
    assert.match((await client.cmd(`SETACL ${TEAM} carol@example.test lr`)).tagged, /NO \[NOPERM\]/, 'FULL_ACCESS does not administer permissions');
    assert.match((await client.cmd(`DELETEACL ${TEAM} carol@example.test`)).tagged, /NO \[NOPERM\]/);
  });
});

// ─── IDOR: no foreign folder or message without a current permission ─────────

describe('IDOR — nothing of another mailbox is reachable without a current permission', () => {
  const inaccessible = [SECRET, DAVE, SENDONLY, NOBODY, '"Shared/team@example.test/Missing"'];

  test('SELECT / EXAMINE / STATUS / SUBSCRIBE / MYRIGHTS / GETACL / LISTRIGHTS / SETACL / GETQUOTAROOT / DELETE answer like a missing mailbox', async (t) => {
    const { client } = await login(t);
    for (const name of inaccessible) {
      for (const cmd of [
        `SELECT ${name}`, `EXAMINE ${name}`, `STATUS ${name} (MESSAGES)`, `SUBSCRIBE ${name}`, `MYRIGHTS ${name}`,
        `GETACL ${name}`, `LISTRIGHTS ${name} bob@example.test`, `SETACL ${name} bob@example.test lr`,
        `GETQUOTAROOT ${name}`, `DELETE ${name}`,
      ]) {
        const r = await client.cmd(cmd);
        assert.match(r.tagged, /NO \[NONEXISTENT\]/, `${cmd}: ${r.tagged}`);
        assert.doesNotMatch(r.raw, /TOPSECRET|MESSAGES \d/, cmd);
      }
    }
  });

  test('APPEND / COPY / MOVE into an inaccessible mailbox are refused like a missing one and write nothing', async (t) => {
    const { client, db } = await login(t);
    const before = db.messages.length;
    for (const name of [SECRET, DAVE, SENDONLY]) {
      assert.match((await client.append(name, 'Subject: x\r\n\r\ny')).tagged, /NO \[TRYCREATE\]/, name);
    }
    await client.cmd('SELECT INBOX');
    for (const name of [SECRET, DAVE, SENDONLY]) {
      assert.match((await client.cmd(`COPY 1 ${name}`)).tagged, /NO \[TRYCREATE\]/, name);
      assert.match((await client.cmd(`UID MOVE 1 ${name}`)).tagged, /NO \[TRYCREATE\]/, name);
      assert.match((await client.cmd(`CREATE "${name.slice(1, -1).replace('/INBOX', '/New')}"`)).tagged, /NO \[NOPERM\]/, name);
      assert.match((await client.cmd(`RENAME Work ${name.replace('INBOX', 'X')}`)).tagged, /NO \[NOPERM\]/, name);
    }
    assert.equal(db.messages.length, before);
    assert.equal(db.msg('m-bob-1').folderId, 'f-bob-inbox');
    assert.ok(!db.folders.some((x) => ['mb-secret', 'mb-dave', 'mb-sendonly'].includes(x.mailboxId) && x.name !== 'INBOX'));
  });

  test('UID / sequence addressing never leaves the selected folder', async (t) => {
    const { client, db } = await login(t);
    await client.cmd('SELECT INBOX');
    // UIDs that exist in other mailboxes (1 = secret/dave/alice/team, 3 = ro, 4 = carol).
    const f = await client.cmd('UID FETCH 1:* (UID BODY.PEEK[HEADER.FIELDS (SUBJECT)])');
    assert.equal(untagged(f, /FETCH/).length, 1);
    assert.doesNotMatch(f.raw, /TOPSECRET|Team|Alice|Carol|Readonly/);
    await client.cmd('UID STORE 1:* +FLAGS (\\Deleted)');
    await client.cmd('UID EXPUNGE 1:*');
    for (const id of ['m-secret-1', 'm-dave-1', 'm-team-1', 'm-alice-1']) assert.equal(db.msg(id).deletedAt, null, id);
    // From a shared folder: COPY addresses the shared folder's messages only.
    await client.cmd(`SELECT ${TEAM}`);
    const c = await client.cmd('UID COPY 1:* INBOX');
    assert.match(c.tagged, /OK \[COPYUID 777 1:2 2:3\]|OK \[COPYUID 777 1,2 2,3\]/);
    assert.ok(!db.messages.some((m) => m.folderId === 'f-bob-inbox' && /TOPSECRET/.test(m.subject)));
    const s = await client.cmd('UID SEARCH ALL');
    assert.ok(s.lines.includes('* SEARCH 1 2'), s.raw);
  });

  test('LIST patterns never reveal inaccessible accounts', async (t) => {
    const { client } = await login(t);
    for (const p of ['"*"', '"Shared/*"', '"Other Users/%"', '"Shared/secret@example.test/*"', '"Other Users/dave@example.test/%"']) {
      const r = await client.cmd(`LIST "" ${p}`);
      assert.equal(untagged(r, /secret|dave|sendonly/).length, 0, `${p}: ${r.raw}`);
    }
    const lsub = await client.cmd('LSUB "" "*"');
    assert.equal(untagged(lsub, /secret|dave|sendonly/).length, 0);
  });
});

// ─── Live permission changes ─────────────────────────────────────────────────

describe('permission changes take effect on a live session', () => {
  test('a revoked permission refuses the next write immediately and closes the mailbox ([CLOSED])', async (t) => {
    const { client, db } = await login(t);
    await client.cmd(`SELECT ${TEAM}`);
    db.sharedPerms = db.sharedPerms.filter((p) => !(p.userId === 'u1' && p.sharedMailboxId === 's1'));
    // Writes re-read the permission without the cache.
    const r = await client.cmd('STORE 1 +FLAGS (\\Flagged)');
    assert.ok(r.lines.includes('* OK [CLOSED] Access to the selected mailbox was revoked'), r.raw);
    assert.match(r.tagged, /NO \[NOPERM\]/);
    assert.deepEqual(db.msg('m-team-1').flags, ['\\Seen']);
    // The mailbox is closed: further message commands do not reach it.
    const f = await client.cmd('FETCH 1 (FLAGS)');
    assert.equal(f.status, 'NO');
    assert.match((await client.cmd(`SELECT ${TEAM}`)).tagged, /NO \[NONEXISTENT\]/);
    assert.match((await client.cmd(`STATUS ${TEAM} (MESSAGES)`)).tagged, /NO \[NONEXISTENT\]/);
  });

  test('reads see a revocation once the cache expires (≤ 30 s) or is invalidated', async (t) => {
    const { client, db } = await login(t);
    await client.cmd(`SELECT ${ALICE}`);
    db.delegates = db.delegates.filter((d) => d.mailboxId !== 'mb-alice');
    invalidateAccessCaches(); // what an auth invalidation event / the 30 s expiry does
    const r = await client.cmd('UID FETCH 1 (FLAGS)');
    assert.ok(r.lines.includes('* OK [CLOSED] Access to the selected mailbox was revoked'), r.raw);
    assert.match(r.tagged, /NO \[NOPERM\]/);
    assert.equal(untagged(r, /FETCH/).length, 0);
    assert.match((await client.cmd('CLOSE')).tagged, /OK|NO/);
  });

  test('a cache lifetime of 0 re-reads the permission on every command', async (t) => {
    const saved = namespaceConfig();
    setNamespaceConfig({ ...saved, cacheMs: 0 });
    t.after(() => setNamespaceConfig(saved));
    const { client, db } = await login(t);
    await client.cmd(`SELECT ${TEAM}`);
    const reads = db.accessReads;
    await client.cmd('NOOP');
    await client.cmd('FETCH 1 (FLAGS)');
    assert.ok(db.accessReads >= reads + 2, `${db.accessReads} vs ${reads}`);
  });

  test('a downgrade to READ_ONLY makes the selected mailbox read-only (NOPERM on writes)', async (t) => {
    const { client, db } = await login(t);
    await client.cmd(`SELECT ${TEAM}`);
    db.sharedPerms = db.sharedPerms.map((p) => (p.userId === 'u1' && p.sharedMailboxId === 's1' && p.permission === 'FULL_ACCESS' ? { ...p, permission: 'READ_ONLY' } : p));
    assert.match((await client.cmd('UID STORE 2 +FLAGS (\\Seen)')).tagged, /NO \[NOPERM\]/);
    assert.deepEqual(db.msg('m-team-2').flags, []);
    assert.match((await client.cmd('EXPUNGE')).tagged, /NO \[NOPERM\]/);
    // Reading keeps working; \Seen is not set implicitly any more.
    const f = await client.cmd('FETCH 2 BODY[]');
    assert.equal(f.status, 'OK', f.tagged);
    assert.deepEqual(db.msg('m-team-2').flags, []);
  });

  test('a revocation during IDLE closes the mailbox on the next check', async (t) => {
    setIdlePollInterval(60_000);
    const { client, db } = await login(t);
    await client.cmd(`SELECT ${TEAM}`);
    client.write('I1 IDLE\r\n');
    assert.match(await client.line(), /^\+ /);
    await new Promise((r) => setTimeout(r, 50)); // the initial IDLE check has finished
    db.sharedPerms = [];
    invalidateAccessCaches();
    const m = db.deliver('f-team-inbox', 'after revoke');
    (db as unknown as { emit: (e: Row) => void }).emit({ userId: 'x', folderId: 'f-team-inbox', messageId: m.id, uid: m.uid, subject: 'x' });
    assert.equal(await client.line(), '* OK [CLOSED] Access to the selected mailbox was revoked');
    client.write('DONE\r\n');
    assert.match(await client.line(), /^I1 OK/);
  });

  test('a permission-change event closes a revoked read-only folder during IDLE at once', async (t) => {
    setIdlePollInterval(60_000);
    const { client, db } = await login(t);
    assert.equal((await client.cmd(`EXAMINE ${RO}`)).status, 'OK');
    client.write('I2 IDLE\r\n');
    assert.match(await client.line(), /^\+ /);
    await new Promise((r) => setTimeout(r, 50));
    db.sharedPerms = db.sharedPerms.filter((p) => !(p.userId === 'u1' && p.sharedMailboxId === 's2'));
    // Another user's event changes nothing for bob's session …
    applyAuthInvalidation({ userId: 'u2' });
    await assert.rejects(client.line(200), /timeout/);
    // … bob's own (what publishUserAuthChange(granteeId, 'permission-change') delivers) closes it, no new mail needed.
    applyAuthInvalidation({ userId: 'u1' });
    assert.equal(await client.line(), '* OK [CLOSED] Access to the selected mailbox was revoked');
    client.write('DONE\r\n');
    assert.match(await client.line(), /^I2 OK/);
  });

  test('a permission-change event: the next command of a non-idle session gets [CLOSED]', async (t) => {
    const { client, db } = await login(t);
    assert.equal((await client.cmd(`EXAMINE ${RO}`)).status, 'OK');
    assert.equal((await client.cmd('NOOP')).status, 'OK'); // cache warm
    db.sharedPerms = db.sharedPerms.filter((p) => !(p.userId === 'u1' && p.sharedMailboxId === 's2'));
    applyAuthInvalidation({ userId: 'u1' });
    const r = await client.cmd('FETCH 1 (FLAGS)');
    assert.ok(r.lines.includes('* OK [CLOSED] Access to the selected mailbox was revoked'), r.raw);
    assert.match(r.tagged, /NO \[NOPERM\]/);
  });

  test('10.13: after a revoked grant the folders leave LIST / LSUB and the names a client cached answer like missing mailboxes (also a new session)', async (t) => {
    const { client, db, loginAs } = await login(t);
    assert.equal(untagged(await client.cmd('LIST "" "*"'), /team@example\.test/).length, 4, 'listed while granted');
    db.sharedPerms = db.sharedPerms.filter((p) => !(p.userId === 'u1' && p.sharedMailboxId === 's1'));
    applyAuthInvalidation({ userId: 'u1', reason: 'permission-change' });
    for (const c of [client, await loginAs('bob@example.test')]) {
      for (const cmd of ['LIST "" "*"', 'LSUB "" "*"', 'LIST "" "Shared/*"', 'LIST (SUBSCRIBED) "" "*"']) {
        const r = await c.cmd(cmd);
        assert.equal(r.status, 'OK', cmd);
        assert.equal(untagged(r, /team@example\.test/).length, 0, `${cmd}: ${r.raw}`);
      }
      for (const cmd of [`SELECT ${TEAM}`, `EXAMINE ${TEAM}`, `STATUS ${TEAM} (MESSAGES UIDNEXT)`, 'SELECT "Shared/team@example.test/Projects"']) {
        const r = await c.cmd(cmd);
        assert.match(r.tagged, /NO \[NONEXISTENT\]/, `${cmd}: ${r.tagged}`);
        assert.doesNotMatch(r.raw, /MESSAGES \d|EXISTS/, cmd);
      }
    }
  });

  test('10.12.1: a deactivated owner closes the delegate\'s IDLE on the owner\'s folder at once; another owner\'s event does not wake it', async (t) => {
    setIdlePollInterval(60_000);
    const { client, db } = await login(t);
    assert.equal((await client.cmd(`SELECT ${ALICE}`)).status, 'OK');
    client.write('I4 IDLE\r\n');
    assert.match(await client.line(), /^\+ /);
    await new Promise((r) => setTimeout(r, 50));
    db.users.find((u) => u.id === 'u2')!.active = false; // alice deactivated (the event below is all bob hears)
    applyAuthInvalidation({ userId: 'u3', reason: 'deactivated' });
    await assert.rejects(client.line(200), /timeout/, 'carol\'s deactivation leaves the session idling');
    applyAuthInvalidation({ userId: 'u2', reason: 'deactivated' });
    assert.equal(await client.line(), '* OK [CLOSED] Access to the selected mailbox was revoked');
    client.write('DONE\r\n');
    assert.match(await client.line(), /^I4 OK/);
  });
});

// ─── 9.4 auto-mapping and mailbox access audit ──────────────────────────────

type AuditEvent = { action: string; source: string; actorId: string; target: { kind: string; sharedMailboxId: string | null; mailboxId: string }; changes?: Record<string, unknown> };
const auditLog = (): AuditEvent[] => ((globalThis as unknown as { __coremailTest: { accessAudit?: AuditEvent[] } }).__coremailTest.accessAudit ??= []);

describe('9.4: auto-mapping and the mailbox access audit', () => {
  test('a grant without auto-mapping is not listed until the user adds it; SELECT works regardless', async (t) => {
    const { client, db } = await login(t);
    db.sharedPerms.find((p) => p.sharedMailboxId === 's2')!.autoMap = false;
    invalidateAccessCaches();
    let r = await client.cmd('LIST "" "*"');
    assert.equal(untagged(r, /ro@example.test/).length, 0, r.raw);
    assert.ok(untagged(r, /team@example.test/).length > 0, 'auto-mapped ones stay');
    assert.equal((await client.cmd(`EXAMINE ${RO}`)).status, 'OK', 'access does not depend on the listing');
    db.added = ['shared:s2'];
    invalidateAccessCaches();
    r = await client.cmd('LIST "" "*"');
    assert.ok(untagged(r, /"Shared\/ro@example.test\/INBOX"$/).length === 1, r.raw);
  });

  test('SELECT, EXPUNGE, MOVE and folder changes in foreign mailboxes are audited; the own mailbox is not', async (t) => {
    const { client } = await login(t);
    auditLog().length = 0;
    await client.cmd('SELECT INBOX');
    assert.equal(auditLog().length, 0, 'own mailbox');
    await client.cmd(`SELECT ${TEAM}`);
    const open = auditLog().find((e) => e.action === 'mailbox.foreign.open');
    assert.deepEqual([open?.source, open?.actorId, open?.target.kind, open?.target.sharedMailboxId, open?.target.mailboxId], ['imap', 'u1', 'shared', 's1', 'mb-team']);
    await client.cmd('STORE 1 +FLAGS.SILENT (\\Deleted)');
    await client.cmd('EXPUNGE');
    const del = auditLog().find((e) => e.action === 'mailbox.foreign.message.delete');
    assert.equal(del?.changes?.['count'], 1);
    await client.cmd('MOVE 1 INBOX');
    assert.equal(auditLog().find((e) => e.action === 'mailbox.foreign.message.move')?.changes?.['count'], 1);
    await client.cmd('CREATE "Other Users/alice@example.test/Audit"');
    const created = auditLog().find((e) => e.action === 'mailbox.foreign.folder.create');
    assert.deepEqual([created?.target.kind, created?.target.mailboxId], ['delegated', 'mb-alice']);
    await client.cmd('RENAME "Other Users/alice@example.test/Audit" "Other Users/alice@example.test/Audit2"');
    await client.cmd('DELETE "Other Users/alice@example.test/Audit2"');
    assert.ok(auditLog().some((e) => e.action === 'mailbox.foreign.folder.update'));
    assert.ok(auditLog().some((e) => e.action === 'mailbox.foreign.folder.delete'));
  });

  test('10.9.6: the EXPUNGE / CLOSE audit counts the rows removed, not the rows read', async (t) => {
    const { client, db } = await login(t);
    await client.cmd(`SELECT ${TEAM}`);
    await client.cmd('STORE 1:2 +FLAGS.SILENT (\\Deleted)');
    auditLog().length = 0;
    // another client clears \Deleted on UID 2 between the read and the expunge
    db.beforeTransaction = () => {
      db.beforeTransaction = undefined;
      const m = db.messages.find((x) => x.folderId === 'f-team-inbox' && x.uid === 2)!;
      m.flags = m.flags.filter((f) => f !== '\\Deleted');
    };
    assert.equal((await client.cmd('CLOSE')).status, 'OK');
    const del = auditLog().filter((e) => e.action === 'mailbox.foreign.message.delete');
    assert.deepEqual(del.map((e) => e.changes?.['count']), [1]);
  });
});

// ─── w3: folder permissions ──────────────────────────────────────────────────

const ROLE = { owner: 0x7fb, editor: 0x47b, author: 0x41b, reviewer: 0x401, visible: 0x400 } as const;
const DAVE_SUB = '"Other Users/dave@example.test/Projects/Sub"';
const DAVE_PROJ = '"Other Users/dave@example.test/Projects"';

/** dave's mailbox (no mailbox-level grant for bob): INBOX, Projects, Projects.Sub, Private — one message each. */
function daveFolders(db: Db): void {
  db.folders.push(
    { id: 'f-dave-proj', mailboxId: 'mb-dave', name: 'Projects', displayName: 'Projects' },
    { id: 'f-dave-sub', mailboxId: 'mb-dave', name: 'Projects.Sub', displayName: 'Projects.Sub' },
    { id: 'f-dave-priv', mailboxId: 'mb-dave', name: 'Private', displayName: 'Private' },
  );
  db.deliver('f-dave-proj', 'Dave project');
  db.deliver('f-dave-sub', 'Dave sub');
  db.deliver('f-dave-priv', 'TOPSECRET private');
  invalidateAccessCaches();
}

const events = (): Array<{ changes: unknown[] }> =>
  ((globalThis as unknown as { __coremailTest: { permissionEvents?: Array<{ changes: unknown[] }> } }).__coremailTest.permissionEvents ??= []);

describe('w3: folder permissions', () => {
  test('Reviewer on a subfolder: only that folder (+ its path) is listed and readable; nothing is writable', async (t) => {
    const { client, db } = await login(t);
    daveFolders(db);
    db.permissions.push(grant('f-dave-sub', 'mb-dave', 'user:u1', ROLE.reviewer));
    invalidateAccessCaches();
    const list = await client.cmd('LIST "" "Other Users/dave@example.test/*"');
    assert.deepEqual(untagged(list, /dave/).map((l) => l.replace(/^\* LIST \(([^)]*)\).*"(Other Users[^"]*)"$/, '$1 $2')), [
      '\\HasNoChildren Other Users/dave@example.test/Projects/Sub',
    ], list.raw);
    assert.doesNotMatch(list.raw, /TOPSECRET|Private|dave@example.test\/INBOX/);
    // one level: the path entry is listed as non-selectable
    const level = await client.cmd('LIST "" "Other Users/dave@example.test/%"');
    assert.deepEqual(untagged(level, /dave/), ['* LIST (\\Noselect \\HasChildren) "/" "Other Users/dave@example.test/Projects"'], level.raw);

    const sel = await client.cmd(`SELECT ${DAVE_SUB}`);
    assert.match(sel.tagged, /OK \[READ-ONLY\]/);
    const fetch = await client.cmd('FETCH 1 (BODY[] FLAGS)');
    assert.equal(fetch.status, 'OK');
    assert.deepEqual(db.messages.find((m) => m.subject === 'Dave sub')!.flags, [], 'a reviewer does not set \\Seen');
    assert.match((await client.cmd('STORE 1 +FLAGS (\\Flagged)')).tagged, /NO \[NOPERM\]/);
    assert.match((await client.cmd('EXPUNGE')).tagged, /NO \[NOPERM\]/);
    assert.match((await client.cmd(`COPY 1 ${DAVE_SUB}`)).tagged, /NO \[NOPERM\]/);
    assert.match((await client.cmd(`MYRIGHTS ${DAVE_SUB}`)).lines[0] ?? '', /MYRIGHTS "Other Users\/dave@example.test\/Projects\/Sub" lr$/);
    assert.match((await client.cmd(`GETACL ${DAVE_SUB}`)).tagged, /NO \[NOPERM\]/);
    assert.match((await client.append(DAVE_SUB, 'Subject: x\r\n\r\nx')).tagged, /NO \[NOPERM\]/);
    assert.match((await client.cmd('CREATE "Other Users/dave@example.test/Projects/Sub/New"')).tagged, /NO \[NOPERM\]/);
    // the path entry, the other folders: like missing mailboxes
    for (const name of [DAVE_PROJ, '"Other Users/dave@example.test/Private"', DAVE]) {
      assert.match((await client.cmd(`SELECT ${name}`)).tagged, /NO \[NONEXISTENT\]/, name);
      assert.match((await client.cmd(`STATUS ${name} (MESSAGES)`)).tagged, /NO \[NONEXISTENT\]/, name);
    }
    assert.ok(auditLog().some((e) => e.action === 'mailbox.foreign.open' && e.target.mailboxId === 'mb-dave'), 'opening is audited');
  });

  test('a visible folder without the read right is listed but cannot be selected', async (t) => {
    const { client, db } = await login(t);
    daveFolders(db);
    db.permissions.push(grant('f-dave-proj', 'mb-dave', 'user:u1', ROLE.visible));
    invalidateAccessCaches();
    assert.match((await client.cmd('LIST "" "Other Users/dave@example.test/*"')).raw, /\\Noselect.*"Other Users\/dave@example.test\/Projects"/);
    assert.match((await client.cmd(`SELECT ${DAVE_PROJ}`)).tagged, /NO \[NOPERM\]/);
    assert.match((await client.cmd(`STATUS ${DAVE_PROJ} (MESSAGES)`)).tagged, /NO \[NOPERM\]/);
  });

  test('Author: APPEND / COPY create own items; STORE and EXPUNGE only on own items', async (t) => {
    const { client, db } = await login(t);
    daveFolders(db);
    db.permissions.push(grant('f-dave-proj', 'mb-dave', 'user:u1', ROLE.author));
    invalidateAccessCaches();
    assert.equal((await client.append(DAVE_PROJ, 'Subject: mine\r\n\r\nbody')).status, 'OK');
    const mine = db.messages.find((m) => m.subject === 'mine')!;
    assert.equal((mine as unknown as Row)['createdBy'], 'u1');
    await client.cmd('SELECT INBOX');
    assert.equal((await client.cmd(`COPY 1 ${DAVE_PROJ}`)).status, 'OK');
    assert.ok(db.messages.some((m) => m.folderId === 'f-dave-proj' && m.subject === 'Bob own mail' && (m as unknown as Row)['createdBy'] === 'u1'));

    const sel = await client.cmd(`SELECT ${DAVE_PROJ}`);
    assert.match(sel.tagged, /OK \[READ-WRITE\]/);
    const daves = db.messages.find((m) => m.subject === 'Dave project')!;
    assert.match((await client.cmd(`UID STORE ${daves.uid} +FLAGS (\\Flagged)`)).tagged, /NO \[NOPERM\]/, 'not the owner\'s message');
    assert.equal((await client.cmd(`UID STORE ${mine.uid} +FLAGS (\\Flagged \\Deleted)`)).status, 'OK');
    assert.equal((await client.cmd('EXPUNGE')).status, 'OK');
    assert.ok(mine.deletedAt, 'own item expunged');
    assert.equal(daves.deletedAt, null);
    assert.match((await client.cmd(`UID MOVE ${daves.uid} INBOX`)).tagged, /NO \[NOPERM\]/, 'moving the owner\'s message out = deleting it');
  });

  test('APPEND flags need the STORE rights: insert-only drops them, Author keeps them on its own item', async (t) => {
    const { client, db } = await login(t);
    daveFolders(db);
    db.permissions.push(grant('f-dave-proj', 'mb-dave', 'user:u1', 0x402)); // visible + create only
    invalidateAccessCaches();
    assert.equal((await client.append(`${DAVE_PROJ} (\\Seen \\Deleted)`, 'Subject: dropped\r\n\r\nx')).status, 'OK');
    assert.deepEqual(db.messages.find((m) => m.subject === 'dropped')!.flags, []);
    db.permissions.length = 0;
    db.permissions.push(grant('f-dave-proj', 'mb-dave', 'user:u1', ROLE.author));
    invalidateAccessCaches();
    assert.equal((await client.append(`${DAVE_PROJ} (\\Seen)`, 'Subject: kept\r\n\r\nx')).status, 'OK');
    assert.deepEqual(db.messages.find((m) => m.subject === 'kept')!.flags, ['\\Seen']);
  });

  test('COPY / MOVE into an insert-only folder drop the flags the copier could not STORE (as APPEND)', async (t) => {
    const { client, db } = await login(t);
    daveFolders(db);
    db.permissions.push(grant('f-dave-proj', 'mb-dave', 'user:u1', 0x402)); // visible + create only
    invalidateAccessCaches();
    await client.cmd('SELECT INBOX');
    assert.equal((await client.cmd('STORE 1 +FLAGS (\\Seen \\Flagged)')).status, 'OK');
    assert.equal((await client.cmd(`COPY 1 ${DAVE_PROJ}`)).status, 'OK');
    const copy = db.messages.find((m) => m.folderId === 'f-dave-proj' && m.subject === 'Bob own mail')!;
    assert.deepEqual(copy.flags, []);
    assert.equal((await client.cmd(`MOVE 1 ${DAVE_PROJ}`)).status, 'OK');
    const moved = db.messages.filter((m) => m.folderId === 'f-dave-proj' && m.subject === 'Bob own mail');
    assert.equal(moved.length, 2);
    assert.ok(moved.every((m) => m.flags.length === 0), 'the moved message too');
  });

  test('COPY with mixed kept flags: each copy keeps its own flags and COPYUID pairs every source with its copy', async (t) => {
    const { client, db } = await login(t);
    daveFolders(db);
    db.messages.push({ ...db.messages.find((x) => x.id === 'm-bob-1')!, id: 'm-bob-2', uid: 2, subject: 'Bob second mail', flags: [] });
    db.messages.push({ ...db.messages.find((x) => x.id === 'm-bob-1')!, id: 'm-bob-3', uid: 3, subject: 'Bob third mail', flags: [] });
    db.permissions.push(grant('f-dave-proj', 'mb-dave', 'user:u1', 0x40a)); // visible + create + edit own, no delete: \Seen kept, \Deleted dropped
    invalidateAccessCaches();
    await client.cmd('SELECT INBOX');
    assert.equal((await client.cmd('STORE 2 +FLAGS (\\Seen \\Deleted)')).status, 'OK');
    // groups: {1, 3} keep nothing, {2} keeps \Seen — the reply must still pair 1, 2, 3 in order
    const res = await client.cmd(`COPY 1:3 ${DAVE_PROJ}`);
    assert.equal(res.status, 'OK');
    const m = /\[COPYUID \d+ ([\d,]+) ([\d,]+)\]/.exec(res.tagged)!;
    const pairs = m[1]!.split(',').map((src, i) => [Number(src), Number(m[2]!.split(',')[i])] as const);
    assert.deepEqual(pairs.map(([src]) => src), [1, 2, 3], 'source UIDs in order');
    const copyOf = (uid: number) => db.messages.find((x) => x.folderId === 'f-dave-proj' && x.uid === uid)!;
    assert.deepEqual(pairs.map(([, dst]) => [copyOf(dst).subject, copyOf(dst).flags]), [
      ['Bob own mail', []], ['Bob second mail', ['\\Seen']], ['Bob third mail', []],
    ]);
  });

  test('Author: FETCH BODY[] sets \\Seen implicitly only on own items, never on the owner\'s', async (t) => {
    const { client, db } = await login(t);
    daveFolders(db);
    db.permissions.push(grant('f-dave-proj', 'mb-dave', 'user:u1', ROLE.author));
    invalidateAccessCaches();
    assert.equal((await client.append(DAVE_PROJ, 'Subject: mine\r\n\r\nbody')).status, 'OK');
    const mine = db.messages.find((m) => m.subject === 'mine')!;
    const daves = db.messages.find((m) => m.subject === 'Dave project')!;
    assert.deepEqual([mine.flags, daves.flags], [[], []]);
    assert.match((await client.cmd(`SELECT ${DAVE_PROJ}`)).tagged, /OK \[READ-WRITE\]/);
    const fetch = await client.cmd(`UID FETCH ${daves.uid},${mine.uid} (BODY[] FLAGS)`);
    assert.equal(fetch.status, 'OK', fetch.tagged);
    const byId = (id: string) => db.messages.find((m) => m.id === id)!;
    assert.deepEqual(byId(daves.id).flags, [], 'the owner\'s message stays unread');
    assert.deepEqual(byId(mine.id).flags, ['\\Seen'], 'the own item is read');
    assert.doesNotMatch(untagged(fetch, new RegExp(`UID ${daves.uid}\\b`)).join('\n'), /\\Seen/, 'no \\Seen reported for it');
  });

  test('READ_ONLY delegation + Editor folder grant: writes in that folder only', async (t) => {
    const { client, db } = await login(t);
    db.folders.push({ id: 'f-carol-proj', mailboxId: 'mb-carol', name: 'Projects', displayName: 'Projects' });
    db.deliver('f-carol-proj', 'Carol project');
    db.permissions.push(grant('f-carol-proj', 'mb-carol', 'user:u1', ROLE.editor));
    invalidateAccessCaches();
    assert.match((await client.cmd('MYRIGHTS "Other Users/carol@example.test/Projects"')).lines[0] ?? '', / lrswipted$/);
    assert.match((await client.cmd(`MYRIGHTS ${CAROL}`)).lines[0] ?? '', / lr$/);
    assert.match((await client.cmd('SELECT "Other Users/carol@example.test/Projects"')).tagged, /READ-WRITE/);
    assert.equal((await client.cmd('STORE 1 +FLAGS (\\Flagged)')).status, 'OK');
    assert.match((await client.cmd(`SELECT ${CAROL}`)).tagged, /READ-ONLY/);
    assert.match((await client.cmd('STORE 1 +FLAGS (\\Flagged)')).tagged, /NO \[NOPERM\]/);
  });

  test('the owner grants over SETACL; the grantee sees it, a DELETEACL closes the selected folder', async (t) => {
    const { client: bob, db, loginAs } = await login(t);
    daveFolders(db);
    const dave = await loginAs('dave@example.test');
    events().length = 0;
    const set = await dave.cmd('SETACL Projects bob@example.test lr');
    assert.equal(set.status, 'OK', set.tagged);
    assert.deepEqual(db.permissions.map((p) => [p.folderId, p.granteeKey, p.rights]), [['f-dave-proj', 'user:u1', 0x401]]);
    assert.equal(events().length, 1, 'permission-change published');
    assert.equal(db.audit[0]?.['action'], 'mailbox.folder.permission.set');
    assert.deepEqual((await dave.cmd('GETACL Projects')).lines, ['* ACL "Projects" "dave@example.test" lrswipkxteacd "bob@example.test" "lr"']);

    invalidateAccessCaches(); // what the permission-change event does in every IMAP process
    assert.match((await bob.cmd(`SELECT ${DAVE_PROJ}`)).tagged, /OK \[READ-ONLY\]/);
    assert.match((await bob.cmd(`SELECT ${DAVE_SUB}`)).tagged, /NO \[NONEXISTENT\]/, 'not inherited');
    await bob.cmd(`SELECT ${DAVE_PROJ}`);

    assert.equal((await dave.cmd('DELETEACL Projects bob@example.test')).status, 'OK');
    assert.deepEqual(db.permissions, []);
    applyAuthInvalidation({ userId: 'u1' });
    const r = await bob.cmd('FETCH 1 (FLAGS)');
    assert.ok(r.lines.includes('* OK [CLOSED] Access to the selected mailbox was revoked'), r.raw);
    assert.match((await bob.cmd(`SELECT ${DAVE_PROJ}`)).tagged, /NO \[NONEXISTENT\]/);
  });

  test('the folder owner role administers the folder over IMAP; "anyone" = Default', async (t) => {
    const { client, db } = await login(t);
    daveFolders(db);
    db.permissions.push(grant('f-dave-proj', 'mb-dave', 'user:u1', ROLE.owner, true)); // also for Projects.Sub
    invalidateAccessCaches();
    assert.match((await client.cmd(`MYRIGHTS ${DAVE_PROJ}`)).lines[0] ?? '', / lrswipkxteacd$/);
    assert.equal((await client.cmd(`SETACL ${DAVE_PROJ} anyone lr`)).status, 'OK');
    assert.match((await client.cmd(`SETACL ${DAVE_PROJ} dave@example.test lr`)).tagged, /NO \[CANNOT\]/, 'the mailbox owner');
    const acl = await client.cmd(`GETACL ${DAVE_PROJ}`);
    assert.deepEqual(acl.lines, ['* ACL "Other Users/dave@example.test/Projects" "dave@example.test" lrswipkxteacd "anyone" "lr" "bob@example.test" "lrswipkxteacd"']);
    assert.equal((await client.cmd(`LISTRIGHTS ${DAVE_PROJ} carol@example.test`)).lines[0], '* LISTRIGHTS "Other Users/dave@example.test/Projects" "carol@example.test" "" l r sw ip k xa te c d');
    db.permissions.find((p) => p.granteeKey === 'user:u1')!.applyToSubfolders = false;
    invalidateAccessCaches();
    assert.match((await client.cmd(`RENAME ${DAVE_PROJ} "Other Users/dave@example.test/Projekte"`)).tagged, /NO \[NOPERM\]/, 'Projects.Sub would be renamed too');
    db.permissions.find((p) => p.granteeKey === 'user:u1')!.applyToSubfolders = true;
    invalidateAccessCaches();
    assert.equal((await client.cmd(`RENAME ${DAVE_PROJ} "Other Users/dave@example.test/Projekte"`)).status, 'OK', 'owner role renames');
    assert.match((await client.cmd('CREATE "Other Users/dave@example.test/TopLevel"')).tagged, /NO \[NOPERM\]/, 'top level needs mailbox access');
    assert.equal((await client.cmd('CREATE "Other Users/dave@example.test/Projekte/Neu"')).status, 'OK');
  });

  test('w3 scope leaks: SETACL / DELETEACL answer unknown, hidden, deactivated and other-domain identifiers alike', async (t) => {
    const { db, loginAs } = await login(t);
    daveFolders(db);
    const extra = (id: string, email: string, over: Partial<User>): User => ({
      id, email, displayName: null, active: true, passwordHash: 'hash:secret', mailbox: { id: `mb-${id}` },
      quotaBytes: 1n, domainId: 'd1', mailFlowPolicy: null, ...over,
    });
    db.users.push(
      extra('u-hidden', 'hidden@example.test', { mailFlowPolicy: { hiddenFromGal: true } }),
      extra('u-off', 'off@example.test', { active: false }),
      extra('u-other', 'eve@other.test', { domainId: 'd2' }),
    );
    const dave = await loginAs('dave@example.test');
    const answers = new Set<string>();
    for (const who of ['nobody@example.test', 'hidden@example.test', 'off@example.test', 'eve@other.test', 'EVE@OTHER.TEST']) {
      for (const cmd of [`SETACL Projects ${who} lr`, `DELETEACL Projects ${who}`]) {
        answers.add((await dave.cmd(cmd)).tagged.replace(/^\S+ /, ''));
      }
    }
    assert.deepEqual([...answers], ['NO [CANNOT] Unknown identifier']);
    assert.equal(db.permissions.length, 0, 'nothing granted');
    assert.equal((await dave.cmd('SETACL Projects carol@example.test lr')).status, 'OK', 'a user of the address list');

    // a grantee the ACL already shows stays editable even when it left the address list
    db.permissions.push(grant('f-dave-proj', 'mb-dave', 'user:u-other', ROLE.reviewer));
    assert.equal((await dave.cmd('SETACL Projects eve@other.test +w')).status, 'OK', 'shown entry');
    assert.equal((await dave.cmd('DELETEACL Projects eve@other.test')).status, 'OK');
    assert.equal(db.permissions.some((p) => p.granteeKey === 'user:u-other'), false);
  });

  test('w3 review: SETACL / DELETEACL of an entry that reaches subfolders needs the owner right on all of them', async (t) => {
    const { client, db } = await login(t);
    daveFolders(db);
    db.permissions.push(
      grant('f-dave-proj', 'mb-dave', 'user:u1', ROLE.owner), // Projects only, not Projects.Sub
      grant('f-dave-proj', 'mb-dave', 'user:u3', ROLE.reviewer, true),
    );
    invalidateAccessCaches();
    assert.match((await client.cmd(`SETACL ${DAVE_PROJ} carol@example.test +swte`)).tagged, /NO \[CANNOT\]/, 'more rights below Projects');
    assert.match((await client.cmd(`DELETEACL ${DAVE_PROJ} carol@example.test`)).tagged, /NO \[CANNOT\]/);
    assert.equal(db.permissions.find((p) => p.granteeKey === 'user:u3')?.rights, ROLE.reviewer, 'unchanged');
    assert.equal((await client.cmd(`SETACL ${DAVE_PROJ} alice@example.test lr`)).status, 'OK', 'an entry for Projects alone');
    assert.match((await client.cmd(`SELECT ${DAVE_SUB}`)).tagged, /NO \[NONEXISTENT\]/);
  });

  test('w3 review: a grantee cannot pull other folders below its own by name (CREATE / RENAME / DELETE)', async (t) => {
    const { client, db } = await login(t);
    daveFolders(db);
    db.folders.push(
      { id: 'f-dave-deep', mailboxId: 'mb-dave', name: 'Projects.Deep.Secret', displayName: 'Projects.Deep.Secret' }, // no "Projects.Deep"
      { id: 'f-dave-mine', mailboxId: 'mb-dave', name: 'Projects.Mine', displayName: 'Projects.Mine' },
    );
    db.deliver('f-dave-deep', 'TOPSECRET deep');
    db.permissions.push(grant('f-dave-proj', 'mb-dave', 'user:u1', ROLE.owner, true));
    invalidateAccessCaches();
    const deep = '"Other Users/dave@example.test/Projects/Deep"';
    assert.match((await client.cmd(`CREATE ${deep}`)).tagged, /NO \[NOPERM\]/, '"Projects.Deep.Secret" would move below Projects');
    assert.match((await client.cmd(`RENAME "Other Users/dave@example.test/Projects/Mine" ${deep}`)).tagged, /NO \[NOPERM\]/);
    assert.match((await client.cmd('SELECT "Other Users/dave@example.test/Projects/Deep/Secret"')).tagged, /NO \[NONEXISTENT\]/);
    assert.doesNotMatch((await client.cmd('LIST "" "Other Users/dave@example.test/*"')).raw, /TOPSECRET|Deep/);
    // deleting Projects would leave Projects.Sub / Projects.Mine without their parent
    assert.match((await client.cmd(`DELETE ${DAVE_PROJ}`)).tagged, /NO \[NOPERM\]/);
    assert.equal((await client.cmd('CREATE "Other Users/dave@example.test/Projects/Neu"')).status, 'OK');
    assert.equal((await client.cmd('DELETE "Other Users/dave@example.test/Projects/Neu"')).status, 'OK');
  });

  test('w3 scope leaks: CREATE / RENAME never reveal a hidden folder name through [ALREADYEXISTS]', async (t) => {
    const { client, db } = await login(t);
    daveFolders(db);
    db.folders.push(
      { id: 'f-dave-secret', mailboxId: 'mb-dave', name: 'Projects.Secret', displayName: 'Projects.Secret' },
      { id: 'f-dave-mine', mailboxId: 'mb-dave', name: 'Projects.Mine', displayName: 'Projects.Mine' },
    );
    db.permissions.push(
      grant('f-dave-proj', 'mb-dave', 'user:u1', ROLE.owner, true), // Projects and below …
      grant('f-dave-secret', 'mb-dave', 'user:u1', 0), // … except Projects.Secret ("None")
    );
    invalidateAccessCaches();
    const p = (name: string) => `"Other Users/dave@example.test/Projects/${name}"`;
    assert.doesNotMatch((await client.cmd('LIST "" "Other Users/dave@example.test/*"')).raw, /Secret/);
    // a hidden name is refused like any other change; a free one is created
    const hidden = await client.cmd(`CREATE ${p('Secret')}`);
    assert.match(hidden.tagged, /NO \[NOPERM\]/, hidden.tagged);
    assert.doesNotMatch(hidden.tagged, /ALREADYEXISTS/);
    assert.match((await client.cmd(`RENAME ${p('Mine')} ${p('Secret')}`)).tagged, /NO \[NOPERM\]/);
    // a hidden source answers like a missing one
    const untag = (line: string): string => line.replace(/^\S+ /, '');
    const fromHidden = untag((await client.cmd(`RENAME ${p('Secret')} ${p('Open')}`)).tagged);
    assert.equal(fromHidden, untag((await client.cmd(`RENAME ${p('Nothing')} ${p('Open')}`)).tagged));
    assert.match(fromHidden, /^NO \[NONEXISTENT\]/);
    // names the grantee can list keep [ALREADYEXISTS]
    assert.match((await client.cmd(`CREATE ${p('Sub')}`)).tagged, /NO \[ALREADYEXISTS\]/);
    assert.match((await client.cmd(`RENAME ${p('Mine')} ${p('Sub')}`)).tagged, /NO \[ALREADYEXISTS\]/);
    assert.equal(db.folders.find((f) => f.id === 'f-dave-secret')!.name, 'Projects.Secret', 'unchanged');
    assert.equal((await client.cmd(`CREATE ${p('Brandneu')}`)).status, 'OK');
  });

  test('w3 review: a permission-change of another user (a Default change) re-checks every IDLE session at once', async (t) => {
    setIdlePollInterval(60_000);
    const { client, db } = await login(t);
    daveFolders(db);
    db.permissions.push(grant('f-dave-proj', 'mb-dave', 'default', ROLE.reviewer));
    invalidateAccessCaches();
    assert.equal((await client.cmd(`EXAMINE ${DAVE_PROJ}`)).status, 'OK');
    client.write('I3 IDLE\r\n');
    assert.match(await client.line(), /^\+ /);
    await new Promise((r) => setTimeout(r, 50));
    db.permissions.length = 0;
    // dave removed Default — the event names dave (publishFolderPermissionChange's fallback user)
    applyAuthInvalidation({ userId: 'u4', reason: 'permission-change' });
    assert.equal(await client.line(), '* OK [CLOSED] Access to the selected mailbox was revoked');
    client.write('DONE\r\n');
    assert.match(await client.line(), /^I3 OK/);
  });
});

test('dot mode: default folders of a foreign mailbox go out under their webmail names (10.24.2)', () => {
  assert.equal(dotFolderName('INBOX'), 'Posteingang');
  assert.equal(dotFolderName('INBOX.Projekte'), 'Posteingang.Projekte');
  assert.equal(dotFolderName('Sent'), 'Gesendete Elemente');
  assert.equal(dotFolderName('Archive'), 'Archiv');
  assert.equal(dotFolderName('Rechnungen'), 'Rechnungen');
  assert.equal(dotFolderName('sent'), 'sent'); // folders are looked up case-sensitively: only exact stored names map
  assert.equal(dotFolderName('Archiv'), null); // a real folder with a shown name would shadow Archive
  setForeignDotDelimiter(true);
  try {
    assert.deepEqual(parseForeignName('Shared.Team.posteingang.Projekte'), { kind: 'shared', email: 'team', path: 'INBOX.Projekte' });
    assert.deepEqual(parseForeignName('Shared.Team.Gesendete Elemente'), { kind: 'shared', email: 'team', path: 'Sent' });
    assert.equal(parseForeignName('Shared.Team.Sent')?.path, undefined);
    assert.equal(parseForeignName('Shared.Team.INBOX')?.path, undefined);
    assert.equal(parseForeignName('Shared.Team.sent')?.path, 'sent');
  } finally {
    setForeignDotDelimiter(false);
  }
});
