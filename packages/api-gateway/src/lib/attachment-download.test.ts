/**
 * Attachment download: permission matrix (own / shared / delegated / foreign),
 * response headers (Content-Disposition RFC 6266, nosniff, inline only for raster
 * images), streaming and error paths.
 * Run: node --import tsx --test src/lib/attachment-download.test.ts  (in packages/api-gateway)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import {
  readableMailboxWhere, createAttachmentDownloadHandler, contentDisposition, safeContentType, attachmentVerdict, blockedTypeInMail, refuseBlockedRaw,
  type AttachmentPolicy, type DownloadableAttachment,
} from './attachment-download.js';

// ── Permission matrix: evaluate the Prisma filter against fixture mailboxes ──

interface Perm { userId: string; permission: string }
interface FakeMailbox {
  id: string;
  userId: string | null;
  sharedBox: { active: boolean; permissions: Perm[] } | null;
  delegates: Array<{ granteeId: string; permission: string }>;
  ownerActive?: boolean;
}

type Where = ReturnType<typeof readableMailboxWhere>;
function canRead(mb: FakeMailbox, where: Where): boolean {
  return where.OR.some((cond) => {
    if ('userId' in cond) return mb.userId === cond.userId;
    if ('sharedBox' in cond) {
      const sb = mb.sharedBox;
      const want = cond.sharedBox.permissions.some;
      return !!sb && sb.active === cond.sharedBox.active
        && sb.permissions.some((p) => p.userId === want.userId && want.permission.in.includes(p.permission as never));
    }
    const want = cond.delegates.some;
    return (mb.ownerActive ?? true) === cond.user.active && mb.delegates.some((d) => d.granteeId === want.granteeId && want.permission.in.includes(d.permission as never));
  });
}

const shared = (id: string, permission: string, active = true): FakeMailbox =>
  ({ id, userId: null, sharedBox: { active, permissions: [{ userId: 'u1', permission }] }, delegates: [] });
const delegated = (id: string, permission: string, ownerActive = true): FakeMailbox =>
  ({ id, userId: 'owner', sharedBox: null, delegates: [{ granteeId: 'u1', permission }], ownerActive });

test('permission matrix: who may download an attachment', () => {
  const where = readableMailboxWhere('u1');
  const cases: Array<[FakeMailbox, boolean]> = [
    [{ id: 'own', userId: 'u1', sharedBox: null, delegates: [] }, true],
    [{ id: 'foreign', userId: 'u2', sharedBox: null, delegates: [] }, false],
    [shared('shared-full', 'FULL_ACCESS'), true],
    [shared('shared-ro', 'READ_ONLY'), true],
    [shared('shared-sendas', 'SEND_AS'), false],
    [shared('shared-onbehalf', 'SEND_ON_BEHALF'), false],
    [shared('shared-inactive', 'FULL_ACCESS', false), false],
    [delegated('deleg-full', 'FULL_ACCESS'), true],
    [delegated('deleg-ro', 'READ_ONLY'), true],
    [delegated('deleg-sendas', 'SEND_AS'), false],
    [delegated('deleg-owner-deactivated', 'FULL_ACCESS', false), false], // 10.10.3
    [{ id: 'shared-other-user', userId: null, sharedBox: { active: true, permissions: [{ userId: 'u2', permission: 'FULL_ACCESS' }] }, delegates: [] }, false],
  ];
  for (const [mb, expected] of cases) assert.equal(canRead(mb, where), expected, mb.id);
});

// ── Handler ──────────────────────────────────────────────────────────────────

class FakeRes extends Writable {
  statusCode = 0;
  headers: Record<string, string> = {};
  body = Buffer.alloc(0);
  json?: unknown;
  done: Promise<void>;
  private resolve!: () => void;
  constructor() {
    super();
    this.done = new Promise((r) => { this.resolve = r; });
    this.on('finish', () => this.resolve());
  }
  override _write(chunk: Buffer, _enc: string, cb: () => void): void { this.body = Buffer.concat([this.body, chunk]); cb(); }
  status(code: number): this { this.statusCode = code; return this; }
  setHeader(k: string, v: string): void { this.headers[k.toLowerCase()] = v; }
  sendJson(v: unknown): void { this.json = v; this.resolve(); }
}

function call(att: DownloadableAttachment | null, query: Record<string, string> = {}, objects: Record<string, string> = {}) {
  const handler = createAttachmentDownloadHandler({
    findAttachment: async (id, userId) => (att && id === att.id && userId === 'u1' ? att : null),
    openStream: async (key) => {
      if (!(key in objects)) throw new Error('NoSuchKey');
      return Readable.from([Buffer.from(objects[key]!)]);
    },
  });
  const res = new FakeRes();
  (res as unknown as { json: (v: unknown) => void }).json = (v: unknown) => res.sendJson(v);
  const req = { apiUser: { userId: 'u1' }, params: { id: 'a1' }, query };
  return handler(req as never, res as never).then(() => res.done).then(() => res);
}

const pdf: DownloadableAttachment = { id: 'a1', filename: 'Bericht "Q1"\r\n/../ü.pdf', mimeType: 'application/pdf', size: 4, storagePath: 'attachments/m1/0' };

test('streams the object with attachment disposition, RFC 6266 filename* and nosniff', async () => {
  const res = await call(pdf, {}, { 'attachments/m1/0': '%PDF' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.toString(), '%PDF');
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.equal(res.headers['content-disposition'], `attachment; filename="Bericht Q1.._.pdf"; filename*=UTF-8''Bericht%20Q1..%C3%BC.pdf`);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.match(res.headers['content-security-policy'] ?? '', /sandbox/);
});

test('inline only for raster images; HTML and SVG are always downloads', async () => {
  const png = { ...pdf, filename: 'logo.png', mimeType: 'image/png' };
  assert.match((await call(png, { disposition: 'inline' }, { 'attachments/m1/0': 'x' })).headers['content-disposition']!, /^inline; /);
  for (const mimeType of ['text/html', 'image/svg+xml', 'application/xhtml+xml']) {
    const res = await call({ ...pdf, mimeType }, { disposition: 'inline' }, { 'attachments/m1/0': 'x' });
    assert.match(res.headers['content-disposition']!, /^attachment; /, mimeType);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  }
  assert.equal(safeContentType('text/html; charset=utf-8\r\nX: y'), 'application/octet-stream');
});

test('404 for foreign/unknown attachments, rows without content and missing objects', async () => {
  assert.equal((await call(null)).statusCode, 404);
  assert.equal((await call({ ...pdf, storagePath: '' })).statusCode, 404);
  assert.equal((await call(pdf, {}, {})).statusCode, 404);
});

// ── 9.4 webmail policy: blocked and save-only types ─────────────────────────

function callWithPolicy(att: DownloadableAttachment, content: Buffer, policy: AttachmentPolicy, query: Record<string, string> = {}) {
  const handler = createAttachmentDownloadHandler({
    findAttachment: async () => att,
    openStream: async () => Readable.from([content.subarray(0, 3), content.subarray(3)]),
    policyFor: async () => policy,
  });
  const res = new FakeRes();
  (res as unknown as { json: (v: unknown) => void }).json = (v: unknown) => res.sendJson(v);
  const req = { apiUser: { userId: 'u1' }, params: { id: 'a1' }, query };
  return handler(req as never, res as never).then(() => res.done).then(() => res);
}

const NONE: AttachmentPolicy = { blockedExtensions: [], downloadOnlyExtensions: [] };

test('policy: a blocked extension is refused with 403 ATTACHMENT_BLOCKED', async () => {
  const res = await callWithPolicy({ ...pdf, filename: 'setup.EXE', mimeType: 'application/octet-stream' }, Buffer.from('MZ..'), { ...NONE, blockedExtensions: ['exe'] });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json, { error: 'Dieser Dateityp ist für den Download gesperrt', code: 'ATTACHMENT_BLOCKED', extension: 'exe' });
});

test('policy: a disguised executable is found by its content (MIME sniffing)', async () => {
  const res = await callWithPolicy({ ...pdf, filename: 'invoice.pdf' }, Buffer.from('MZ\x90\x00 rest of the binary', 'latin1'), { ...NONE, blockedExtensions: ['exe'] });
  assert.equal(res.statusCode, 403);
  assert.equal(attachmentVerdict({ filename: 'invoice.pdf', mimeType: 'application/pdf' }, Buffer.from('%PDF-1.7'), { ...NONE, blockedExtensions: ['exe'] }).kind, 'allow');
});

test('policy: allowed content streams completely after sniffing', async () => {
  const body = Buffer.from('%PDF-1.7 and the rest of the document');
  const res = await callWithPolicy(pdf, body, { ...NONE, blockedExtensions: ['exe'] });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.toString(), body.toString());
});

test('policy: save-only types are never served for inline display, but download', async () => {
  const png = { ...pdf, filename: 'scan.png', mimeType: 'image/png' };
  const body = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
  const policy = { ...NONE, downloadOnlyExtensions: ['png'] };
  const inline = await callWithPolicy(png, body, policy, { inline: '1' });
  assert.equal(inline.statusCode, 403);
  assert.equal((inline.json as Record<string, unknown>)['code'], 'INLINE_PREVIEW_DISABLED');
  const download = await callWithPolicy(png, body, policy);
  assert.equal(download.statusCode, 200);
  assert.match(download.headers['content-disposition']!, /^attachment; /);
  const allowed = await callWithPolicy(png, body, NONE, { inline: '1' });
  assert.match(allowed.headers['content-disposition']!, /^inline; /);
});

test('policy: an unreadable policy fails closed (503)', async () => {
  const handler = createAttachmentDownloadHandler({
    findAttachment: async () => pdf,
    openStream: async () => Readable.from([Buffer.from('%PDF')]),
    policyFor: async () => { throw new Error('db down'); },
  });
  const res = new FakeRes();
  (res as unknown as { json: (v: unknown) => void }).json = (v: unknown) => res.sendJson(v);
  await handler({ apiUser: { userId: 'u1' }, params: { id: 'a1' }, query: {} } as never, res as never);
  await res.done;
  assert.equal(res.statusCode, 503);
});

/** A mail with one attachment. */
const mailWith = (filename: string, mimeType: string, body: Buffer): Buffer => Buffer.from([
  'From: a@x.test', 'To: b@x.test', 'Subject: t', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=b1', '',
  '--b1', 'Content-Type: text/plain', '', 'hello',
  '--b1', `Content-Type: ${mimeType}; name="${filename}"`, `Content-Disposition: attachment; filename="${filename}"`,
  ...(mimeType === 'message/rfc822' ? ['', body.toString('latin1')] : ['Content-Transfer-Encoding: base64', '', body.toString('base64')]),
  '--b1--', '',
].join('\r\n'), 'latin1');

