/**
 * External storage for the monthly ZIP copy (docs/backup.md 5e): another bucket, a blob container, an SFTP
 * directory or a mounted folder. Every kind does the same few things, so the copy, its check, download,
 * restore and delete are written once: upload/s3.ts sends every key that `isExternalKey` here.
 * Archives arrive encrypted; the target never needs the backup key.
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { access, constants, mkdir, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { basename, dirname, resolve, sep } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash, randomBytes } from 'node:crypto';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import ssh2 from 'ssh2';
import type { SFTPWrapper } from 'ssh2';
import { decryptPrivateKey, encryptPrivateKey, isEncryptedPrivateKey, prisma } from '@coremail/storage';
import { addressAllowed, assertHost, guardedFetch, guardedLookup, resolveHost, type AddressRule } from './target-net.js';

export type TargetKind = 's3' | 'azure' | 'sftp' | 'folder';
/** overflow = only a copy that does not fit the main storage goes here; always = every copy. */
export type TargetMode = 'overflow' | 'always';
type Field = 'endpoint' | 'region' | 'bucket' | 'accessKey' | 'containerUrl' | 'host' | 'port' | 'user' | 'directory' | 'sizeGb';

/** `placedAt`: since when the storage is at this place (set when it is saved; a new secret or mode keeps it). */
export type TargetConfig = { kind: TargetKind; mode: TargetMode; secret: string; hostKey: string; placedAt?: string } & Partial<Record<Field, string>>;

export interface CopyTarget {
  /** Stores the whole stream; a broken upload never leaves an object under `key`. */
  put(key: string, body: Readable): Promise<void>;
  /** `range.end` is exclusive. */
  get(key: string, range?: { start: number; end: number }): Promise<Readable>;
  /** null = no such object. */
  size(key: string): Promise<number | null>;
  /** A missing object is no error. */
  delete(key: string): Promise<void>;
  /** Its requests end by themselves when the connection stands still (the caller watches the others). */
  ownLimits?: true;
  /** Free bytes, where the target can tell. */
  free?(): Promise<number | null>;
  close?(): void;
  /** Size and time of the last change; null = no such object. Only kinds that can hold all backups have it. */
  head?(key: string): Promise<{ size: number; modified: Date } | null>;
  /**
   * The objects whose key starts with `prefix`, a page at a time, in an order that stays the same. `shallow` = only
   * down to the next `/`; what lies deeper comes as `prefixes`. `after` = the `next` of the page before,
   * `startAfter` = a key to go on behind.
   */
  list?(prefix: string, o?: { shallow?: boolean; after?: string; startAfter?: string }): Promise<ListPage>;
}

export interface ListPage { items: Array<{ key: string; size: number; modified: Date }>; prefixes: string[]; next?: string }
/** A target that can hold all backups, not only copies (upload/target-store.ts). */
export type StoreTarget = CopyTarget & Required<Pick<CopyTarget, 'head' | 'list'>>;

/** What tests replace: which addresses may be connected to, and whether a folder is a mount of its own. */
export interface TargetDeps {
  allowed?: AddressRule; mounted?: (path: string) => Promise<boolean>; idleMs?: number; /** least time between two checks on demand */ checkGapMs?: number;
  /** All backups lie on the storage or move there: a folder must hold the marker of its first check, and no check writes it anew. */
  inUse?: boolean;
}

/** A target that answers but cannot be used as it is; `reason` is what the admin is told. */
export class TargetError extends Error {
  constructor(readonly reason: 'versioned' | 'not-mounted' | 'broken' | 'elsewhere', message: string) { super(message); this.name = 'TargetError'; }
}

// ── Keys ──

const EXTERNAL = /^full-backup\/[^/]+\/[^/]+\.ext\.([0-9a-f]{10})\//;

/** Archives of a copy on the external storage carry `.ext.<id of the storage>` after the run id; nothing else reads that part of a key. */
export const isExternalKey = (key: string | null | undefined): boolean => !!key && EXTERNAL.test(key);

