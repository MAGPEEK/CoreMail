/**
 * External storage for the monthly ZIP copy (docs/backup.md 5e): another bucket, a blob container, an SFTP
 * directory or a mounted folder. Every kind does the same few things, so the copy, its check, download,
 * restore and delete are written once: upload/s3.ts sends every key that `isExternalKey` here.
 * Archives arrive encrypted; the target never needs the backup key.
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash, randomBytes } from 'node:crypto';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import ssh2 from 'ssh2';
import type { SFTPWrapper } from 'ssh2';
import { decryptPrivateKey, encryptPrivateKey, prisma } from '@coremail/storage';

export type TargetKind = 's3' | 'azure' | 'sftp' | 'folder';
/** overflow = only a copy that does not fit the main storage goes here; always = every copy. */
export type TargetMode = 'overflow' | 'always';
type Field = 'endpoint' | 'region' | 'bucket' | 'accessKey' | 'containerUrl' | 'host' | 'port' | 'user' | 'directory';

export type TargetConfig = { kind: TargetKind; mode: TargetMode; secret: string; hostKey: string } & Partial<Record<Field, string>>;

export interface CopyTarget {
  /** Stores the whole stream; a broken upload never leaves an object under `key`. */
  put(key: string, body: Readable): Promise<void>;
  /** `range.end` is exclusive. */
  get(key: string, range?: { start: number; end: number }): Promise<Readable>;
  /** null = no such object. */
  size(key: string): Promise<number | null>;
  /** A missing object is no error. */
  delete(key: string): Promise<void>;
  /** Free bytes, where the target can tell. */
  free?(): Promise<number | null>;
  close?(): void;
}

// ── Keys ──

const EXTERNAL = /^full-backup\/[^/]+\/[^/]+\.ext\//;

/** Archives of a copy on the external storage carry `.ext` after the run id; nothing else reads that part of a key. */
export const isExternalKey = (key: string | null | undefined): boolean => !!key && EXTERNAL.test(key);

/** `full-backup/<day>/<run>/…` → `full-backup/<day>/<run>.ext/…` */
export const externalKey = (key: string): string => key.replace(/^(full-backup\/[^/]+\/[^/]+)\//, '$1.ext/');

/** Keys become paths and URLs on the target: nothing that climbs out of its place. */
function safeKey(key: string): string {
  if (!key || key.startsWith('/') || /[\\\u0000-\u001f]/.test(key) || key.split('/').some((p) => p === '..' || p === '.' || p === '')) throw new Error('invalid key for the external storage');
  return key;
}

const noSuchKey = (key: string): Error => Object.assign(new Error(`NoSuchKey: object ${key} not found`), { name: 'NoSuchKey' });

async function collect(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) parts.push(chunk as Buffer);
  return Buffer.concat(parts);
}

// ── Object store API (S3-compatible bucket) ──

