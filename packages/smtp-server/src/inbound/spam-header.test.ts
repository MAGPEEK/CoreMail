/**
 * 10.10.7: X-Spam-* / X-Rspamd-* — sender copies are stripped on port 25 before
 * filtering; CoreMail writes its own verdict from the validated filter answer.
 * Run: node --import tsx --test src/inbound/spam-header.test.ts  (in packages/smtp-server)
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';
(globalThis as unknown as { __prisma: unknown }).__prisma = {
  $on: () => undefined,
  systemLog: { create: async () => ({}) },
  domain: { findFirst: async () => ({ id: 'd1' }) }, // every recipient domain is local
};

const { parseSpamReport, spamHeaderLines } = await import('./spam-header.js');
const { interpretContentFilterResponse } = await import('./connection-filter.js');
const { inboundHandlers, deliveredCopy } = await import('./handler.js');

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test('report validation and header lines', () => {
  assert.equal(parseSpamReport({ status: 'maybe' }), undefined);
  assert.equal(parseSpamReport({ status: 'yes', score: 'x', required: 6 }), undefined);
  assert.deepEqual(parseSpamReport({ status: 'unscanned', score: 3 }), { status: 'unscanned' });
  assert.deepEqual(
    parseSpamReport({ status: 'yes', score: 7.25, required: 6, action: 'add header\r\nBcc: x', symbols: ['BAYES_SPAM', 'X\r\nBcc: y', 3] }),
    { status: 'yes', score: 7.25, required: 6, symbols: ['BAYES_SPAM'] },
  );
  assert.equal(spamHeaderLines({ status: 'unscanned' }), 'X-Spam-Status: Unscanned\r\n');
  assert.equal(
    spamHeaderLines({ status: 'yes', score: 7.25, required: 6, action: 'add header', symbols: ['A', 'B'] }),
    'X-Spam-Status: Yes, score=7.25 required=6.00\r\nX-Spam-Score: 7.25\r\nX-Rspamd-Action: add header\r\nX-Rspamd-Symbols: A,\r\n B\r\n',
  );
  const r = interpretContentFilterResponse(200, { action: 'accept', spamReport: { status: 'no', score: 1, required: 6 }, checks: { spam: { verdict: 'error' } } });
  assert.equal(r.kind, 'ok');
  if (r.kind === 'ok') {
    assert.deepEqual(r.result.spamReport, { status: 'no', score: 1, required: 6 });
    assert.equal(r.result.checks?.spam?.verdict, 'error');
  }
});

test('review: the filter scans the original (a DKIM h= may cover X-Spam-Flag); the delivered copy has only our headers', async () => {
  let scanned = '';
  globalThis.fetch = (async (_url: string, init: { body: Buffer }) => {
    scanned = Buffer.from(init.body).toString();
    return { status: 200, json: async () => ({ action: 'reject', reason: 'stop' }) };
  }) as unknown as typeof fetch;
  const raw = Buffer.from('DKIM-Signature: v=1; h=from:x-spam-flag\r\nX-Spam-Flag: NO\r\nx-rspamd-action: no action\r\n\tfolded\r\nSubject: s\r\n\r\nX-Spam-Status: body stays\r\n');
  await assert.rejects(
    inboundHandlers.onMessage(raw, 'a@ext.test', ['bob@corp.test'], null, '192.0.2.1',
      { helo: 'mx.ext.test', protocol: 'ESMTP', hostname: 'mx.corp.test', sessionId: 'S1' }),
    /550 5\.7\.1 stop/,
  );
  assert.match(scanned, /\r\nX-Spam-Flag: NO\r\nx-rspamd-action: no action\r\n\tfolded\r\n/, 'signed header bytes reach SPF/DKIM/DMARC and rspamd unchanged');

  const delivered = deliveredCopy(Buffer.from(scanned), { action: 'accept', spamReport: { status: 'no', score: 1, required: 6 } }, 'mx.corp.test').toString();
  const head = delivered.split('\r\n\r\n')[0]!;
  assert.deepEqual(head.split('\r\n').filter((l) => /^X-(Spam|Rspamd)-/i.test(l)), ['X-Spam-Status: No, score=1.00 required=6.00', 'X-Spam-Score: 1.00']);
  assert.doesNotMatch(head, /folded|^X-Spam-Flag:/im);
  assert.match(delivered, /X-Spam-Status: body stays/);
});
