/** External storage for the ZIP copy: keys, settings, every kind that can run without a network, and the way through upload/s3.ts. */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import ssh2 from 'ssh2';
import { jobs, resetDb, settings } from '../test-support/fake-db.js';

const { azureTarget, checkTarget, externalKey, HostKeyError, isExternalKey, openTarget, parseTarget, resetTargetCache, TargetError, targetId, targetView } = await import('./copy-target.js');
const { addressAllowed, AddressError } = await import('./target-net.js');
type TargetConfig = import('./copy-target.js').TargetConfig;
const { archiveKeyInfo } = await import('../restore/source.js');
const { deleteObject, objectSize, openBackupDownload, readPlainRange, uploadToS3 } = await import('./s3.js');
const { storageRoom } = await import('../scheduler/storage-budget.js');
const { resetCapacityCache } = await import('../scheduler/storage-detect.js');

// the helpers build a client for the main bucket before they look at the key; it is never used here
process.env['S3_ACCESS_KEY'] ??= 'test';
process.env['S3_SECRET_KEY'] ??= 'test';

const base = { mode: 'overflow', secret: '', hostKey: '' } as const;
/** The tests run on one disk and against this host: what a real target must never be. */
const local = { allowed: () => true, mounted: async () => true };
const folderId = () => targetId({ ...base, kind: 'folder' });
let dir = '';
beforeEach(async () => {
  resetDb(); resetTargetCache(); resetCapacityCache();
  dir = await mkdtemp(join(tmpdir(), 'copy-target-'));
  process.env['BACKUP_COPY_PATH'] = dir;
});

const bytes = async (s: Readable): Promise<Buffer> => { const p: Buffer[] = []; for await (const c of s) p.push(c as Buffer); return Buffer.concat(p); };

test('an external key keeps everything the rest of the code reads from a key', () => {
  const key = externalKey('full-backup/2026-03-01/run_1/anna_at_ex.test.zip', '0123456789');
  assert.equal(key, 'full-backup/2026-03-01/run_1.ext.0123456789/anna_at_ex.test.zip');
  assert.ok(!isExternalKey('full-backup/2026-03-01/run_1.ext/anna_at_ex.test.zip.enc')); // no storage named
  // the id names the place, not the secret or when it is used
  const s3 = { ...base, kind: 's3', endpoint: 'https://s3.ex.test', bucket: 'a', accessKey: 'k', secret: 's' } as const;
  assert.match(targetId(s3), /^[0-9a-f]{10}$/);
  assert.equal(targetId({ ...s3, secret: 'other', mode: 'always', accessKey: 'k2' }), targetId(s3));
  assert.notEqual(targetId({ ...s3, bucket: 'b' }), targetId(s3));
  assert.ok(isExternalKey(`${key}.enc`));
  assert.ok(!isExternalKey('full-backup/2026-03-01/run_1/anna_at_ex.test.zip.enc'));
  const info = archiveKeyInfo(`${key}.enc`);
  assert.deepEqual([info.kind, info.format, info.ownerEmailGuess, info.date?.toISOString().slice(0, 10)], ['full', 'zip', 'anna@ex.test', '2026-03-01']);
});

