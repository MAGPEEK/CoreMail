/**
 * 12.8: opening encrypted and opaque signed mail (lib/smime-open.ts).
 * Run: node --import tsx --test --test-force-exit src/lib/smime-open.test.ts
 */
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { setTestEnv } from '../test-support/fake-prisma.js';

process.env['LOG_LEVEL'] = 'debug';
process.env['NODE_ENV'] = 'test'; // log lines without a worker thread
setTestEnv();
// before the first import: the logger writes through a replaced stdout
const logged: string[] = [];
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) => { logged.push(String(chunk)); return write(chunk, ...rest); }) as typeof process.stdout.write;
const g = globalThis as Record<string, unknown>;
// one object for the whole run: the storage package keeps the client it finds on import
const client: Record<string, unknown> = { $on: () => undefined };
g['__prisma'] = client;
g['__rateLimitRedis'] = { incr: async (k: string) => { counts.set(k, (counts.get(k) ?? 0) + 1); return counts.get(k); }, expire: async () => 1 };
const counts = new Map<string, number>();
const objects = new Map<string, Buffer>();
let onRead: (key: string) => Promise<void> = async () => undefined;
g['__objectStore'] = { driver: 'memory', location: 'memory', get: async (k: string) => {
  await onRead(k);
  const o = objects.get(k);
  if (!o) throw new Error('missing');
  return o;
} };

const { createSmimeFake } = await import('@coremail/storage/smime/testing/smime-fake');
const { testCertificate } = await import('@coremail/storage/smime/testing/smime-cert');
const s = await import('@coremail/storage');
const { openForReader, takeSlot } = await import('./smime-open.js');
const { shownAttachments } = await import('./shown-attachments.js');

// ── the malware check ────────────────────────────────────────────────────────
let answer: { status: number; body: unknown } = { status: 200, body: { action: 'accept' } };
const scanned: string[] = [];
const filter = createServer((req: IncomingMessage, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c)).on('end', () => {
    assert.equal(req.url, '/check/malware');
    assert.ok(JSON.parse(String(req.headers['x-filter-context'])).senderIp);
    scanned.push(Buffer.concat(chunks).toString('latin1'));
    res.writeHead(answer.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer.body));
  });
});
before(async () => {
  await new Promise<void>((done) => filter.listen(0, '127.0.0.1', done));
  process.env['SECURITY_FILTER_URL'] = `http://127.0.0.1:${(filter.address() as AddressInfo).port}`;
});
after(() => { filter.close(); });

// ── two mailboxes and their keys ─────────────────────────────────────────────
type Fake = Record<string, { create(a: unknown): Promise<unknown>; updateMany(a: unknown): Promise<unknown> }>;
let db: Fake;
let folders: Record<string, { mailboxId: string; mailbox: { user: { smimeSettings: { verifyIncoming: boolean } | null } | null } }>;
const alice = testCertificate({ cn: 'Alice', addresses: ['alice@x.test'] });
const bob = testCertificate({ cn: 'Bob', addresses: ['bob@x.test'] });
const team = testCertificate({ cn: 'Team', addresses: ['team@x.test'] });

beforeEach(async () => {
  db = createSmimeFake() as unknown as Fake;
  folders = {
    'in-bob': { mailboxId: 'mb-bob', mailbox: { user: { smimeSettings: null } } },
    'in-team': { mailboxId: 'mb-team', mailbox: { user: null } },
    'in-none': { mailboxId: 'mb-none', mailbox: { user: null } },
  };
  Object.assign(client, db, { folder: { findUnique: async (a: { where: { id: string } }) => folders[a.where.id] ?? null } });
  for (const [id, email] of [['alice', 'alice@x.test'], ['bob', 'bob@x.test']]) {
    await db['user']!.create({ data: { id, email, displayName: id } });
    await db['mailbox']!.create({ data: { id: `mb-${id}`, userId: id } });
  }
  await db['sharedMailbox']!.create({ data: { id: 'team', email: 'team@x.test', displayName: 'Team' } });
  await db['mailbox']!.create({ data: { id: 'mb-team', sharedBoxId: 'team' } });
  for (const [owner, c] of [[{ kind: 'user', id: 'alice' }, alice], [{ kind: 'user', id: 'bob' }, bob], [{ kind: 'shared', id: 'team' }, team]] as const) {
    await s.activateCertificate(owner, { ...c, chainDer: [], source: 'ISSUED' }, 'supersede');
  }
  objects.clear(); counts.clear(); scanned.length = 0; logged.length = 0;
  onRead = async () => undefined;
  answer = { status: 200, body: { action: 'accept' } };
});

