import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { confirmDialog, currentConfirm, settleConfirm, cancelAllConfirms, subscribeConfirm } from './confirm.ts';
import { queryView } from './queryView.ts';

test('confirmDialog resolves true on the action and false on cancel', async () => {
  const a = confirmDialog({ title: 'Entwurf verwerfen?', confirmLabel: 'Verwerfen' });
  assert.equal(currentConfirm()?.title, 'Entwurf verwerfen?');
  settleConfirm(true);
  assert.equal(await a, true);
  assert.equal(currentConfirm(), null);
  const b = confirmDialog({ title: 'Regel löschen?', confirmLabel: 'Löschen' });
  settleConfirm(false);
  assert.equal(await b, false);
});

test('a second request waits until the first is answered; listeners hear each change', async () => {
  let calls = 0;
  const off = subscribeConfirm(() => { calls++; });
  const first = confirmDialog({ title: 'A?', confirmLabel: 'OK' });
  const second = confirmDialog({ title: 'B?', confirmLabel: 'OK' });
  assert.equal(currentConfirm()?.title, 'A?');
  settleConfirm(false);
  assert.equal(currentConfirm()?.title, 'B?');
  settleConfirm(true);
  assert.deepEqual([await first, await second], [false, true]);
  assert.ok(calls >= 3);
  off();
  settleConfirm(true); // nothing open: no-op
});

test('the host going away cancels every open request (callers never hang)', async () => {
  const p = [confirmDialog({ title: 'X?', confirmLabel: 'OK' }), confirmDialog({ title: 'Y?', confirmLabel: 'OK' })];
  cancelAllConfirms();
  assert.deepEqual(await Promise.all(p), [false, false]);
  assert.equal(currentConfirm(), null);
});

test('queryView: data wins, then error, then loading, else empty', () => {
  assert.equal(queryView({ isLoading: true }, 0), 'loading');
  assert.equal(queryView({ isError: true }, 0), 'error');
  assert.equal(queryView({ isError: true, isLoading: false }, 3), 'data');
  assert.equal(queryView({ isLoading: false }, 0), 'empty');
  assert.equal(queryView({ isLoading: true }, 2), 'data');
});

test('no native confirm()/alert() is left in the webmail sources', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '..');
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name) && !/\.test\.ts$/.test(name)) {
        readFileSync(p, 'utf8').split(/\r?\n/).forEach((line, i) => {
          if (/(?<![\w.])(?:window\.)?(?:confirm|alert)\(/.test(line) && !line.trim().startsWith('//') && !line.trim().startsWith('*')) {
            hits.push(`${relative(src, p)}:${i + 1}`);
          }
        });
      }
    }
  };
  walk(src);
  assert.deepEqual(hits, []);
});