test('settings: every kind is checked, and a stored secret never goes to another place', () => {
  const s3 = { kind: 's3', endpoint: 'https://s3.ex.test/', bucket: 'copies', accessKey: 'AK', secret: 's3cret' };
  const first = parseTarget(s3, null);
  assert.ok(first.ok);
  assert.deepEqual({ ...first.config }, { kind: 's3', mode: 'overflow', hostKey: '', endpoint: 'https://s3.ex.test', region: 'us-east-1', bucket: 'copies', accessKey: 'AK', secret: 's3cret' });
  // unchanged place: the secret may stay away
  const again = parseTarget({ ...s3, secret: undefined, mode: 'always' }, first.config);
  assert.ok(again.ok && again.config.secret === 's3cret' && again.config.mode === 'always');
  // another endpoint or another kind: it must be entered again
  const code = (r: ReturnType<typeof parseTarget>) => (r.ok ? 'ok' : r.code);
  assert.equal(code(parseTarget({ ...s3, secret: '', endpoint: 'https://evil.ex.test' }, first.config)), 'COPY_TARGET_SECRET');
  assert.equal(code(parseTarget({ kind: 'azure', containerUrl: 'https://acc.blob.ex.test/copies' }, first.config)), 'COPY_TARGET_SECRET');
  // a value that is already ciphertext would be decrypted and sent to the address: never taken
  assert.equal(code(parseTarget({ ...s3, secret: 'enc:v1:AAAA:BBBB:CCCC' }, null)), 'COPY_TARGET_SECRET');
  assert.equal(code(parseTarget({ kind: 'azure', containerUrl: 'https://acc.blob.ex.test/copies', secret: 'enc:v1:AAAA:BBBB:CCCC' }, null)), 'COPY_TARGET_SECRET');
  // plain HTTP only when the operator allows it
  assert.equal(code(parseTarget({ ...s3, endpoint: 'http://nas.ex.test:9000' }, null, {})), 'COPY_TARGET_INSECURE');
  assert.equal(code(parseTarget({ ...s3, endpoint: 'http://nas.ex.test:9000' }, null, { BACKUP_STORAGE_ALLOW_INSECURE: 'true' })), 'ok');

  assert.ok(!parseTarget({ kind: 'ftp' }, null).ok);
  assert.ok(!parseTarget({ ...s3, endpoint: 'file:///etc' }, null).ok);
  assert.ok(!parseTarget({ ...s3, endpoint: 'https://user:pw@s3.ex.test' }, null).ok);
  // the signature travels in the URL: HTTPS only, and never as part of the address
  assert.ok(!parseTarget({ kind: 'azure', containerUrl: 'http://acc.blob.ex.test/copies', secret: 'sv=1' }, null).ok);
  // the whole SAS URL in either field is taken apart: the address that is stored never holds the signature
  for (const input of [
    { containerUrl: 'https://acc.blob.ex.test/copies?sp=rwd&sig=a%2Bb' },
    { secret: ' https://acc.blob.ex.test/copies?sp=rwd&sig=a%2Bb ' },
    { containerUrl: 'https://acc.blob.ex.test/copies/', secret: 'https://acc.blob.ex.test/copies?sp=rwd&sig=a%2Bb' },
    { containerUrl: 'https://acc.blob.ex.test/copies?sp=r&sig=old', secret: 'sp=rwd&sig=a%2Bb' },
  ]) {
    const whole = parseTarget({ kind: 'azure', ...input }, null);
    assert.deepEqual(whole.ok && [whole.config.containerUrl, whole.config.secret], ['https://acc.blob.ex.test/copies', 'sp=rwd&sig=a%2Bb'], JSON.stringify(input));
  }
  assert.ok(!parseTarget({ kind: 'azure', containerUrl: 'http://acc.blob.ex.test/copies?sv=1' }, null).ok);
  assert.ok(!parseTarget({ kind: 'azure', containerUrl: 'https://acc.blob.ex.test/?sv=1&sig=x' }, null).ok); // a signature for the account, no container
  const azure = parseTarget({ kind: 'azure', containerUrl: 'https://acc.blob.ex.test/copies', secret: '?sv=1&sig=x' }, null);
  assert.ok(azure.ok && azure.config.secret === 'sv=1&sig=x');

  const sftp = { kind: 'sftp', host: 'nas.ex.test', user: 'backup', directory: '/volume1/copies', secret: 'pw' };
  const parsed = parseTarget(sftp, null);
  assert.ok(parsed.ok && parsed.config.port === '22' && parsed.config.hostKey === '');
  assert.ok(!parseTarget({ ...sftp, directory: '/volume1/../etc' }, null).ok);
  assert.ok(!parseTarget({ ...sftp, directory: 'relative' }, null).ok);
  assert.ok(!parseTarget({ ...sftp, port: '70000' }, null).ok);
  assert.ok(!parseTarget({ ...sftp, hostKey: 'anything' }, null).ok);
  // a private key must be one the server can use: none with a passphrase, none in a format it cannot read
  const pair = ssh2.utils.generateKeyPairSync('ed25519');
  const locked = ssh2.utils.generateKeyPairSync('ed25519', { passphrase: 'pp', cipher: 'aes256-ctr', rounds: 4 });
  assert.equal(code(parseTarget({ ...sftp, secret: pair.private }, null)), 'ok');
  assert.equal(code(parseTarget({ ...sftp, secret: locked.private }, null)), 'COPY_TARGET_KEY');
  assert.equal(code(parseTarget({ ...sftp, secret: 'PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\n' }, null)), 'COPY_TARGET_KEY');
  // the server shows another key than the confirmed one: the stored password is not sent to it
  const fp = (c: string) => `SHA256:${c.repeat(43)}`;
  const confirmed = { ...(parsed as { config: TargetConfig }).config, hostKey: fp('A') };
  assert.equal(code(parseTarget({ ...sftp, secret: undefined }, confirmed)), 'ok');
  assert.equal(code(parseTarget({ ...sftp, secret: undefined, hostKey: fp('B') }, confirmed)), 'COPY_TARGET_SECRET');
  assert.equal(code(parseTarget({ ...sftp, hostKey: fp('B') }, confirmed)), 'ok');

  // a folder is handed in through the configuration, never through the request
  assert.ok(parseTarget({ kind: 'folder', directory: '/etc' }, null, { BACKUP_COPY_PATH: '/mnt/copies' }).ok);
  assert.equal((parseTarget({ kind: 'folder', directory: '/etc' }, null, { BACKUP_COPY_PATH: '/mnt/copies' }) as { config: TargetConfig }).config.directory, undefined);
  assert.ok(!parseTarget({ kind: 'folder' }, null, {}).ok);
});

