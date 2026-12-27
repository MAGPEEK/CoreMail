/**
 * Deduplicated backup store, pure parts: object names, object codec, and the
 * rules around the new format (keys, schedules, Object Lock refusal).
 * The run itself is in snapshot.test.ts and restore/restore-roundtrip.test.ts.
 * Run: node --import tsx --test src/store/store.test.ts  (in packages/backup-service)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined };

const { objectNamer, encodeObject, decodeObject, ObjectFormatError, METHOD_DEFLATE, METHOD_STORED, OBJECT_HEADER_LENGTH, pimKeyOf } = await import('./object-codec.js');
const { seal, unseal, objectReader } = await import('./io.js');
const { assertSnapshotAllowed, SnapshotRefusedError, snapshotKeys, uploadConcurrency } = await import('./snapshot.js');
const { checkProblem } = await import('./check.js');
const { loadKeyring } = await import('../crypto/backup-crypto.js');
const { isSafeArchiveKey } = await import('../http-utils.js');
const { archiveKeyInfo } = await import('../restore/source.js');
const { parseScheduleInput } = await import('../scheduler/schedule-input.js');

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const ringA = loadKeyring({ BACKUP_ENCRYPTION_KEY: 'a'.repeat(64) });
const ringB = loadKeyring({ BACKUP_ENCRYPTION_KEY: 'b'.repeat(64) });
const MAX = 10 * 1024 * 1024;

test('object names: fixed vector, keyed, key id in the path', () => {
  const hash = sha(Buffer.from('hello'));
  const a = objectNamer(ringA.current)(hash);
  assert.equal(a, 'objects/6377f3968e61c16d/24/240da582b4639f010ff11c9cbd42cd9321e9054c542ce41381213984de9ca62e');
  assert.equal(objectNamer(ringA.current)(hash), a, 'deterministic');
  const b = objectNamer(ringB.current)(hash);
  assert.notEqual(b.split('/')[3], a.split('/')[3], 'another key gives another name');
  assert.equal(b.split('/')[1], ringB.current.id.toString('hex'), 'key domain in the path');
  assert.ok(!a.includes(hash), 'the content hash is not visible in the name');
  assert.throws(() => objectNamer(ringA.current)('../../etc'), ObjectFormatError);
});

test('object codec: round trip stored and deflated; the method does not change the name', async () => {
  const text = Buffer.from('Subject: hi\r\n\r\n' + 'lorem ipsum '.repeat(500));
  const packed = await encodeObject(text);
  assert.equal(packed[1], METHOD_DEFLATE);
  assert.ok(packed.length < text.length / 2);
  assert.ok((await decodeObject(packed, MAX)).equals(text));

  const noise = randomBytes(4096);
  const stored = await encodeObject(noise);
  assert.equal(stored[1], METHOD_STORED, 'incompressible input is stored');
  assert.equal(stored.length, noise.length + OBJECT_HEADER_LENGTH);
  assert.ok((await decodeObject(stored, MAX)).equals(noise));

  const empty = await encodeObject(Buffer.alloc(0));
  assert.equal((await decodeObject(empty, MAX)).length, 0);
  // the name comes from the content, never from how it was packed
  assert.equal(objectNamer(ringA.current)(sha(text)), objectNamer(ringA.current)(sha(await decodeObject(packed, MAX))));
});

test('object codec: refuses unknown method, wrong length, oversize output, trailing bytes', async () => {
  const text = Buffer.from('abc '.repeat(1000));
  const good = await encodeObject(text);
  const withMethod = (m: number): Buffer => { const b = Buffer.from(good); b[1] = m; return b; };
  const withLength = (n: number, src = good): Buffer => { const b = Buffer.from(src); b.writeBigUInt64BE(BigInt(n), 2); return b; };
  await assert.rejects(decodeObject(withMethod(2), MAX), /unknown object method/);
  await assert.rejects(decodeObject(Buffer.concat([Buffer.from([9]), good.subarray(1)]), MAX), /unknown object format/);
  await assert.rejects(decodeObject(withLength(text.length + 1), MAX), ObjectFormatError, 'declared longer than the content');
  await assert.rejects(decodeObject(withLength(text.length - 1), MAX), ObjectFormatError, 'content longer than declared');
  await assert.rejects(decodeObject(good, text.length - 1), /too large/, 'over the size limit');
  await assert.rejects(decodeObject(Buffer.concat([good, Buffer.from('junk')]), MAX), ObjectFormatError, 'trailing bytes');
  const stored = await encodeObject(randomBytes(64));
  await assert.rejects(decodeObject(Buffer.concat([stored, Buffer.from([0])]), MAX), /length mismatch/);
  // a deflate bomb stops at the declared length
  const bomb = Buffer.concat([withLength(10).subarray(0, OBJECT_HEADER_LENGTH), deflateRawSync(Buffer.alloc(5_000_000))]);
  await assert.rejects(decodeObject(bomb, MAX), ObjectFormatError);
});

test('object reader: wrong content under a name fails the hash check; a foreign key cannot read', async () => {
  const bucket = new Map<string, Buffer>();
  const io = {
    head: async (k: string) => bucket.get(k)?.length ?? null,
    put: async (k: string, d: Buffer) => { bucket.set(k, d); },
    get: async (k: string) => { const d = bucket.get(k); if (!d) throw new Error(`NoSuchKey ${k}`); return d; },
    list: async function* () { /* unused */ },
    indexKeys: async () => [],
  };
  const good = Buffer.from('the real message');
  const nameOf = objectNamer(ringA.current);
  await io.put(nameOf(sha(good)), await seal(await encodeObject(Buffer.from('another message')), ringA.current));
  const read = objectReader(io, ringA, ringA.current.id.toString('hex'), MAX);
  await assert.rejects(read(sha(good)), /does not match its hash/);
  await io.put(nameOf(sha(good)), await seal(await encodeObject(good), ringA.current));
  assert.ok((await read(sha(good))).equals(good));
  assert.throws(() => objectReader(io, ringB, ringA.current.id.toString('hex'), MAX), /Schlüssel/);
  await assert.rejects(unseal(bucket.get(nameOf(sha(good)))!, ringB));
});

