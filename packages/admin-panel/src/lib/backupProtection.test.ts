import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupsDe, backupsEn } from '../i18n/ux/backups.ts';
import { encryptedPercent, encryptionView } from './backupProtection.ts';

test('encryption: "Aktiviert" only with a key of its own; the derived key and a missing key say so', () => {
  const own = encryptionView({ encrypted: true, keySource: 'env', keyId: 'ab' });
  assert.deepEqual([own.state, own.tone, own.pill, own.advice], ['own', 'ok', 'bpr_enc_pill_own', 'bpr_enc_advice_own']);
  const fallback = encryptionView({ encrypted: true, keySource: 'derived', keyId: 'ab' });
  assert.deepEqual([fallback.state, fallback.tone, fallback.pill, fallback.advice], ['fallback', 'warn', 'bpr_enc_pill_fallback', 'bpr_enc_advice_fallback']);
  assert.notEqual(fallback.pill, own.pill);
  const off = encryptionView({ encrypted: false, keySource: null, error: 'x' });
  assert.deepEqual([off.state, off.tone, off.source, off.advice], ['off', 'error', null, null]);
});

test('encrypted share: real figure, rounded down, left out when nothing is counted', () => {
  assert.equal(encryptedPercent(undefined), null);
  assert.equal(encryptedPercent({ total: 0, unencrypted: 0, newestUnencryptedAt: null }), null);
  assert.equal(encryptedPercent({ total: 12, unencrypted: 0, newestUnencryptedAt: null }), 100);
  assert.equal(encryptedPercent({ total: 1000, unencrypted: 1, newestUnencryptedAt: '2026-01-01T00:00:00Z' }), 99, 'never 100 % while one is unencrypted');
  assert.equal(encryptedPercent({ total: 4, unencrypted: 4, newestUnencryptedAt: '2026-01-01T00:00:00Z' }), 0);
});

test('every text key the views name exists in German and English', () => {
  const keys = (['env', 'derived', null] as const)
    .flatMap((keySource) => { const v = encryptionView({ encrypted: keySource !== null, keySource }); return [v.pill, v.text, v.source, v.advice]; })
    .filter((k): k is NonNullable<typeof k> => !!k);
  for (const k of keys) assert.ok(backupsDe[k as keyof typeof backupsDe] && backupsEn[k as keyof typeof backupsDe], k);
});