test('mounted folder: write, read a range, delete; no key climbs out and no half file stays', async () => {
  const config: TargetConfig = { ...base, kind: 'folder' };
  // a folder on the disk of the system is a share that is not mounted: nothing is written, nothing is created
  const noMount = await checkTarget(config).then(() => null, (e: unknown) => e);
  assert.ok(noMount instanceof TargetError && noMount.reason === 'not-mounted');
  await assert.rejects(checkTarget(config, { BACKUP_COPY_PATH: join(dir, 'missing') }), TargetError);
  assert.deepEqual(await readdir(dir), []);
  // without the marker of a passed check nothing counts as stored, missing or deleted there
  for (const call of [() => openTarget(config).size('a/b.bin'), () => openTarget(config).delete('a/b.bin'), () => openTarget(config).get('a/b.bin')]) await assert.rejects(call(), /is the share mounted/);
  await checkTarget(config, process.env, local);
  assert.deepEqual((await readdir(dir)).sort(), ['.coremail-copies', 'check']);
  assert.deepEqual(await readdir(join(dir, 'check')), []);
  const target = openTarget(config);
  await target.put('a/b.bin', Readable.from([Buffer.from('0123456789')]));
  assert.equal(await target.size('a/b.bin'), 10);
  assert.equal((await bytes(await target.get('a/b.bin', { start: 2, end: 5 }))).toString(), '234');
  assert.ok((await target.free!())! > 0);
  for (const key of ['../x', 'a/../../x', '/etc/passwd', 'a\\..\\x', 'a//b', '']) await assert.rejects(async () => target.size(key), /invalid key/);
  // a stream that breaks leaves neither the object nor its temporary file
  const broken = new Readable({ read() { this.push(Buffer.from('half')); this.destroy(new Error('source broke')); } });
  await assert.rejects(target.put('a/c.bin', broken), /source broke/);
  assert.deepEqual(await readdir(join(dir, 'a')), ['b.bin']);
  await assert.rejects(target.get('a/none.bin'), { name: 'NoSuchKey' });
  await target.delete('a/b.bin');
  await target.delete('a/b.bin'); // twice is fine
  assert.equal(await target.size('a/b.bin'), null);
});

