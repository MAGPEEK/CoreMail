/**
 * Import of old ZIP backups into the deduplicated store. A ZIP can be the only copy of a mailbox: most tests
 * break something and then ask that either the ZIP and its job are as before, or the new backup reads back completely.
 * Run: node --import tsx --test src/store/import.test.ts  (in packages/backup-service)
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createWriteStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import type { CatalogueRow } from '../catalogue/index-file.js';
import archiver from 'archiver';
import { audits, day, fakeRedis, jobs, mailboxes, resetDb, schedules, storeRuns, users } from '../test-support/fake-db.js';
import { s3Delete, s3Modified, s3Objects, s3Put } from '../test-support/fake-s3.js';

type Row = Record<string, unknown>;
const redis = fakeRedis();
(globalThis as Row)['__backupRedis'] = redis;

const { startImport, stopImport, resumeImport, importState, leftoverZip } = await import('./import.js');
const { openSnapshot, fetchPim, sendSnapshotZip } = await import('./snapshot-read.js');
const { objectNamer } = await import('./object-codec.js');
const { claimStore } = await import('./lease.js');
const { STOP_REQUESTED } = await import('./runs.js');
const { registerStoreRoutes } = await import('./routes.js');
const { backupStore, collectorAccess } = await import('../upload/s3.js');
const { startGc } = await import('./gc.js');
const { encryptFile, loadKeyring } = await import('../crypto/backup-crypto.js');
const { ManifestBuilder, MANIFEST_NAME, MANIFEST_HASH_NAME, manifestHashLine } = await import('../export/manifest.js');
const { readIndexRows, writeSnapshotIndex } = await import('../catalogue/index-file.js');
const { seal } = await import('./io.js');
const { openZip } = await import('../restore/zip-reader.js');
const express = (await import('express')).default;

const dir = mkdtempSync(join(tmpdir(), 'cm-import-'));
const who = { userId: 'admin', role: 'ORGANIZATION_MANAGEMENT' };
const app = express();
registerStoreRoutes(app, ((req, _res, next) => { Object.assign(req, who); next(); }) as RequestHandler, () => undefined, () => undefined);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/backup/admin/store/import`;
after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

const realJobApi = { ...jobs.api };
beforeEach(async () => {
  resetDb();
  Object.assign(jobs.api, realJobApi);
  s3Objects.clear(); s3Modified.clear();
  s3Put.hook = null; s3Delete.hook = null;
  redis.keys.clear(); redis.users.clear();
  Object.assign(who, { userId: 'admin', role: 'ORGANIZATION_MANAGEMENT' });
  schedules.add({ id: 's', name: 'Nacht', format: 'snapshot', secondCopy: false });
  users.add({ id: 'admin', email: 'admin@x.test' });
  mailboxes.add({ id: 'mb-alice', userId: 'alice', user: { email: 'alice@x.test' } });
});

const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
const eml = (subject: string): Buffer => Buffer.from(`From: Carol <carol@x.test>\r\nTo: alice@x.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@x.test>\r\nDate: Mon, 05 Jan 2026 10:00:00 +0000\r\n\r\nText ${subject}\r\n${Array.from({ length: 200 }, (_, i) => sha(subject + i)).join('\r\n')}\r\n`);
const ATTACHMENT = Buffer.from('attachment of a task');
const PIM: Record<string, Buffer> = {
  'contacts/c1.vcf': Buffer.from('BEGIN:VCARD\r\nFN:Dora\r\nEND:VCARD\r\n'),
  'contacts/g1.vcf': Buffer.from('BEGIN:VCARD\r\nKIND:group\r\nFN:Team\r\nEND:VCARD\r\n'),
  'calendars/k.ics': Buffer.from('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'),
};

interface Mail { path: string; folder: string; flags: string[]; raw: Buffer }
const mail = (uid: number, subject: string, folder = 'INBOX', flags: string[] = ['\\Seen']): Mail => ({ path: `mail/${folder.replace('/', '_')}/${uid}.eml`, folder, flags, raw: eml(subject) });

interface ZipOptions { manifest?: 'full' | 'no-hashes' | 'none'; caseReference?: string; change?: (entries: Map<string, Buffer>) => void; key?: string; derivedKey?: boolean; job?: Row; pim?: Record<string, Buffer> }
let seq = 0;
/** Stores a ZIP as an older version wrote it, with its job. `change` = damage done to the entries after the manifest was built. */
async function addZip(id: string, at: Date, mails: Mail[], o: ZipOptions = {}): Promise<{ key: string; entries: Map<string, Buffer> }> {
  const entries = new Map<string, Buffer>(mails.map((m) => [m.path, m.raw]));
  const manifest = new ManifestBuilder('alice', at, o.caseReference ?? null);
  for (const m of mails) manifest.add(m.path, m.folder, m.flags, day(4, 10), m.raw.length, day(5, 11), o.manifest === 'no-hashes' ? undefined : sha(m.raw));
  for (const [name, data] of Object.entries(o.pim ?? { ...PIM, [`tasks/files/${sha(ATTACHMENT)}`]: ATTACHMENT })) { entries.set(name, data); manifest.addFile(name, data); }
  manifest.addContactGroup('contacts/g1.vcf', [{ kind: 'address', address: 'dora@x.test', name: 'Dora' }]);
  if (o.manifest !== 'none') {
    const json = JSON.stringify(manifest.build());
    entries.set(MANIFEST_NAME, Buffer.from(json));
    entries.set(MANIFEST_HASH_NAME, Buffer.from(manifestHashLine(json)));
  }
  o.change?.(entries);
  const plain = join(dir, `z${++seq}.zip`);
  const archive = archiver('zip', { zlib: { level: 6 } });
  const sent = pipeline(archive, createWriteStream(plain));
  for (const [name, data] of entries) archive.append(data, { name });
  await archive.finalize();
  await sent;
  const ring = loadKeyring();
  await encryptFile(plain, `${plain}.enc`, o.derivedKey ? ring.keys.find((k) => k.source === 'derived')! : ring.current);
  const key = o.key ?? `full-backup/${at.toISOString().slice(0, 10)}/run-${id}/alice_at_x.test.zip.enc`;
  s3Objects.set(key, readFileSync(`${plain}.enc`));
  s3Objects.set(`${key.replace(/\.enc$/, '')}.index.enc`, Buffer.alloc(300, 1));
  jobs.add({
    id, userId: 'alice', scheduleId: 's', createdAt: at, completedAt: at, downloadUrl: key, sizeBytes: 1000n, messageCount: mails.length, sha256: sha(readFileSync(plain)),
    progressMeta: { email: 'alice@x.test', mailboxId: 'mb-alice', extraKeys: [`${key.replace(/\.enc$/, '')}.index.enc`] }, ...o.job,
  });
  return { key, entries };
}