test('incremental backup is refused while Object Lock is on', () => {
  assert.doesNotThrow(() => assertSnapshotAllowed(false));
  assert.throws(() => assertSnapshotAllowed(true), SnapshotRefusedError);
});

test('keys: snapshot and pim key of a run; store objects are no archive keys; restore sources', () => {
  const keys = snapshotKeys('full-backup/2026-12-26/run1/bob_at_ex.com.zip');
  assert.deepEqual(keys, { index: 'full-backup/2026-12-26/run1/bob_at_ex.com.snap.enc', pim: 'full-backup/2026-12-26/run1/bob_at_ex.com.pim.zip.enc' });
  assert.equal(pimKeyOf(keys.index), keys.pim);
  assert.equal(isSafeArchiveKey('objects/aa/bb/cc'), false);
  assert.equal(isSafeArchiveKey('store/repair.enc'), false);
  assert.equal(isSafeArchiveKey(keys.index), true);
  assert.equal(isSafeArchiveKey(keys.pim), false, 'only reachable through its snapshot');
  const info = archiveKeyInfo(keys.index);
  assert.equal(info.format, 'snapshot');
  assert.equal(info.ownerEmailGuess, 'bob@ex.com');
  assert.equal(archiveKeyInfo('mailbox/u1/1763251200000.snap.enc').ownerUserId, 'u1');
  assert.equal(archiveKeyInfo(keys.pim).format, null, 'the pim archive is never restored on its own');
  assert.equal(archiveKeyInfo('mailbox/u1/1763251200000.zip.enc').format, 'zip');
});

test('schedules: format snapshot for full and user scope; other rules unchanged', () => {
  const full = parseScheduleInput({ name: 'n', cron: '0 2 * * *', scope: 'full', format: 'snapshot' });
  assert.equal(full.ok && full.data.format, 'snapshot');
  const zip = parseScheduleInput({ name: 'n', cron: '0 2 * * *', scope: 'full', format: 'mbox' });
  assert.equal(zip.ok && zip.data.format, 'zip', 'a full backup is never MBOX');
  const bad = parseScheduleInput({ name: 'n', cron: '0 2 * * *', scope: 'full', format: 'tar' });
  assert.equal(!bad.ok && bad.error, 'format must be zip, mbox or snapshot');
  const user = parseScheduleInput({ name: 'n', cron: '0 2 * * *', scope: 'user', format: 'snapshot', targetUserId: 'u1' });
  assert.equal(user.ok && user.data.format, 'snapshot');
  const current = { name: 'n', cron: '0 2 * * *', scope: 'full' as const, format: 'snapshot' as const, targetUserId: null, retentionDays: 30, enabled: true };
  const renamed = parseScheduleInput({ name: 'other' }, current);
  assert.equal(renamed.ok && renamed.data.format, undefined, 'an edit that does not touch the format keeps it');
  const toZip = parseScheduleInput({ format: 'zip' }, current);
  assert.equal(toZip.ok && toZip.data.format, 'zip');
  const system = parseScheduleInput({ scope: 'system', format: 'snapshot' }, current);
  assert.equal(system.ok && system.data.format, 'pgdump');
});

test('small rules: upload concurrency, check summary', () => {
  assert.equal(uploadConcurrency({}), 8);
  assert.equal(uploadConcurrency({ BACKUP_UPLOAD_CONCURRENCY: '3' }), 3);
  assert.equal(uploadConcurrency({ BACKUP_UPLOAD_CONCURRENCY: '0' }), 8);
  const ok = { objectsTotal: 5, bytesTotal: 1, objectsReferenced: 4, objectsMissing: 0, objectsDamaged: 0, snapshots: 1, snapshotsUnreadable: 0 };
  assert.equal(checkProblem(ok), null);
  assert.match(checkProblem({ ...ok, objectsMissing: 2, snapshotsUnreadable: 1 })!, /2 Objekt\(e\) fehlen, 1 Sicherung\(en\) nicht lesbar/);
});