test('bucket: uploads carry no aws-chunked body, trailer or checksum header, small and in parts, over HTTP and HTTPS', async () => {
  const { generateSelfSignedCert } = await import('@coremail/core');
  const http = await import('node:http');
  const https = await import('node:https');
  const objects = new Map<string, Buffer>();
  const parts = new Map<number, Buffer>();
  const seen: Array<{ op: string; headers: import('node:http').IncomingHttpHeaders }> = [];
  const handler: import('node:http').RequestListener = (req, res) => void (async () => {
    const url = new URL(req.url!, 'http://s3');
    const body = await bytes(req);
    const part = Number(url.searchParams.get('partNumber'));
    seen.push({ op: `${req.method}${url.searchParams.has('uploads') ? ' start' : part ? ' part' : url.searchParams.has('uploadId') ? ' end' : ''}`, headers: req.headers });
    // kept as they arrive: chunk framing would be part of the object
    if (part) parts.set(part, body);
    else if (req.method === 'PUT') objects.set(url.pathname, body);
    else if (url.searchParams.has('uploadId')) objects.set(url.pathname, Buffer.concat([...parts].sort(([a], [b]) => a - b).map(([, b]) => b)));
    if (req.method === 'PUT') { res.setHeader('etag', '"x"').end(); return; }
    res.setHeader('content-type', 'application/xml');
    res.end(url.searchParams.has('uploads') ? '<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>' : '<CompleteMultipartUploadResult><ETag>"x"</ETag></CompleteMultipartUploadResult>');
  })();
  const cert = generateSelfSignedCert('127.0.0.1');
  const trust = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
  process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0'; // for the certificate made above
  try {
    for (const [scheme, server] of [['http', http.createServer(handler)], ['https', https.createServer({ cert: cert.certPem, key: cert.keyPem }, handler)]] as const) {
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const target = openTarget({ ...base, kind: 's3', endpoint: `${scheme}://127.0.0.1:${(server.address() as AddressInfo).port}`, region: 'eu-001', bucket: 'b', accessKey: 'k', secret: 's' }, { BACKUP_STORAGE_ALLOW_INSECURE: 'true' }, local);
      try {
        for (const [size, ops] of [[1_000, ['PUT']], [21 * 1024 * 1024, ['POST start', 'PUT part', 'PUT part', 'PUT part', 'POST end']]] as const) {
          seen.length = 0; parts.clear();
          const data = randomBytes(size);
          await target.put('a.zip.enc', Readable.from([data.subarray(0, 700), data.subarray(700)]));
          assert.deepEqual(seen.map((r) => r.op).sort(), [...ops].sort());
          assert.ok(objects.get('/b/a.zip.enc')!.equals(data), `${scheme} ${size}: the exact bytes`);
          for (const { op, headers } of seen) {
            assert.deepEqual(Object.keys(headers).filter((h) => h === 'x-amz-trailer' || h.includes('checksum')), [], `${scheme} ${op}`);
            assert.doesNotMatch(`${headers['x-amz-content-sha256']} ${headers['content-encoding']}`, /STREAMING|aws-chunked/, `${scheme} ${op}`);
          }
        }
      } finally {
        target.close!();
        server.close();
      }
    }
  } finally {
    if (trust === undefined) delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
    else process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = trust;
  }
});

/** A blob container in memory: block uploads, ranged reads, HEAD, DELETE. */
function fakeBlobs(fail: { next?: number } = {}) {
  const blobs = new Map<string, Buffer>();
  const staged = new Map<string, Buffer>();
  const seen: string[] = [];
  const fetchFn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    seen.push(`${init.method} ${url.pathname}`);
    assert.equal(url.searchParams.get('sig'), 'sign');
    assert.equal((init.headers as Record<string, string>)['x-ms-version'], '2021-08-06');
    if (fail.next) { const status = fail.next; delete fail.next; return new Response(null, { status }); }
    const key = url.pathname;
    if (init.method === 'PUT' && url.searchParams.get('comp') === 'block') { staged.set(`${key}#${url.searchParams.get('blockid')}`, init.body as Buffer); return new Response(null, { status: 201 }); }
    if (init.method === 'PUT') {
      const ids = [...String(init.body).matchAll(/<Latest>([^<]+)<\/Latest>/g)].map((m) => m[1]!);
      blobs.set(key, Buffer.concat(ids.map((i) => staged.get(`${key}#${i}`)!)));
      return new Response(null, { status: 201 });
    }
    const blob = blobs.get(key);
    if (init.method === 'DELETE') { blobs.delete(key); return new Response(null, { status: blob ? 202 : 404 }); }
    if (!blob) return new Response(null, { status: 404 });
    if (init.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': String(blob.length) } });
    const r = /bytes=(\d+)-(\d+)/.exec((init.headers as Record<string, string>)['x-ms-range'] ?? '');
    return r ? new Response(blob.subarray(Number(r[1]), Number(r[2]) + 1), { status: 206 }) : new Response(blob, { status: 200 });
  }) as typeof fetch;
  return { blobs, seen, fetchFn };
}