const job = (id: string): Row => jobs.rows.find((j) => j.id === id)!;
const metaOf = (id: string): Row => job(id)['progressMeta'] as Row;
const run = async (o: Partial<Parameters<typeof startImport>[1]> = {}) => {
  const started = await startImport(backupStore(), { triggeredBy: 'MANUAL:admin', actorId: 'admin', dryRun: false, pollMs: 5, ...o });
  assert.ok(started, 'the import starts');
  return started.done;
};
const objectKeys = (): string[] => [...s3Objects.keys()].filter((k) => k.startsWith('objects/')).sort();

/** The incremental backup of a job as the ZIP a download sends: entry → content. */
async function downloaded(id: string): Promise<Map<string, Buffer>> {
  const d = mkdtempSync(join(dir, 'dl-'));
  const store = backupStore();
  const snap = await openSnapshot(job(id)['downloadUrl'] as string, store, d);
  const pim = join(d, 'pim.zip');
  const hasPim = await fetchPim(snap.header, store, pim);
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  await sendSnapshotZip(snap, hasPim ? pim : null, store, out);
  const file = join(d, 'out.zip');
  writeFileSync(file, Buffer.concat(chunks));
  const zip = await openZip(file);
  const entries = new Map<string, Buffer>();
  for (const e of zip.entries) entries.set(e.name, await zip.read(e, 1e9));
  await zip.close();
  return entries;
}

/** Facts of the manifest a restore uses, independent of the order of its lines. */
function facts(manifest: Buffer): unknown {
  const m = JSON.parse(manifest.toString('utf8')) as { createdAt: string; folders: string[]; messages: Array<{ path: string; folder: number; flags: string[]; internalDate?: string; sha256?: string }>; contactGroups?: unknown };
  return { createdAt: m.createdAt, contactGroups: m.contactGroups, messages: m.messages.map((r) => [r.path, m.folders[r.folder], r.flags, r.internalDate, r.sha256]).sort() };
}

async function assertSameAsZip(id: string, zip: Map<string, Buffer>): Promise<void> {
  const now = await downloaded(id);
  const names = (m: Map<string, Buffer>): string[] => [...m.keys()].sort();
  assert.deepEqual(names(now), names(zip));
  for (const [name, data] of zip) {
    if (name === MANIFEST_NAME) assert.deepEqual(facts(now.get(name)!), facts(data));
    else if (name !== MANIFEST_HASH_NAME) assert.ok(now.get(name)!.equals(data), name);
  }
}

/** The rule everything here is about: the untouched ZIP with a job that names it, or a backup that reads back completely. */
async function assertNothingLost(id: string, zipKey: string, zipBytes: Buffer, entries: Map<string, Buffer>): Promise<'zip' | 'snapshot'> {
  if (job(id)['format'] === 'zip') {
    assert.equal(job(id)['downloadUrl'], zipKey);
    assert.ok(s3Objects.get(zipKey)?.equals(zipBytes), 'the ZIP is still there');
    return 'zip';
  }
  await assertSameAsZip(id, entries);
  return 'snapshot';
}