test('policy: the whole message is refused when it carries a blocked type, also inside an attached mail', async () => {
  const raw = async (mail: Buffer, policyFor: () => Promise<AttachmentPolicy>) => {
    const answer: { status?: number; code?: unknown } = {};
    const res = { status(s: number) { answer.status = s; return res; }, json(b: Record<string, unknown>) { answer.code = b['code']; } };
    const refused = await refuseBlockedRaw({} as never, res as never, mail, { policyFor, warn: () => undefined });
    return { refused, ...answer };
  };
  const blocked = async () => ({ ...NONE, blockedExtensions: ['exe'] });
  const refusal = { refused: true, status: 403, code: 'ATTACHMENT_BLOCKED' };
  const exe = mailWith('a.exe', 'application/octet-stream', Buffer.from('MZ'));
  assert.deepEqual(await raw(exe, blocked), refusal);
  assert.deepEqual(await raw(mailWith('a.pdf', 'application/pdf', Buffer.from('MZ\x90\0')), blocked), refusal, 'disguised as a PDF');
  assert.deepEqual(await raw(mailWith('fwd.eml', 'message/rfc822', exe), blocked), refusal, 'attached mail');
  assert.deepEqual(await raw(mailWith('fwd.eml', 'application/octet-stream', exe), blocked), refusal, 'attached mail by name');
  assert.deepEqual(await raw(mailWith('a.pdf', 'application/pdf', Buffer.from('%PDF')), blocked), { refused: false });
  assert.deepEqual(await raw(exe, async () => NONE), { refused: false });
  assert.equal((await raw(exe, async () => { throw new Error('db down'); })).status, 503);
});