const SECRET = 'the secret text';
const plain = (extra = '') => Buffer.from([
  'From: Alice <alice@x.test>', 'To: bob@x.test', 'Subject: outside', 'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b"', '', '--b', 'Content-Type: text/plain', '', SECRET,
  '--b', 'Content-Type: application/pdf; name="secret-plan.pdf"', 'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="secret-plan.pdf"', '', 'JVBERi0=',
  extra, '--b--', ''].join('\r\n'));
const certs = (...c: { certDer: Buffer }[]) => c.map(({ certDer }) => ({ certDer, gcm: true, oaep: true }));
const signed = async (raw = plain(), from = 'alice') => {
  const key = (await s.signingKey({ kind: 'user', id: from }, `${from}@x.test`))!;
  return s.replaceEntity(raw, s.signEntity(s.messageEntity(raw), key, [], new Date()));
};
const encrypt = (raw: Buffer, ...to: { certDer: Buffer }[]) => s.replaceEntity(raw, s.encryptEntity(s.messageEntity(raw), certs(...to)));
let n = 0;
const store = (raw: Buffer, folderId = 'in-bob', extra: object = {}) => {
  const id = `m${++n}`;
  objects.set(id, raw);
  return { id, folderId, storagePath: id, rawSize: raw.length, createdAt: new Date(), ...extra };
};
const opened = async (msg: Parameters<typeof openForReader>[0], user = 'bob') => {
  const r = await openForReader(msg, user);
  assert.ok(r?.ok, JSON.stringify(r));
  return r;
};

test('signed and encrypted: text, attachments, the verdict of the signature inside; the outer header stays', async () => {
  const r = await opened(store(encrypt(await signed(), bob, alice)));
  assert.equal(r.parsed.bodyText.trim(), SECRET);
  assert.equal(r.parsed.subject, 'outside');
  assert.deepEqual(r.parsed.attachments.map((a) => a.filename), ['secret-plan.pdf', 'smime.p7s']);
  assert.equal(r.verdict.encrypted, true);
  assert.equal(r.verdict.status, 'trusted');
  assert.equal(r.verdict.signerEmail, 'alice@x.test');
  assert.equal(r.scan, 'clean');
});

test('encrypted only: not signed; a signer who is not the sender is a mismatch', async () => {
  const r = await opened(store(encrypt(plain(), bob)));
  assert.deepEqual([r.verdict.encrypted, r.verdict.signed, r.verdict.status], [true, false, null]);
  const other = await opened(store(encrypt(await signed(plain(), 'bob'), bob)));
  assert.equal(other.verdict.reason, 'address-mismatch');
});

test('the key is the one of the mailbox the message lies in', async () => {
  assert.equal((await opened(store(encrypt(plain(), team), 'in-team'))).parsed.bodyText.trim(), SECRET);
  // bob may read the shared mailbox; mail in it that is encrypted to him only stays closed, and the other way round
  assert.deepEqual(await openForReader(store(encrypt(plain(), bob), 'in-team'), 'bob'), { ok: false, reason: 'no-key' });
  assert.deepEqual(await openForReader(store(encrypt(plain(), team), 'in-bob'), 'bob'), { ok: false, reason: 'no-key' });
  assert.deepEqual(await openForReader(store(encrypt(plain(), bob), 'in-none'), 'bob'), { ok: false, reason: 'no-key' });
});