test('three runs of a mailbox: every content once, each backup the same as its ZIP, the row keeps its facts, the ZIPs are gone', async () => {
  jobs.add({ id: 'm1', scope: 'full', format: 'zip', scheduleId: 's', createdAt: day(1), pinnedAt: null, keepReasons: ['weekly'], expiresAt: null });
  const a = await addZip('a', day(1), [mail(1, 'eins'), mail(2, 'zwei', 'Akten/2025', ['\\Flagged'])], { job: { parentJobId: 'm1', keepReasons: ['daily'] } });
  const b = await addZip('b', day(2), [mail(1, 'eins'), mail(2, 'zwei'), mail(3, 'drei')]);
  const c = await addZip('c', day(3), [mail(1, 'eins'), mail(3, 'drei')], { job: { scheduleId: null } });
  const kept = ['id', 'userId', 'scheduleId', 'parentJobId', 'createdAt', 'completedAt', 'pinnedAt', 'pinNote', 'keepReasons', 'expiresAt', 'messageCount'];
  const before = ['a', 'b', 'c'].map((id) => kept.map((k) => job(id)[k]));

  const dry = await run({ dryRun: true });
  assert.ok([...s3Objects.keys()].every((k) => !k.includes('.snap')) && objectKeys().length === 0, 'the dry run writes nothing');
  assert.ok(s3Objects.has(a.key) && s3Objects.has(b.key) && s3Objects.has(c.key));
  let imported = 0;
  const p = await run({ onImported: async () => { imported++; } });
  assert.deepEqual([p.imported, p.done, p.total, p.skipped, p.pending], [3, 3, 3, {}, 0]);
  assert.equal(imported, 1, 'the structure check follows');
  assert.equal(objectKeys().length, 4, 'three messages and one task attachment');
  assert.deepEqual(['a', 'b', 'c'].map((id) => kept.map((k) => job(id)[k])), before);
  for (const [id, zip] of [['a', a], ['b', b], ['c', c]] as const) {
    assert.equal(job(id)['format'], 'snapshot');
    await assertSameAsZip(id, zip.entries);
    assert.ok(!s3Objects.has(zip.key) && !s3Objects.has(`${zip.key.replace(/\.enc$/, '')}.index.enc`));
    assert.equal(leftoverZip(job(id) as never), null);
    assert.ok((job(id)['downloadUrl'] as string).startsWith(zip.key.replace(/alice_at.*/, '')), 'same day and run');
  }
  assert.equal(job('m1')['format'], 'snapshot', 'every mailbox of the run is taken over');
  assert.ok(metaOf('m1')['importedAt'], 'marked: its size is no daily growth');
  assert.ok(p.bytesFreed > 0);
  assert.ok(Math.abs(dry.bytesFreed - p.bytesFreed) < 0.2 * p.bytesBefore, `dry run ${dry.bytesFreed}, real run ${p.bytesFreed}`);
  assert.deepEqual([dry.imported, dry.bytesBefore, dry.bytesFreedMin], [3, p.bytesBefore, dry.bytesFreed]);
  assert.deepEqual(audits.rows.map((r) => [r['action'], (r['changes'] as Row)['result']]), [['backup.import.start', undefined], ...Array(3).fill(['backup.import.archive', 'imported'])]);

  const state = new Map(s3Objects);
  const again = await run();
  assert.deepEqual([again.total, again.imported], [0, 0], 'a second run finds nothing to do');
  assert.deepEqual(new Map(s3Objects), state);
});

test('a ZIP without manifest and one without hashes; one encrypted with the older key ends in the part of the current key', async () => {
  const a = await addZip('a', day(1), [mail(7, 'alt', 'Projekt')], { manifest: 'none', pim: {} });
  await addZip('b', day(2), [mail(1, 'eins')], { manifest: 'no-hashes', derivedKey: true });
  const dry = await run({ dryRun: true });
  assert.ok(dry.bytesFreedMin! < dry.bytesFreed, 'without hashes only a range is known');
  const p = await run();
  assert.equal(p.imported, 2);
  const current = `objects/${loadKeyring().current.id.toString('hex')}/`;
  assert.ok(objectKeys().every((k) => k.startsWith(current)));
  const zip = await downloaded('a');
  assert.ok(zip.get('mail/Projekt/7.eml')!.equals(a.entries.get('mail/Projekt/7.eml')!));
  const line = (JSON.parse(zip.get(MANIFEST_NAME)!.toString()) as { folders: string[]; messages: Row[] });
  assert.deepEqual([line.folders, line.messages[0]!['flags'], line.messages[0]!['internalDate']], [['Projekt'], ['\\Seen'], undefined], 'what a restore of the ZIP does');
});

test('damaged archives stay: a message or entry that differs, a missing entry, a changed manifest, a wrong file hash, an attachment under a wrong name', async () => {
  const mails = [mail(1, 'eins'), mail(2, 'zwei')];
  const cases: Array<[string, ZipOptions]> = [
    ['message', { change: (e) => { e.set('mail/INBOX/2.eml', eml('anders')); } }],
    ['missing', { change: (e) => { e.delete('mail/INBOX/2.eml'); } }],
    ['contact', { change: (e) => { e.set('contacts/c1.vcf', Buffer.from('x')); } }],
    ['contactgone', { change: (e) => { e.delete('contacts/c1.vcf'); } }],
    ['manifest', { change: (e) => { e.set(MANIFEST_NAME, Buffer.concat([e.get(MANIFEST_NAME)!, Buffer.from(' ')])); } }],
    ['nojson', { change: (e) => { e.set(MANIFEST_NAME, Buffer.from('{')); e.delete(MANIFEST_HASH_NAME); } }],
    ['recorded', { job: { sha256: 'f'.repeat(64) } }],
    ['attachment', { manifest: 'none', change: (e) => { e.set(`tasks/files/${sha(ATTACHMENT)}`, Buffer.from('x')); } }],
  ];
  const zips = new Map<string, Buffer>();
  for (const [i, [id, o]] of cases.entries()) zips.set(id, s3Objects.get((await addZip(id, day(i + 1), mails, o)).key)!);
  const broken = await addZip('cut', day(20), mails);
  s3Objects.set(broken.key, s3Objects.get(broken.key)!.subarray(0, 700));
  const before = new Map(jobs.rows.map((j) => [j.id, structuredClone(j)]));
  const p = await run();
  assert.deepEqual([p.imported, p.skipped], [0, { damaged: cases.length + 1 }]);
  for (const [id, bytes] of zips) assert.ok(s3Objects.get(before.get(id)!['downloadUrl'] as string)!.equals(bytes), id);
  for (const j of jobs.rows) assert.deepEqual(j, before.get(j.id));
  assert.equal(objectKeys().length, 0, 'nothing is written for an archive that is not whole');
  assert.ok(p.items.every((i) => i.detail));
  assert.equal(audits.rows.filter((r) => r['action'] === 'backup.import.archive' && r['success'] === false).length, cases.length + 1);
});