test('blob container: blocks first, the list makes the blob; a server error is tried again; errors never show the signature', async () => {
  const fail: { next?: number } = {};
  const { blobs, seen, fetchFn } = fakeBlobs(fail);
  const target = azureTarget({ ...base, kind: 'azure', containerUrl: 'https://acc.blob.ex.test/copies', secret: 'sv=1&sig=sign' }, fetchFn, 0);
  const data = Buffer.alloc(40 * 1024 * 1024, 7); // three blocks of 16 MB
  fail.next = 503;
  await target.put('full-backup/d/r.ext.0123456789/a b.zip.enc', Readable.from([data.subarray(0, 100), data.subarray(100)]));
  assert.deepEqual(seen.map((s) => s.split(' ')[0]), ['PUT', 'PUT', 'PUT', 'PUT', 'PUT']); // one failed block, three blocks, the list
  assert.ok(blobs.get('/copies/full-backup/d/r.ext.0123456789/a%20b.zip.enc')!.equals(data));
  assert.equal(await target.size('full-backup/d/r.ext.0123456789/a b.zip.enc'), data.length);
  assert.equal((await bytes(await target.get('full-backup/d/r.ext.0123456789/a b.zip.enc', { start: 5, end: 9 }))).length, 4);
  assert.equal(await target.size('none'), null);
  fail.next = 429; // too many requests: tried again like an error of the server
  assert.equal(await target.size('full-backup/d/r.ext.0123456789/a b.zip.enc'), data.length);
  fail.next = 403;
  const err = await target.size('x').then(() => null, (e: Error) => e);
  assert.match(err!.message, /answered 403/);
  assert.ok(!/sig|sign|blob\.ex/.test(err!.message));
  await target.delete('full-backup/d/r.ext.0123456789/a b.zip.enc');
  await target.delete('full-backup/d/r.ext.0123456789/a b.zip.enc');
  assert.equal(blobs.size, 0);
});

/** An SFTP server in memory that keeps files in a Map. */
function sftpServer(files: Map<string, Buffer>, mute: Set<string> = new Set()) {
  const { OK, NO_SUCH_FILE, EOF } = ssh2.utils.sftp.STATUS_CODE;
  const host = ssh2.utils.generateKeyPairSync('ed25519');
  return new ssh2.Server({ hostKeys: [host.private] }, (client) => {
    client
      .on('error', () => undefined) // a client that refuses the host key just leaves
      .on('authentication', (ctx) => (ctx.method === 'password' && ctx.password === 'pw' ? ctx.accept() : ctx.reject(['password'])))
      .on('ready', () => client.on('session', (accept) => accept().on('sftp', (acceptSftp) => {
        if (mute.has('SFTP')) return; // the login worked, the file channel is never opened
        const sftp = acceptSftp();
        const open: Array<{ path: string; data: Buffer[] | null }> = [];
        const handle = (h: Buffer) => open[h.readUInt32BE(0)]!;
        const stat = (id: number, path: string) => {
          const f = files.get(path);
          if (f) sftp.attrs(id, { mode: 0o100644, uid: 0, gid: 0, size: f.length, atime: 0, mtime: 0 });
          else sftp.status(id, NO_SUCH_FILE);
        };
        sftp
          .on('OPEN', (id, path, flags) => {
            const write = (flags & ssh2.utils.sftp.OPEN_MODE.WRITE) !== 0;
            if (!write && !files.has(path)) { sftp.status(id, NO_SUCH_FILE); return; }
            const h = Buffer.alloc(4);
            h.writeUInt32BE(open.push({ path, data: write ? [] : null }) - 1, 0);
            sftp.handle(id, h);
          })
          .on('WRITE', (id, h, _offset, data) => { handle(h).data!.push(Buffer.from(data)); sftp.status(id, OK); })
          .on('READ', (id, h, offset, length) => {
            if (mute.has('READ')) return; // takes the request and never answers
            const f = files.get(handle(h).path)!;
            if (offset >= f.length) sftp.status(id, EOF);
            else sftp.data(id, f.subarray(offset, offset + length));
          })
          .on('CLOSE', (id, h) => { const o = handle(h); if (o.data) files.set(o.path, Buffer.concat(o.data)); sftp.status(id, OK); })
          .on('FSTAT', (id, h) => stat(id, handle(h).path))
          .on('STAT', stat).on('LSTAT', stat)
          .on('REMOVE', (id, path) => { if (!mute.has('REMOVE')) sftp.status(id, files.delete(path) ? OK : NO_SUCH_FILE); })
          .on('RENAME', (id, from, to) => { files.set(to, files.get(from)!); files.delete(from); sftp.status(id, OK); })
          .on('MKDIR', (id) => sftp.status(id, OK));
      })));
  });
}