/** `full-backup/<day>/<run>/…` → `full-backup/<day>/<run>.ext.<id>/…` */
export const externalKey = (key: string, id: string): string => key.replace(/^(full-backup\/[^/]+\/[^/]+)\//, `$1.ext.${id}/`);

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

/**
 * The stream, ended with an error when no byte comes for `ms`: the limit of the client stops watching once the
 * headers are there, and a storage that falls silent in the middle of an object would hold its reader for ever.
 * A reader that takes nothing for that long ends it too.
 */
export function withIdleLimit(src: Readable, ms: number): Readable {
  const out = new PassThrough();
  let timer: NodeJS.Timeout | undefined;
  const arm = (): void => { clearTimeout(timer); timer = setTimeout(() => src.destroy(new Error(`the storage sent no data for ${Math.round(ms / 1000)} seconds`)), ms); };
  arm();
  src.on('data', arm);
  void pipeline(src, out).catch(() => undefined).finally(() => clearTimeout(timer)); // the error reaches the reader through `out`
  return out;
}

function s3ClientOf(c: TargetConfig, allowed: AddressRule, idleMs = 300_000, maxAttempts?: number): S3Client {
  const lookup = guardedLookup(allowed) as never;
  // path style: works with every compatible store, with or without wildcard DNS
  return new S3Client({
    endpoint: c.endpoint!, region: c.region!, forcePathStyle: true, credentials: { accessKeyId: c.accessKey!, secretAccessKey: c.secret }, ...(maxAttempts ? { maxAttempts } : {}),
    // older S3 layers do not know the CRC32 checksums the SDK adds by default (headers here, a trailer for a stream);
    // every archive is read back and compared after its upload anyway
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    // socketTimeout: a connection that stands still for five minutes ends its request (upload, read, HEAD, DELETE), so a
    // storage that hangs never holds a run for ever. (requestTimeout alone only logs a warning.)
    requestHandler: { httpsAgent: new HttpsAgent({ lookup, keepAlive: true }), httpAgent: new HttpAgent({ lookup, keepAlive: true }), connectionTimeout: 15_000, socketTimeout: idleMs },
  });
}

function s3Target(c: TargetConfig, allowed: AddressRule, idleMs = 300_000): CopyTarget {
  const client = s3ClientOf(c, allowed, idleMs);
  const at = (Key: string) => ({ Bucket: c.bucket!, Key });
  return {
    ownLimits: true,
    async put(key, body) {
      const out = await new Upload({ client, params: { ...at(key), Body: body, ContentType: 'application/octet-stream' }, partSize: 10 * 1024 * 1024, leavePartsOnError: false }).done();
      // a bucket that keeps versions only hides a deleted copy: every old copy would stay and be paid for
      if (out.VersionId && out.VersionId !== 'null') {
        await client.send(new DeleteObjectCommand({ ...at(key), VersionId: out.VersionId })).catch(() => undefined);
        throw new TargetError('versioned', 'the bucket keeps versions of its objects: a deleted copy would stay');
      }
    },
    async get(key, r) {
      return withIdleLimit((await client.send(new GetObjectCommand({ ...at(key), ...(r ? { Range: `bytes=${r.start}-${r.end - 1}` } : {}) }))).Body as Readable, idleMs);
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

const XML_NAMES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const xmlText = (s: string): string => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => XML_NAMES[e]!);

export function azureTarget(c: TargetConfig, fetchFn: typeof fetch, pauseMs = 1_000): StoreTarget {
  // key '' = the container itself (its listing)
  const url = (key: string, query = ''): string => `${c.containerUrl}${key ? `/${key.split('/').map(encodeURIComponent).join('/')}` : ''}?${query ? `${query}&` : ''}${c.secret}`;
  /** One request, tried three times; errors never name the URL (it carries the signature). */
  const call = async (method: string, key: string, ok: number[], o: { query?: string; headers?: Record<string, string>; body?: Buffer | string } = {}): Promise<Response> => {
    for (let attempt = 1; ; attempt++) {
      let status: number;
      try {
        const res = await fetchFn(url(key, o.query), { method, redirect: 'error', headers: { 'x-ms-version': API_VERSION, ...o.headers }, ...(o.body !== undefined ? { body: o.body } : {}) });
        if (ok.includes(res.status)) return res;
        status = res.status;
        await res.body?.cancel().catch(() => undefined);
      } catch (err) {
        if (attempt < 3) continue;
        throw new Error(`the blob storage did not answer (${(err as { cause?: { code?: string } })?.cause?.code ?? (err as Error).name})`);
      }
      // too many requests and a request that took too long are worth another try, like an error of the server
      if ((status < 500 && status !== 408 && status !== 429) || attempt >= 3) throw Object.assign(new Error(`the blob storage answered ${status}`), { status, ...(status === 404 ? { name: 'NoSuchKey' } : {}) });
      await new Promise((go) => setTimeout(go, pauseMs * attempt));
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
    async head(key) {
      try {
        const h = (await call('HEAD', key, [200])).headers;
        return { size: Number(h.get('content-length') ?? 0), modified: new Date(h.get('last-modified') ?? 0) };
      } catch (err) {
        if ((err as { status?: number }).status === 404) return null;
        throw err;
      }
    },
    async list(prefix, o = {}) {
      const page = async (marker?: string): Promise<ListPage> => {
        const query = ['restype=container', 'comp=list', 'maxresults=1000', ...(prefix ? [`prefix=${encodeURIComponent(prefix)}`] : []), ...(o.shallow ? ['delimiter=%2F'] : []), ...(marker ? [`marker=${encodeURIComponent(marker)}`] : [])].join('&');
        const res = await call('GET', '', [200], { query });
        const xml = await res.text();
        if (xml.length > 8 * 1024 * 1024 || !xml.includes('</EnumerationResults>')) throw new Error('the blob storage sent a listing that cannot be read');
        const one = (part: string, tag: string): string | undefined => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(part)?.[1];
        const items = [...xml.matchAll(/<Blob>(.*?)<\/Blob>/gs)].map((m) => {
          const [name, size] = [one(m[1]!, 'Name'), one(m[1]!, 'Content-Length')];
          if (name === undefined || size === undefined) throw new Error('the blob storage sent a listing that cannot be read');
          return { key: xmlText(name), size: Number(size), modified: new Date(one(m[1]!, 'Last-Modified') ?? 0) };
        });
        const next = one(xml, 'NextMarker');
        return { items, prefixes: [...xml.matchAll(/<BlobPrefix>\s*<Name>([^<]*)<\/Name>\s*<\/BlobPrefix>/g)].map((m) => xmlText(m[1]!)), ...(next ? { next } : {}) };
      };
      if (o.startAfter === undefined) return page(o.after);
      // the container cannot start behind a key: its pages are read from the first one, and what comes before is left out
      for (let marker: string | undefined; ;) {
        const p = await page(marker);
        const items = p.items.filter((i) => i.key > o.startAfter!);
        if (items.length || p.prefixes.length || !p.next) return { ...p, items };
        marker = p.next;
      }
    },
  };
}

// ── SFTP ──

/** The server showed another host key than the stored one (or none is stored yet). */
export class HostKeyError extends Error {
  constructor(readonly fingerprint: string) { super('the host key of the SFTP server is not the confirmed one'); this.name = 'HostKeyError'; }
}

const NO_SUCH_FILE = 2;

/** A private key (PEM, OpenSSH or PuTTY format) and not a password. */
const isPrivateKey = (secret: string): boolean => /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|^PuTTY-User-Key-File-/.test(secret);

function sftpTarget(c: TargetConfig, allowed: AddressRule, idleMs = 300_000): CopyTarget {
  let conn: Promise<{ client: InstanceType<typeof ssh2.Client>; sftp: SFTPWrapper }> | null = null;
  let closed = false;
  const connect = async (gone: () => void): Promise<Awaited<NonNullable<typeof conn>>> => {
    const address = await resolveHost(c.host!, allowed);
    return new Promise((done, fail) => {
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
      .on('close', () => { gone(); fail(new Error('the SFTP server closed the connection')); })
      .connect({
        host: address, port: Number(c.port), username: c.user!, readyTimeout: 15_000, keepaliveInterval: 20_000,
        ...(isPrivateKey(c.secret) ? { privateKey: c.secret } : { password: c.secret }),
        // the key is pinned: the first check shows its fingerprint, the admin confirms it, any other key is refused
        hostVerifier: (key: Buffer) => (seen = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`) === c.hostKey,
      });
    });
  };
  // one connection for all calls (a restore reads many small ranges); a dropped one is opened again — never after close()
  const open = async (): Promise<SFTPWrapper> => {
    if (closed) throw new Error('the connection to the SFTP server was closed');
    if (!conn) {
      // a late "close" of a connection that was given up must not forget the one opened after it
      const forget = (): void => { if (conn === mine) conn = null; };
      const mine: ReturnType<typeof connect> = connect(forget).catch((err) => { forget(); throw err; });
      conn = mine;
    }
    return (await conn).sftp;
  };
  const at = (key: string): string => `${c.directory!.replace(/\/+$/, '')}/${key}`;
  // A server that keeps the connection alive but does not answer a request would hold its caller for ever: after a
  // minute the request fails and the connection is given up (the next call opens a new one).
  const opMs = Math.min(idleMs, 60_000);
  const run = <T = void>(fn: (sftp: SFTPWrapper, cb: (err: Error | null | undefined, v?: T) => void) => void): Promise<T> =>
    new Promise<T>((done, fail) => {
      // from before the connection is opened: a server that takes the login and never opens the channel counts too
      const timer = setTimeout(() => {
        const dead = conn;
        conn = null;
        void dead?.then((x) => x.client.destroy(), () => undefined); // it does not answer: no polite goodbye to wait for
        fail(new Error(`the SFTP server did not answer within ${Math.round(opMs / 1000)} seconds`));
      }, opMs);
      open().then((sftp) => fn(sftp, (err, v) => { clearTimeout(timer); if (err) fail(err); else done(v as T); }), (err: unknown) => { clearTimeout(timer); fail(err); });
    });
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
      return withIdleLimit((await open()).createReadStream(at(key), r ? { start: r.start, end: r.end - 1 } : {}), idleMs);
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
    close: () => { closed = true; void conn?.then((x) => x.client.end(), () => undefined); conn = null; },
  };
  return self;
}

// ── Mounted folder (a network share is mounted on the host and handed in as a path) ──

/** Written into the folder when its check passed. */
const MARKER = '.coremail-copies';

/** The look at the folder that has not answered yet: no second one is started beside it (a dead share holds a thread each). */
let freePending: Promise<unknown> | null = null;

const FOLDER_PAGE = 5_000;

function folderTarget(root: string): StoreTarget {
  const base = resolve(root);
  const at = (key: string): string => {
    const p = resolve(base, key);
    if (!p.startsWith(base + sep)) throw new Error('invalid key for the external storage');
    return p;
  };
  /**
   * A share that is not mounted leaves the empty folder of the local disk behind: no copy goes there, and none
   * counts as read, missing or deleted there. Only the check itself works before the marker exists.
   */
  const mounted = async (key: string): Promise<void> => {
    if (!key.startsWith('check/') && !(await stat(resolve(base, MARKER)).catch(() => null))) throw new TargetError('not-mounted', 'the mounted folder does not hold the marker of its check: is the share mounted?');
  };
  const self: StoreTarget = {
    async head(key) {
      await mounted(key);
      const s = await stat(at(key)).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null; throw err; });
      return s?.isFile() ? { size: s.size, modified: s.mtime } : null;
    },
    /** Order: name by name within a folder, a folder with all that lies below it at the place of its name. */
    async list(prefix, o = {}) {
      await mounted(prefix || MARKER);
      if (/[\\\u0000-\u001f]/.test(prefix) || prefix.split('/').some((p) => p === '..' || p === '.')) throw new Error('invalid key for the external storage');
      const out: ListPage = { items: [], prefixes: [] };
      const from = (o.after ?? o.startAfter)?.split('/') ?? null;
      /** false = the page is full. */
      const walk = async (dir: string, rel: string, behind: string[] | null, depth: number): Promise<boolean> => {
        const names = (await readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return []; throw err; }))
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const e of names) {
          const start = behind?.[depth];
          if (start !== undefined && e.name < start) continue;
          const same = start !== undefined && e.name === start;
          const key = rel + e.name;
          if (e.isDirectory()) {
            if (same && depth === behind!.length - 1) continue;
            const below = `${key}/`;
            if (below.startsWith(prefix)) {
              // the folder that IS the prefix is looked into; the folders below it are what a shallow listing names
              if (o.shallow && below !== prefix) { out.prefixes.push(below); continue; }
            } else if (!prefix.startsWith(below)) continue;
            if (!(await walk(resolve(dir, e.name), below, same ? behind : null, depth + 1))) return false;
          } else if (e.isFile() && !same && key.startsWith(prefix) && !e.name.endsWith('.part') && key !== MARKER) {
            // gone since the listing; a file that is there but cannot be read is an error, not "no such backup"
            const s = await stat(resolve(dir, e.name)).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return null; throw err; });
            if (!s) continue;
            out.items.push({ key, size: s.size, modified: s.mtime });
            if (!o.shallow && out.items.length >= FOLDER_PAGE) { out.next = key; return false; }
          }
        }
        return true;
      };
      await walk(base, '', from, 0);
      return out;
    },
    async put(key, body) {
      const path = at(key);
      await mounted(key);
      // a recursive mkdir on a read-only share says ENOENT, not EROFS: the check asks first
      if (key.startsWith('check/')) await access(base, constants.W_OK);
      await mkdir(dirname(path), { recursive: true });
      // a name of its own: two writers of one key (a backup and the move) never share a half-written file
      // shortcut: a process that dies here leaves its .part file behind (never listed), sweep old ones if that adds up
      const part = `${path}.${randomBytes(6).toString('hex')}.part`;
      try {
        // flush: on the share before it is read back, not only in the cache of this host
        await pipeline(body, createWriteStream(part, { flush: true }));
        await rename(part, path);
      } catch (err) {
        await rm(part, { force: true }).catch(() => undefined);
        throw err;
      }
    },
    async get(key, r) {
      if (await self.size(key) === null) throw noSuchKey(key);
      return createReadStream(at(key), r ? { start: r.start, end: r.end - 1 } : {});
    },
    async size(key) {
      await mounted(key);
      try {
        return (await stat(at(key))).size;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },
    async delete(key) {
      await mounted(key);
      await rm(at(key), { force: true });
      // a job names the unfinished upload of a copy as <key>.part; it is written as <key>.<random>.part
      if (key.endsWith('.part')) {
        const [dir, name] = [dirname(at(key)), basename(key).slice(0, -'part'.length)];
        for (const f of await readdir(dir).catch(() => [])) if (f.startsWith(name) && /^[0-9a-f]{12}\.part$/.test(f.slice(name.length))) await rm(resolve(dir, f), { force: true });
      }
    },
    async free() {
      if (freePending) return null;
      const work = statfs(base);
      const pending = freePending = work.catch(() => undefined).finally(() => { if (freePending === pending) freePending = null; });
      const s = await work;
      return s.bavail * s.bsize;
    },
  };
  return self;
}

/** The mounted folder comes from the configuration only, never from a request. */
export const folderPath = (env: Record<string, string | undefined> = process.env): string | null => env['BACKUP_COPY_PATH']?.trim() || null;

/** Plain HTTP to an S3-compatible storage only with BACKUP_STORAGE_ALLOW_INSECURE=true (a store in the own network without a certificate). */
export const insecureAllowed = (env: Record<string, string | undefined> = process.env): boolean => env['BACKUP_STORAGE_ALLOW_INSECURE'] === 'true';

/** Identifies the place the copies lie at (not the secret, not when it is used): part of every key stored there. */
export function targetId(c: TargetConfig, env: Record<string, string | undefined> = process.env): string {
  const place = c.kind === 's3' ? [c.endpoint, c.bucket] : c.kind === 'azure' ? [c.containerUrl] : c.kind === 'sftp' ? [c.host, c.port, c.user, c.directory] : [folderPath(env)];
  return createHash('sha256').update([c.kind, ...place].join('\n')).digest('hex').slice(0, 10);
}

export function openTarget(c: TargetConfig, env: Record<string, string | undefined> = process.env, deps: TargetDeps = {}): CopyTarget {
  const allowed = deps.allowed ?? addressAllowed;
  if (c.kind === 's3' && !httpUrl(c.endpoint!, !insecureAllowed(env))) throw new Error('the external storage is only reached over HTTPS');
  if (c.kind !== 'folder') assertHost(c.kind === 'sftp' ? c.host! : new URL(c.kind === 's3' ? c.endpoint! : c.containerUrl!).hostname, allowed);
  const target = c.kind === 's3' ? s3Target(c, allowed, deps.idleMs) : c.kind === 'azure' ? { ...azureTarget(c, guardedFetch(allowed)), ownLimits: true as const } : c.kind === 'sftp' ? sftpTarget(c, allowed, deps.idleMs) : (() => {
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
    ...(target.head && target.list ? { head: (key: string) => target.head!(safeKey(key)), list: (prefix: string, o?: Parameters<NonNullable<CopyTarget['list']>>[1]) => target.list!(prefix, o) } : {}),
    ...(target.ownLimits ? { ownLimits: true as const } : {}),
    ...(target.free ? { free: () => target.free!() } : {}),
    ...(target.close ? { close: () => target.close!() } : {}),
  };
}

/** The kinds that can hold all backups: they list what they hold. SFTP has no listing that could be trusted for millions of objects. */
export const STORE_KINDS: readonly TargetKind[] = ['s3', 'azure', 'folder'];

/** The bucket of an S3-compatible target with a client of its own, for all backups (upload/s3.ts); the same rules as for copies. */
export function targetBucket(c: TargetConfig, env: Record<string, string | undefined> = process.env, deps: TargetDeps = {}, maxAttempts?: number): { client: S3Client; bucket: string } {
  const allowed = deps.allowed ?? addressAllowed;
  if (c.kind !== 's3' || !httpUrl(c.endpoint!, !insecureAllowed(env))) throw new Error('the external storage is only reached over HTTPS');
  assertHost(new URL(c.endpoint!).hostname, allowed);
  return { client: s3ClientOf(c, allowed, deps.idleMs, maxAttempts), bucket: c.bucket! };
}

const CHECK_MS = 30_000;

/** A folder on the disk of the system itself is no mount: a share that is not mounted looks exactly like that. */
const ownMount = async (path: string): Promise<boolean> => (await stat(path)).dev !== (await stat('/')).dev;

/** Writes a small object, reads it back and deletes it. Throws with the reason; HostKeyError carries the key the server showed. */
export async function checkTarget(c: TargetConfig, env: Record<string, string | undefined> = process.env, deps: TargetDeps = {}, steps: Pick<TargetCheck, 'write' | 'read' | 'delete'> = { write: null, read: null, delete: null }): Promise<void> {
  // before anything is written: the folder is never created and never marked on the local disk
  if (c.kind === 'folder' && !(await (deps.mounted ?? ownMount)(resolve(folderPath(env) ?? '')).catch(() => false))) throw new TargetError('not-mounted', 'the folder does not exist or is no mount of its own');
  // A share that is not mounted is an empty folder of the server (in a container it even looks like a mount of its
  // own). While the backups lie there, a check must not make that folder pass for the share by writing the marker.
  if (c.kind === 'folder' && deps.inUse && !(await stat(resolve(folderPath(env)!, MARKER)).catch(() => null))) throw new TargetError('not-mounted', 'the folder does not hold the marker of its check: is the share mounted?');
  const target = openTarget(c, env, deps);
  const key = `check/${randomBytes(8).toString('hex')}.tmp`;
  const data = randomBytes(64);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      (async () => {
        steps.write = false;
        await target.put(key, Readable.from([data]));
        steps.write = true;
        steps.read = false;
        if (await target.size(key) !== data.length || !(await collect(await target.get(key, { start: 8, end: 24 }))).equals(data.subarray(8, 24))) throw new TargetError('broken', 'the test object did not read back as it was written');
        steps.read = true;
        steps.delete = false;
        await target.delete(key);
        if (await target.size(key) !== null) throw new TargetError('broken', 'the test object could not be deleted');
        steps.delete = true;
        if (c.kind === 'folder' && !deps.inUse) await writeFile(resolve(folderPath(env)!, MARKER), 'external storage for backup copies; checked\n');
      })(),
      new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error('no answer within 30 seconds')), CHECK_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
    // the test object goes after a failure too: two tries, a few seconds at most; after close() nothing connects again
    let wait: NodeJS.Timeout | undefined;
    await Promise.race([target.delete(key).catch(() => target.delete(key)).catch(() => undefined), new Promise((go) => { wait = setTimeout(go, 5_000); })]);
    clearTimeout(wait);
    target.close?.();
  }
}

// ── Settings ──

const FIELDS: Record<TargetKind, readonly Field[]> = {
  // sizeGb: the size an admin has booked, for storages whose protocol tells none; may be left out
  s3: ['endpoint', 'region', 'bucket', 'accessKey', 'sizeGb'],
  azure: ['containerUrl', 'sizeGb'],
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

const VALID: Record<Field, (v: string, insecure: boolean) => boolean> = {
  endpoint: (v, insecure) => httpUrl(v, !insecure),
  region: (v) => /^[A-Za-z0-9-]{1,40}$/.test(v),
  bucket: (v) => /^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/.test(v),
  accessKey: (v) => /^[\x21-\x7e]{1,200}$/.test(v),
  // the signature travels in the URL: never over plain HTTP
  containerUrl: (v) => httpUrl(v, true) && /^\/[a-z0-9$][a-z0-9-]{1,62}$/.test(new URL(v).pathname),
  host: (v) => /^[A-Za-z0-9.:-]{1,253}$/.test(v),
  port: (v) => /^\d{1,5}$/.test(v) && Number(v) >= 1 && Number(v) <= 65_535,
  user: (v) => /^[\x21-\x7e]{1,100}$/.test(v),
  directory: (v) => /^\/[\x20-\x7e]{0,400}$/.test(v) && !v.split('/').includes('..'),
  sizeGb: (v) => /^[1-9]\d{0,6}$/.test(v),
};

/** The booked size in bytes; null = not entered. */
export const bookedBytes = (t: TargetConfig | null): number | null => (t?.sizeGb ? Number(t.sizeGb) * 1024 ** 3 : null);

export type TargetInputCode = 'COPY_TARGET_INVALID' | 'COPY_TARGET_INSECURE' | 'COPY_TARGET_SECRET' | 'COPY_TARGET_KEY';

/**
 * Body of PUT /settings/copy-target. Without a new `secret` the stored one is kept — only while kind and
 * place are the same (it is never sent to another address).
 */
export function parseTarget(body: unknown, stored: TargetConfig | null, env: Record<string, string | undefined> = process.env): { ok: true; config: TargetConfig } | { ok: false; code: TargetInputCode; error: string } {
  const bad = (code: TargetInputCode, error: string) => ({ ok: false as const, code, error });
  let b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const kind = b['kind'] as TargetKind;
  if (kind === 'azure') {
    // The whole "SAS URL" (address?signature) is what is usually at hand, pasted into either field: it is taken
    // apart, so the stored address never carries the signature.
    const parts = (v: unknown): [string, string] | null => {
      const m = typeof v === 'string' ? /^\s*(https?:\/\/[^?\s]+)\?(\S+)\s*$/.exec(v) : null;
      return m ? [m[1]!, m[2]!] : null;
    };
    const address = parts(b['containerUrl']);
    const signature = parts(b['secret']);
    const blank = (v: unknown): boolean => typeof v !== 'string' || !v.trim();
    if (address) b = { ...b, containerUrl: address[0], ...(blank(b['secret']) ? { secret: address[1] } : {}) };
    if (signature) b = { ...b, secret: signature[1], ...(blank(b['containerUrl']) ? { containerUrl: signature[0] } : {}) };
  }
  if (!TARGET_KINDS.includes(kind)) return bad('COPY_TARGET_INVALID', 'Die Art des Speichers fehlt oder ist unbekannt');
  const mode = b['mode'] ?? 'overflow';
  if (mode !== 'overflow' && mode !== 'always') return bad('COPY_TARGET_INVALID', 'Die Angabe, wann der Speicher genutzt wird, ist ungültig');
  const config: TargetConfig = { kind, mode, secret: '', hostKey: '' };
  for (const f of FIELDS[kind]) {
    // the booked size may come as a JSON number; one that is no whole number fails below instead of being dropped
    const raw = f === 'sizeGb' && typeof b[f] === 'number' ? String(b[f]) : b[f];
    const given = typeof raw === 'string' ? raw.trim() : '';
    if (f === 'sizeGb' && !given) continue;
    const v = f === 'endpoint' || f === 'containerUrl' ? given.replace(/\/+$/, '') : given || (f === 'port' ? '22' : f === 'region' ? 'us-east-1' : '');
    if (f === 'endpoint' && !insecureAllowed(env) && v.startsWith('http://') && VALID[f](v, true)) return bad('COPY_TARGET_INSECURE', 'Die Adresse muss mit https:// beginnen');
    if (!VALID[f](v, insecureAllowed(env))) return bad('COPY_TARGET_INVALID', `Die Angabe „${f}“ fehlt oder ist ungültig`);
    config[f] = v;
  }
  if (kind === 'folder') return folderPath(env) ? { ok: true, config } : bad('COPY_TARGET_INVALID', 'BACKUP_COPY_PATH ist nicht gesetzt: Ein Ordner wird über die Konfiguration des Servers eingebunden');
  const samePlace = stored?.kind === kind && PLACE[kind].every((f) => stored[f] === config[f]);
  // a signature is often copied with its leading question mark
  const secret = typeof b['secret'] === 'string' ? b['secret'].trim().replace(/^\?/, kind === 'azure' ? '' : '?') : '';
  // a value that already looks encrypted would be stored as it is and decrypted on use: never taken (it could be the ciphertext of another secret)
  if (secret.length > 20_000 || /[\u0000-\u0008]/.test(secret) || isEncryptedPrivateKey(secret)) return bad('COPY_TARGET_SECRET', 'Das Geheimnis ist ungültig');
  config.secret = secret || (samePlace ? stored.secret : '');
  if (!config.secret) return bad('COPY_TARGET_SECRET', 'Das Geheimnis fehlt');
  if (kind === 'sftp') {
    const hostKey = typeof b['hostKey'] === 'string' ? b['hostKey'] : samePlace ? stored.hostKey : '';
    if (hostKey && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(hostKey)) return bad('COPY_TARGET_INVALID', 'Der Fingerabdruck des Servers ist ungültig');
    // a server that shows another key than the confirmed one never gets the stored password: it is entered again
    if (samePlace && stored.hostKey && hostKey !== stored.hostKey && !secret) return bad('COPY_TARGET_SECRET', 'Der Server zeigt einen anderen Schlüssel als den bestätigten: Bitte geben Sie das Passwort oder den privaten Schlüssel erneut ein');
    if (isPrivateKey(config.secret) && ssh2.utils.parseKey(config.secret) instanceof Error) return bad('COPY_TARGET_KEY', 'Der private Schlüssel ist nicht lesbar. Schlüssel mit Passphrase werden nicht unterstützt');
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
export async function loadTarget(fresh = false): Promise<TargetConfig | null> {
  if (!fresh && cached && Date.now() - cached.at < CACHE_MS) return cached.config;
  const row = await prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { copyTarget: true } });
  const raw = row?.copyTarget as (TargetConfig | null | undefined);
  // a secret that no longer decrypts (other key) must not take the storage view down: it is entered again
  const open = (s: string): string => { try { return decryptPrivateKey(s); } catch { return ''; } };
  const config = raw && TARGET_KINDS.includes(raw.kind) ? { ...raw, secret: raw.secret ? open(raw.secret) : '' } : null;
  if (cached && JSON.stringify(cached.config) === JSON.stringify(config)) cached.at = Date.now();
  else { resetTargetCache(); cached = { at: Date.now(), config, target: null }; }
  return config;
}

/**
 * What a check found. A step is null when it was not reached — or must not be told: before the storage returned
 * what was written to it, nothing says more than "failed" (it must not tell what runs at an address).
 */
export interface TargetCheck { at: string; ok: boolean; write: boolean | null; read: boolean | null; delete: boolean | null; code?: string }

/** The last check of the target that is set up; null = never checked. */
export async function loadCheck(): Promise<TargetCheck | null> {
  const row = await prisma.backupSettings.findUnique({ where: { id: 'singleton' }, select: { copyTargetCheck: true } });
  const c = row?.copyTargetCheck as Partial<TargetCheck> | null | undefined;
  return c && typeof c.at === 'string' ? c as TargetCheck : null;
}

export async function saveCheck(check: TargetCheck): Promise<void> {
  await prisma.backupSettings.update({ where: { id: 'singleton' }, data: { copyTargetCheck: check } as never });
}

export async function saveTarget(config: TargetConfig | null, updatedBy: string, check?: TargetCheck): Promise<void> {
  const before = config && await loadTarget(true);
  const placedAt = (before && config && targetId(before) === targetId(config) && before.placedAt) || new Date().toISOString();
  const data = { copyTargetCheck: check ?? {}, copyTarget: config ? { ...config, placedAt, secret: config.secret ? encryptPrivateKey(config.secret) : '' } : { kind: 'none' }, updatedBy }; // a JSON column takes no plain null; any unknown kind reads as none
  await prisma.backupSettings.upsert({ where: { id: 'singleton' }, create: { id: 'singleton', ...data } as never, update: data as never });
  resetTargetCache();
}

/** The external storage; null = none is set up. */
export async function copyTarget(): Promise<CopyTarget | null> {
  const config = await loadTarget();
  if (!config || !cached) return null;
  return cached.target ??= openTarget(config);
}

/** True when the key lies on the external storage that is set up now (no connection is made). */
export async function onCurrentTarget(key: string): Promise<boolean> {
  const config = await loadTarget();
  return !!config && EXTERNAL.exec(key)?.[1] === targetId(config);
}

/**
 * The external storage a key lies on. Throws when that is not the one set up now: a copy on a storage that was
 * replaced or removed is never read from, counted as missing or "deleted" on another one.
 */
export async function targetOf(key: string): Promise<CopyTarget> {
  const target = await onCurrentTarget(key) ? await copyTarget() : null;
  if (!target) throw new TargetError('elsewhere', `Diese Kopie liegt auf einem externen Speicher, der nicht mehr eingerichtet ist: ${key}`);
  return target;
}

/** What the API shows: everything but the secret. */
/** Size of what lies at BACKUP_COPY_PATH, shown before it is set up: a share that is not mounted shows the disk of the server. */
export async function folderSize(path: string | null): Promise<{ totalBytes: number; freeBytes: number } | null> {
  if (!path || freePending) return null;
  const work = statfs(path);
  const pending = freePending = work.catch(() => undefined).finally(() => { if (freePending === pending) freePending = null; });
  let timer: NodeJS.Timeout | undefined;
  const s = await Promise.race([work.catch(() => null), new Promise<null>((go) => { timer = setTimeout(() => go(null), 2_000); })]);
  clearTimeout(timer);
  return s && { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
}

export async function targetView(env: Record<string, string | undefined> = process.env): Promise<{ target: (Omit<TargetConfig, 'secret'> & { hasSecret: boolean }) | null; folderPath: string | null; folder: Awaited<ReturnType<typeof folderSize>>; elsewhere: number; check: TargetCheck | null; lastTransfer: { at: Date; ok: boolean } | null }> {
  const config = await loadTarget();
  const folder = await folderSize(folderPath(env));
  // copies on an external storage that is not the one set up now: they stay listed, and nothing here can reach them
  const here = config ? `.ext.${targetId(config, env)}/` : null;
  const rows = await prisma.backupJob.findMany({ where: { downloadUrl: { contains: '.ext.' } }, select: { downloadUrl: true } });
  const elsewhere = rows.filter((r) => isExternalKey(r.downloadUrl) && !(here && r.downloadUrl!.includes(here))).length;
  if (!config) return { target: null, folderPath: folderPath(env), folder, elsewhere, check: null, lastTransfer: null };
  const { secret, placedAt, ...shown } = config;
  // the newest archive that arrived there, or the newest one the storage did not take, whichever is later; a
  // failure does not name its storage, so only those since this one is at its place count
  const since = placedAt ? { createdAt: { gte: new Date(placedAt) } } : {};
  const [sent, refused] = await Promise.all([
    prisma.backupJob.findFirst({ where: { downloadUrl: { contains: here! } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true, completedAt: true } }),
    prisma.backupJob.findFirst({ where: { status: 'FAILED', errorMsg: { contains: 'Externer Speicher:' }, ...since }, orderBy: { createdAt: 'desc' }, select: { createdAt: true, completedAt: true } }),
  ]);
  const when = (j: { createdAt: Date; completedAt: Date | null } | null): Date | null => (j ? j.completedAt ?? j.createdAt : null);
  const lastTransfer = when(refused) && (!when(sent) || when(refused)! > when(sent)!) ? { at: when(refused)!, ok: false } : when(sent) ? { at: when(sent)!, ok: true } : null;
  return { target: { ...shown, hasSecret: !!secret }, folderPath: folderPath(env), folder, elsewhere, check: await loadCheck(), lastTransfer };
}
