/**
 * 10.15.1: transport-rule extra deliveries.
 *  - Junk (e.g. a forged local sender) never leaves for an external target: it
 *    would leave signed with our DKIM key. Local extra copies stay; when an
 *    external target is skipped the original is kept (in Junk), never lost.
 *  - The once-claims are keyed on the SMTP transaction (deliveryKey), not on the
 *    stored bytes: a 451 retry (new Received header) makes no second copy.
 * Run: node --import tsx --import ../storage/src/test-support/realtime-off.ts --test src/handlers/transport-actions.test.ts  (in packages/smtp-server)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined };

const { handleTransportOutcome } = await import('./transport-actions.js');
type Deps = import('./transport-actions.js').TransportActionDeps;
type Outcome = import('@coremail/storage').TransportOutcome;

function outcome(patch: Partial<Outcome>): Outcome {
  return {
    rejected: false, quarantined: false, redirectedTo: [], additionalRcpts: [], removedRcpts: [],
    headerAdds: [], headerRemoves: [], subjectPrefix: '', subjectSuffix: '', disclaimerHtml: '', appliedRuleIds: ['r1'],
    ...patch,
  } as Outcome;
}

function fakeDeps() {
  const claims = new Set<string>();
  const stored: string[] = [];
  const external: string[][] = [];
  const deps: Deps = {
    sendDsn: async () => undefined,
    quarantine: async () => 'q1',
    storeLocal: async (_raw, _from, rcpt, opts) => { stored.push(opts.toJunk ? `${rcpt} (junk)` : rcpt); return 'stored'; },
    enqueueExternal: async (_raw, _from, to) => { external.push(to); },
    isLocalAddress: async (addr) => addr.endsWith('@corp.test'),
    expand: async (addrs) => addrs,
    claimOnce: async (key) => { if (claims.has(key)) return false; claims.add(key); return true; },
    releaseOnce: async (key) => { claims.delete(key); },
    serverHostname: async () => 'mail.corp.test',
  };
  return { deps, stored, external };
}

const ctx = (raw: string, extra: Record<string, unknown> = {}) => ({
  raw: Buffer.from(raw), fromAddr: 'ceo@corp.test', rcptTo: 'alice@corp.test', subject: 's', messageId: null, ...extra,
});

test('junk: an external redirect target gets nothing, the original stays (Junk)', async () => {
  const f = fakeDeps();
  const decision = await handleTransportOutcome(outcome({ redirectedTo: ['x@external.test'] }), ctx('m', { forceJunk: true }), f.deps);
  assert.deepEqual(f.external, []);
  assert.equal(decision, 'continue');
});

test('junk: local extra copies stay, external ones are skipped', async () => {
  const f = fakeDeps();
  const decision = await handleTransportOutcome(
    outcome({ additionalRcpts: ['audit@corp.test', 'x@external.test'] }), ctx('m', { forceJunk: true }), f.deps);
  assert.deepEqual(f.stored, ['audit@corp.test (junk)'], 'a local copy of junk is junk too (its inbox forwards must not fire)');
  assert.deepEqual(f.external, []);
  assert.equal(decision, 'continue');
});

test('not junk: an external redirect still leaves and replaces the original', async () => {
  const f = fakeDeps();
  const decision = await handleTransportOutcome(outcome({ redirectedTo: ['x@external.test'] }), ctx('m'), f.deps);
  assert.deepEqual(f.external, [['x@external.test']]);
  assert.equal(decision, 'stop');
});

test('retry of the same transaction (new Received header) makes no second compliance copy', async () => {
  const f = fakeDeps();
  const o = outcome({ additionalRcpts: ['audit@corp.test'] });
  await handleTransportOutcome(o, ctx('Received: attempt 1\r\n\r\nbody', { deliveryKey: 'tx1:a1' }), f.deps);
  await handleTransportOutcome(o, ctx('Received: attempt 2\r\n\r\nbody', { deliveryKey: 'tx1:a1' }), f.deps);
  assert.deepEqual(f.stored, ['audit@corp.test']);
});

test('without a deliveryKey identical bytes are still de-duplicated (recipients of one message)', async () => {
  const f = fakeDeps();
  const o = outcome({ additionalRcpts: ['audit@corp.test'] });
  await handleTransportOutcome(o, ctx('same'), f.deps);
  await handleTransportOutcome(o, { ...ctx('same'), rcptTo: 'bob@corp.test' }, f.deps);
  assert.deepEqual(f.stored, ['audit@corp.test']);
});

test('10.24.6: a transport-rule quarantine keeps the sender authentication for a later release (iTIP REPLY)', async () => {
  const f = fakeDeps();
  let details: Record<string, unknown> = {};
  f.deps.quarantine = async (input) => { details = input.details; return 'q1'; };
  const auth = { verifiedDomains: ['ext.test'] };
  assert.equal(await handleTransportOutcome(outcome({ quarantined: true }), ctx('m', { senderAuth: auth }), f.deps), 'stop');
  assert.deepEqual(details['senderAuth'], auth);
  await handleTransportOutcome(outcome({ quarantined: true }), ctx('m'), f.deps);
  assert.equal('senderAuth' in details, false, 'nothing recorded without authentication');
});
