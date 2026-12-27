import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupsDe, backupsEn } from '../i18n/ux/backups.ts';
import { barSegments, forecast, limitInput, SEGMENT_KEYS } from './backupStorage.ts';

const GB = 1024 ** 3;
const room = (totalBytes: number | null, freeBytes: number | null, usedBytes: number, expectedBytes: number, next = false) => ({ usedBytes, detection: { totalBytes, freeBytes }, copy: { expectedBytes }, external: next ? { next } : null });
const sum = (s: ReadonlyArray<{ percent: number }>) => s.reduce((n, x) => n + x.percent, 0);

test('bar: the segments add up to 100 % in every state', () => {
  const cases = [room(1000, 400, 300, 200), room(1000, 100, 300, 500), room(null, null, 300, 200), room(1000, 400, 900, 200), room(7, 1, 1, 1), room(1e15, 3, 0, 0), room(1000, 1000, 0, 0), room(1000, 400, 300, 200, true)];
  for (const c of cases) assert.ok(Math.abs(sum(barSegments(c)) - 100) < 1e-9, JSON.stringify(c));
});

test('bar: backups, other data, the next copy and what stays free; nothing invented without a size', () => {
  assert.deepEqual(barSegments(room(1000, 400, 300, 200)).map((s) => [s.id, s.bytes, s.percent]), [['backups', 300, 30], ['other', 300, 30], ['copy', 200, 20], ['free', 200, 20]]);
  // a copy that does not fit takes what is free, never more than the storage has
  assert.deepEqual(barSegments(room(1000, 100, 300, 500)).map((s) => [s.id, s.bytes]), [['backups', 300], ['other', 600], ['copy', 100]]);
  // the count of the backups may be ahead of the storage: never more than what is taken there
  assert.deepEqual(barSegments(room(1000, 400, 900, 0)).map((s) => [s.id, s.bytes]), [['backups', 600], ['free', 400]]);
  // the copy goes to the external storage: it takes nothing here
  assert.deepEqual(barSegments(room(1000, 400, 300, 200, true)).map((s) => s.id), ['backups', 'other', 'free']);
  assert.deepEqual(barSegments(room(null, null, 300, 100)).map((s) => [s.id, s.percent]), [['backups', 75], ['copy', 25]]);
  assert.deepEqual(barSegments(room(null, null, 0, 0)), []);
});

test('forecast: one answer about the next copy', () => {
  const r = (budgetBytes: number | null, fits: boolean, next = false) => ({ budgetBytes, usedBytes: 300, copy: { expectedBytes: 200, fits, missingBytes: 70, storedBytes: 0 }, external: next ? { next } : null });
  assert.deepEqual(forecast(r(1000, true)), { state: 'fits', bytes: 500 });
  assert.deepEqual(forecast(r(520, false)), { state: 'missing', bytes: 70 });
  assert.deepEqual(forecast(r(null, true)), { state: 'unknown', bytes: 0 });
  assert.deepEqual(forecast(r(520, false, true)), { state: 'external', bytes: 0 });
  assert.equal(forecast(r(400, true)).bytes, 0); // never a negative rest
  // the external storage failed its last check: said where the copy is announced, and only when it would go there
  assert.equal(forecast(r(520, false, true), { ok: false }).state, 'external-failed');
  for (const check of [{ ok: true }, null, undefined]) assert.equal(forecast(r(520, false, true), check).state, 'external');
  assert.equal(forecast(r(1000, true), { ok: false }).state, 'fits');
});

test('limit: off = none, on = a number from 1 GB up, warned when below what is stored', () => {
  assert.deepEqual(limitInput(false, '5', 10 * GB), { bytes: null, belowUsed: false });
  assert.deepEqual(limitInput(true, '50', 10 * GB), { bytes: 50 * GB, belowUsed: false });
  assert.deepEqual(limitInput(true, '5,5', 10 * GB), { bytes: 5.5 * GB, belowUsed: true });
  for (const bad of ['', ' ', '0', '0,5', 'abc', '-3', '1e3']) assert.deepEqual(limitInput(true, bad, GB), { bytes: undefined, belowUsed: false }, bad);
});

test('every segment has its own German and English text', () => {
  const keys = Object.values(SEGMENT_KEYS) as Array<keyof typeof backupsDe>;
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
  assert.deepEqual(formOf(null), { kind: 's3', mode: 'overflow', secret: '', fields: { endpoint: '', region: '', bucket: '', accessKey: '', sizeGb: '' } });

  // deleting a run finds its archives on the external storage too
  const { fullRunKeys } = await import('./backupOverview.ts');
  assert.deepEqual(fullRunKeys('r1', ['full-backup/d/r1.ext.0123456789/a.zip.enc', 'full-backup/d/r1/b.zip.enc', 'full-backup/d/r10.ext.0123456789/c.zip.enc', 'full-backup/d/r1.extra/d.zip.enc']), ['full-backup/d/r1.ext.0123456789/a.zip.enc', 'full-backup/d/r1/b.zip.enc']);
  assert.equal(targetPlace(stored, null), 'backup@nas.ex.test:2222/copies');
  assert.equal(targetPlace({ kind: 's3', mode: 'overflow', hostKey: '', hasSecret: true, endpoint: 'https://s3.ex.test', bucket: 'b' }, null), 'https://s3.ex.test/b');
  assert.equal(targetPlace({ kind: 'folder', mode: 'overflow', hostKey: '', hasSecret: false }, '/mnt/copies'), '/mnt/copies');
  for (const k of [...Object.values(KIND_KEYS), ...Object.values(FIELD_KEYS)] as Array<keyof typeof backupsDe>) assert.ok(backupsDe[k] && backupsEn[k], k);
});

