import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRINT_CLEANUP_FALLBACK_MS, PRINT_FETCH_WAIT_MS, printWhenReady, type PrintSteps } from './calendarPrint.ts';

function fake(opts: { pendingFrames?: number; throwOnPrint?: boolean; onFonts?: () => void } = {}) {
  const log: string[] = [];
  let clock = 0;
  let pendingLeft = opts.pendingFrames ?? 0;
  let after: (() => void) | null = null;
  let timer: (() => void) | null = null;
  const s: PrintSteps = {
    begin: () => log.push('begin'),
    end: () => log.push('end'),
    nextFrame: async () => { log.push('frame'); clock += 16; if (pendingLeft > 0) pendingLeft--; },
    fontsReady: async () => { log.push('fonts'); opts.onFonts?.(); },
    pending: () => pendingLeft > 0,
    print: () => { log.push('print'); if (opts.throwOnPrint) throw new Error('blocked'); },
    onAfterPrint: (cb) => { after = cb; return () => { after = null; log.push('off'); }; },
    setTimer: (cb, ms) => { assert.equal(ms, PRINT_CLEANUP_FALLBACK_MS); timer = cb; },
    now: () => clock,
  };
  return { s, log, fireAfterPrint: () => after?.(), fireTimer: () => timer?.() };
}

test('prints only after layout, fonts and two painted frames; cleans up on afterprint once', async () => {
  const f = fake();
  await printWhenReady(f.s);
  assert.deepEqual(f.log, ['begin', 'fonts', 'frame', 'frame', 'print']);
  f.fireAfterPrint();
  f.fireTimer(); // the fallback after afterprint does nothing
  assert.deepEqual(f.log.slice(5), ['off', 'end']);
});

test('waits for pending event fetches before printing', async () => {
  const f = fake({ pendingFrames: 3 });
  await printWhenReady(f.s);
  assert.deepEqual(f.log, ['begin', 'fonts', 'frame', 'frame', 'frame', 'frame', 'frame', 'print']);
});

test('a fetch that never ends does not block printing forever', async () => {
  const f = fake({ pendingFrames: Number.POSITIVE_INFINITY });
  await printWhenReady(f.s);
  assert.equal(f.log.at(-1), 'print');
  assert.ok(f.log.filter((l) => l === 'frame').length <= PRINT_FETCH_WAIT_MS / 16 + 3);
});

test('without afterprint the fallback timer restores the screen layout', async () => {
  const f = fake();
  await printWhenReady(f.s);
  f.fireTimer();
  assert.deepEqual(f.log.slice(-2), ['off', 'end']);
});

test('a failing print() restores the layout and reports the error', async () => {
  const f = fake({ throwOnPrint: true });
  await assert.rejects(printWhenReady(f.s), /blocked/);
  assert.deepEqual(f.log.slice(-2), ['off', 'end']);
});

test('the page unmounts while waiting: no print(), the layout is restored', async () => {
  const ac = new AbortController();
  const f = fake({ pendingFrames: Number.POSITIVE_INFINITY, onFonts: () => ac.abort() });
  await printWhenReady(f.s, ac.signal);
  assert.deepEqual(f.log, ['begin', 'fonts', 'frame', 'frame', 'end']);
});
