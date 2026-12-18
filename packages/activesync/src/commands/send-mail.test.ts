/**
 * Review 7.1.0: SendMail decoded the opaque `Mime` as UTF-8 (8-bit MIME corrupted), a retried
 * SendMail (same ClientId) was sent twice, SmartReply/SmartForward ignored Source/ReplaceMime
 * (forwards lost the original body and attachments), and the Sent copy had no raw message and
 * no attachments.
 * Run: node --import tsx --test src/commands/send-mail.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installFakeDb } from '../test-support/fake-db.js';

const db = installFakeDb({
  user: [{ id: 'u1', email: 'bob@example.com', active: true }],
  emailAlias: [], sharedMailboxPerm: [], mailFlowPolicy: [],
  mailbox: [{ id: 'mb1', userId: 'u1', uidNext: 5, highestModSeq: 9n }],
  folder: [{ id: 'inbox', mailboxId: 'mb1', name: 'INBOX', totalCount: 0 }, { id: 'sent', mailboxId: 'mb1', name: 'Sent', totalCount: 0 }],
  message: [], attachment: [], systemLog: [],
});

const {
  handleSendMail, handleLegacySendMail, legacySendHttpStatus, composeRequestFromWbxml, composeRequestFromMime, saveSentCopy,
  composeResponse, idempotencyKey,
} = await import('./send-mail.js');
const { decodeWbxml } = await import('../wbxml.js');
const storage = await import('@coremail/storage');
type E = import('../wbxml.js').WbxmlElement;
type Deps = import('./send-mail.js').SendMailDeps;
type Job = import('../outbound.js').RawOutboundJob;

/** 8-bit Latin-1 MIME (0xE9 is not valid UTF-8 on its own). */
const MIME = Buffer.concat([
  Buffer.from('From: bob@example.com\r\nTo: carol@ext.test\r\nSubject: caf\xe9\r\nDate: Sun, 15 Nov 2026 08:00:00 +0000\r\nMessage-ID: <x1@example.com>\r\n'
    + 'MIME-Version: 1.0\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: 8bit\r\n\r\nCaf', 'latin1'),
  Buffer.from([0xe9]),
  Buffer.from(' ole\r\n', 'latin1'),
]);
const ORIGINAL = Buffer.from('From: carol@ext.test\r\nTo: bob@example.com\r\nSubject: Report\r\nMIME-Version: 1.0\r\n'
  + 'Content-Type: multipart/mixed; boundary="o"\r\n\r\n--o\r\nContent-Type: text/plain\r\n\r\nsee attached\r\n--o\r\n'
  + 'Content-Type: application/pdf; name="r.pdf"\r\nContent-Disposition: attachment; filename="r.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQK\r\n--o--\r\n', 'latin1');

/**
 * ComposeMail request with Mime as WBXML OPAQUE (how devices send it), or as an
 * inline string (`inline`). The MIME is concatenated, never spread: a multi-megabyte
 * spread into an argument list overflows the call stack.
 */
function composeReq(cmd: 'SendMail' | 'SmartReply' | 'SmartForward', mime: Buffer, extra: number[] = [], inline = false): E {
  const tok = { SendMail: 0x05, SmartForward: 0x06, SmartReply: 0x07 }[cmd];
  const mb = (n: number) => { const out = [n & 0x7f]; n >>= 7; while (n > 0) { out.unshift((n & 0x7f) | 0x80); n >>= 7; } return out; };
  const head = [0x03, 0x01, 0x6a, 0x00, 0x00, 21, tok | 0x40, ...extra, 0x08, 0x50, ...(inline ? [0x03] : [0xc3, ...mb(mime.length)])];
  return decodeWbxml(Buffer.concat([Buffer.from(head), mime, Buffer.from(inline ? [0x00, 0x01, 0x01] : [0x01, 0x01])]));
}
const str = (tok: number, s: string) => [tok | 0x40, 0x03, ...Buffer.from(s), 0x00, 0x01];
const clientId = (id: string) => str(0x11, id);
const source = (itemId: string, folderId = 'inbox') => [0x4b, ...str(0x0c, folderId), ...str(0x0d, itemId), 0x01];
/** Status of a 14.x compose response; SENT = the empty success response ([MS-ASCMD] 2.2.1.17). */
const SENT = 'empty response';
const status = (buf: Buffer) => (buf.length === 0
  ? SENT
  : (decodeWbxml(buf).children?.find((c) => typeof c !== 'string' && c.name === 'Status') as E | undefined)?.text);

