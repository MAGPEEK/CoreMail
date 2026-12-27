import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupsDe, backupsEn } from '../i18n/ux/backups.ts';
import { barSegments, limitInput, SEGMENT_KEYS, SOURCE_KEYS } from './backupStorage.ts';

const GB = 1024 ** 3;
const room = (budgetBytes: number | null, usedBytes: number, expectedBytes: number, reserveBytes: number) => ({ budgetBytes, usedBytes, reserveBytes, copy: { expectedBytes } });
const sum = (s: ReadonlyArray<{ percent: number }>) => s.reduce((n, x) => n + x.percent, 0);

test('bar: the segments add up to 100 % in every state', () => {
  const cases = [room(1000, 300, 200, 100), room(1000, 900, 300, 100), room(null, 300, 200, 100), room(600, 300, 200, 100), room(7, 1, 1, 1), room(1e15, 3, 0, 0), room(1000, 0, 0, 100)];
  for (const c of cases) assert.ok(Math.abs(sum(barSegments(c).segments) - 100) < 1e-9, JSON.stringify(c));
});

test('bar: free is what the budget leaves; nothing invented without a budget', () => {
  const fits = barSegments(room(1000, 300, 200, 100));
  assert.deepEqual(fits.segments.map((s) => [s.id, s.bytes, s.percent]), [['used', 300, 30], ['copy', 200, 20], ['reserve', 100, 10], ['free', 400, 40]]);
  assert.equal(fits.overBytes, 0);

  const over = barSegments(room(500, 300, 200, 100));
  assert.deepEqual(over.segments.map((s) => s.id), ['used', 'copy', 'reserve'], 'no free part');
  assert.equal(over.overBytes, 100);

  const unknown = barSegments(room(null, 300, 100, 999));
  assert.deepEqual(unknown.segments.map((s) => [s.id, s.percent]), [['used', 75], ['copy', 25]], 'no reserve and no free part without a budget');
  assert.equal(unknown.overBytes, 0);
  assert.deepEqual(barSegments(room(null, 0, 0, 0)), { segments: [], overBytes: 0 });
  assert.deepEqual(barSegments(room(1000, 300, 200, 500)).segments.map((s) => s.id), ['used', 'copy', 'reserve'], 'exactly full');
});

test('limit: off = none, on = a number from 1 GB up, warned when below what is stored', () => {
  assert.deepEqual(limitInput(false, '5', 10 * GB), { bytes: null, belowUsed: false });
  assert.deepEqual(limitInput(true, '50', 10 * GB), { bytes: 50 * GB, belowUsed: false });
  assert.deepEqual(limitInput(true, '5,5', 10 * GB), { bytes: 5.5 * GB, belowUsed: true });
  for (const bad of ['', ' ', '0', '0,5', 'abc', '-3', '1e3']) assert.deepEqual(limitInput(true, bad, GB), { bytes: undefined, belowUsed: false }, bad);
});

test('every segment and source has its own German and English text', () => {
  const keys = [...Object.values(SEGMENT_KEYS), ...Object.values(SOURCE_KEYS)] as Array<keyof typeof backupsDe>;
  for (const k of keys) assert.ok(backupsDe[k] && backupsEn[k], k);
  assert.equal(new Set(keys.map((k) => backupsDe[k])).size, keys.length);
});

test('external storage: only the fields of the chosen kind are sent, a secret only when one was typed', async () => {
  const { FIELD_KEYS, formOf, KIND_KEYS, targetBody, targetPlace } = await import('./backupStorage.ts');
  const stored = { kind: 'sftp', mode: 'always', hostKey: 'SHA256:x', hasSecret: true, host: 'nas.ex.test', port: '2222', user: 'backup', directory: '/copies' } as const;
  const form = formOf(stored);
  assert.deepEqual(form, { kind: 'sftp', mode: 'always', secret: '', fields: { host: 'nas.ex.test', port: '2222', user: 'backup', directory: '/copies' } });
  // unchanged: no secret goes out, the server keeps its own
  assert.deepEqual(targetBody(form), { kind: 'sftp', mode: 'always', host: 'nas.ex.test', port: '2222', user: 'backup', directory: '/copies' });
  assert.deepEqual(targetBody({ ...form, secret: ' pw ' }, 'SHA256:y'), { kind: 'sftp', mode: 'always', host: 'nas.ex.test', port: '2222', user: 'backup', directory: '/copies', secret: 'pw', hostKey: 'SHA256:y' });
  // fields left over from another kind and a host key never go with a bucket; a folder has neither fields nor a secret
  assert.deepEqual(targetBody({ kind: 's3', mode: 'overflow', secret: 's', fields: { endpoint: 'https://s3.ex.test', bucket: 'b', accessKey: 'a', host: 'old' } }, 'SHA256:y'),
    { kind: 's3', mode: 'overflow', endpoint: 'https://s3.ex.test', bucket: 'b', accessKey: 'a', secret: 's' });
  assert.deepEqual(targetBody({ kind: 'folder', mode: 'overflow', secret: 's', fields: { directory: '/etc' } }), { kind: 'folder', mode: 'overflow' });
  assert.deepEqual(formOf(null), { kind: 's3', mode: 'overflow', secret: '', fields: { endpoint: '', region: '', bucket: '', accessKey: '' } });

  // deleting a run finds its archives on the external storage too
  const { fullRunKeys } = await import('./backupOverview.ts');
  assert.deepEqual(fullRunKeys('r1', ['full-backup/d/r1.ext.0123456789/a.zip.enc', 'full-backup/d/r1/b.zip.enc', 'full-backup/d/r10.ext.0123456789/c.zip.enc', 'full-backup/d/r1.extra/d.zip.enc']), ['full-backup/d/r1.ext.0123456789/a.zip.enc', 'full-backup/d/r1/b.zip.enc']);
  assert.equal(targetPlace(stored, null), 'backup@nas.ex.test:2222/copies');
  assert.equal(targetPlace({ kind: 's3', mode: 'overflow', hostKey: '', hasSecret: true, endpoint: 'https://s3.ex.test', bucket: 'b' }, null), 'https://s3.ex.test/b');
  assert.equal(targetPlace({ kind: 'folder', mode: 'overflow', hostKey: '', hasSecret: false }, '/mnt/copies'), '/mnt/copies');
  for (const k of [...Object.values(KIND_KEYS), ...Object.values(FIELD_KEYS)] as Array<keyof typeof backupsDe>) assert.ok(backupsDe[k] && backupsEn[k], k);
});