test('policy: nothing slips past as body text, digest or oddly named mail', async () => {
  const policy = { blockedExtensions: ['exe', 'js', 'hta'], downloadOnlyExtensions: [] };
  const multi = (kind: string, ...parts: string[]) => Buffer.from(
    `MIME-Version: 1.0\r\nSubject: x\r\nContent-Type: multipart/${kind}; boundary=b${kind}\r\n\r\n${parts.map((p) => `--b${kind}\r\n${p}\r\n`).join('')}--b${kind}--\r\n`);
  const exe = multi('mixed', 'Content-Type: application/octet-stream; name="a.exe"\r\nContent-Disposition: attachment; filename="a.exe"\r\n\r\nx').toString();
  const found = (...parts: string[]) => blockedTypeInMail(multi('mixed', 'Content-Type: text/plain\r\n\r\nhello', ...parts), policy);
  assert.equal(await found(`Content-Type: message/global\r\n\r\n${exe}`), 'exe');
  assert.equal(await found(`Content-Type: application/octet-stream; name="f.eml."\r\nContent-Disposition: attachment; filename="f.eml."\r\n\r\n${exe}`), 'exe');
  assert.equal(await found('Content-Type: text/plain; name="a.js"\r\n\r\nx'), 'js');
  assert.equal(await found('Content-Type: text/html\r\nContent-Disposition: inline;\r\n filename="=?utf-8?B?YS5odGE=?="\r\n\r\nx'), 'hta');
  assert.equal(await found("Content-Type: text/plain\r\nContent-Disposition: inline; filename*=utf-8''a%2Ejs\r\n\r\nx"), 'js');
  assert.equal(await blockedTypeInMail(multi('digest', `\r\n${exe}`), policy), 'exe');
  assert.equal(await blockedTypeInMail(multi('digest', `Content-Type: message/rfc822\r\n\r\n${exe}`), policy), 'exe');
  const named = multi('alternative', 'Content-Type: text/plain; name="a.js"\r\n\r\nx').toString();
  assert.equal(await found(`Content-Type: message/rfc822\r\nContent-Disposition: inline\r\n\r\n${named}`), 'js');
  let deep = 'Content-Type: text/plain; name="a.js"\r\n\r\nx';
  for (let i = 0; i < 40; i++) deep = multi(`mixed${i}`, deep).toString();
  assert.equal(await blockedTypeInMail(Buffer.from(deep), policy), 'eml', 'nested too deep');
  assert.equal(await blockedTypeInMail(Buffer.from('Content-Type: multipart/mixed; boundary*0=b; boundary*1=1\r\n\r\n--b1\r\nContent-Type: text/plain; name="a.js"\r\n\r\nx\r\n--b1--\r\n'), policy), 'eml');
  for (const name of ['', 'message', 'note.html']) assert.equal(await found(`Content-Type: text/html; name="${name}"\r\n\r\n<html><p>x</p></html>`), null, name);
  assert.equal(await found('Content-Type: text/plain; name="note.txt"\r\n\r\nx'), null);
});

test('policy: an attached mail is downloaded byte-exact, or refused when it carries a blocked type', async () => {
  const eml = { ...pdf, filename: 'fwd.eml', mimeType: 'message/rfc822' };
  const policy = { ...NONE, blockedExtensions: ['exe'] };
  const bad = await callWithPolicy(eml, mailWith('a.exe', 'application/octet-stream', Buffer.from('MZ')), policy);
  assert.equal(bad.statusCode, 403);
  const good = mailWith('a.pdf', 'application/pdf', Buffer.from('%PDF'));
  const ok = await callWithPolicy(eml, good, policy);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.toString('latin1'), good.toString('latin1'));
});

test('contentDisposition strips control characters and quotes', () => {
  assert.equal(contentDisposition('attachment', 'a"b\r\nc.txt'), `attachment; filename="abc.txt"; filename*=UTF-8''abc.txt`);
  assert.equal(contentDisposition('attachment', ''), `attachment; filename="attachment"; filename*=UTF-8''attachment`);
});