function deps(over: Partial<Deps> = {}) {
  const jobs: Job[] = [];
  const claimed = new Set<string>();
  const marks: string[] = [];
  const sent: unknown[] = [];
  const ttls: number[] = [];
  const d: Deps = {
    enqueue: async (j) => { jobs.push(j); },
    claimClientId: async (u, c, ttl) => { const k = `${u}:${c}`; ttls.push(ttl); if (claimed.has(k)) return false; claimed.add(k); return true; },
    releaseClientId: async (u, c) => { claimed.delete(`${u}:${c}`); },
    saveSentCopy: async (_u, plan) => { sent.push(plan); },
    loadSource: async (_u, ref) => (ref.itemId === 'orig'
      ? { id: 'orig', folderId: 'inbox', flags: [], mailboxId: 'mb1', subject: 'Report', raw: ORIGINAL } : null),
    markSource: async (_s, flag) => { marks.push(flag); },
    ...over,
  };
  return { d, jobs, marks, sent, ttls };
}

test('opaque 8-bit MIME is queued byte-exact (no UTF-8 round trip)', async () => {
  const { d, jobs } = deps();
  assert.equal(status(await handleSendMail(composeReq('SendMail', MIME), 'u1', 'SendMail', d)), SENT);
  assert.equal(jobs.length, 1);
  assert.ok(Buffer.from(jobs[0]!.rawMessage, 'base64').equals(MIME), 'rawMessage must be the client octets');
  // 10.13: the MAIL_FLOW row carries the RFC Message-ID, the queue id and the job's correlation id
  await new Promise((r) => setImmediate(r));
  const row = db.tables['systemLog']!.at(-1)!;
  const meta = row['metadata'] as { schema: number; email: { message_id: string }; queue: { id: string }; trace: { id: string } };
  assert.deepEqual([meta.schema, meta.email.message_id, meta.queue.id, row['messageId']], [2, '<x1@example.com>', jobs[0]!.messageId, '<x1@example.com>']);
  assert.equal(meta.trace.id, jobs[0]!.traceId);
});

test('ClientId: a retried SendMail is not sent twice (Status 118); a failed send can be retried', async () => {
  const { d, jobs } = deps();
  assert.equal(status(await handleSendMail(composeReq('SendMail', MIME, clientId('c-1')), 'u1', 'SendMail', d)), SENT);
  assert.equal(status(await handleSendMail(composeReq('SendMail', MIME, clientId('c-1')), 'u1', 'SendMail', d)), '118');
  assert.equal(jobs.length, 1);

  let fail = true;
  const flaky = deps({ enqueue: async (j) => { if (fail) throw new Error('redis down'); jobs.push(j); } }).d;
  assert.equal(status(await handleSendMail(composeReq('SendMail', MIME, clientId('c-2')), 'u1', 'SendMail', flaky)), '110');
  fail = false;
  assert.equal(status(await handleSendMail(composeReq('SendMail', MIME, clientId('c-2')), 'u1', 'SendMail', flaky)), SENT);
  assert.equal(jobs.length, 2);
});

test('SmartForward appends the original (body + attachments) as message/rfc822; source flagged $Forwarded', async () => {
  const { d, jobs, marks } = deps();
  assert.equal(status(await handleSendMail(composeReq('SmartForward', MIME, source('orig')), 'u1', 'SmartForward', d)), SENT);
  const raw = Buffer.from(jobs[0]!.rawMessage, 'base64');
  assert.ok(raw.includes(ORIGINAL), 'original octets embedded unchanged');
  assert.ok(raw.includes(MIME.subarray(MIME.indexOf('\r\n\r\n') + 4)), 'client body kept byte-exact');
  const head = raw.subarray(0, raw.indexOf('\r\n\r\n')).toString('latin1');
  assert.match(head, /^To: carol@ext.test$/m);
  assert.match(head, /^Content-Type: multipart\/mixed; boundary=/m);
  assert.match(raw.toString('latin1'), /Content-Type: message\/rfc822\r\nContent-Disposition: attachment; filename\*=UTF-8''Report\.eml/);
  assert.match(raw.toString('latin1'), /Content-Type: text\/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: 8bit\r\n\r\nCaf/);
  assert.deepEqual(jobs[0]!.to, ['carol@ext.test']);
  assert.deepEqual(marks, ['$Forwarded']);
  const parsed = await storage.parseRawMessage(raw);
  assert.ok(parsed.attachments.length >= 1, 'the original travels as an attachment');
});

