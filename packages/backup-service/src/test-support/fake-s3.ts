/** S3 over HTTP in memory, for tests that run the real client code. Import before src/upload/s3.ts. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const s3Objects = new Map<string, Buffer>();
/** Every request: method, key, Range header, Object Lock date and mode; `op` = retention | versions for those sub-resources. */
export const s3Requests: Array<{ method: string; key: string; range: string | null; lockUntil: string | null; lockMode: string | null; op: string | null; versionId: string | null }> = [];
export const s3Lock = { enabled: false };
/** Called when an object was stored; a returned status answers the upload with an error although it is stored. */
export const s3Put: { hook: ((key: string) => number | undefined) | null } = { hook: null };
/** When an object was stored; tests set it to age objects. */
export const s3Modified = new Map<string, Date>();
/** A returned status answers the download of a key with an error. */
export const s3Get: { hook: ((key: string) => number | undefined) | null } = { hook: null };
/** A returned status answers the delete of a key with an error; it stays. */
export const s3Delete: { hook: ((key: string) => number | undefined) | null } = { hook: null };
/** Keys with an active retention (HEAD answers it when the bucket has Object Lock). */
export const s3Locked = new Set<string>();
export interface FakeVersion { id: string; data: Buffer | null; modified: Date; mode?: string | undefined; until?: Date | undefined }
/**
 * While `s3Lock.enabled` the bucket has versions (oldest first; `data: null` = delete marker) with their own
 * retention, which nothing here ever shortens or lifts. `s3Objects` stays the view of the current versions:
 * what a test writes there directly becomes a new version without a lock.
 */
export const s3Versions = new Map<string, FakeVersion[]>();
/** A returned status answers a retention request with an error; `modeChange` = the store lets an active lock change its mode; `hidden` = the account may not read retentions. */
export const s3Retention: { hook: ((key: string) => number | undefined) | null; modeChange: boolean; hidden: boolean } = { hook: null, modeChange: false, hidden: false };
/** Status a store without conditional writes answers `If-None-Match` with; null = it has them. */
export const s3Conditional: { status: number | null } = { status: null };
/** Active retention of the current version of a key. */
export const s3LockOf = (key: string): { mode: string; until: Date } | null => activeLock(versionsOf(key).at(-1));

let nextVersion = 0;
const activeLock = (v: FakeVersion | undefined): { mode: string; until: Date } | null => (v?.mode && v.until && v.until.getTime() > Date.now() ? { mode: v.mode, until: v.until } : null);
/** The versions of a key, brought up to date with what tests did to `s3Objects` and `s3Modified`. */
export function versionsOf(key: string): FakeVersion[] {
  let list = s3Versions.get(key);
  if (!list) s3Versions.set(key, list = []);
  const data = s3Objects.get(key);
  const last = list.at(-1);
  const modified = s3Modified.get(key) ?? new Date('2026-11-01T00:00:00Z');
  if (data && last?.data !== data) list.push({ id: `v${++nextVersion}`, data, modified });
  else if (data && last) last.modified = modified;
  else if (last?.data) list.length = 0;
  return list;
}
function showCurrent(key: string): void {
  const last = s3Versions.get(key)?.at(-1);
  if (last?.data) { s3Objects.set(key, last.data); s3Modified.set(key, last.modified); } else s3Objects.delete(key);
}

/** Objects per listing page; `cut` = the listing breaks off without a token to go on. */
export const s3List = { page: 1000, cut: false };
/** Whole downloads of a key stop after the encryption header until the promise resolves. */
export const s3Hold = new Map<string, Promise<void>>();

