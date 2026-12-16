/**
 * DSN format (RFC 3464 / 3463 / 2047, CRLF) and reply-code extraction.
 * Run: node --import tsx --test src/outbound/dsn.test.ts  (in packages/smtp-server)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';
(globalThis as unknown as { __prisma: unknown }).__prisma = {
  $on: () => undefined,
  // alias@corp.test is an alias of alice@corp.test (expandRecipients).
  emailAlias: { findFirst: async ({ where }: { where: { address: string } }) =>
    where.address === 'alias@corp.test' ? { targetUser: { email: 'alice@corp.test', active: true }, targetShared: null } : null },
};

const { buildDsnMessage, extractSmtpCode, dsnQueueMessageId, deliverLocalDsn, jobDeliveryKey } = await import('./dsn.js');
const { expandRecipients } = await import('../handlers/expand.js');

const BASE = {
  originalFrom: 'alice@corp.test',
  originalTo: ['ok@ext.test', 'gone@ext.test'],
  originalSubject: 'Grüße',
  originalMessageId: null,
  failureReason: 'x',
  smtpCode: 550,
  serverHostname: 'mail.corp.test',
};

function deliveryStatus(raw: string): string {
  const part = raw.split('Content-Type: message/delivery-status\r\n\r\n')[1] ?? '';
  return part.slice(0, part.indexOf('\r\n--'));
}

test('extractSmtpCode uses the reply code, never a port number of a network error', () => {
  assert.deepEqual(extractSmtpCode(new Error('connect ETIMEDOUT 10.0.0.5:587')), { code: null, isPermanent: false });
  assert.deepEqual(extractSmtpCode(Object.assign(new Error('Recipient command failed: 550 5.1.1 x'), { responseCode: 550 })), { code: 550, isPermanent: true });
  assert.deepEqual(extractSmtpCode(new Error('451 4.3.0 later')), { code: 451, isPermanent: false });
});

test('the DSN uses CRLF only, an encoded Subject and no non-standard fields', () => {
  const raw = buildDsnMessage({ ...BASE, recipients: [{ rcpt: 'gone@ext.test', status: '5.1.1', diagnostic: '550 5.1.1 No such user', remote: true }] }).toString('utf8');

  assert.doesNotMatch(raw, /(?<!\r)\n/, 'no bare LF');
  assert.match(raw, /^Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=\r$/m);
  assert.doesNotMatch(raw, /Original-Message-ID/);
  assert.match(raw, /^Date: .* \+0000\r$/m);
});

test('the report lists only the failed recipients with the enhanced status; the per-message block is intact without a message-id', () => {
  const raw = buildDsnMessage({ ...BASE, recipients: [{ rcpt: 'gone@ext.test', status: '5.1.1', diagnostic: '550 5.1.1 No such user', remote: true }] }).toString('utf8');
  const blocks = deliveryStatus(raw).split('\r\n\r\n');

  assert.match(blocks[0] ?? '', /^Reporting-MTA: dns; mail\.corp\.test\r\nArrival-Date: /);
  assert.equal(blocks.length, 2);
  assert.match(blocks[1] ?? '', /^Final-Recipient: rfc822; gone@ext\.test\r\nAction: failed\r\nStatus: 5\.1\.1\r\nDiagnostic-Code: smtp; 550 5\.1\.1 No such user/);
  assert.doesNotMatch(raw, /ok@ext\.test/);
});

test('without per-recipient data the status is derived from the reply code class (550 → 5.0.0, not 5.5.0)', () => {
  const raw = buildDsnMessage({ ...BASE, originalTo: ['gone@ext.test'] }).toString('utf8');

  assert.match(deliveryStatus(raw), /Status: 5\.0\.0/);
});

test('two DSNs queued in the same millisecond get distinct queue message ids (BullMQ jobId collision)', () => {
  const realNow = Date.now;
  Date.now = () => 1_700_000_000_000;
  try {
    const a = dsnQueueMessageId();
    const b = dsnQueueMessageId();
    assert.match(a, /^dsn-[0-9a-f-]{36}$/);
    assert.notEqual(a, b);
  } finally {
    Date.now = realNow;
  }
});

test('a DSN to a local sender that cannot be stored goes to the outbound queue once, with the null sender', async () => {
  const raw = Buffer.from('DSN\r\n');
  const jobs: Array<Record<string, unknown>> = [];
  const stored = await deliverLocalDsn(raw, 'alice@corp.test',
    async () => { throw new Error('db down'); },
    async (job) => { jobs.push(job as unknown as Record<string, unknown>); });

  assert.equal(stored, false);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!['from'], '');
  assert.deepEqual(jobs[0]!['to'], ['alice@corp.test']);
  assert.equal(jobs[0]!['rawMessage'], raw.toString('base64'));
  assert.equal(jobs[0]!['systemNotice'], true);
});

test('a stored local DSN is not queued', async () => {
  let enqueued = 0;
  const stored = await deliverLocalDsn(Buffer.from('DSN\r\n'), 'alice@corp.test',
    async () => 'stored' as const,
    async () => { enqueued++; });

  assert.equal(stored, true);
  assert.equal(enqueued, 0);
});

for (const to of ['alice@corp.test', 'alias@corp.test', 'Alice@Corp.test']) {
  test(`a failed direct store and the queued fallback forward the DSN to ${to} by inbox rule only once`, async () => {
    const { enqueueRuleForward } = await import('../handlers/rule-forward.js');
    const claims = new Set<string>();
    const forwards: unknown[] = [];
    const ruleDeps = {
      claim: async (k: string) => !claims.has(k) && !!claims.add(k),
      release: async (k: string) => { claims.delete(k); },
      enqueue: async (job: unknown) => { forwards.push(job); },
    };
    // storeInboundMessage stand-in: finds the mailbox case-insensitively (no alias
    // lookup), then alice's inbox rule forwards under the delivery key.
    const rcpts: string[] = [];
    const store = (async (raw: Buffer, o: { rcptTo: string; deliveryKey?: string }) => {
      rcpts.push(o.rcptTo);
      if (o.rcptTo.toLowerCase() !== 'alice@corp.test') return 'unknown' as const;
      await enqueueRuleForward({
        rawBuffer: raw, toAddress: 'fwd@ext.test', forwardingUser: { id: 'u1', email: 'alice@corp.test' },
        mode: 'forward', originalFrom: '', dedupKey: o.deliveryKey, recipient: o.rcptTo,
      }, ruleDeps);
      if (rcpts.length === 1) throw new Error('commit failed');
      return 'stored' as const;
    }) as unknown as NonNullable<Parameters<typeof deliverLocalDsn>[2]>;
    // The outbound worker expands the recipients and stores each under the job key (queue.ts storeLocal).
    const enqueue = async (job: { messageId: string; to: string[]; rawMessage?: string | undefined }) => {
      for (const rcpt of await expandRecipients(job.to)) {
        await store(Buffer.from(job.rawMessage ?? '', 'base64'), { fromAddr: '', rcptTo: rcpt, toJunk: false, deliveryKey: jobDeliveryKey(job.messageId) });
      }
    };

    assert.equal(await deliverLocalDsn(Buffer.from('DSN\r\n'), to, store, enqueue), false);
    assert.deepEqual(rcpts, ['alice@corp.test', 'alice@corp.test'], 'both paths store into the mailbox address');
    assert.equal(forwards.length, 1);
    assert.equal(claims.size, 1);
  });
}