test('SmartReply: inline original, \\Answered; ReplaceMime → client MIME as is; unknown source → 150', async () => {
  const r = deps();
  assert.equal(status(await handleSendMail(composeReq('SmartReply', MIME, source('orig')), 'u1', 'SmartReply', r.d)), SENT);
  assert.match(Buffer.from(r.jobs[0]!.rawMessage, 'base64').toString('latin1'), /Content-Disposition: inline; filename\*=UTF-8''Report\.eml/);
  assert.deepEqual(r.marks, ['\\Answered']);

  const replace = deps();
  assert.equal(status(await handleSendMail(composeReq('SmartReply', MIME, [...source('orig'), 0x09]), 'u1', 'SmartReply', replace.d)), SENT);
  assert.ok(Buffer.from(replace.jobs[0]!.rawMessage, 'base64').equals(MIME));
  assert.deepEqual(replace.marks, ['\\Answered']);

  const missing = deps();
  assert.equal(status(await handleSendMail(composeReq('SmartForward', MIME, source('nope')), 'u1', 'SmartForward', missing.d)), '150');
  assert.equal(missing.jobs.length, 0);
});

test('Sent copy: raw message stored, row parsed from it, attachments stored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eas-sent-'));
  (globalThis as Record<string, unknown>)['__objectStore'] = new storage.FilesystemObjectStore(dir);
  try {
    const raw = Buffer.from(ORIGINAL.toString('latin1').replace('From: carol@ext.test', 'From: bob@example.com\r\nBcc: hidden@ext.test'), 'latin1');
    const planned = await (await import('./send-mail-plan.js')).planEasSubmission(raw, { userEmail: 'bob@example.com', allowedSenders: ['bob@example.com'] });
    assert.ok(planned.ok);
    await saveSentCopy('u1', planned.plan);
    const copy = db.tables['message']!.find((m) => m['folderId'] === 'sent')!;
    assert.ok(copy, 'Sent copy created');
    assert.ok(copy['storagePath'], 'raw object referenced');
    assert.equal(copy['subject'], 'Report');
    assert.deepEqual(copy['bccAddrs'], ['hidden@ext.test']);
    assert.ok((await storage.loadRawMessage(copy as never)).equals(planned.plan.raw), 'stored octets = sent octets');
    const atts = db.tables['attachment']!.filter((a) => a['messageId'] === copy['id']);
    assert.deepEqual(atts.map((a) => a['filename']), ['r.pdf']);
  } finally {
    delete (globalThis as Record<string, unknown>)['__objectStore'];
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v8.1: a mailbox over its ProhibitSendQuota gets Status 113 (SendMail/SmartReply), nothing is queued', async () => {
  const h = deps({ sendAllowed: async () => false });
  assert.equal(status(await handleSendMail(composeReq('SendMail', MIME), 'u1', 'SendMail', h.d)), '113');
  assert.equal(status(await handleSendMail(composeReq('SmartReply', MIME, source('orig')), 'u1', 'SmartReply', h.d)), '113');
  assert.equal(h.jobs.length, 0);
  assert.equal(h.sent.length, 0);
  const ok = deps({ sendAllowed: async () => true });
  assert.equal(status(await handleSendMail(composeReq('SendMail', MIME), 'u1', 'SendMail', ok.d)), SENT);
  assert.equal(ok.jobs.length, 1);
});