/** Body of an `aws-chunked` upload without its chunk framing and trailers. */
function unchunk(body: Buffer): Buffer {
  const out: Buffer[] = [];
  for (let at = 0; ;) {
    const eol = body.indexOf('\r\n', at);
    const size = parseInt(body.toString('latin1', at, eol), 16);
    if (!size) return Buffer.concat(out);
    out.push(body.subarray(eol + 2, eol + 2 + size));
    at = eol + 2 + size + 2;
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://s3');
  const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const range = req.headers.range ?? null;
    const header = (name: string): string | null => (req.headers[name] as string | undefined) ?? null;
    const versionId = url.searchParams.get('versionId');
    const op = ['retention', 'versions'].find((p) => url.searchParams.has(p)) ?? null;
    const [lockUntil, lockMode] = [header('x-amz-object-lock-retain-until-date'), header('x-amz-object-lock-mode')];
    s3Requests.push({ method: req.method ?? '', key, range, lockUntil, lockMode, op, versionId });
    const fail = (status: number, code: string): void => {
      res.writeHead(status, { 'content-type': 'application/xml' });
      res.end(req.method === 'HEAD' ? undefined : `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`);
    };
    if (!key) {
      if (url.searchParams.has('object-lock') && s3Lock.enabled) {
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end('<?xml version="1.0"?><ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled></ObjectLockConfiguration>');
        return;
      }
      if (op === 'versions') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const [k0, v0] = [url.searchParams.get('key-marker'), url.searchParams.get('version-id-marker')];
        const all = [...new Set([...s3Objects.keys(), ...s3Versions.keys()])].filter((k) => k.startsWith(prefix)).sort()
          .flatMap((k) => versionsOf(k).map((v, i, l) => ({ k, v, latest: i === l.length - 1 })).reverse());
        const from = k0 === null ? 0 : v0 === null ? all.filter((e) => e.k <= k0).length : all.findIndex((e) => e.k === k0 && e.v.id === v0) + 1;
        const hits = all.slice(from, from + s3List.page);
        const more = from + hits.length < all.length;
        const end = hits.at(-1);
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(`<?xml version="1.0"?><ListVersionsResult><IsTruncated>${more || s3List.cut}</IsTruncated>${more && !s3List.cut ? `<NextKeyMarker>${end!.k}</NextKeyMarker><NextVersionIdMarker>${end!.v.id}</NextVersionIdMarker>` : ''}${
          hits.map(({ k, v, latest }) => {
            const tag = v.data ? 'Version' : 'DeleteMarker';
            return `<${tag}><Key>${k}</Key><VersionId>${v.id}</VersionId><IsLatest>${latest}</IsLatest><LastModified>${v.modified.toISOString()}</LastModified>${v.data ? `<Size>${v.data.length}</Size>` : ''}</${tag}>`;
          }).join('')}</ListVersionsResult>`);
        return;
      }
      if (url.searchParams.has('list-type')) {
        const prefix = url.searchParams.get('prefix') ?? '';
        const delimiter = url.searchParams.get('delimiter');
        const from = url.searchParams.get('continuation-token') ?? url.searchParams.get('start-after') ?? '';
        const all = [...s3Objects].filter(([k]) => k.startsWith(prefix) && k > from).sort(([a], [b]) => (a < b ? -1 : 1));
        const hits = delimiter ? all : all.slice(0, s3List.page);
        const more = hits.length < all.length;
        const folderOf = (k: string): string | null => (delimiter && k.slice(prefix.length).includes(delimiter) ? prefix + k.slice(prefix.length).split(delimiter)[0] + delimiter : null);
        const folders = new Set(hits.map(([k]) => folderOf(k)).filter((f) => f !== null));
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(`<?xml version="1.0"?><ListBucketResult><IsTruncated>${more || s3List.cut}</IsTruncated>${more && !s3List.cut ? `<NextContinuationToken>${hits.at(-1)![0]}</NextContinuationToken>` : ''}${
          hits.filter(([k]) => !folderOf(k)).map(([k, d]) => `<Contents><Key>${k}</Key><Size>${d.length}</Size><LastModified>${(s3Modified.get(k) ?? new Date('2026-11-01T00:00:00Z')).toISOString()}</LastModified></Contents>`).join('')
        }${[...folders].map((f) => `<CommonPrefixes><Prefix>${f}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`);
        return;
      }
      if (url.searchParams.has('object-lock')) { fail(404, 'ObjectLockConfigurationNotFoundError'); return; }
      res.end();
      return;
    }
    const versions = s3Lock.enabled ? versionsOf(key) : [];
    const addressed = versionId ? versions.find((v) => v.id === versionId) : versions.at(-1);
    if (req.method === 'PUT' && op === 'retention') {
      const status = s3Retention.hook?.(key);
      if (status) { fail(status, 'Refused'); return; }
      const xml = Buffer.concat(chunks).toString();
      const [mode, until] = [/<Mode>(\w+)</.exec(xml)![1]!, new Date(/<RetainUntilDate>([^<]+)</.exec(xml)![1]!)];
      if (!addressed?.data) { fail(404, 'NoSuchKey'); return; }
      const held = activeLock(addressed);
      if (held && (until < held.until || (mode !== held.mode && !s3Retention.modeChange))) { fail(403, 'AccessDenied'); return; }
      Object.assign(addressed, { mode, until });
      res.end();
      return;
    }
    if (req.method === 'PUT') {
      const body = Buffer.concat(chunks);
      if (header('if-none-match')) {
        if (s3Conditional.status) { fail(s3Conditional.status, 'NotImplemented'); return; }
        if (s3Objects.has(key)) { fail(412, 'PreconditionFailed'); return; }
      }
      if (lockUntil && !s3Lock.enabled) { fail(400, 'InvalidRequest'); return; }
      s3Objects.set(key, String(req.headers['content-encoding'] ?? '').includes('aws-chunked') ? unchunk(body) : body);
      s3Modified.set(key, new Date());
      if (s3Lock.enabled && lockUntil) Object.assign(versionsOf(key).at(-1)!, { mode: lockMode, until: new Date(lockUntil) });
      else if (s3Lock.enabled) versionsOf(key);
      const status = s3Put.hook?.(key);
      if (status) { fail(status, 'Refused'); return; }
      if (s3Lock.enabled) res.setHeader('x-amz-version-id', versionsOf(key).at(-1)!.id);
      res.setHeader('etag', '"x"');
      res.end();
      return;
    }
    if (req.method === 'DELETE') {
      const status = s3Delete.hook?.(key);
      if (status) { fail(status, 'Refused'); return; }
      if (!s3Lock.enabled) {
        s3Objects.delete(key);
      } else if (versionId) {
        if (activeLock(addressed)) { fail(403, 'AccessDenied'); return; }
        s3Versions.set(key, versions.filter((v) => v !== addressed));
        showCurrent(key);
      } else {
        versions.push({ id: `v${++nextVersion}`, data: null, modified: new Date() });
        s3Objects.delete(key);
      }
      res.writeHead(204); res.end(); return;
    }
    const data = versionId ? addressed?.data : s3Objects.get(key);
    if (!data) { fail(404, 'NoSuchKey'); return; }
    const refused = req.method === 'GET' ? s3Get.hook?.(key) : undefined;
    if (refused) { fail(refused, 'Refused'); return; }
    const m = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
    const part = m ? data.subarray(Number(m[1]), Number(m[2]) + 1) : data;
    if (s3Retention.hidden) { /* HEAD leaves them out, without an error */ } else if (s3Locked.has(key)) res.setHeader('x-amz-object-lock-mode', 'GOVERNANCE').setHeader('x-amz-object-lock-retain-until-date', new Date(Date.now() + 86_400_000).toISOString());
    else if (addressed?.mode && addressed.until) res.setHeader('x-amz-object-lock-mode', addressed.mode).setHeader('x-amz-object-lock-retain-until-date', addressed.until.toISOString());
    if (addressed) res.setHeader('x-amz-version-id', addressed.id);
    res.writeHead(m ? 206 : 200, { 'content-length': part.length, 'last-modified': (addressed?.modified ?? s3Modified.get(key) ?? new Date('2026-11-01T00:00:00Z')).toUTCString() });
    const hold = req.method === 'GET' && !m ? s3Hold.get(key) : undefined;
    if (hold) {
      res.write(part.subarray(0, 34));
      void hold.then(() => res.end(part.subarray(34)));
      return;
    }
    res.end(req.method === 'HEAD' ? undefined : part);
  });
});
server.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
server.unref();
process.env['S3_ENDPOINT'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
process.env['S3_ACCESS_KEY'] = 'test';
process.env['S3_SECRET_KEY'] = 'test-secret';
process.env['BACKUP_ENCRYPTION_KEY'] = 'c'.repeat(64);