test('the ZIP stays when a content, the pim archive or the index does not read back; what was written for it goes', async () => {
  for (const part of ['objects/', '.pim.zip.enc', '.snap.enc']) {
    resetJobsAndStore();
    const z = await addZip('a', day(1), [mail(1, 'eins'), mail(2, 'zwei')]);
    const bytes = s3Objects.get(z.key)!;
    const before = structuredClone(job('a'));
    s3Put.hook = (key) => { if (key.includes(part)) s3Objects.set(key, Buffer.concat([s3Objects.get(key)!.subarray(0, -1), Buffer.from([s3Objects.get(key)!.at(-1)! ^ 1])])); return undefined; };
    const p = await run();
    s3Put.hook = null;
    assert.deepEqual([p.imported, p.skipped, p.pending], [0, { failed: 1 }, 1], part);
    assert.ok(s3Objects.get(z.key)!.equals(bytes));
    assert.deepEqual(job('a'), before);
    assert.ok(![...s3Objects.keys()].some((k) => /\.(snap|pim\.zip)\.enc$/.test(k)));
    assert.equal((await run()).imported, 1, 'the next run repairs what is damaged in the store');
    await assertSameAsZip('a', z.entries);
  }
});

function resetJobsAndStore(): void {
  jobs.rows.length = 0; storeRuns.rows.length = 0; audits.rows.length = 0; s3Objects.clear();
}

test('a content that is in the store but damaged is replaced from the ZIP', async () => {
  const z = await addZip('a', day(1), [mail(1, 'eins')]);
  const key = objectNamer(loadKeyring().current)(sha(eml('eins')));
  s3Objects.set(key, Buffer.alloc(200, 7));
  assert.equal((await run()).imported, 1);
  await assertSameAsZip('a', z.entries);
});

test('a crash at any step leaves the ZIP or the complete backup, and the next run finishes it', async () => {
  const seen = new Set<string>();
  for (const applied of [false, true]) {
    for (let at = 1; ; at++) {
      resetJobsAndStore();
      const z = await addZip('a', day(1), [mail(1, 'eins'), mail(2, 'zwei')]);
      const bytes = s3Objects.get(z.key)!;
      // the process is gone from the `at`-th write on: nothing later is answered, `applied` = that write itself still happened
      let step = 0;
      const dead = (): boolean => step >= at;
      const lost = new Error('process gone');
      const tick = (): boolean => { step++; return dead(); };
      s3Put.hook = (key) => { const d = dead(); if (tick()) { if (d || !applied) s3Objects.delete(key); return 403; } return undefined; };
      s3Delete.hook = (key) => { const d = dead(); if (tick()) { if (!d && applied) s3Objects.delete(key); return 403; } return undefined; };
      jobs.api['updateMany'] = async (a) => { const d = dead(); const stop = tick(); if (stop && (d || !applied)) throw lost; const r = await realJobApi['updateMany']!(a); if (stop) throw lost; return r; };
      await run();
      const finished = !dead();
      s3Put.hook = null; s3Delete.hook = null;
      Object.assign(jobs.api, realJobApi);
      seen.add(await assertNothingLost('a', z.key, bytes, z.entries));
      if (finished) { assert.ok(at > 6, 'every write was a step'); break; }
      await run();
      assert.equal(job('a')['format'], 'snapshot', `step ${at}`);
      assert.ok(!s3Objects.has(z.key), `step ${at}: the ZIP is gone after the next run`);
      assert.equal(leftoverZip(job('a') as never), null);
      await assertSameAsZip('a', z.entries);
    }
  }
  assert.deepEqual([...seen].sort(), ['snapshot', 'zip']);
});

test('a ZIP that is left next to its new backup: verified again, written again when the backup is not whole', async () => {
  const z = await addZip('a', day(1), [mail(1, 'eins'), mail(2, 'zwei')]);
  s3Delete.hook = () => 403;
  const p = await run();
  assert.deepEqual([p.imported, p.pending, p.items[0]!.reason, job('a')['format']], [1, 1, 'locked', 'snapshot']);
  assert.equal(leftoverZip(job('a') as never), z.key);
  assert.ok(p.bytesFreed < 0, 'nothing is freed while the ZIP is there');
  s3Delete.hook = null;
  for (const key of [objectKeys()[0]!, job('a')['downloadUrl'] as string]) s3Objects.delete(key);
  const q = await (await resumeImport(backupStore(), { pollMs: 5 }))!.done;
  assert.deepEqual([q.imported, q.pending], [1, 0]);
  assert.ok(!s3Objects.has(z.key));
  await assertSameAsZip('a', z.entries);
});