test('9.4: per-mailbox send limits refuse before queueing (recipients 120, size 122); a sent mail runs the foreign-send step once', async () => {
  const seen: Array<[string, number, number]> = [];
  const after: unknown[] = [];
  const refused = deps({
    sendLimits: async (u, size, rcpts) => { seen.push([u, size, rcpts]); return { ok: false, kind: 'recipients', limit: 0 }; },
    afterSend: async (_u, plan) => { after.push(plan); },
  });
  assert.equal(status(await handleSendMail(composeReq('SendMail', MIME), 'u1', 'SendMail', refused.d)), '120');
  assert.equal(refused.jobs.length, 0);
  assert.equal(after.length, 0);
  assert.equal(seen[0]![0], 'u1');
  assert.equal(seen[0]![2], 1, 'recipient count of the plan');

  // [MS-ASCMD] 2.2.2: 122 AttachmentIsTooLarge for the size limit; 12.1 → HTTP 413 (not retried)
  const tooLarge = deps({ sendLimits: async () => ({ ok: false, kind: 'size', limit: 1024 }) });
  assert.equal(status(await handleSendMail(composeReq('SendMail', MIME), 'u1', 'SendMail', tooLarge.d)), '122');
  assert.equal(tooLarge.jobs.length, 0);
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: false }, 'u1', 'SendMail', tooLarge.d), 413);
  assert.equal(legacySendHttpStatus('122'), 413);

  const ok = deps({ sendLimits: async () => ({ ok: true }), afterSend: async (_u, plan) => { after.push(plan); } });
  assert.equal(status(await handleSendMail(composeReq('SendMail', MIME), 'u1', 'SendMail', ok.d)), SENT);
  assert.equal(ok.jobs.length, 1);
  assert.equal(after.length, 1, 'audit + shared Sent copy step after queueing');
  const failing = deps({ afterSend: async () => { throw new Error('db down'); } });
  assert.equal(status(await handleSendMail(composeReq('SendMail', MIME), 'u1', 'SendMail', failing.d)), SENT, 'never fails a sent mail');
});

test('10.5: send rate reached → Status 111 ServerErrorRetryLater (14.x) / HTTP 503 (12.1), nothing queued, ClientId released', async () => {
  const counted: Array<[string, number]> = [];
  let allow = false;
  const h = deps({
    sendRate: async (u, n) => {
      counted.push([u, n]);
      return allow ? { allowed: true } : { allowed: false, reason: 'messages', limit: 200, retryAfterSec: 60 };
    },
  });
  const req = composeReq('SendMail', MIME, clientId('rate-1'));
  assert.equal(status(await handleSendMail(req, 'u1', 'SendMail', h.d)), '111');
  assert.equal(h.jobs.length, 0);
  assert.deepEqual(counted, [['u1', 1]], 'the plan\'s recipient count');
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: false }, 'u1', 'SendMail', h.d), 503);
  assert.equal(legacySendHttpStatus('111'), 503);
  // the refused ClientId was released: the device's retry is sent (not answered with 118)
  allow = true;
  assert.equal(status(await handleSendMail(req, 'u1', 'SendMail', h.d)), SENT);
  assert.equal(h.jobs.length, 1);
  // a retried, already sent ClientId is not counted again
  assert.equal(status(await handleSendMail(req, 'u1', 'SendMail', h.d)), '118');
  assert.equal(counted.length, 3);
});

test('10.5: the default limiter (storage, per-mailbox override) refuses the next message with 111', async () => {
  const prisma = (globalThis as unknown as { __prisma: { mailFlowPolicy: { create(a: unknown): Promise<unknown>; deleteMany(a: unknown): Promise<unknown> } } }).__prisma;
  storage.resetSendRateState();
  const hits: unknown[] = [];
  storage.setSendRateHooks({ onLimitHit: async (hit) => { hits.push(hit); } });
  await prisma.mailFlowPolicy.create({ data: { id: 'mfp-rate', userId: 'u1', acceptFrom: [], rejectFrom: [], maxMessagesPerHour: 1 } });
  try {
    const h = deps();
    assert.equal(status(await handleSendMail(composeReq('SendMail', MIME), 'u1', 'SendMail', h.d)), SENT);
    assert.equal(status(await handleSendMail(composeReq('SendMail', MIME), 'u1', 'SendMail', h.d)), '111');
    assert.equal(h.jobs.length, 1);
    assert.equal((hits[0] as { protocol: string }).protocol, 'activesync');
  } finally {
    await prisma.mailFlowPolicy.deleteMany({ where: { id: 'mfp-rate' } });
    storage.setSendRateHooks(null);
    storage.resetSendRateState();
  }
});

test('12.1 SendMail: raw MIME body queued byte-exact, HTTP 200 without body; SaveInSent from the request line', async () => {
  const saved = deps();
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: true }, 'u1', 'SendMail', saved.d), 200);
  assert.equal(saved.jobs.length, 1);
  assert.ok(Buffer.from(saved.jobs[0]!.rawMessage, 'base64').equals(MIME), 'rawMessage must be the client octets');
  assert.equal(saved.sent.length, 1);
  const notSaved = deps();
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: false }, 'u1', 'SendMail', notSaved.d), 200);
  assert.equal(notSaved.sent.length, 0);
});