test('a renewed or revoked certificate still opens; a key that cannot be read is no key', async () => {
  const msg = store(encrypt(plain(), bob));
  await s.activateCertificate({ kind: 'user', id: 'bob' }, { ...testCertificate({ addresses: ['bob@x.test'] }), chainDer: [], source: 'ISSUED' }, 'revoke');
  await opened(msg);
  await db['smimeKey']!.updateMany({ where: {}, data: { keyEnc: 'smk1:0:AAAA' } });
  assert.deepEqual(await openForReader(msg, 'bob'), { ok: false, reason: 'no-key' });
  await db['smimeKey']!.updateMany({ where: {}, data: { keyEnc: null } });
  assert.deepEqual(await openForReader(msg, 'bob'), { ok: false, reason: 'no-key' });
});

test('opaque signed mail: the content it carries, judged by its signature; also inside an encryption', async () => {
  const { signature } = await s.checkSmime(await signed());
  assert.ok(signature);
  const { withOpenssl, NO_OPENSSL } = await import('@coremail/storage/smime/testing/openssl');
  if (NO_OPENSSL) return;
  await withOpenssl(async (o) => {
    o.write('in', s.messageEntity(plain()));
    o.write('key.pem', alice.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    o.write('crt.pem', `-----BEGIN CERTIFICATE-----\n${alice.certDer.toString('base64')}\n-----END CERTIFICATE-----\n`);
    const run = o.run('smime', '-sign', '-binary', '-nodetach', '-in', 'in', '-signer', 'crt.pem', '-inkey', 'key.pem', '-outform', 'DER', '-out', 'p7m');
    assert.ok(run.ok, run.output);
    const opaque = s.replaceEntity(plain(), Buffer.from(`Content-Type: application/pkcs7-mime; smime-type=signed-data; name="smime.p7m"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="smime.p7m"\r\n\r\n${o.read('p7m').toString('base64').replace(/.{76}/g, '$&\r\n')}\r\n`));
    for (const raw of [opaque, encrypt(opaque, bob)]) {
      const r = await opened(store(raw));
      assert.equal(r.parsed.bodyText.trim(), SECRET);
      assert.deepEqual([r.verdict.encrypted, r.verdict.status], [raw !== opaque, 'trusted']);
      assert.deepEqual(r.parsed.attachments.map((a) => a.filename), ['secret-plan.pdf']);
    }
  });
});

test('ordinary and detached signed mail is not opened, an encrypted part inside another part neither', async () => {
  assert.equal(await openForReader(store(plain()), 'bob'), null);
  assert.equal(await openForReader(store(await signed()), 'bob'), null);
  const p7m = s.encryptEntity(s.messageEntity(plain()), certs(bob)).toString('latin1');
  assert.equal(await openForReader(store(Buffer.from(`From: a@y.test\r\nContent-Type: multipart/mixed; boundary=x\r\n\r\n--x\r\nContent-Type: text/html\r\n\r\n<img src="http://evil.test/\r\n--x\r\n${p7m}\r\n--x--\r\n`)), 'bob'), null);
});

test('a second encryption inside stays an attachment', async () => {
  const r = await opened(store(encrypt(encrypt(plain(), bob), bob)));
  assert.deepEqual(r.parsed.attachments.map((a) => a.filename), ['smime.p7m']);
  assert.equal(r.parsed.bodyText.trim(), '');
});

test('every failure is the same answer and the same log line, without content', async () => {
  const good = encrypt(plain(), bob).toString('latin1');
  const at = good.lastIndexOf('\r\n\r\n') + 4;
  const damaged = Buffer.from(good.slice(0, -40) + 'AAAAAAAA' + good.slice(-32), 'latin1');
  const truncated = Buffer.from(good.slice(0, at + 400), 'latin1');
  for (const raw of [damaged, truncated]) {
    const r = await openForReader(store(raw), 'bob');
    assert.ok(r && !r.ok);
    assert.deepEqual(Object.keys(r), ['ok', 'reason']);
  }
  assert.deepEqual(await openForReader(store(damaged), 'bob'), { ok: false, reason: 'failed' });
  assert.deepEqual(await openForReader({ ...store(plain()), storagePath: null }, 'bob'), { ok: false, reason: 'failed' });
  assert.deepEqual(await openForReader({ ...store(plain()), storagePath: 'gone' }, 'bob'), { ok: false, reason: 'failed' });
  await opened(store(encrypt(await signed(), bob)));
  const lines = logged.filter((l) => l.includes('S/MIME message not opened')).map((l) => Object.keys(JSON.parse(l)).sort().join());
  assert.equal(lines.length, 5);
  assert.equal(new Set(lines).size, 1);
  assert.ok(!logged.some((l) => l.includes(SECRET) || l.includes('secret-plan')));
});

test('too large: before the original is read, and by its real size', async () => {
  const max = await s.maxOutgoingMessageBytes();
  let reads = 0;
  onRead = async () => { reads++; };
  assert.deepEqual(await openForReader(store(plain(), 'in-bob', { rawSize: max + 1 }), 'bob'), { ok: false, reason: 'too-large' });
  assert.equal(reads, 0);
  assert.deepEqual(await openForReader(store(Buffer.alloc(max + 1), 'in-bob', { rawSize: 5 }), 'bob'), { ok: false, reason: 'too-large' });
});

test('busy: two for each user, four in the process, 120 a minute; the place is given back', async () => {
  const release: (() => void)[] = [];
  onRead = () => new Promise((done) => release.push(done));
  const [msg, second, third] = [1, 2, 3].map(() => store(encrypt(plain(), bob))) as [Parameters<typeof openForReader>[0], Parameters<typeof openForReader>[0], Parameters<typeof openForReader>[0]];
  const held = ['u1', 'u2'].flatMap((u) => [openForReader(msg, u), openForReader(second, u)]);
  while (release.length < 4) await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(await Promise.all([openForReader(third, 'u1'), openForReader(third, 'u3')]), Array(2).fill({ ok: false, reason: 'busy' }));
  const waiting = openForReader(third, 'u1');
  onRead = async () => undefined;
  release.forEach((r) => r());
  assert.ok((await Promise.all([...held, waiting])).every((r) => r?.ok));

  for (const k of counts.keys()) counts.set(k, 120);
  assert.deepEqual(await openForReader(msg, 'u1'), { ok: false, reason: 'busy' });
});

test('of large messages one at a time, whoever opens or sends them; small ones do not wait for it', async () => {
  let reading = 0;
  let most = 0;
  onRead = async () => { most = Math.max(most, ++reading); await new Promise((done) => setTimeout(done, 100)); reading--; };
  const big = () => store(encrypt(plain(), bob), 'in-bob', { rawSize: 11e6 });
  assert.ok((await Promise.all(['b1', 'b2', 'b3'].map((u) => openForReader(big(), u)))).every((r) => r?.ok));
  assert.equal(most, 1);
  const sending = (await takeSlot('send:b1', 11e6))!;
  assert.deepEqual(await Promise.all([openForReader(big(), 'b2'), openForReader(store(encrypt(plain(), bob)), 'b3').then((r) => r?.ok)]), [{ ok: false, reason: 'busy' }, true]);
  sending();
  await opened(big(), 'b2');
});

test('inline images asked for together open their mail once; nothing is kept afterwards', async () => {
  let reads = 0;
  onRead = async () => { reads++; };
  const msg = store(encrypt(plain(), bob));
  const all = await Promise.all(Array.from({ length: 30 }, () => openForReader(msg, 'bob')));
  assert.ok(all.every((r) => r?.ok) && reads === 1);
  await opened(msg);
  await Promise.all([opened(msg, 'x1'), opened(msg, 'x2')]);
  assert.equal(reads, 4, 'again for a later request, and for each reader');
});

test('volume: 600 MB a minute for each user, whatever the number of messages', async () => {
  const msg = store(encrypt(plain(), bob), 'in-bob', { rawSize: 25e6 }); // the size of the row counts
  const results: (string | true)[] = [];
  for (let i = 0; i < 25; i++) { const r = await openForReader(msg, 'heavy'); results.push(r?.ok ? true : r!.reason); }
  assert.deepEqual([results.filter((r) => r === true).length, results.at(-1)], [24, 'busy']);
  await opened(msg, 'other');
});

test('malware check: only the attachments under neutral names; its answers', async () => {
  const msg = store(encrypt(plain(), bob));
  const cases: [number, unknown, string][] = [
    [200, { action: 'accept' }, 'clean'],
    [200, { action: 'reject', reason: 'virus' }, 'infected'],
    [200, { action: 'quarantine' }, 'infected'],
    [200, { action: 'accept', virusScan: { status: 'infected' } }, 'infected'],
    [200, { action: 'accept', virusScan: { status: 'unscanned' } }, 'not-scanned'],
    [200, { action: 'defer' }, 'not-scanned'],
    [500, {}, 'not-scanned'],
  ];
  for (const [status, body, expected] of cases) {
    answer = { status, body };
    assert.equal((await opened(msg)).scan, expected, JSON.stringify(body));
  }
  assert.equal(scanned.length, cases.length);
  assert.ok(!scanned[0]!.includes(SECRET) && !scanned[0]!.includes('secret-plan') && scanned[0]!.includes('filename="0.pdf"') && scanned[0]!.includes('JVBERi0='));

  const text = Buffer.from('From: alice@x.test\r\nContent-Type: text/plain\r\n\r\nhi\r\n');
  assert.equal((await opened(store(encrypt(await signed(text), bob)))).scan, 'not-scanned');
  assert.equal(scanned.length, cases.length, 'nothing to scan: the signature is no attachment');
  const url = process.env['SECURITY_FILTER_URL']!;
  process.env['SECURITY_FILTER_URL'] = 'http://127.0.0.1:1';
  try { assert.equal((await opened(msg)).scan, 'not-scanned'); } finally { process.env['SECURITY_FILTER_URL'] = url; }
});

test('the owner of the mailbox switched the check of signatures off', async () => {
  folders['in-bob']!.mailbox.user = { smimeSettings: { verifyIncoming: false } };
  const r = await opened(store(encrypt(await signed(), bob)));
  assert.deepEqual([r.verdict.signed, r.verdict.status, !!r.verdict.skippedAt], [true, null, true]);
});

test('the certificate is judged at the arrival', async () => {
  const later = await opened(store(encrypt(await signed(), bob), 'in-bob', { createdAt: new Date(Date.now() + 800 * 86_400_000) }));
  assert.equal(later.verdict.reason, 'expired');
  assert.equal(createHash('sha256').update(alice.certDer).digest('hex'), later.verdict.certFp);
});

test('signed while the mailbox of the certificate was deactivated: not trusted; mail from before stays trusted', async () => {
  const raw = encrypt(await signed(), bob);
  const off = new Date(Date.now() - 60_000);
  await db['user']!.updateMany({ where: { id: 'alice' }, data: { active: false, deactivatedAt: off } });
  const at = async (createdAt: Date) => { const { verdict } = await opened(store(raw, 'in-bob', { createdAt })); return [verdict.status, verdict.reason]; };
  assert.deepEqual(await at(new Date()), ['valid-untrusted', 'revoked']);
  assert.deepEqual(await at(new Date(off.getTime() - 1000)), ['trusted', null]);
});

test('attachment list: the unnamed calendar part is hidden only beside a named one', () => {
  const inline = { filename: 'attachment', mimeType: 'text/calendar' };
  const file = { filename: 'invite.ics', mimeType: 'application/ics' };
  assert.deepEqual(shownAttachments([inline, file], null), [file]);
  assert.deepEqual(shownAttachments([inline], null), [inline]);
});