test('the ZIP goes only when messages, flags, contacts, calendars and groups are all in the new backup', async () => {
  type Change = (s: { rows: CatalogueRow[]; pim: Map<string, Buffer> | null }) => void;
  const cases: Record<string, Change> = {
    'a message is missing': (s) => { s.rows.pop(); },
    'other flags': (s) => { s.rows[0]!.flags = ['\\Flagged']; },
    'no contacts and calendars at all': (s) => { s.pim = null; },
    'a contact is missing': (s) => { s.pim!.delete('contacts/c1.vcf'); },
    'a calendar with other content': (s) => { s.pim!.set('calendars/k.ics', Buffer.from('x')); },
    'the members of a group are missing': (s) => { s.pim!.delete(MANIFEST_NAME); s.pim!.delete(MANIFEST_HASH_NAME); },
  };
  for (const [what, change] of Object.entries(cases)) {
    resetJobsAndStore();
    const z = await addZip('a', day(1), [mail(1, 'eins'), mail(2, 'zwei')]);
    s3Delete.hook = () => 403;
    await run();
    s3Delete.hook = null;
    assert.equal(leftoverZip(job('a') as never), z.key);
    // the stored backup is replaced by one that is readable and consistent, but not what the ZIP holds
    const store = backupStore();
    const d = mkdtempSync(join(dir, 'other-'));
    const { path, header } = await openSnapshot(job('a')['downloadUrl'] as string, store, d);
    const s: Parameters<Change>[0] = { rows: [], pim: new Map() };
    for await (const r of readIndexRows(path)) s.rows.push({ ...r, folder: header.folders[r.folder]!.name, internalDate: r.internalDate ? new Date(r.internalDate) : null, date: r.date ? new Date(r.date) : null });
    await fetchPim(header, store, join(d, 'pim.zip'));
    const zip = await openZip(join(d, 'pim.zip'));
    for (const e of zip.entries) s.pim!.set(e.name, await zip.read(e, 1e6));
    await zip.close();
    change(s);
    let pim: { sha256: string; size: number } | null = null;
    if (s.pim) {
      const file = join(d, 'pim-other.zip');
      const archive = archiver('zip');
      const sent = pipeline(archive, createWriteStream(file));
      for (const [name, data] of s.pim) archive.append(data, { name });
      await archive.finalize();
      await sent;
      const plain = readFileSync(file);
      pim = { sha256: sha(plain), size: plain.length };
      s3Objects.set([...s3Objects.keys()].find((k) => k.endsWith('.pim.zip.enc'))!, await seal(plain, store.keyring.current));
    }
    await writeSnapshotIndex(join(d, 'index.gz'), { ...header, pim }, [], s.rows);
    s3Objects.set(job('a')['downloadUrl'] as string, await seal(readFileSync(join(d, 'index.gz')), store.keyring.current));

    await run();
    assert.ok(!s3Objects.has(z.key), what);
    await assertSameAsZip('a', z.entries);
  }
});

test('the answer of the database is lost while the row changes: the new backup it names stays', async () => {
  const z = await addZip('a', day(1), [mail(1, 'eins')]);
  const bytes = s3Objects.get(z.key)!;
  jobs.api['updateMany'] = async (a) => { const r = await realJobApi['updateMany']!(a); if (a.data?.['format'] === 'snapshot') throw new Error('connection lost'); return r; };
  await run();
  Object.assign(jobs.api, realJobApi);
  assert.equal(await assertNothingLost('a', z.key, bytes, z.entries), 'snapshot');
  assert.ok(s3Objects.has(z.key), 'the ZIP waits for the next run');
  await run();
  assert.ok(!s3Objects.has(z.key));
  await assertSameAsZip('a', z.entries);
});

test('pinned: never deleted — pinned before, while it is imported, and right after the row changed', async () => {
  const z = await addZip('a', day(1), [mail(1, 'eins')], { job: { pinnedAt: day(2) } });
  assert.deepEqual((await run()).skipped, { pinned: 1 });
  assert.ok(s3Objects.has(z.key));

  job('a')['pinnedAt'] = null;
  s3Put.hook = (key) => { if (key.endsWith('.snap.enc')) job('a')['pinnedAt'] = day(3); return undefined; };
  assert.deepEqual((await run()).skipped, { pinned: 1 });
  s3Put.hook = null;
  assert.ok(s3Objects.has(z.key));
  assert.equal(job('a')['format'], 'zip');

  job('a')['pinnedAt'] = null;
  jobs.api['updateMany'] = async (a) => { const r = await realJobApi['updateMany']!(a); if (a.data?.['format'] === 'snapshot') job('a')['pinnedAt'] = day(3); return r; };
  const p = await run();
  Object.assign(jobs.api, realJobApi);
  assert.deepEqual([p.imported, p.pending, p.items[0]!.reason], [1, 1, 'pinned']);
  assert.ok(s3Objects.has(z.key), 'named by the pinned backup until the pin is gone');
  await assertSameAsZip('a', z.entries);
  job('a')['pinnedAt'] = null;
  await (await resumeImport(backupStore(), { pollMs: 5 }))!.done;
  assert.ok(!s3Objects.has(z.key));
});

test('the storage refuses to delete the ZIP files: no failure, all are taken over, and the ZIP files go with a later run', async () => {
  const users = ['a', 'b', 'c', 'd'];
  const zips = [];
  for (const [i, u] of users.entries()) zips.push(await addZip(u, day(1), [mail(i + 1, `eins ${u}`)]));
  const last = zips.at(-1)!;
  s3Delete.hook = (key) => (key.includes('.zip') && !key.startsWith(last.key.replace('.enc', '')) ? 403 : undefined);
  const p = await run();
  assert.deepEqual([p.items.filter((i) => i.reason === 'locked').length, p.pending, p.imported], [3, 3, 4]);
  assert.deepEqual(zips.map((z) => s3Objects.has(z.key)), [true, true, true, false]);
  for (const [i, u] of users.entries()) await assertSameAsZip(u, zips[i]!.entries);
  s3Delete.hook = null;
  await (await resumeImport(backupStore(), { pollMs: 5 }))!.done;
  assert.ok(zips.every((z) => !s3Objects.has(z.key)));
  for (const [i, u] of users.entries()) await assertSameAsZip(u, zips[i]!.entries);
});

