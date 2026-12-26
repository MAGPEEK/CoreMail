/** S3 over HTTP in memory, for tests that run the real client code. Import before src/upload/s3.ts. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const s3Objects = new Map<string, Buffer>();
/** Every request: method, key, Range header, Object Lock date. */
export const s3Requests: Array<{ method: string; key: string; range: string | null; lockUntil: string | null }> = [];
export const s3Lock = { enabled: false };
/** Called when an object was stored; a returned status answers the upload with an error although it is stored. */
export const s3Put: { hook: ((key: string) => number | undefined) | null } = { hook: null };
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
    s3Requests.push({ method: req.method ?? '', key, range, lockUntil: (req.headers['x-amz-object-lock-retain-until-date'] as string | undefined) ?? null });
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
      if (url.searchParams.has('list-type')) {
        const prefix = url.searchParams.get('prefix') ?? '';
        const delimiter = url.searchParams.get('delimiter');
        const hits = [...s3Objects].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
        const folderOf = (k: string): string | null => (delimiter && k.slice(prefix.length).includes(delimiter) ? prefix + k.slice(prefix.length).split(delimiter)[0] + delimiter : null);
        const folders = new Set(hits.map(([k]) => folderOf(k)).filter((f) => f !== null));
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(`<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${
          hits.filter(([k]) => !folderOf(k)).map(([k, d]) => `<Contents><Key>${k}</Key><Size>${d.length}</Size><LastModified>2026-11-01T00:00:00.000Z</LastModified></Contents>`).join('')
        }${[...folders].map((f) => `<CommonPrefixes><Prefix>${f}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`);
        return;
      }
      if (url.searchParams.has('object-lock')) { fail(404, 'ObjectLockConfigurationNotFoundError'); return; }
      res.end();
      return;
    }
    if (req.method === 'PUT') {
      const body = Buffer.concat(chunks);
      s3Objects.set(key, String(req.headers['content-encoding'] ?? '').includes('aws-chunked') ? unchunk(body) : body);
      const status = s3Put.hook?.(key);
      if (status) { fail(status, 'Refused'); return; }
      res.setHeader('etag', '"x"');
      res.end();
      return;
    }
    if (req.method === 'DELETE') { s3Objects.delete(key); res.writeHead(204); res.end(); return; }
    const data = s3Objects.get(key);
    if (!data) { fail(404, 'NoSuchKey'); return; }
    const m = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
    const part = m ? data.subarray(Number(m[1]), Number(m[2]) + 1) : data;
    res.writeHead(m ? 206 : 200, { 'content-length': part.length });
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