function s3Target(c: TargetConfig): CopyTarget {
  // path style: works with every compatible store, with or without wildcard DNS
  const client = new S3Client({ endpoint: c.endpoint!, region: c.region!, forcePathStyle: true, credentials: { accessKeyId: c.accessKey!, secretAccessKey: c.secret } });
  const at = (Key: string) => ({ Bucket: c.bucket!, Key });
  return {
    async put(key, body) {
      await new Upload({ client, params: { ...at(key), Body: body, ContentType: 'application/octet-stream' }, partSize: 10 * 1024 * 1024, leavePartsOnError: false }).done();
    },
    async get(key, r) {
      return (await client.send(new GetObjectCommand({ ...at(key), ...(r ? { Range: `bytes=${r.start}-${r.end - 1}` } : {}) }))).Body as Readable;
    },
    async size(key) {
      try {
        return (await client.send(new HeadObjectCommand(at(key)))).ContentLength ?? 0;
      } catch (err) {
        if ((err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 404) return null;
        throw err;
      }
    },
    async delete(key) { await client.send(new DeleteObjectCommand(at(key))); },
    close: () => client.destroy(),
  };
}

// ── Blob container with a shared access signature (block blobs over HTTPS) ──

const BLOCK_BYTES = 16 * 1024 * 1024; // 50,000 blocks per blob → archives up to 800 GB
const API_VERSION = '2021-08-06';

/** Cuts a stream into buffers of exactly `size` bytes (the last one shorter). */
async function* blocks(body: Readable, size: number): AsyncGenerator<Buffer> {
  let parts: Buffer[] = [];
  let have = 0;
  for await (const chunk of body) {
    parts.push(chunk as Buffer);
    have += (chunk as Buffer).length;
    while (have >= size) {
      const all = Buffer.concat(parts);
      yield all.subarray(0, size);
      parts = all.length > size ? [all.subarray(size)] : [];
      have = all.length - size;
    }
  }
  if (have) yield Buffer.concat(parts);
}

export function azureTarget(c: TargetConfig, fetchFn: typeof fetch = fetch): CopyTarget {
  const url = (key: string, query = ''): string => `${c.containerUrl}/${key.split('/').map(encodeURIComponent).join('/')}?${query ? `${query}&` : ''}${c.secret}`;
  /** One request, tried three times; errors never name the URL (it carries the signature). */
  const call = async (method: string, key: string, ok: number[], o: { query?: string; headers?: Record<string, string>; body?: Buffer | string } = {}): Promise<Response> => {
    for (let attempt = 1; ; attempt++) {
      let status: number;
      try {
        // the limit ends with the headers: an archive may take hours to read
        const stop = new AbortController();
        const timer = setTimeout(() => stop.abort(), 120_000);
        const res = await fetchFn(url(key, o.query), {
          method, redirect: 'error', signal: stop.signal,
          headers: { 'x-ms-version': API_VERSION, ...o.headers }, ...(o.body !== undefined ? { body: o.body } : {}),
        }).finally(() => clearTimeout(timer));
        if (ok.includes(res.status)) return res;
        status = res.status;
        await res.body?.cancel().catch(() => undefined);
      } catch (err) {
        if (attempt < 3) continue;
        throw new Error(`the blob storage did not answer (${(err as { cause?: { code?: string } })?.cause?.code ?? (err as Error).name})`);
      }
      if (status < 500 || attempt >= 3) throw Object.assign(new Error(`the blob storage answered ${status}`), { status, ...(status === 404 ? { name: 'NoSuchKey' } : {}) });
    }
  };
  return {
    async put(key, body) {
      const ids: string[] = [];
      for await (const block of blocks(body, BLOCK_BYTES)) {
        const id = Buffer.from(String(ids.length).padStart(6, '0')).toString('base64');
        await call('PUT', key, [201], { query: `comp=block&blockid=${encodeURIComponent(id)}`, body: block });
        ids.push(id);
      }
      // only this makes the blob appear: blocks of a broken upload are never a copy
      const list = `<?xml version="1.0" encoding="utf-8"?><BlockList>${ids.map((i) => `<Latest>${i}</Latest>`).join('')}</BlockList>`;
      await call('PUT', key, [201], { query: 'comp=blocklist', headers: { 'content-type': 'application/xml' }, body: list });
    },
    async get(key, r) {
      const res = await call('GET', key, [200, 206], r ? { headers: { 'x-ms-range': `bytes=${r.start}-${r.end - 1}` } } : {});
      return Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
    },
    async size(key) {
      try {
        return Number((await call('HEAD', key, [200])).headers.get('content-length') ?? 0);
      } catch (err) {
        if ((err as { status?: number }).status === 404) return null;
        throw err;
      }
    },
    async delete(key) { await call('DELETE', key, [202, 404]); },
  };
}

// ── SFTP ──

/** The server showed another host key than the stored one (or none is stored yet). */
export class HostKeyError extends Error {
  constructor(readonly fingerprint: string) { super('the host key of the SFTP server is not the confirmed one'); this.name = 'HostKeyError'; }
}

const NO_SUCH_FILE = 2;

function sftpTarget(c: TargetConfig): CopyTarget {
  let conn: Promise<{ client: InstanceType<typeof ssh2.Client>; sftp: SFTPWrapper }> | null = null;
  const connect = (): NonNullable<typeof conn> => new Promise((done, fail) => {
    const client = new ssh2.Client();
    let seen = '';
    client
      .on('ready', () => client.sftp((err, sftp) => {
        if (err) { client.end(); fail(err); return; }
        // a broken channel takes the connection with it: the next call opens a new one
        sftp.on('error', () => client.end()).on('close', () => client.end());
        done({ client, sftp });
      }))
      .on('error', (err) => fail(seen && seen !== c.hostKey ? new HostKeyError(seen) : err))
      .on('close', () => { conn = null; fail(new Error('the SFTP server closed the connection')); })
      .connect({
        host: c.host!, port: Number(c.port), username: c.user!, readyTimeout: 15_000, keepaliveInterval: 20_000,
        ...(c.secret.includes('PRIVATE KEY-----') ? { privateKey: c.secret } : { password: c.secret }),
        // the key is pinned: the first check shows its fingerprint, the admin confirms it, any other key is refused
        hostVerifier: (key: Buffer) => (seen = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`) === c.hostKey,
      });
  });
  // one connection for all calls (a restore reads many small ranges); a dropped one is opened again
  const open = async (): Promise<SFTPWrapper> => (await (conn ??= connect().catch((err) => { conn = null; throw err; }))).sftp;
  const at = (key: string): string => `${c.directory!.replace(/\/+$/, '')}/${key}`;
  const run = <T = void>(fn: (sftp: SFTPWrapper, cb: (err: Error | null | undefined, v?: T) => void) => void): Promise<T> =>
    open().then((sftp) => new Promise<T>((done, fail) => fn(sftp, (err, v) => (err ? fail(err) : done(v as T)))));
  const missing = (err: unknown): boolean => (err as { code?: number })?.code === NO_SUCH_FILE;
  const self: CopyTarget = {
    async put(key, body) {
      const path = at(key);
      // every folder above the file; one that exists answers with an error that says nothing
      const dirs = dirname(path).split('/');
      for (let i = 2; i <= dirs.length; i++) await run((s, cb) => s.mkdir(dirs.slice(0, i).join('/'), () => cb(null)));
      const sftp = await open();
      try {
        await pipeline(body, sftp.createWriteStream(`${path}.part`));
        await run((s, cb) => s.unlink(path, () => cb(null)));
        await run((s, cb) => s.rename(`${path}.part`, path, cb));
      } catch (err) {
        await run((s, cb) => s.unlink(`${path}.part`, () => cb(null))).catch(() => undefined);
        throw err;
      }
    },
    async get(key, r) {
      if (await self.size(key) === null) throw noSuchKey(key);
      return (await open()).createReadStream(at(key), r ? { start: r.start, end: r.end - 1 } : {});
    },
    async size(key) {
      try {
        return (await run<{ size: number }>((s, cb) => s.stat(at(key), cb))).size;
      } catch (err) {
        if (missing(err)) return null;
        throw err;
      }
    },
    async delete(key) { await run((s, cb) => s.unlink(at(key), (err) => cb(missing(err) ? null : err))); },
    close: () => { void conn?.then((x) => x.client.end(), () => undefined); conn = null; },
  };
  return self;
}

// ── Mounted folder (a network share is mounted on the host and handed in as a path) ──

/** Written into the folder when its check passed. */
const MARKER = '.coremail-copies';

function folderTarget(root: string): CopyTarget {
  const base = resolve(root);
  const at = (key: string): string => {
    const p = resolve(base, key);
    if (!p.startsWith(base + sep)) throw new Error('invalid key for the external storage');
    return p;
  };
  const self: CopyTarget = {
    async put(key, body) {
      const path = at(key);
      // a share that is not mounted leaves the empty folder of the local disk behind: no copy goes there
      if (!key.startsWith('check/') && !(await stat(resolve(base, MARKER)).catch(() => null))) throw new Error('the mounted folder does not hold the marker of its check: is the share mounted?');
      await mkdir(dirname(path), { recursive: true });
      try {
        await pipeline(body, createWriteStream(`${path}.part`));
        await rename(`${path}.part`, path);
      } catch (err) {
        await rm(`${path}.part`, { force: true }).catch(() => undefined);
        throw err;
      }
    },
    async get(key, r) {
      if (await self.size(key) === null) throw noSuchKey(key);
      return createReadStream(at(key), r ? { start: r.start, end: r.end - 1 } : {});
    },
    async size(key) {
      try {
        return (await stat(at(key))).size;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },
    async delete(key) { await rm(at(key), { force: true }); },
    async free() {
      const s = await statfs(base);
      return s.bavail * s.bsize;
    },
  };
  return self;
}

/** The mounted folder comes from the configuration only, never from a request. */
export const folderPath = (env: Record<string, string | undefined> = process.env): string | null => env['BACKUP_COPY_PATH']?.trim() || null;

export function openTarget(c: TargetConfig, env: Record<string, string | undefined> = process.env): CopyTarget {
  const target = c.kind === 's3' ? s3Target(c) : c.kind === 'azure' ? azureTarget(c) : c.kind === 'sftp' ? sftpTarget(c) : (() => {
    const path = folderPath(env);
    if (!path) throw new Error('BACKUP_COPY_PATH is not set');
    return folderTarget(path);
  })();
  // every key is checked once, here, for all kinds
  return {
    put: (key, body) => target.put(safeKey(key), body),
    get: (key, r) => target.get(safeKey(key), r),
    size: (key) => target.size(safeKey(key)),
    delete: (key) => target.delete(safeKey(key)),
    ...(target.free ? { free: () => target.free!() } : {}),
    ...(target.close ? { close: () => target.close!() } : {}),
  };
}

const CHECK_MS = 30_000;

/** Writes a small object, reads it back and deletes it. Throws with the reason; HostKeyError carries the key the server showed. */
export async function checkTarget(c: TargetConfig, env: Record<string, string | undefined> = process.env): Promise<void> {
  const target = openTarget(c, env);
  const key = `check/${randomBytes(8).toString('hex')}.tmp`;
  const data = randomBytes(64);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      (async () => {
        await target.put(key, Readable.from([data]));
        if (await target.size(key) !== data.length || !(await collect(await target.get(key, { start: 8, end: 24 }))).equals(data.subarray(8, 24))) throw new Error('the test object did not read back as it was written');
        await target.delete(key);
        if (await target.size(key) !== null) throw new Error('the test object could not be deleted');
        if (c.kind === 'folder') await writeFile(resolve(folderPath(env)!, MARKER), 'external storage for backup copies; checked\n');
      })(),
      new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error('no answer within 30 seconds')), CHECK_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
    target.close?.();
  }
}

// ── Settings ──

const FIELDS: Record<TargetKind, readonly Field[]> = {
  s3: ['endpoint', 'region', 'bucket', 'accessKey'],
  azure: ['containerUrl'],
  sftp: ['host', 'port', 'user', 'directory'],
  folder: [],
};
/** A stored secret is only ever used for the place it was entered for. */
const PLACE: Record<TargetKind, readonly Field[]> = { s3: ['endpoint', 'accessKey'], azure: ['containerUrl'], sftp: ['host', 'port', 'user'], folder: [] };
export const TARGET_KINDS = Object.keys(FIELDS) as TargetKind[];

function httpUrl(value: string, httpsOnly: boolean): boolean {
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || (!httpsOnly && u.protocol === 'http:')) && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

const VALID: Record<Field, (v: string) => boolean> = {
  endpoint: (v) => httpUrl(v, false),
  region: (v) => /^[A-Za-z0-9-]{1,40}$/.test(v),
  bucket: (v) => /^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/.test(v),
  accessKey: (v) => /^[\x21-\x7e]{1,200}$/.test(v),
  // the signature travels in the URL: never over plain HTTP
  containerUrl: (v) => httpUrl(v, true) && /^\/[a-z0-9$][a-z0-9-]{1,62}$/.test(new URL(v).pathname),
  host: (v) => /^[A-Za-z0-9.:-]{1,253}$/.test(v),
  port: (v) => /^\d{1,5}$/.test(v) && Number(v) >= 1 && Number(v) <= 65_535,
  user: (v) => /^[\x21-\x7e]{1,100}$/.test(v),
  directory: (v) => /^\/[\x20-\x7e]{0,400}$/.test(v) && !v.split('/').includes('..'),
};

/**
 * Body of PUT /settings/copy-target. Without a new `secret` the stored one is kept — only while kind and
 * place are the same (it is never sent to another address).
 */
export function parseTarget(body: unknown, stored: TargetConfig | null, env: Record<string, string | undefined> = process.env): { ok: true; config: TargetConfig } | { ok: false; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const kind = b['kind'] as TargetKind;
  if (!TARGET_KINDS.includes(kind)) return { ok: false, error: `kind must be one of ${TARGET_KINDS.join(', ')}` };
  const mode = b['mode'] ?? 'overflow';
  if (mode !== 'overflow' && mode !== 'always') return { ok: false, error: 'mode must be overflow or always' };
  const config: TargetConfig = { kind, mode, secret: '', hostKey: '' };
  for (const f of FIELDS[kind]) {
    const given = typeof b[f] === 'string' ? (b[f] as string).trim() : '';
    const v = f === 'endpoint' || f === 'containerUrl' ? given.replace(/\/+$/, '') : given || (f === 'port' ? '22' : f === 'region' ? 'us-east-1' : '');
    if (!VALID[f](v)) return { ok: false, error: `${f} is missing or not valid` };
    config[f] = v;
  }
  if (kind === 'folder') return folderPath(env) ? { ok: true, config } : { ok: false, error: 'BACKUP_COPY_PATH is not set: a folder is handed in through the configuration' };
  const samePlace = stored?.kind === kind && PLACE[kind].every((f) => stored[f] === config[f]);
  // a signature is often copied with its leading question mark
  const secret = typeof b['secret'] === 'string' ? b['secret'].trim().replace(/^\?/, kind === 'azure' ? '' : '?') : '';
  if (secret.length > 20_000 || /[\u0000-\u0008]/.test(secret)) return { ok: false, error: 'secret is not valid' };
  config.secret = secret || (samePlace ? stored.secret : '');
  if (!config.secret) return { ok: false, error: 'secret is required' };
  if (kind === 'sftp') {
    const hostKey = typeof b['hostKey'] === 'string' ? b['hostKey'] : samePlace ? stored.hostKey : '';
    if (hostKey && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(hostKey)) return { ok: false, error: 'hostKey is not valid' };
    config.hostKey = hostKey;
  }
  return { ok: true, config };
}

const CACHE_MS = 30_000;
let cached: { at: number; config: TargetConfig | null; target: CopyTarget | null } | null = null;

/** Forgets the loaded target and closes its connection. */
export function resetTargetCache(): void {
  cached?.target?.close?.();
  cached = null;
}

/** The configured target with its secret in the clear; null = none. Read again every 30 seconds (another instance may have changed it). */
export async function loadTarget(): Promise<TargetConfig | null> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.config;
  const row = await prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { copyTarget: true } });
  const raw = row?.copyTarget as (TargetConfig | null | undefined);
  // a secret that no longer decrypts (other key) must not take the storage view down: it is entered again
  const open = (s: string): string => { try { return decryptPrivateKey(s); } catch { return ''; } };
  const config = raw && TARGET_KINDS.includes(raw.kind) ? { ...raw, secret: raw.secret ? open(raw.secret) : '' } : null;
  if (cached && JSON.stringify(cached.config) === JSON.stringify(config)) cached.at = Date.now();
  else { resetTargetCache(); cached = { at: Date.now(), config, target: null }; }
  return config;
}

export async function saveTarget(config: TargetConfig | null, updatedBy: string): Promise<void> {
  const data = { copyTarget: config ? { ...config, secret: config.secret ? encryptPrivateKey(config.secret) : '' } : { kind: 'none' }, updatedBy }; // a JSON column takes no plain null; any unknown kind reads as none
  await prisma.backupSettings.upsert({ where: { id: 'singleton' }, create: { id: 'singleton', ...data } as never, update: data as never });
  resetTargetCache();
}

/** The external storage; null = none is set up. */
export async function copyTarget(): Promise<CopyTarget | null> {
  const config = await loadTarget();
  if (!config || !cached) return null;
  return cached.target ??= openTarget(config);
}

/** What the API shows: everything but the secret. */
export async function targetView(env: Record<string, string | undefined> = process.env): Promise<{ target: (Omit<TargetConfig, 'secret'> & { hasSecret: boolean }) | null; folderPath: string | null }> {
  const config = await loadTarget();
  if (!config) return { target: null, folderPath: folderPath(env) };
  const { secret, ...shown } = config;
  return { target: { ...shown, hasSecret: !!secret }, folderPath: folderPath(env) };
}