test('12.1 SmartReply/SmartForward: source from ItemId + CollectionId or LongId, original appended (no ReplaceMime in 12.1)', async () => {
  const refs: unknown[] = [];
  const r = deps({ loadSource: async (_u, ref) => { refs.push(ref); return ref.itemId === 'orig' ? { id: 'orig', folderId: 'inbox', flags: [], mailboxId: 'mb1', subject: 'Report', raw: ORIGINAL } : null; } });
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: false, itemId: 'orig', collectionId: 'inbox' }, 'u1', 'SmartReply', r.d), 200);
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: false, longId: 'orig', collectionId: 'inbox' }, 'u1', 'SmartForward', r.d), 200);
  assert.deepEqual(refs, [{ itemId: 'orig', folderId: 'inbox' }, { itemId: 'orig' }]);
  assert.ok(r.jobs.every((j) => Buffer.from(j.rawMessage, 'base64').includes(ORIGINAL)), 'original embedded');
  assert.deepEqual(r.marks, ['\\Answered', '$Forwarded']);
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: false, itemId: 'nope', collectionId: 'inbox' }, 'u1', 'SmartReply', r.d), 400);
  assert.equal(r.jobs.length, 2, 'unknown source: nothing sent');
});

test('12.1 compose failures map to HTTP statuses (no response body exists before 14.0)', async () => {
  const notAllowed = Buffer.from(MIME.toString('latin1').replace('From: bob@example.com', 'From: mallory@example.com'), 'latin1');
  assert.equal(await handleLegacySendMail(notAllowed, { saveInSent: false }, 'u1', 'SendMail', deps().d), 403);
  const noRcpt = Buffer.from('From: bob@example.com\r\nSubject: x\r\n\r\nbody\r\n', 'latin1');
  assert.equal(await handleLegacySendMail(noRcpt, { saveInSent: false }, 'u1', 'SendMail', deps().d), 400);
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: false }, 'u1', 'SendMail', deps({ sendAllowed: async () => false }).d), 507);
  const down = deps({ enqueue: async () => { throw new Error('redis down'); } });
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: false }, 'u1', 'SendMail', down.d), 500, 'retryable: device keeps the message');
  assert.deepEqual(
    ['1', '118', '107', '119', '150', '130', '113', '110', '120'].map(legacySendHttpStatus),
    [200, 200, 400, 400, 400, 403, 507, 500, 500],
  );
});

test('ComposeMail WBXML (14.0+) and the 12.1 request line describe the same request', () => {
  const fromWbxml = composeRequestFromWbxml(composeReq('SmartReply', MIME, [...clientId('c-9'), ...source('orig')]));
  assert.ok(fromWbxml.mime?.equals(MIME));
  assert.deepEqual({ ...fromWbxml, mime: null }, { mime: null, saveInSent: true, clientId: 'c-9', source: { itemId: 'orig', folderId: 'inbox' }, replaceMime: false, deviceId: '' });
  const fromLine = composeRequestFromMime(MIME, { saveInSent: true, itemId: 'orig', collectionId: 'inbox' });
  assert.deepEqual({ ...fromLine, mime: null }, { mime: null, saveInSent: true, clientId: '', source: { itemId: 'orig', folderId: 'inbox' }, replaceMime: false, deviceId: '' });
});

test('9.4: 14.x success is an empty response; failures keep <Command><Status>', async () => {
  const ok = deps();
  const body = await handleSendMail(composeReq('SendMail', MIME), 'u1', 'SendMail', ok.d);
  assert.equal(body.length, 0, '[MS-ASCMD] 2.2.1.17: empty response on success');
  assert.equal(composeResponse('SmartReply', '1').length, 0);
  assert.equal(status(composeResponse('SmartForward', '150')), '150');
});

test('9.4: maximum message size — Status 122 AttachmentIsTooLarge (14.x) / HTTP 413 (12.1), the appended original counts', async () => {
  const small = deps({ maxMessageBytes: async () => MIME.length - 1 });
  assert.equal(status(await handleSendMail(composeReq('SendMail', MIME), 'u1', 'SendMail', small.d)), '122');
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: false }, 'u1', 'SendMail', small.d), 413);
  assert.equal(small.jobs.length, 0, 'nothing queued');

  // the client part fits, but not with the original appended (SmartForward)
  const fwd = deps({ maxMessageBytes: async () => MIME.length + 100 });
  assert.equal(status(await handleSendMail(composeReq('SendMail', MIME), 'u1', 'SendMail', fwd.d)), SENT);
  assert.equal(status(await handleSendMail(composeReq('SmartForward', MIME, source('orig')), 'u1', 'SmartForward', fwd.d)), '122');
  assert.equal(fwd.jobs.length, 1);
  assert.equal(legacySendHttpStatus('122'), 413);
});