test('SFTP: an unconfirmed host key stops everything and is shown; the confirmed one works; another one is refused', async () => {
  const files = new Map<string, Buffer>();
  const server = sftpServer(files);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = String((server.address() as AddressInfo).port);
  const config: TargetConfig = { ...base, kind: 'sftp', host: '127.0.0.1', port, user: 'backup', directory: '/copies', secret: 'pw' };
  try {
    // this host itself, by address or by name, is never connected to
    await assert.rejects(checkTarget(config), AddressError);
    await assert.rejects(checkTarget({ ...config, host: 'localhost' }), AddressError);
    assert.throws(() => openTarget({ ...config, host: '169.254.169.254' }), AddressError);
    const first = await checkTarget(config, process.env, local).then(() => null, (e: unknown) => e);
    assert.ok(first instanceof HostKeyError && /^SHA256:[A-Za-z0-9+/]{43}$/.test(first.fingerprint));
    assert.equal(files.size, 0); // nothing was sent before the key was confirmed

    const trusted = { ...config, hostKey: first.fingerprint };
    await checkTarget(trusted, process.env, local);
    assert.equal(files.size, 0);
    const target = openTarget(trusted, process.env, local);
    await target.put('full-backup/d/r.ext.0123456789/a.zip.enc', Readable.from([Buffer.from('0123456789')]));
    assert.deepEqual([...files.keys()], ['/copies/full-backup/d/r.ext.0123456789/a.zip.enc']);
    assert.equal(await target.size('full-backup/d/r.ext.0123456789/a.zip.enc'), 10);
    assert.equal((await bytes(await target.get('full-backup/d/r.ext.0123456789/a.zip.enc', { start: 2, end: 5 }))).toString(), '234');
    await assert.rejects(target.get('none'), { name: 'NoSuchKey' });
    await target.delete('full-backup/d/r.ext.0123456789/a.zip.enc');
    await target.delete('full-backup/d/r.ext.0123456789/a.zip.enc');
    assert.equal(files.size, 0);
    target.close!();
    await assert.rejects(target.size('x'), /was closed/); // nothing connects again after close()

    await assert.rejects(checkTarget({ ...trusted, hostKey: `SHA256:${'A'.repeat(43)}` }, process.env, local), HostKeyError);
    await assert.rejects(checkTarget({ ...trusted, secret: 'wrong' }, process.env, local), (e: Error) => !(e instanceof HostKeyError));
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test('SFTP: a server that keeps the connection but does not answer a read or a delete ends both instead of holding the run', async () => {
  const key = 'full-backup/d/r.ext.0123456789/a.zip.enc';
  const files = new Map<string, Buffer>([[`/copies/${key}`, Buffer.from('0123456789')]]);
  const server = sftpServer(files, new Set(['READ', 'REMOVE']));
  const sockets = new Set<import('node:net').Socket>();
  (server as unknown as { _srv: import('node:net').Server })._srv.on('connection', (s) => sockets.add(s));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const config: TargetConfig = { ...base, kind: 'sftp', host: '127.0.0.1', port: String((server.address() as AddressInfo).port), user: 'backup', directory: '/copies', secret: 'pw' };
  const first = await checkTarget(config, process.env, local).then(() => null, (e: unknown) => e);
  assert.ok(first instanceof HostKeyError);
  const target = openTarget({ ...config, hostKey: first.fingerprint }, process.env, { ...local, idleMs: 500 });
  const started = Date.now();
  try {
    await assert.rejects(bytes(await target.get(key)), /sent no data/);
    await assert.rejects(target.delete(key), /did not answer/);
    assert.equal(await target.size(key), 10, 'the next call opens a new connection');
    // every connection that was given up is gone, and the late end of an old one never loses track of the new one
    for (let i = 0; i < 3; i++) await assert.rejects(target.delete(key), /did not answer/);
    assert.equal(await target.size(key), 10);
    target.close!();
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual([sockets.size >= 5, [...sockets].filter((s) => !s.destroyed).length], [true, 0], 'no connection stays open after close()');
    assert.ok(Date.now() - started < 15_000);
  } finally {
    target.close!();
    for (const s of sockets) s.destroy();
    server.close();
  }
});

test('SFTP: a server that takes the login but never opens the file channel ends the request too', async () => {
  const server = sftpServer(new Map(), new Set(['SFTP']));
  const sockets = new Set<import('node:net').Socket>();
  (server as unknown as { _srv: import('node:net').Server })._srv.on('connection', (s) => sockets.add(s));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const config: TargetConfig = { ...base, kind: 'sftp', host: '127.0.0.1', port: String((server.address() as AddressInfo).port), user: 'backup', directory: '/copies', secret: 'pw' };
  const first = await openTarget(config, process.env, { ...local, idleMs: 500 }).size('x').then(() => null, (e: unknown) => e);
  assert.ok(first instanceof HostKeyError);
  const target = openTarget({ ...config, hostKey: first.fingerprint }, process.env, { ...local, idleMs: 500 });
  const started = Date.now();
  try {
    await assert.rejects(target.size('full-backup/d/r.ext.0123456789/a.zip.enc'), /did not answer/);
    await assert.rejects(target.delete('full-backup/d/r.ext.0123456789/a.zip.enc'), /did not answer/);
    assert.ok(Date.now() - started < 10_000);
  } finally {
    target.close!();
    for (const s of sockets) s.destroy();
    server.close();
  }
});

test('a copy on the external storage is stored, read back, restored from and deleted through the usual helpers', async () => {
  settings.add({ id: 'singleton', copyTarget: { ...base, kind: 'folder', mode: 'always' } });
  // a folder that never passed its check (a share that is not mounted) takes no copy
  await writeFile(join(dir, 'early.zip'), 'x');
  await assert.rejects(uploadToS3(join(dir, 'early.zip'), externalKey('full-backup/2026-03-01/run0/a.zip', folderId()), 'application/zip'), /is the share mounted/);
  await checkTarget({ ...base, kind: 'folder' }, process.env, local);
  const file = join(dir, 'plain.zip');
  const plain = Buffer.from('PK-not-really-a-zip'.repeat(1000));
  await writeFile(file, plain);
  const stored = await uploadToS3(file, externalKey('full-backup/2026-03-01/run1/anna_at_ex.test.zip', folderId()), 'application/zip');
  assert.equal(stored.key, `full-backup/2026-03-01/run1.ext.${folderId()}/anna_at_ex.test.zip.enc`);
  assert.deepEqual(stored.lock, {});
  assert.ok((await objectSize(stored.key))! > plain.length); // encrypted on the target
  const dl = await openBackupDownload(stored.key);
  assert.deepEqual([dl.filename, dl.contentType], ['anna_at_ex.test.zip', 'application/zip']);
  assert.ok((await bytes(dl.stream)).equals(plain));
  assert.ok((await readPlainRange(stored.key, 19, 19)).equals(plain.subarray(19, 38)));

  // it takes no room of the main storage, and the next copy goes there too
  jobs.add({ id: 'm1', scope: 'full', status: 'COMPLETED', sizeBytes: 5_000n, progressMeta: { secondCopy: true } });
  jobs.add({ id: 'c1', scope: 'user', status: 'COMPLETED', downloadUrl: stored.key, sizeBytes: 5_000n, progressMeta: { secondCopy: true } });
  const room = await storageRoom();
  assert.equal(room.usedBytes, 0);
  assert.equal(room.copy.storedBytes, 0);
  assert.deepEqual([room.external?.kind, room.external?.id, room.external?.next, room.external?.storedBytes, (room.external?.freeBytes ?? 0) > 0], ['folder', folderId(), true, 5_000, true]);
  const { folder: _size, ...view } = await targetView(); // the free space moves between two looks
  assert.deepEqual(view, { target: { kind: 'folder', mode: 'always', hostKey: '', hasSecret: false }, folderPath: dir, elsewhere: 0, check: null, lastTransfer: null });
  assert.ok(((await targetView()).folder?.totalBytes ?? 0) > 0, 'the size of what lies at the path is shown, so a share that is not mounted is seen');

  // a copy of another external storage is never read from this one, and never "deleted" on it: its job keeps naming it
  const other = stored.key.replace(folderId(), '0123456789');
  jobs.add({ id: 'c0', scope: 'user', status: 'COMPLETED', downloadUrl: other, sizeBytes: 1n });
  await assert.rejects(objectSize(other), /nicht mehr eingerichtet/);
  await assert.rejects(deleteObject(other), /nicht mehr eingerichtet/);
  assert.equal((await targetView()).elsewhere, 1);

  await deleteObject(stored.key);
  assert.equal(await objectSize(stored.key), null);
  // the target was removed: reading and deleting both say so
  settings.rows[0]!['copyTarget'] = { kind: 'none' }; // what removing it stores
  resetTargetCache();
  await assert.rejects(objectSize(stored.key), /nicht mehr eingerichtet/);
  await assert.rejects(deleteObject(stored.key), /nicht mehr eingerichtet/);
  assert.equal((await targetView()).elsewhere, 2);
  assert.equal((await storageRoom()).external, null);
  await rm(dir, { recursive: true, force: true });
});

test('addresses: never this host, a link-local address or a metadata service; a private network stays allowed', () => {
  for (const ip of ['127.0.0.1', '127.8.8.8', '::1', '0.0.0.0', '169.254.169.254', 'fe80::1', '::ffff:127.0.0.1', '100.100.100.200', 'fd00:ec2::254', 'not-an-ip']) assert.equal(addressAllowed(ip), false, ip);
  // an IPv4 address written as IPv6: IPv4-compatible, IPv4-mapped (both forms), NAT64 and 6to4
  for (const ip of ['::127.0.0.1', '::7f00:1', '::ffff:0:127.0.0.1', '::ffff:0:7f00:1', '::ffff:7f00:1', '64:ff9b::7f00:1', '64:ff9b::169.254.169.254', '2002:7f00:1::', '2002:a9fe:a9fe::1', '64:ff9b:1::7f00:1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', 'fec0::1']) assert.equal(addressAllowed(ip), false, ip);
  for (const ip of ['::10.0.0.5', '64:ff9b::c0a8:114', '2002:c0a8:114::1', '::ffff:10.0.0.5']) assert.equal(addressAllowed(ip), true, ip);
  for (const ip of ['10.0.0.5', '192.168.1.20', '172.16.3.4', 'fd12:3456::1', '203.0.113.7', '2001:db8::1']) assert.equal(addressAllowed(ip), true, ip);
  const s3 = { ...base, kind: 's3', region: 'r', bucket: 'b', accessKey: 'k', secret: 's' } as const;
  assert.throws(() => openTarget({ ...s3, endpoint: 'https://127.0.0.1:9000' }), AddressError);
  assert.throws(() => openTarget({ ...s3, endpoint: 'https://[::1]:9000' }), AddressError);
  assert.throws(() => openTarget({ ...base, kind: 'azure', containerUrl: 'https://169.254.169.254/c', secret: 'sv=1' }), AddressError);
  // a stored plain-HTTP address is refused again once the operator no longer allows it
  assert.throws(() => openTarget({ ...s3, endpoint: 'http://10.0.0.5:9000' }, {}), /only reached over HTTPS/);
  openTarget({ ...s3, endpoint: 'http://10.0.0.5:9000' }, { BACKUP_STORAGE_ALLOW_INSECURE: 'true' }).close!();
});
