/**
 * 10.13: MAIL_FLOW schema 2 writer + old/new reader, pre-queue SMTP rejection
 * log (classification, per-IP budget, suppressed summary), security-event drop
 * summary, sign-in events, trace id in the stored trace.
 * Run: node --import tsx --test src/mail-flow-log.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
const created: Array<Record<string, unknown>> = [];
(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  systemLog: { create: async (a: { data: Record<string, unknown> }) => { created.push(a.data); return a.data; } },
};

const { buildMailFlowMetadata, mailFlowView, recordMailFlow, newTraceId, validTraceId, rawHeaderFacts } = await import('./mail-flow-log.js');
const { classifyRejection, createSmtpRejectionRecorder, rejectionRow } = await import('./smtp-rejections.js');
const { createSecurityEventRecorder } = await import('./security-events.js');
const { createMinuteBudget, createSuppressedCounter } = await import('./log-sampler.js');
const { setLogEventSink } = await import('./log-forwarding/index.js');
const { signInFields, emitSignIn, resetSignInThrottle, SIGN_IN_REPEAT_WINDOW_MS } = await import('./auth/sign-in-events.js');
const { sanitizeTrace } = await import('./message-trace.js');
type Ev = { category: string; action: string; outcome?: string; fields: Record<string, unknown> };

function captureEvents(): { events: Ev[]; stop: () => void } {
  const events: Ev[] = [];
  setLogEventSink((e) => { events.push(e as Ev); });
  return { events, stop: () => setLogEventSink(null) };
}

const TRACE = 'f3b0c2a4-1111-4222-8333-444455556666';

test('schema 2: header From vs envelope sender, recipients array, one message id, numeric size, tls, trace id', () => {
  const m = buildMailFlowMetadata({
    service: 'smtp-server', message: 'x', direction: 'OUTBOUND', status: 'DELIVERED',
    envelopeFrom: 'bounce@a.test', headerFrom: 'alice@a.test', recipients: ['b@b.test', ' c@c.test '],
    subject: 'Hi', messageId: '<m1@a.test>', queueId: 'job-1', attempt: 2, size: 1234,
    tls: { version: 'TLSv1.3', cipher: 'TLS_AES_256_GCM_SHA384' }, smtpCode: 250, traceId: TRACE,
    trace: { v: 1, stages: [] }, extra: { localRcpts: 'x', skip: undefined },
  });
  assert.equal(m['schema'], 2);
  assert.deepEqual(m['envelope'], { from: 'bounce@a.test' });
  assert.deepEqual(m['email'], { from: { address: ['alice@a.test'] }, to: { address: ['b@b.test', 'c@c.test'] }, subject: 'Hi', message_id: '<m1@a.test>' });
  assert.equal(m['size'], 1234);
  assert.deepEqual(m['tls'], { version: 'TLSv1.3', cipher: 'TLS_AES_256_GCM_SHA384' });
  assert.deepEqual(m['queue'], { id: 'job-1', attempt: 2 });
  assert.deepEqual(m['smtp'], { code: 250 });
  assert.deepEqual(m['trace'], { v: 1, stages: [], id: TRACE });
  assert.equal(m['localRcpts'], 'x');
  assert.equal('skip' in m, false);
  assert.equal('messageId' in m, false, 'no ambiguous flat messageId any more');
});

test('reader: a new row and an old row read the same', () => {
  const v2 = mailFlowView(buildMailFlowMetadata({
    service: 's', message: 'x', direction: 'INBOUND', status: 'DELIVERED', envelopeFrom: 'a@x.test', headerFrom: 'h@x.test',
    recipients: ['b@y.test'], subject: 'S', messageId: '<id@x.test>', storedMessageId: 'msg1', size: 10, spamScore: 1.5,
    clientIp: '192.0.2.1', traceId: TRACE,
  }));
  assert.equal(v2.schema, 2);
  assert.deepEqual([v2.sender, v2.headerFrom, v2.recipient, v2.messageId, v2.storedMessageId, v2.size, v2.spamScore, v2.traceId, v2['ip']],
    ['a@x.test', 'h@x.test', 'b@y.test', '<id@x.test>', 'msg1', 10, 1.5, TRACE, '192.0.2.1']);

  // pre-10.13 queue row: messageId was the tracking id, headerMessageId the header
  const v1 = mailFlowView({ sender: 'a@x.test', recipient: 'b@y.test, c@z.test', status: 'DEFERRED', messageId: 'job-77', headerMessageId: '<h@x.test>', size: '99', smtpCode: '451', attempt: '3', direction: 'OUTBOUND', jobId: '5', localRcpts: '' });
  assert.equal(v1.schema, 1);
  assert.deepEqual(v1.recipients, ['b@y.test', 'c@z.test']);
  assert.deepEqual([v1.messageId, v1.queueId, v1.size, v1.smtpCode, v1.attempt, v1.jobId, v1['localRcpts']], ['<h@x.test>', 'job-77', 99, 451, 3, '5', '']);
  // pre-10.13 inbound row: messageId is the header
  assert.equal(mailFlowView({ messageId: '<in@x.test>' }).messageId, '<in@x.test>');
  assert.equal(mailFlowView({ messageId: '<in@x.test>' }).queueId, '');
  // garbage never throws
  assert.equal(mailFlowView(null).sender, '');
  assert.equal(mailFlowView('x').recipients.length, 0);
});

test('recordMailFlow writes the row and forwards a mailflow event', async () => {
  const cap = captureEvents();
  created.length = 0;
  await recordMailFlow({ service: 'smtp-server', message: 'm', direction: 'INBOUND', status: 'REJECTED', envelopeFrom: 'a@x.test', recipients: ['b@y.test'], messageId: '<x@y>', traceId: TRACE, reason: 'DMARC' });
  cap.stop();
  assert.equal(created.length, 1);
  assert.equal(created[0]!['category'], 'MAIL_FLOW');
  assert.equal(created[0]!['messageId'], '<x@y>');
  assert.equal(cap.events.length, 1);
  assert.deepEqual([cap.events[0]!.category, cap.events[0]!.action, cap.events[0]!.outcome], ['mailflow', 'email.rejected', 'failure']);
  assert.deepEqual(cap.events[0]!.fields['trace'], { id: TRACE });
  assert.deepEqual((cap.events[0]!.fields['email'] as { to: unknown }).to, { address: ['b@y.test'] });
});

test('trace id: generated ids are valid, sanitizeTrace keeps a valid id and drops a bad one', () => {
  const id = newTraceId();
  assert.equal(validTraceId(id), id);
  assert.equal(validTraceId('x y'), undefined);
  const stage = { stage: 'delivery', at: new Date(0).toISOString(), result: 'ok' };
  assert.equal(sanitizeTrace({ v: 1, stages: [stage], id })?.id, id);
  assert.equal(sanitizeTrace({ v: 1, stages: [stage], id: '<script>' })?.id, undefined);
});

test('rejection classes', () => {
  assert.equal(classifyRejection('rcpt', '550 5.1.1 User unknown'), 'unknown-recipient');
  assert.equal(classifyRejection('rcpt', '451 4.7.1 Greylisted. Please retry in 5 minutes.'), 'greylisting');
  assert.equal(classifyRejection('rcpt', '550 5.7.1 Recipient does not accept mail from this sender'), 'sender-refused');
  assert.equal(classifyRejection('connect', '554 Sender IP listed in DNSBL: zen'), 'connect-block');
  assert.equal(classifyRejection('data', '550 5.7.1 DMARC policy of x.test rejects this message'), 'sender-auth');
  assert.equal(classifyRejection('data', '550 5.7.1 Virus detected: EICAR'), 'content');
  assert.equal(classifyRejection('mail', '552 5.3.4 Message exceeds maximum size'), 'size');
  assert.equal(classifyRejection('rcpt', '452 4.2.2 Mailbox full'), 'quota');
  assert.equal(classifyRejection('rcpt', '452 4.5.3 Too many recipients (max 100)'), 'too-many-recipients');
  assert.equal(classifyRejection('data', '554 5.4.6 Too many hops - mail loop detected'), 'loop');
  assert.equal(classifyRejection('rcpt', '451 4.3.0 Temporary failure'), 'temporary');
});

test('rejection row: compact, recipients capped, trace id kept', () => {
  const row = rejectionRow({ stage: 'rcpt', reply: '550 5.1.1 User unknown\r\n', ip: '198.51.100.7', from: 'x@ext.test', recipients: Array.from({ length: 25 }, (_, i) => `u${i}@corp.test`), traceId: TRACE });
  assert.equal(row.category, 'SMTP_REJECT');
  assert.equal(row.level, 'INFO');
  const m = row.metadata as Record<string, unknown>;
  assert.deepEqual([m['stage'], m['reason'], m['reply'], m['rcptCount']], ['rcpt', 'unknown-recipient', '550 5.1.1 User unknown', 25]);
  assert.equal(((m['email'] as { to: { address: string[] } }).to.address).length, 20);
  assert.deepEqual(m['smtp'], { code: 550 });
  assert.deepEqual(m['trace'], { id: TRACE });
});

test('rejections: per-IP budget per minute, only stored ones forwarded, suppressed ones summarised', async () => {
  let now = 1_700_000_000_000;
  const rows: Array<{ message: string; metadata: Record<string, unknown> }> = [];
  const rec = createSmtpRejectionRecorder({ sink: { write: async (r) => { rows.push(r); } }, perIpPerMinute: 2, globalPerMinute: 100, now: () => now });
  const cap = captureEvents();
  for (let i = 0; i < 5; i++) await rec.record({ stage: 'rcpt', reply: '550 5.1.1 User unknown', ip: '203.0.113.9', from: 'a@b', recipients: [`u${i}@c`] });
  await rec.record({ stage: 'rcpt', reply: '550 5.1.1 User unknown', ip: '203.0.113.10', recipients: ['z@c'] });
  assert.equal(rows.length, 3, '2 for the flooding IP + 1 for the other');
  // 10.13 review: the overflow is forwarded only as the summary
  assert.equal(cap.events.filter((e) => e.action === 'smtp.rcpt.rejected').length, 3, 'only rows within budget are forwarded');
  await rec.flush();
  cap.stop();
  const summary = rows[3]!;
  assert.equal(summary.metadata['reason'], 'suppressed');
  assert.equal(summary.metadata['suppressed'], 3);
  assert.deepEqual(summary.metadata['top'], [{ key: '203.0.113.9', count: 3 }]);
  assert.ok(cap.events.some((e) => e.action === 'smtp.rejections.suppressed'));
  // nothing suppressed → no summary row; a new minute → new budget
  await rec.flush();
  assert.equal(rows.length, 4);
  now += 60_000;
  assert.equal(await rec.record({ stage: 'rcpt', reply: '550 5.1.1 x', ip: '203.0.113.9' }), true);
});

test('security events: stored ones forwarded, dropped ones counted and summarised once', async () => {
  const sums: unknown[] = [];
  const rec = createSecurityEventRecorder({
    perIpPerMinute: 1, globalPerMinute: 100, now: () => 0,
    sink: { write: async () => undefined }, summarySink: async (s) => { sums.push(s); },
  });
  const cap = captureEvents();
  for (let i = 0; i < 4; i++) await rec.record({ type: 'AUTH_FAILURE', ip: '198.51.100.1', protocol: 'imap', target: 'a@b.test' });
  assert.equal(cap.events.filter((e) => e.action === 'security.auth_failure').length, 1);
  assert.deepEqual((cap.events[0]!.fields['source'] as { ip: string }).ip, '198.51.100.1');
  const sum = await rec.flushSuppressed!();
  cap.stop();
  assert.equal(sum?.total, 3);
  assert.deepEqual(sum?.top, [{ key: '198.51.100.1', count: 3 }]);
  assert.equal(sums.length, 1);
  assert.ok(cap.events.some((e) => e.action === 'security.events.suppressed'));
  assert.equal(await rec.flushSuppressed!(), null, 'drained');
});

test('sampler helpers', () => {
  let now = 0;
  const b = createMinuteBudget({ perKey: 1, global: 2, now: () => now });
  assert.deepEqual([b.take('a'), b.take('a'), b.take('b'), b.take('c')], [true, false, true, false]);
  now = 60_000;
  assert.equal(b.take('a'), true);
  const c = createSuppressedCounter(() => now);
  assert.equal(c.drain(), null);
  c.add('x'); c.add('x'); c.add('y');
  assert.deepEqual(c.drain()?.top, [{ key: 'x', count: 2 }, { key: 'y', count: 1 }]);
});

test('sign-in events: method, protocol, ip, user — forwarding only', () => {
  assert.deepEqual(signInFields({ userId: 'u1', email: 'a@b.test', ip: '192.0.2.5', protocol: 'imap', method: 'app-password' }), {
    user: { id: 'u1', name: 'a@b.test' }, source: { ip: '192.0.2.5' }, network: { protocol: 'imap' }, authentication: { method: 'app-password' },
  });
  const cap = captureEvents();
  created.length = 0;
  emitSignIn({ userId: 'u1', email: 'a@b.test', ip: '192.0.2.5', protocol: 'web', method: 'sso', mfa: false, surface: 'webmail' });
  cap.stop();
  assert.deepEqual([cap.events[0]!.category, cap.events[0]!.action, cap.events[0]!.outcome], ['authentication', 'user.login', 'success']);
  assert.equal(created.length, 0, 'no database row per sign-in');
});

test('sign-in events: a mail client re-authenticating every request is forwarded once per window; web always', () => {
  resetSignInThrottle();
  const cap = captureEvents();
  const eas = { userId: 'u1', email: 'a@b.test', ip: '192.0.2.5', protocol: 'activesync', method: 'app-password' as const };
  const T = 1_000_000;
  assert.equal(emitSignIn(eas, T), true);
  assert.equal(emitSignIn(eas, T + 1000), false);
  assert.equal(emitSignIn({ ...eas, ip: '192.0.2.6' }, T + 1000), true, 'another address is a new sign-in');
  assert.equal(emitSignIn(eas, T + SIGN_IN_REPEAT_WINDOW_MS), true);
  const web = { ...eas, protocol: 'web', method: 'password' as const };
  assert.equal(emitSignIn(web, T), true);
  assert.equal(emitSignIn(web, T + 1), true);
  cap.stop();
  assert.equal(cap.events.length, 5);
});

test('rawHeaderFacts reads Message-ID, folded Subject and header From of a raw submission', () => {
  const raw = Buffer.from('From: "Ann" <Ann@Corp.Test>\r\nSubject: hello\r\n world\r\nMessage-ID: <m1@corp.test>\r\n\r\nbody\r\n');
  assert.deepEqual(rawHeaderFacts(raw), { messageId: '<m1@corp.test>', subject: 'hello world', headerFrom: 'ann@corp.test' });
  assert.deepEqual(rawHeaderFacts(Buffer.from('\r\nbody')), { messageId: null, subject: '', headerFrom: null });
});
