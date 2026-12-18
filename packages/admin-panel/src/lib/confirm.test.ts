import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { cancelAllConfirms, confirmDialog, currentConfirm, settleConfirm, subscribeConfirm } from './confirm.ts';

test('confirmDialog resolves with the answer; requests wait in a queue', async () => {
  let notified = 0;
  const off = subscribeConfirm(() => { notified++; });
  const first = confirmDialog({ title: 'Domain löschen?', confirmLabel: 'Löschen' });
  const second = confirmDialog({ title: 'Postfach löschen?', confirmLabel: 'Löschen' });
  assert.equal(currentConfirm()?.title, 'Domain löschen?');
  settleConfirm(true);
  assert.equal(await first, true);
  assert.equal(currentConfirm()?.title, 'Postfach löschen?');
  settleConfirm(false);
  assert.equal(await second, false);
  assert.equal(currentConfirm(), null);
  assert.ok(notified >= 3);
  off();
});

test('cancelAllConfirms answers every open request with false', async () => {
  const a = confirmDialog({ title: 'A?', confirmLabel: 'OK' });
  const b = confirmDialog({ title: 'B?', confirmLabel: 'OK' });
  cancelAllConfirms();
  assert.deepEqual(await Promise.all([a, b]), [false, false]);
  settleConfirm(true); // nothing open: no-op
});

test('no native confirm() left in the BCP (one ConfirmDialog via useConfirm)', () => {
  const dirs = ['../pages', '../components'];
  const offenders: string[] = [];
  for (const d of dirs) {
    for (const f of readdirSync(new URL(d, import.meta.url))) {
      if (!f.endsWith('.tsx')) continue;
      const src = readFileSync(new URL(`${d}/${f}`, import.meta.url), 'utf8');
      // window.confirm / bare confirm(…) — `await confirm({` (the hook) is allowed
      const lines = src.split('\n').filter((l) => /(^|[^.\w])confirm\((?!\{)/.test(l) || /window\.confirm\(/.test(l));
      if (lines.length) offenders.push(`${f}: ${lines.length}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('ConfirmDialog: question as title, consequence, Abbrechen first (focused), danger action', () => {
  const src = readFileSync(new URL('../components/ConfirmDialog.tsx', import.meta.url), 'utf8');
  assert.match(src, /<Modal/);
  assert.match(src, /autoFocus className="btn-secondary"/);
  assert.match(src, /btn-danger/);
});
