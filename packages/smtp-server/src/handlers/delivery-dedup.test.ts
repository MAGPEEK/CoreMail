/**
 * 10.9.4 audit fix: the transaction key (sender + octets as received) is the
 * same for repetitive automated messages (NAS/UPS alerts without Date or
 * Message-ID). Dedup must only apply to the retry of a failed transaction —
 * identical new messages are delivered and forwarded every time.
 * Run: node --import tsx --test src/handlers/delivery-dedup.test.ts  (in packages/smtp-server)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';
(globalThis as unknown as { __prisma: unknown }).__prisma = { $on: () => undefined };

const { deliverOnce, deliveryKey } = await import('./delivery.js');
const { enqueueRuleForward } = await import('./rule-forward.js');

/** Redis-like ledger: SADD semantics, DEL on forget. */
function memoryLedger() {
  const sets = new Map<string, Set<string>>();
  return {
    sets,
    async delivered(key: string) { return new Set(sets.get(key) ?? []); },
    async remember(key: string, entries: string[]) {
      const s = sets.get(key) ?? new Set<string>();
      for (const e of entries) s.add(e);
      sets.set(key, s);
    },
    async forget(key: string) { sets.delete(key); },
  };
}

/** Claims with SET NX semantics (rule-forward default deps). */
function forwardDeps() {
  const claims = new Set<string>();
  const queued: string[][] = [];
  return {
    queued,
    deps: {
      claim: async (k: string) => { if (claims.has(k)) return false; claims.add(k); return true; },
      release: async (k: string) => { claims.delete(k); },
      enqueue: async (j: { to: string[] }) => { queued.push(j.to); },
    },
  };
}

const ALERT = Buffer.from('From: nas@corp.test\r\nSubject: UPS on battery\r\n\r\nPower failure.\r\n');
const KEY = deliveryKey('nas@corp.test', ALERT);

/**
 * Mimics storeInboundMessage for a mailbox with "forward without a local
 * copy": the forward is claimed under the attempt key, then the store ends.
 */
function forwardingMailbox(fwd: ReturnType<typeof forwardDeps>, opts: { failAfterForward?: () => boolean } = {}) {
  const stored: string[] = [];
  const statuses: string[] = [];
  const storeLocal = async (rcpt: string, attemptKey: string) => {
    statuses.push(await enqueueRuleForward({
      rawBuffer: ALERT, toAddress: 'admin@ext.test', forwardingUser: { id: 'u1', email: rcpt },
      mode: 'forward', originalFrom: 'nas@corp.test', dedupKey: attemptKey, recipient: rcpt,
    }, fwd.deps as never));
    if (opts.failAfterForward?.()) throw new Error('db down');
    stored.push(rcpt);
    return 'delivered' as const;
  };
  return { stored, statuses, storeLocal };
}

test('two identical messages from the same sender are both delivered', async () => {
  const ledger = memoryLedger();
  const stored: string[] = [];
  const deps = { ledger, storeLocal: async (r: string) => { stored.push(r); return 'delivered' as const; }, enqueueExternal: async () => undefined };
  await deliverOnce(KEY, ['ops@corp.test'], [], deps);
  await deliverOnce(KEY, ['ops@corp.test'], [], deps);
  assert.deepEqual(stored, ['ops@corp.test', 'ops@corp.test']);
  assert.equal(ledger.sets.size, 0, 'a successful first attempt writes no ledger');
});

test('two identical alerts with forward-without-local-copy are both forwarded', async () => {
  const ledger = memoryLedger();
  const fwd = forwardDeps();
  const box = forwardingMailbox(fwd);
  const deps = { ledger, storeLocal: box.storeLocal, enqueueExternal: async () => undefined };
  await deliverOnce(KEY, ['ops@corp.test'], [], deps);
  await deliverOnce(KEY, ['ops@corp.test'], [], deps);
  assert.deepEqual(box.statuses, ['queued', 'queued']);
  assert.equal(fwd.queued.length, 2);
});

test('the retry of a failed transaction does not queue the forward again', async () => {
  const ledger = memoryLedger();
  const fwd = forwardDeps();
  let fail = true;
  const box = forwardingMailbox(fwd, { failAfterForward: () => { const f = fail; fail = false; return f; } });
  const deps = { ledger, storeLocal: box.storeLocal, enqueueExternal: async () => undefined };
  // attempt 1: forward queued, then the store fails before anything is recorded → 451
  await assert.rejects(deliverOnce(KEY, ['ops@corp.test'], [], deps), /db down/);
  assert.ok(ledger.sets.has(KEY), 'the failed attempt is recorded even with nothing stored');
  // the client's retry: same transaction → the forward is recognised
  await deliverOnce(KEY, ['ops@corp.test'], [], deps);
  assert.deepEqual(box.statuses, ['queued', 'duplicate']);
  assert.equal(fwd.queued.length, 1, 'forwarded exactly once');
  assert.deepEqual(box.stored, ['ops@corp.test']);
  assert.equal(ledger.sets.has(KEY), false, 'the completing retry drops the ledger');
  // a later identical alert is a new message: forwarded again
  await deliverOnce(KEY, ['ops@corp.test'], [], deps);
  assert.equal(fwd.queued.length, 2);
});

test('partial failure + retry: the retry skips stored recipients, a later identical message is not skipped', async () => {
  const ledger = memoryLedger();
  const stored: string[] = [];
  let failB = true;
  const deps = {
    ledger,
    storeLocal: async (r: string) => {
      if (r === 'b@corp.test' && failB) { failB = false; throw new Error('db down'); }
      stored.push(r);
      return 'delivered' as const;
    },
    enqueueExternal: async () => undefined,
  };
  await assert.rejects(deliverOnce(KEY, ['a@corp.test', 'b@corp.test'], [], deps));
  const retry = await deliverOnce(KEY, ['a@corp.test', 'b@corp.test'], [], deps);
  assert.deepEqual(retry.skipped, ['a@corp.test'], 'the retry is deduplicated');
  assert.deepEqual(stored, ['a@corp.test', 'b@corp.test']);
  const later = await deliverOnce(KEY, ['a@corp.test', 'b@corp.test'], [], deps);
  assert.deepEqual(later.stored, ['a@corp.test', 'b@corp.test'], 'no recipient skipped for the next identical alert');
});

test('the attempt key is reused by the retry and new for every other transaction', async () => {
  const ledger = memoryLedger();
  const keys: string[] = [];
  let fail = true;
  const deps = {
    ledger,
    storeLocal: async (_r: string, attemptKey: string) => {
      keys.push(attemptKey);
      if (fail) { fail = false; throw new Error('db down'); }
      return 'delivered' as const;
    },
    enqueueExternal: async () => undefined,
  };
  await assert.rejects(deliverOnce(KEY, ['a@corp.test'], [], deps));
  await deliverOnce(KEY, ['a@corp.test'], [], deps);
  await deliverOnce(KEY, ['a@corp.test'], [], deps);
  assert.equal(keys[0], keys[1], 'retry: same attempt key');
  assert.notEqual(keys[2], keys[1], 'new transaction: new attempt key');
  assert.ok(keys.every((k) => k.startsWith(`${KEY}:`)));
});