test('all backups on the external storage: the choice follows where they lie or go, and every state has its text', async () => {
  const { activeMove, mayClean, mayLeave, moveLive, movePhase, storeChoice, WHY_KEYS } = await import('./backupStorage.ts');
  const target = { kind: 's3', mode: 'always', hostKey: '', hasSecret: true } as const;
  const main = (where: 'default' | 'target', move: object | null = null) => ({ where, fixed: false, can: true, move }) as never;
  const m = { id: 'm', to: 'target', state: 'copying', pass: 1, copied: 0, bytes: 0 };
  assert.equal(storeChoice({ target, folderPath: null }), 'always'); // an older server sends no `main`
  assert.equal(storeChoice({ target, folderPath: null, main: main('default') }), 'always');
  assert.equal(storeChoice({ target, folderPath: null, main: main('default', m) }), 'all'); // on their way there
  assert.equal(storeChoice({ target, folderPath: null, main: main('target', { ...m, state: 'done' }) }), 'all');
  assert.equal(storeChoice({ target, folderPath: null, main: main('target', { ...m, to: 'default' }) }), 'always'); // on their way back
  assert.equal(storeChoice({ target, folderPath: null, main: main('default', { ...m, to: 'default', state: 'done' }) }), 'always');
  assert.equal(activeMove(main('target', { ...m, state: 'done' })), null);
  const phases = [m, { ...m, pass: 3 }, { ...m, pass: 3, waiting: true }, { ...m, state: 'pausing' }, { ...m, state: 'failed', waiting: true }].map((x) => movePhase(x as never));
  assert.deepEqual(phases,
    ['bkmv_ph_first', 'bkmv_ph_rest', 'bkmv_ph_waiting', 'bkmv_ph_switch', 'bkmv_ph_failed']);
  // asks again only while something moves by itself: not after an error, not when all is done
  assert.deepEqual([main('default', m), main('default', { ...m, state: 'failed' }), main('target', { ...m, state: 'done' }), main('target', { ...m, state: 'done', cleanup: { state: 'running' } }), main('default')].map(moveLive),
    [true, false, false, true, false]);
  // clearing the previous storage: offered again while something is left of it
  assert.deepEqual([undefined, { state: 'running', kept: 0 }, { state: 'done', kept: 0 }, { state: 'done', kept: 3 }, { state: 'failed', kept: 0 }].map((cleanup) => mayClean({ ...m, state: 'done', ...(cleanup ? { cleanup } : {}) } as never)),
    [true, false, false, true, true]);
  // giving up the external storage: only while all lie there, its check failed and nothing is under way
  const may = (where: 'default' | 'target', move: object | null, check: object | null = { ok: false }) => mayLeave({ target, folderPath: null, check, main: main(where, move) } as never);
  assert.deepEqual([null, { ...m, state: 'done' }, { ...m, to: 'default', state: 'failed' }].map((x) => may('target', x)), [true, true, true]);
  assert.deepEqual([may('target', null, { ok: true }), may('target', null, null), may('default', null), may('target', m), may('target', { ...m, state: 'pausing' }), may('target', { ...m, state: 'done', cleanup: { state: 'running' } })],
    [false, false, false, false, false, false]);
  for (const k of [...Object.values(WHY_KEYS), ...phases]) assert.ok(backupsDe[k] && backupsEn[k], k);
});

test('Synology C2: a preset of the form, saved as kind s3 and recognised by its exact address', async () => {
  const { C2_REGIONS, c2Code, c2Fields, formOf, targetBody } = await import('./backupStorage.ts');
  const own = { bucket: 'b', accessKey: 'a' };
  const place = { endpoint: 'https://eu-002.s3.synologyc2.net', region: 'eu-002' };
  assert.deepEqual(c2Fields('eu-002'), place);
  assert.deepEqual(targetBody({ kind: 'c2', mode: 'always', secret: 's', fields: { ...own, ...place } }), { kind: 's3', mode: 'always', ...place, ...own, secret: 's' });
  // something that is no code never becomes a host
  for (const bad of ['', 'evil.example/', 'a.b', 'EU-001']) assert.equal(c2Fields(bad).endpoint, '', bad);

  // stored: shown as this option, and sent back unchanged (also a region that is not the code, and a code that is not in the list)
  for (const stored of [place, { ...place, region: 'us-east-1' }, c2Fields('us-004')]) {
    const form = formOf({ kind: 's3', mode: 'overflow', hostKey: '', hasSecret: true, ...own, ...stored });
    assert.equal(form.kind, 'c2');
    assert.deepEqual(targetBody(form), { kind: 's3', mode: 'overflow', ...stored, ...own });
  }
  for (const endpoint of ['https://evil-s3.synologyc2.net.example', 'https://eu-001.s3.synologyc2.net.example', 'https://a.eu-001.s3.synologyc2.net', 'https://s3.synologyc2.net', 'https://x.example/eu-001.s3.synologyc2.net',
    'https://eu-001.s3.synologyc2.net@x.example', 'http://eu-001.s3.synologyc2.net', 'https://eu-001.s3.synologyc2.net:8443', 'https://eu-001xs3.synologyc2.net', undefined]) {
    assert.equal(c2Code(endpoint), null, endpoint);
    assert.equal(formOf({ kind: 's3', mode: 'overflow', hostKey: '', hasSecret: true, ...(endpoint ? { endpoint } : {}) }).kind, 's3', endpoint);
  }
  for (const [label] of C2_REGIONS as ReadonlyArray<readonly [keyof typeof backupsDe, unknown]>) assert.ok(backupsDe[label] && backupsEn[label], label);
});
