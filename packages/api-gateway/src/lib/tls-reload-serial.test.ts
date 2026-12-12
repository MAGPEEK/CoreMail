/**
 * 10.9: reloads of the integrated HTTPS server run strictly one after another
 * (tls-proxy.ts createSerialRunner): no overlap, a burst during a run is
 * coalesced into exactly one follow-up run, a failing run is logged and does
 * not break the queue.
 * Run: node --import tsx --test --test-force-exit src/lib/tls-reload-serial.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv, installFakePrisma } from '../test-support/fake-prisma.js';

setTestEnv();
installFakePrisma();
const { createSerialRunner } = await import('../tls-proxy.js');

const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A fake reload that records how many runs overlap. */
function fakeReload(ms = 10) {
  const state = { runs: 0, active: 0, maxActive: 0 };
  const fn = async (): Promise<void> => {
    state.runs++;
    state.active++;
    state.maxActive = Math.max(state.maxActive, state.active);
    await tick(ms);
    state.active--;
  };
  return { state, fn };
}

test('concurrent requests never overlap', async () => {
  const { state, fn } = fakeReload();
  const errors: unknown[] = [];
  const runner = createSerialRunner(fn, (e) => errors.push(e));
  const all: Promise<void>[] = [];
  for (let i = 0; i < 5; i++) {
    all.push(runner.request());
    await tick(3);
    all.push(runner.request(), runner.request());
  }
  await Promise.all(all);
  assert.equal(state.maxActive, 1);
  assert.equal(state.active, 0);
  assert.ok(state.runs >= 2);
  assert.deepEqual(errors, []);
});

test('a burst during a run results in exactly one follow-up run', async () => {
  const { state, fn } = fakeReload(20);
  const runner = createSerialRunner(fn, () => undefined);
  const first = runner.request();
  await tick(2);
  assert.equal(state.runs, 1);
  const burst = Array.from({ length: 10 }, () => runner.request());
  await Promise.all([first, ...burst]);
  assert.equal(state.runs, 2);
  assert.equal(state.maxActive, 1);
});

test('a request while idle starts a run immediately; sequential requests each run', async () => {
  const { state, fn } = fakeReload(2);
  const runner = createSerialRunner(fn, () => undefined);
  await runner.request();
  assert.equal(state.runs, 1);
  await runner.request();
  assert.equal(state.runs, 2);
});

test('the promise of a request made during a run resolves only after the follow-up run', async () => {
  const order: string[] = [];
  let n = 0;
  const runner = createSerialRunner(async () => {
    const id = ++n;
    order.push(`start${id}`);
    await tick(10);
    order.push(`end${id}`);
  }, () => undefined);
  void runner.request();
  await tick(2);
  await runner.request();
  order.push('resolved');
  assert.deepEqual(order, ['start1', 'end1', 'start2', 'end2', 'resolved']);
});

test('a rejecting run is passed to onError and the next request still runs', async () => {
  let calls = 0;
  const errors: unknown[] = [];
  const runner = createSerialRunner(async () => {
    calls++;
    await tick(5);
    if (calls === 1) throw new Error('EADDRINUSE');
  }, (e) => errors.push(e));

  // The failing run's follow-up (requested during it) still runs.
  const a = runner.request();
  await tick(1);
  const b = runner.request();
  await assert.doesNotReject(Promise.all([a, b]));
  assert.equal(calls, 2);
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as Error).message, 'EADDRINUSE');

  // And a later request runs as well.
  await runner.request();
  assert.equal(calls, 3);
});

test('a synchronous throw and a throwing onError do not break the queue', async () => {
  let calls = 0;
  const runner = createSerialRunner(() => {
    calls++;
    if (calls === 1) throw new Error('sync');
    return Promise.resolve();
  }, () => { throw new Error('logger broken'); });
  await assert.doesNotReject(runner.request());
  await assert.doesNotReject(runner.request());
  assert.equal(calls, 2);
});