test('left alone, each with its reason', async () => {
  schedules.add({ id: 'zip', format: 'zip', secondCopy: false });
  schedules.add({ id: 'copy', format: 'zip', secondCopy: true });
  const one = [mail(1, 'eins')];
  await addZip('still-zip', day(1), one, { job: { scheduleId: 'zip' } });
  await addZip('copy1', day(2), one, { job: { scheduleId: 'copy' } });
  jobs.add({ id: 'copymaster', scope: 'full', progressMeta: { secondCopy: true } });
  await addZip('copy2', day(3), one, { job: { scheduleId: 'gone', parentJobId: 'copymaster' } });
  await addZip('deleted', day(4), one, { job: { scheduleId: 'gone' } });
  await addZip('case1', day(5), one, { job: { caseReference: 'AZ 1' } });
  await addZip('case2', day(6), one, { caseReference: 'AZ 2' });
  await addZip('soon', day(7), one, { job: { expiresAt: new Date(Date.now() + 3 * 86_400_000) } });
  const foreign = await addZip('foreign', day(8), one);
  s3Objects.set(foreign.key, Buffer.concat([s3Objects.get(foreign.key)!.subarray(0, 6), Buffer.alloc(0), s3Objects.get(foreign.key)!.subarray(6)]));
  await encryptWithForeignKey(foreign.key);
  await addZip('s1', day(9), one, { key: 'full-backup/2026-01-10/alice_at_x.test.zip.enc' });
  await addZip('s2', day(10), one, { key: 'full-backup/2026-01-10/alice_at_x.test.zip.enc' });
  s3Objects.delete((await addZip('nofile', day(11), one)).key);
  jobs.add({ id: 'mbox', userId: 'alice', format: 'mbox', createdAt: day(12), downloadUrl: 'mailbox/alice/1767225600000.mbox.enc' });
  await addZip('big', day(13), [mail(1, 'eins'), { ...mail(2, 'zwei'), raw: Buffer.concat([eml('gross'), Buffer.from(Array.from({ length: 60_000 }, (_, i) => sha(String(i)).charCodeAt(i % 64)))]) }]);
  process.env['BACKUP_RESTORE_MAX_BYTES'] = '20000';
  const before = structuredClone(jobs.rows);
  const files = new Map(s3Objects);
  try {
    const expected = {
      'schedule-zip': 1, 'second-copy': 2, 'schedule-deleted': 1, 'case-reference': 2, 'expires-soon': 1, 'key-missing': 1, 'shared-file': 2, 'file-missing': 1, mbox: 1, 'too-large': 1,
    };
    for (const dryRun of [true, false]) assert.deepEqual((await run({ dryRun })).skipped, expected, `dry run ${dryRun}`);
  } finally {
    delete process.env['BACKUP_RESTORE_MAX_BYTES'];
  }
  assert.deepEqual(jobs.rows, before);
  assert.deepEqual(new Map(s3Objects), files);
});

async function encryptWithForeignKey(key: string): Promise<void> {
  const [plain, enc] = [join(dir, `f${++seq}`), join(dir, `f${seq}.enc`)];
  writeFileSync(plain, 'zip');
  await encryptFile(plain, enc, loadKeyring({ BACKUP_ENCRYPTION_KEY: 'd'.repeat(64) }).current);
  s3Objects.set(key, readFileSync(enc));
}

test('the store belongs to the import while it writes: the collector gets neither the lock nor a pass', async () => {
  await addZip('a', day(1), [mail(1, 'eins')]);
  const seen: boolean[] = [];
  let pass: Promise<unknown> | null = null;
  s3Put.hook = (key) => {
    if (key.startsWith('objects/') || key.endsWith('.enc')) seen.push([...redis.users.values()].some((t) => t > Date.now()));
    pass ??= Promise.all([claimStore(), startGc(backupStore(), collectorAccess(), { triggeredBy: 'CRON', dryRun: false }).then(() => 'started', (e: { code?: string }) => e.code)]);
    return undefined;
  };
  assert.equal((await run()).imported, 1);
  assert.ok(seen.length >= 4 && seen.every(Boolean), 'a lease is held at every upload');
  assert.deepEqual(await pass, [null, 'STORE_BUSY']);
  // the lease alone is lost with Redis: the row of a working import keeps the collector away, one between two archives does not
  redis.users.clear();
  const { liveStoreRuns } = await import('./runs.js');
  storeRuns.add({ id: 'w', kind: 'import', status: 'RUNNING', progress: { current: 'alice@x.test' } });
  assert.equal((await liveStoreRuns())[0]!.idle, false);
  storeRuns.rows.at(-1)!['progress'] = { current: null };
  assert.equal((await liveStoreRuns())[0]!.idle, true);
});

test('gives way to a running backup and to the daily collector; an admin stops it, and it does not go on by itself', async () => {
  for (const n of [1, 2, 3]) await addZip(`a${n}`, day(n), [mail(n, `m${n}`)]);
  jobs.add({ id: 'night', scope: 'full', status: 'RUNNING', createdAt: day(9) });
  const started = (await startImport(backupStore(), { triggeredBy: 'MANUAL:admin', dryRun: false, pollMs: 5 }))!;
  assert.equal(await startImport(backupStore(), { triggeredBy: 'x', dryRun: false }), null, 'one at a time');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(objectKeys().length, 0, 'waits for the backup');
  redis.keys.set('backup:store:gc-wanted', 't');
  job('night')['status'] = 'COMPLETED';
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(objectKeys().length, 0, 'waits for the collector');
  s3Put.hook = (key) => { if (key.endsWith('.snap.enc')) storeRuns.rows.at(-1)!['errorMsg'] = STOP_REQUESTED; return undefined; };
  redis.keys.delete('backup:store:gc-wanted');
  const p = await started.done;
  s3Put.hook = null;
  assert.deepEqual([p.imported, job('a3')['format'], job('a2')['format'], job('a1')['format']], [1, 'snapshot', 'zip', 'zip'], 'newest first, the current one is finished');
  assert.equal((await importState()).run!.status, 'ABORTED');
  assert.equal(await resumeImport(backupStore()), null);
  assert.equal((await run()).imported, 2, 'started again it goes on with the rest');
});

