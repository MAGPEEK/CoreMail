/**
 * Port 25 handlers: postmaster acceptance (RFC 5321 §4.5.1), hop limit (§6.3),
 * Received: trace (§4.4) and content-filter answer validation.
 * Run: node --import tsx --test src/inbound/handler.test.ts  (in packages/smtp-server)
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';

const none = async () => null;
(globalThis as unknown as { __prisma: unknown }).__prisma = {
  $on: () => undefined,
  smtpSettings: { findUnique: async () => ({ localDeliveryEnabled: true }) },
  domain: { findFirst: async ({ where }: { where: { name: string | { in: string[] } } }) =>
    ((typeof where.name === 'string' ? [where.name] : where.name.in).includes('corp.test') ? { id: 'd1' } : null) },
  user: { findFirst: none },
  sharedMailbox: { findFirst: none },
  emailAlias: { findFirst: none },
  systemLog: { create: async () => ({}) },
};

const { inboundHandlers, verifyRecipient } = await import('./handler.js');
const { interpretContentFilterResponse } = await import('./connection-filter.js');

const META = { helo: 'mx.ext.test', protocol: 'ESMTP' as const, hostname: 'mx.corp.test', sessionId: 'S1' };
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test('<Postmaster> and postmaster@<local domain> are accepted at RCPT even without a mailbox', async () => {
  assert.equal(await inboundHandlers.onRcptTo('postmaster', 'a@ext.test', null), null);
  assert.equal(await inboundHandlers.onRcptTo('PostMaster@corp.test', 'a@ext.test', null), null);
  assert.equal(await inboundHandlers.onRcptTo('postmaster@other.test', 'a@ext.test', null), '5.1.1 User unknown');
  assert.equal(await inboundHandlers.onRcptTo('nobody@corp.test', 'a@ext.test', null), '5.1.1 User unknown');
});

test('10.0: a former room address is an unknown recipient at RCPT (550 5.1.1) — no resource lookup any more', async () => {
  const prisma = (globalThis as unknown as { __prisma: Record<string, unknown> }).__prisma;
  assert.equal('resourceMailbox' in prisma, false, 'the fake has no resource model — a lookup would throw (4xx), not 5.1.1');
  assert.equal(await inboundHandlers.onRcptTo('raum-1@corp.test', 'a@ext.test', null), '5.1.1 User unknown');
  assert.equal(await inboundHandlers.onRcptTo('Beamer@Corp.Test', 'a@ext.test', null), '5.1.1 User unknown');
});

test('a message with more than 100 Received: fields is rejected as a loop (554 5.4.6)', async () => {
  globalThis.fetch = (async () => { throw new Error('content filter must not be called'); }) as typeof fetch;
  const raw = Buffer.from(`${'Received: from a by b; d\r\n'.repeat(101)}Subject: loop\r\n\r\nx\r\n`);

  await assert.rejects(inboundHandlers.onMessage(raw, 'a@ext.test', ['bob@corp.test'], null, '192.0.2.1', META), /^Error: 554 5\.4\.6 /);
});

test('10.10.2: an external recipient at DATA is never relayed (451, retried through RCPT), before any scan', async () => {
  globalThis.fetch = (async () => { throw new Error('content filter must not be called'); }) as typeof fetch;

  await assert.rejects(inboundHandlers.onMessage(Buffer.from('Subject: s\r\n\r\nx\r\n'), 'scanner@corp.test', ['bob@corp.test', 'victim@ext.test'], null, '192.0.2.1', META), /^Error: 451 4\.7\.1 /);
});

test('10.10.2: RCPT refuses a mailbox of a deactivated (or foreign) domain even when the user is active', async () => {
  const prisma = (globalThis as unknown as { __prisma: Record<string, unknown> }).__prisma;
  const userBefore = prisma['user'];
  prisma['user'] = { findFirst: async () => ({ id: 'u1' }) };
  try {
    assert.equal(await verifyRecipient('ann@old.test'), false);
    assert.equal(await verifyRecipient('ann@corp.test'), true);
  } finally { prisma['user'] = userBefore; }
});

test('the scanned message carries our Received: trace header first', async () => {
  let scanned = '';
  globalThis.fetch = (async (_url: string, init: { body: Buffer }) => {
    scanned = Buffer.from(init.body).toString();
    return { status: 200, json: async () => ({ action: 'reject', reason: 'test stop' }) };
  }) as unknown as typeof fetch;

  await assert.rejects(inboundHandlers.onMessage(Buffer.from('Subject: s\r\n\r\nx\r\n'), 'a@ext.test', ['bob@corp.test'], null, '192.0.2.1', META), /550 5\.7\.1 test stop/);

  assert.match(scanned, /^Received: from mx\.ext\.test \(\[192\.0\.2\.1\]\)\r\n\tby mx\.corp\.test \(CoreMail\) with ESMTP id S1\r\n\tfor <bob@corp\.test>; /);
});

test('an invalid content-filter answer defers the message (451) instead of delivering it unscanned', async () => {
  globalThis.fetch = (async () => ({ status: 400, json: async () => ({ error: 'empty body' }) })) as unknown as typeof fetch;

  await assert.rejects(inboundHandlers.onMessage(Buffer.from('Subject: s\r\n\r\nx\r\n'), 'a@ext.test', ['bob@corp.test'], null, '192.0.2.1', META), /^Error: 451 4\.7\.1 /);
  assert.equal(interpretContentFilterResponse(200, { action: 'bogus' }).kind, 'unavailable');
  assert.deepEqual(interpretContentFilterResponse(200, { action: 'accept', spamScore: 1.5, junkFolder: false }),
    { kind: 'ok', result: { action: 'accept', junkFolder: false, spamScore: 1.5 } });
});

test('10.13: a connect block and a refused RCPT become pre-queue rejection records', async () => {
  const { setSmtpRejectionRecorder } = await import('@coremail/storage');
  const seen: Array<Record<string, unknown>> = [];
  setSmtpRejectionRecorder({ record: async (r) => { seen.push({ ...r }); return true; }, flush: async () => undefined });
  try {
    globalThis.fetch = (async () => ({ status: 200, json: async () => ({ action: 'reject', reason: 'Listed in zen.example' }) })) as unknown as typeof fetch;
    assert.equal(await inboundHandlers.onConnect('198.51.100.7'), false);
    inboundHandlers.onReject!({ stage: 'rcpt', reply: '550 5.1.1 User unknown', ip: '198.51.100.8', helo: 'mx.ext.test', authenticated: false, from: 'a@ext.test', recipients: ['x@corp.test'] });
  } finally {
    setSmtpRejectionRecorder(null);
  }
  assert.deepEqual(seen, [
    { stage: 'connect', reason: 'connect-block', reply: '421 4.7.1 Access denied: Listed in zen.example', ip: '198.51.100.7' },
    { stage: 'rcpt', reply: '550 5.1.1 User unknown', ip: '198.51.100.8', helo: 'mx.ext.test', from: 'a@ext.test', recipients: ['x@corp.test'] },
  ]);
});

test('10.13: a content-filter reject is one MAIL_FLOW row, not also an SMTP_REJECT row; other DATA refusals are recorded', async () => {
  const { setSmtpRejectionRecorder } = await import('@coremail/storage');
  const seen: Array<Record<string, unknown>> = [];
  setSmtpRejectionRecorder({ record: async (r) => { seen.push({ ...r }); return true; }, flush: async () => undefined });
  try {
    globalThis.fetch = (async () => ({ status: 200, json: async () => ({ action: 'reject', reason: 'DMARC policy' }) })) as unknown as typeof fetch;
    const meta = { ...META, traceId: '11111111-2222-4333-8444-555555555555' };
    const raw = Buffer.from('From: a@ext.test\r\nSubject: s\r\n\r\nx\r\n');
    await assert.rejects(inboundHandlers.onMessage(raw, 'a@ext.test', ['bob@corp.test'], null, '192.0.2.1', meta), /550 5\.7\.1 DMARC policy/);
    const report = { stage: 'data' as const, reply: '550 5.7.1 DMARC policy', ip: '192.0.2.1', helo: 'mx.ext.test', authenticated: false, traceId: meta.traceId };
    inboundHandlers.onReject!(report);
    inboundHandlers.onReject!({ ...report, reply: '554 5.4.6 Too many hops', traceId: '99999999-2222-4333-8444-555555555555' });
  } finally {
    setSmtpRejectionRecorder(null);
  }
  assert.deepEqual(seen.map((r) => r['reply']), ['554 5.4.6 Too many hops']);
});