test('maximum message size with a multi-megabyte message: just above → 122 / 413, at the limit → sent (OPAQUE and inline Mime)', async () => {
  const line = Buffer.from(`${'a'.repeat(76)}\r\n`, 'latin1');
  const big = Buffer.concat([MIME, ...Array.from({ length: Math.ceil((2 * 1024 * 1024) / line.length) }, () => line)]);
  for (const inline of [false, true]) {
    const req = composeReq('SendMail', big, [], inline);
    const over = deps({ maxMessageBytes: async () => big.length - 1 });
    assert.equal(status(await handleSendMail(req, 'u1', 'SendMail', over.d)), '122', `inline=${inline}`);
    assert.equal(over.jobs.length, 0);
    const at = deps({ maxMessageBytes: async () => big.length });
    assert.equal(status(await handleSendMail(req, 'u1', 'SendMail', at.d)), SENT, `inline=${inline}`);
    assert.equal(at.jobs.length, 1);
  }
  assert.equal(await handleLegacySendMail(big, { saveInSent: false }, 'u1', 'SendMail', deps({ maxMessageBytes: async () => big.length - 1 }).d), 413);
  assert.equal(await handleLegacySendMail(big, { saveInSent: false }, 'u1', 'SendMail', deps({ maxMessageBytes: async () => big.length }).d), 200);
});

test('9.4: 12.1 retry without ClientId — same Message-ID from the same device within the window is not sent twice', async () => {
  const r = deps();
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: false }, 'u1', 'SendMail', r.d, 'DEV1'), 200);
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: false }, 'u1', 'SendMail', r.d, 'DEV1'), 200, 'retry answered as sent');
  assert.equal(r.jobs.length, 1, 'only one message queued');
  assert.deepEqual(r.ttls, [600, 600], 'short window (10 min)');

  // another device, or another Message-ID, is a different message
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: false }, 'u1', 'SendMail', r.d, 'DEV2'), 200);
  const other = Buffer.from(MIME.toString('latin1').replace('<x1@example.com>', '<x2@example.com>'), 'latin1');
  assert.equal(await handleLegacySendMail(other, { saveInSent: false }, 'u1', 'SendMail', r.d, 'DEV1'), 200);
  assert.equal(r.jobs.length, 3);

  // a failed send releases the key: the device's retry goes out
  const flakyJobs: Job[] = [];
  let fail = true;
  const flaky = deps({ enqueue: async (j) => { if (fail) throw new Error('queue down'); flakyJobs.push(j); } });
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: false }, 'u1', 'SendMail', flaky.d, 'DEV1'), 500);
  fail = false;
  assert.equal(await handleLegacySendMail(MIME, { saveInSent: false }, 'u1', 'SendMail', flaky.d, 'DEV1'), 200);
  assert.equal(flakyJobs.length, 1);
});

test('9.4: idempotency key — ClientId first (3 days), else Message-ID + device; none without either', () => {
  const base = { mime: MIME, saveInSent: false, source: null, replaceMime: false };
  assert.deepEqual(idempotencyKey({ ...base, clientId: 'c-1', deviceId: 'DEV1' }), { id: 'c-1', ttlSec: 3 * 24 * 3600 });
  const a = idempotencyKey({ ...base, clientId: '', deviceId: 'DEV1' });
  assert.ok(a && a.id.startsWith('mid:') && a.ttlSec === 600);
  assert.notDeepEqual(idempotencyKey({ ...base, clientId: '', deviceId: 'DEV2' }), a);
  assert.equal(idempotencyKey({ ...base, clientId: '', deviceId: '' }), null, 'no device id');
  const noId = Buffer.from('From: bob@example.com\r\nTo: carol@ext.test\r\n\r\nx\r\n', 'latin1');
  assert.equal(idempotencyKey({ ...base, mime: noId, clientId: '', deviceId: 'DEV1' }), null, 'no Message-ID');
  const folded = Buffer.from('Message-ID:\r\n <x1@example.com>\r\nFrom: bob@example.com\r\n\r\nx\r\n', 'latin1');
  assert.deepEqual(idempotencyKey({ ...base, mime: folded, clientId: '', deviceId: 'DEV1' }), a, 'folded header unfolded');
});