test('an interrupted import goes on by itself, within what the admin agreed to', async () => {
  schedules.add({ id: 'later', format: 'zip', secondCopy: false });
  await addZip('a', day(1), [mail(1, 'eins')]);
  await addZip('b', day(2), [mail(2, 'zwei')], { job: { scheduleId: 'later' } });
  const row = { kind: 'import', dryRun: false, progress: { asOf: day(9).toISOString(), schedules: [null, 's'], pending: 0 } };
  storeRuns.add({ id: 'old', ...row, status: 'RUNNING', startedAt: day(9) });
  schedules.rows.find((s) => s.id === 'later')!['format'] = 'snapshot'; // switched since
  await addZip('c', day(10), [mail(3, 'drei')]); // made since
  const p = await (await resumeImport(backupStore(), { pollMs: 5 }))!.done;
  assert.deepEqual([p.imported, p.skipped], [1, { 'schedule-zip': 1 }]);
  assert.deepEqual(['a', 'b', 'c'].map((id) => job(id)['format']), ['snapshot', 'zip', 'zip']);
  assert.equal(storeRuns.rows.find((r) => r.id === 'old')!['status'], 'FAILED');
  assert.equal(await resumeImport(backupStore()), null, 'nothing is left');

  // stopped by an admin just before the process ended: stays stopped
  storeRuns.rows.length = 0;
  storeRuns.add({ id: 'stopped', ...row, status: 'RUNNING', startedAt: day(9), errorMsg: STOP_REQUESTED });
  assert.equal(await resumeImport(backupStore()), null);
  assert.equal(storeRuns.rows[0]!['status'], 'ABORTED');
});

test('the run ends when the storage fails for every archive', async () => {
  for (const n of [1, 2, 3, 4, 5]) await addZip(`a${n}`, day(n), [mail(n, `m${n}`)]);
  s3Put.hook = (key) => { s3Objects.delete(key); return 403; };
  const p = await run();
  assert.deepEqual([p.done, p.skipped, storeRuns.rows.at(-1)!['status']], [3, { failed: 3 }, 'FAILED']);
  assert.ok(jobs.rows.every((j) => j['format'] === 'zip' && s3Objects.has(j['downloadUrl'] as string)));
});

/** Redis loses its data: claim, leases and expiry locks are gone, their owners do not know yet. */
const loseLocks = (): void => { redis.keys.clear(); redis.users.clear(); };
/** Runs `fn` once, before the first question to the database after an index was written: right before the commit. */
function beforeCommit(fn: () => Promise<void>): void {
  let done = false;
  for (const name of ['findMany', 'findFirst', 'findUnique'] as const) {
    jobs.api[name] = async (a) => {
      if (!done && [...s3Objects.keys()].some((k) => k.endsWith('.snap.enc'))) { done = true; await fn(); }
      return realJobApi[name]!(a);
    };
  }
}

test('two imports after the locks were lost: the late one does not delete what the other one has committed', async () => {
  const z = await addZip('a', day(1), [mail(1, 'eins'), mail(2, 'zwei')]);
  let second: Awaited<ReturnType<typeof run>> | null = null;
  let resumed: unknown = null;
  // the first one has written and read back everything; before it commits, the second one does the whole work
  beforeCommit(async () => {
    loseLocks();
    resumed = await resumeImport(backupStore(), { pollMs: 5 });
    if (!resumed) second = await run();
  });
  const first = await run();
  assert.equal(resumed, null, 'a run with a fresh sign of life is not taken over');
  assert.deepEqual([second!.imported, first.imported], [1, 0]);
  assert.ok(!s3Objects.has(z.key));
  await assertSameAsZip('a', z.entries);
});

test('two imports after the locks were lost: the late one gives up while the other one reads back', async () => {
  const z = await addZip('a', day(1), [mail(1, 'eins'), mail(2, 'zwei')]);
  let goOn!: () => void;
  const gate = new Promise<void>((r) => { goOn = r; });
  let reached!: () => void;
  const planned = new Promise<void>((r) => { reached = r; });
  let pims = 0;
  s3Put.hook = (key) => { if (key.endsWith('.pim.zip.enc')) pims++; return undefined; };
  let calls = 0;
  jobs.api['updateMany'] = async (a) => { const r = await realJobApi['updateMany']!(a); if (++calls === 1) { reached(); await gate; } return r; };
  const first = run();
  await planned;
  loseLocks();
  beforeCommit(async () => { goOn(); await first; });
  const second = await run();
  assert.deepEqual([(await first).imported, second.imported, second.pending, pims], [0, 1, 0, 1]);
  assert.ok(!s3Objects.has(z.key));
  await assertSameAsZip('a', z.entries);
});

test('an archive without contacts and calendars whose first attempt ended early: the next run finishes it', async () => {
  const z = await addZip('a', day(1), [mail(1, 'eins')], { manifest: 'none', pim: {} });
  jobs.api['updateMany'] = async (a) => { const r = await realJobApi['updateMany']!(a); loseLocks(); return r; };
  assert.equal((await run()).imported, 0);
  Object.assign(jobs.api, realJobApi);
  const p = await run();
  assert.deepEqual([p.imported, p.pending, s3Objects.has(z.key), leftoverZip(job('a') as never)], [1, 0, false, null]);
  assert.ok((await downloaded('a')).get('mail/INBOX/1.eml')!.equals(eml('eins')));
});

