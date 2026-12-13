/**
 * Transport-rule disclaimer (10.9.6): inserted as ASCII HTML character
 * references, the body bytes around it stay unchanged.
 * Run: node --import tsx --test src/transport-rules-disclaimer.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
(globalThis as unknown as { __prisma: unknown }).__prisma = { $on: () => undefined };

const { applyOutcomeToBuffer } = await import('./transport-rules.js');

test('the disclaimer is ASCII (character references) and a Latin-1 body keeps its bytes', () => {
  const head = 'Subject: x\r\nContent-Type: text/html; charset=iso-8859-1\r\n\r\n';
  const raw = Buffer.concat([Buffer.from(head), Buffer.from('<html><body>Gr\xfc\xdfe</body></html>', 'latin1')]);
  const out = applyOutcomeToBuffer(raw, {
    rejected: false, quarantined: false, redirectedTo: [], additionalRcpts: [], removedRcpts: [],
    headerAdds: [], headerRemoves: [], subjectPrefix: '', subjectSuffix: '', appliedRuleIds: ['r1'],
    disclaimerHtml: '<p>Diese E-Mail enthält 🔒</p>',
  } as Parameters<typeof applyOutcomeToBuffer>[1]);
  const body = out.subarray(head.length);
  assert.equal(body.toString('latin1'), '<html><body>Gr\xfc\xdfe<p>Diese E-Mail enth&#228;lt &#128274;</p>\n</body></html>');
});