test('the ZIP goes only while the index and the pim archive its row names are there', async () => {
  for (const part of ['.snap.enc', '.pim.zip.enc']) {
    resetJobsAndStore();
    const z = await addZip('a', day(1), [mail(1, 'eins')]);
    jobs.api['updateMany'] = async (a) => {
      const r = await realJobApi['updateMany']!(a);
      if (a.data?.['format'] === 'snapshot') for (const k of [...s3Objects.keys()]) if (k.endsWith(part)) s3Objects.delete(k);
      return r;
    };
    const p = await run();
    Object.assign(jobs.api, realJobApi);
    assert.deepEqual([p.imported, p.pending], [1, 1], part);
    assert.ok(s3Objects.has(z.key), part);
    await run();
    assert.ok(!s3Objects.has(z.key));
    await assertSameAsZip('a', z.entries);
  }
});

test('a restore that reads the archive: the import waits for it, and a ZIP it began to read meanwhile stays', async () => {
  const z = await addZip('a', day(1), [mail(1, 'eins')]);
  const restore = (id: string, key: string): void => { jobs.add({ id, scope: 'restore', status: 'RUNNING', createdAt: day(9), progressMeta: { phase: 'download', source: { kind: 'archive', key } } }); };
  restore('other', 'full-backup/x/other.zip.enc');
  restore('r1', z.key);
  const waiting = run();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(objectKeys().length, 0, 'waits for the restore');
  jobs.api['updateMany'] = async (a) => { const r = await realJobApi['updateMany']!(a); if (a.data?.['format'] === 'snapshot') restore('r2', z.key); return r; };
  job('r1')['status'] = 'COMPLETED';
  const p = await waiting;
  Object.assign(jobs.api, realJobApi);
  assert.deepEqual([p.imported, p.pending, s3Objects.has(z.key)], [1, 1, true]);
  job('r2')['status'] = 'COMPLETED';
  await run();
  assert.ok(!s3Objects.has(z.key));
  await assertSameAsZip('a', z.entries);
});

test('archives that failed come last in the next run: they do not keep the older ones waiting', async () => {
  for (const n of [1, 2, 3, 4, 5]) await addZip(`a${n}`, day(n), [mail(n, `m${n}`)]);
  s3Put.hook = (key) => { if (!/run-a[345]\//.test(key)) return undefined; s3Objects.delete(key); return 403; };
  assert.deepEqual((await run()).skipped, { failed: 3 });
  const p = await (await resumeImport(backupStore(), { pollMs: 5 }))!.done;
  assert.deepEqual([p.imported, job('a1')['format'], job('a2')['format']], [2, 'snapshot', 'snapshot']);
  s3Put.hook = null;
  assert.equal((await run()).imported, 3);
});

test('routes: a dry run for everyone who may read, start and stop for ORGANIZATION_MANAGEMENT only', async () => {
  const z = await addZip('a', day(1), [mail(1, 'eins')]);
  const ended = async (): Promise<void> => { while (storeRuns.rows.some((r) => r['status'] === 'RUNNING')) await new Promise((r) => setTimeout(r, 10)); };
  who.role = 'SERVER_MANAGEMENT';
  assert.equal((await fetch(url, { method: 'POST' })).status, 403);
  assert.equal((await fetch(url, { method: 'DELETE' })).status, 403);
  assert.equal(storeRuns.rows.length, 0);
  const dry = await fetch(`${url}?dryRun=1`, { method: 'POST' });
  assert.deepEqual([dry.status, ((await dry.json()) as Row)['dryRun']], [202, true]);
  await ended();
  assert.ok(s3Objects.has(z.key));
  who.role = 'ORGANIZATION_MANAGEMENT';
  assert.equal((await fetch(url, { method: 'DELETE' })).status, 409, 'nothing to stop');
  assert.equal(await stopImport('admin'), false);
  assert.equal((await fetch(url, { method: 'POST' })).status, 202);
  await ended();
  const state = (await (await fetch(url)).json()) as { run: Row; dryRun: Row };
  assert.deepEqual([state.run['status'], state.run['imported'], state.dryRun['imported'], state.run['stopping']], ['COMPLETED', 1, 1, false]);
  assert.ok(!('schedules' in state.run));
  assert.ok(metaOf('a')['importedArchiveSha256']);
});

test('something to take over: a manual ZIP and one of a switched schedule, never the monthly copy or a schedule that still writes ZIPs', async () => {
  schedules.add({ id: 'zip', format: 'zip' });
  schedules.add({ id: 'copy', format: 'zip', secondCopy: true });
  const job = (id: string, o: object) => jobs.add({ id, createdAt: day(1), downloadUrl: `mailbox/u1/${id}.zip.enc`, ...o });
  assert.equal((await importState()).available, false);
  job('a', { scheduleId: 'zip' });
  job('b', { scheduleId: 'copy' });
  job('c', { caseReference: 'x' });
  job('d', { format: 'mbox', downloadUrl: 'mailbox/u1/d.mbox.enc' });
  job('e', { scheduleId: 'deleted', progressMeta: { secondCopy: true } });
  assert.equal((await importState()).available, false);
  job('f', {});
  assert.equal((await importState()).available, true);
  jobs.rows.pop();
  schedules.rows.find((s) => s.id === 'zip')!['format'] = 'snapshot';
  assert.equal((await importState()).available, true);
});
