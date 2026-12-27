/**
 * Capacity of the backup storage: mounted directory, metrics address, bundled object store, cache, and what the
 * budget makes of it together with the limit an admin entered.
 * Run: node --import tsx --test src/scheduler/storage-detect.test.ts  (in packages/backup-service)
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { jobs, resetDb, settings } from '../test-support/fake-db.js';
import type { DetectDeps } from './storage-detect.js';

const { capacityFromMetrics, detectCapacity, forgetNodes, hostFetch, isInternalHost, metricValue, probeCapacity, resetCapacityCache, SCALE_DOWN_MS } = await import('./storage-detect.js');
const { detectedRoom, effectiveBudget, missingRoom, storageRoom } = await import('./storage-budget.js');

const GB = 1024 ** 3;
const NOW = Date.UTC(2026, 11, 27);
const KEYS = { S3_ACCESS_KEY: 'test-access', S3_SECRET_KEY: 'test-secret-value' };

interface Call { url: string; auth: string | null; redirect: string | undefined; host?: string | undefined }
function deps(over: Partial<DetectDeps> & { answer?: (call: Call) => Response | Promise<Response> } = {}): DetectDeps & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    env: {},
    statfs: async () => { throw new Error('ENOENT'); },
    readFile: async () => { throw new Error('ENOENT'); },
    now: () => NOW,
    fetch: (async (url: URL, init: RequestInit) => {
      const call = { url: String(url), auth: (init.headers as Record<string, string>)['authorization'] ?? null, redirect: init.redirect, ...((init.headers as Record<string, string>)['host'] ? { host: (init.headers as Record<string, string>)['host'] } : {}) };
      calls.push(call);
      return (over.answer ?? (() => new Response('', { status: 404 })))(call);
    }) as unknown as typeof fetch,
    ...over,
    calls,
  };
}
const metrics = (total: number, free: number): string => [
  '# HELP minio_cluster_capacity_usable_total_bytes Total usable capacity online in the cluster',
  '# TYPE minio_cluster_capacity_usable_total_bytes gauge',
  `minio_cluster_capacity_usable_total_bytes{server="store:9000"} ${total.toExponential()}`,
  `minio_cluster_capacity_usable_free_bytes{server="store:9000"} ${free.toExponential()}`,
  'minio_cluster_capacity_usable_free_bytes_other{server="store:9000"} 1',
].join('\n');

beforeEach(() => { resetDb(); resetCapacityCache(); delete process.env['BACKUP_STORAGE_PATH']; });

test('metrics text: sums samples, skips metadata volumes and longer names, refuses nonsense', () => {
  assert.equal(metricValue('a_total 5\na_total{x="1"} 7 1700000000\na_total_more 100', 'a_total'), 12);
  assert.equal(metricValue('a_total 5\na_total{x="1"} 7', 'a_total', 'min'), 5, 'the same figure reported twice is not twice the room');
  assert.equal(metricValue('a_total 5\na_total{x="1"} 7', 'a_total', 'one'), null, 'a configured name with several samples is not trusted');
  assert.equal(metricValue('a_total 5', 'a_total', 'one'), 5);
  assert.equal(metricValue('d{volume="metadata"} 1\nd{volume="data",path="/a}b"} 2e3', 'd'), 2000);
  assert.equal(metricValue('a_total NaN', 'a_total'), null);
  assert.equal(metricValue('a_total -5', 'a_total'), null);
  assert.equal(metricValue('a_total', 'a_total'), null);
  assert.equal(metricValue('', 'a_total'), null);
  const twice = metrics(100 * GB, 40 * GB) + '\nminio_cluster_capacity_usable_total_bytes{server="b"} 1.2e11\nminio_cluster_capacity_usable_free_bytes{server="b"} 9e10';
  assert.deepEqual(capacityFromMetrics(twice), { total: 100 * GB, free: 40 * GB });
  assert.deepEqual(capacityFromMetrics(metrics(100 * GB, 40 * GB)), { total: 100 * GB, free: 40 * GB });
  assert.deepEqual(capacityFromMetrics('garage_local_disk_total{volume="data"} 30\ngarage_local_disk_avail{volume="data"} 20\ngarage_local_disk_avail{volume="metadata"} 9'), { total: 30, free: 20 });
  assert.equal(capacityFromMetrics('<html>hello</html>'), null);
  assert.equal(capacityFromMetrics('minio_cluster_capacity_usable_total_bytes 5'), null, 'total alone is not enough');
});

test('mounted directory: reports sizes; statfs throws or lies = unknown', async () => {
  const env = { BACKUP_STORAGE_PATH: '/mnt/backups' };
  const seen: string[] = [];
  const ok = await probeCapacity(deps({ env, statfs: async (p) => { seen.push(p); return { bsize: 4096, blocks: 25_000_000n, bavail: 10_000_000 }; } }));
  assert.deepEqual([ok.source, ok.totalBytes, ok.freeBytes, seen], ['volume', 4096 * 25_000_000, 4096 * 10_000_000, ['/mnt/backups']]);
  assert.equal(ok.detectedAt.getTime(), NOW);

  const thrown = await probeCapacity(deps({ env }));
  assert.deepEqual([thrown.source, thrown.totalBytes, thrown.freeBytes], ['unknown', null, null]);
  assert.match(thrown.detail!, /^volume:path-not-readable,endpoint:storage-not-configured$/);
  for (const s of [{ bsize: 4096, blocks: 0, bavail: 0 }, { bsize: 4096, blocks: 10, bavail: 11 }, { bsize: NaN, blocks: 10, bavail: 1 }]) {
    assert.match((await probeCapacity(deps({ env, statfs: async () => s }))).detail!, /volume:implausible/);
  }
});

test('mounted directory that never answers: given up after the time limit, and no second look is stacked on it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let looks = 0;
  const d = deps({ env: { BACKUP_STORAGE_PATH: '/mnt/dead' }, statfs: () => { looks++; return new Promise(() => undefined); } });
  const first = probeCapacity(d);
  t.mock.timers.tick(5_000);
  assert.match((await first).detail!, /^volume:timeout,/);
  assert.match((await probeCapacity(d)).detail!, /^volume:timeout,/);
  assert.equal(looks, 1);
});

test('the token of the backups goes only to an address inside the own network, unless told otherwise', async () => {
  for (const h of ['minio', 'coremail-minio', 'store.ns.svc.cluster.local', 'store.ns.svc', 'nas.local', 's3.internal', 'localhost', '10.1.2.3', '172.20.0.5', '192.168.1.9', '127.0.0.1', '[::1]', '[fd00::1]']) assert.ok(isInternalHost(h), h);
  for (const h of ['s3.example.com', 'objects.example.net', '8.8.8.8', '172.32.0.1', '[2001:db8::1]', 'minio.example.org']) assert.ok(!isInternalHost(h), h);
  const env = { ...KEYS, S3_ENDPOINT: 'https://s3.example.com' };
  let d = deps({ env, answer: () => new Response(metrics(100 * GB, 40 * GB)) });
  assert.deepEqual([(await probeCapacity(d)).detail, d.calls.length], ['endpoint:not-asked', 0]);
  d = deps({ env: { ...env, BACKUP_STORAGE_ASK_ENDPOINT: 'true' }, answer: () => new Response(metrics(100 * GB, 40 * GB)) });
  assert.deepEqual([(await probeCapacity(d)).source, d.calls.length], ['endpoint', 1]);
});

test('a directory that fails falls back to the storage endpoint', async () => {
  const d = deps({ env: { BACKUP_STORAGE_PATH: '/gone', ...KEYS, S3_ENDPOINT: 'http://store:9000' }, answer: () => new Response(metrics(50 * GB, 20 * GB)) });
  const c = await probeCapacity(d);
  assert.deepEqual([c.source, c.totalBytes, c.freeBytes], ['endpoint', 50 * GB, 20 * GB]);
});

test('bundled object store: asked at the storage endpoint only, with a short-lived token, never following a redirect', async () => {
  const d = deps({ env: { ...KEYS, S3_ENDPOINT: 'http://store:9000/' }, answer: () => new Response(metrics(100 * GB, 40 * GB)) });
  const c = await probeCapacity(d);
  assert.deepEqual([c.source, c.totalBytes, c.freeBytes, c.detail], ['endpoint', 100 * GB, 40 * GB, undefined]);
  assert.equal(d.calls.length, 1);
  assert.equal(d.calls[0]!.url, 'http://store:9000/minio/v2/metrics/cluster');
  assert.equal(d.calls[0]!.redirect, 'error');
  const [head, claims, signature] = d.calls[0]!.auth!.replace('Bearer ', '').split('.');
  assert.deepEqual(JSON.parse(Buffer.from(head!, 'base64url').toString()), { alg: 'HS512', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(claims!, 'base64url').toString()), { exp: NOW / 1000 + 60, sub: 'test-access', iss: 'prometheus' });
  assert.ok(signature && !d.calls[0]!.auth!.includes('test-secret-value'));
});

test('endpoint: error status, no answer in time, nonsense, an answer without end = unknown, never an exception', async () => {
  const env = { ...KEYS, S3_ENDPOINT: 'http://store:9000' };
  const detail = async (answer: (c: Call) => Response | Promise<Response>) => {
    const c = await probeCapacity(deps({ env, answer }));
    assert.deepEqual([c.source, c.totalBytes, c.freeBytes], ['unknown', null, null]);
    return c.detail;
  };
  assert.equal(await detail(() => new Response('denied', { status: 403 })), 'endpoint:http-403');
  assert.equal(await detail(() => new Response('<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>')), 'endpoint:no-capacity-metrics');
  assert.equal(await detail(() => new Response(metrics(10 * GB, 20 * GB))), 'endpoint:implausible', 'more free than there is');
  assert.equal(await detail(() => new Response(metrics(0, 0))), 'endpoint:implausible');
  assert.equal(await detail(() => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); }), 'endpoint:timeout');
  assert.equal(await detail(() => { throw new TypeError('fetch failed: connect ECONNREFUSED 10.0.0.1:9000'); }), 'endpoint:unreachable', 'no address in the detail');
  let sent = 0;
  const endless = new ReadableStream<Uint8Array>({ pull(c) { sent += 65_536; c.enqueue(new Uint8Array(65_536)); } });
  assert.equal(await detail(() => new Response(endless)), 'endpoint:answer-too-large');
  assert.ok(sent < 4 * 1024 * 1024, 'reading stops at the limit');
});

test('metrics address: from the configuration, own token and names; the bundled probe is not sent as well', async () => {
  const text = 'garage_local_disk_total{volume="data"} 3.2e10\ngarage_local_disk_avail{volume="data"} 1.2e10\nown_total 8e9\nown_free 2e9\n';
  const env = { ...KEYS, S3_ENDPOINT: 'http://store:3900', BACKUP_STORAGE_METRICS_URL: 'http://store-admin:3903/metrics' };
  let d = deps({ env, answer: () => new Response(text) });
  let c = await probeCapacity(d);
  assert.deepEqual([c.source, c.totalBytes, c.freeBytes], ['endpoint', 3.2e10, 1.2e10]);
  assert.deepEqual(d.calls, [{ url: 'http://store-admin:3903/metrics', auth: null, redirect: 'error' }], 'no credentials of the backups go to another address');

  d = deps({ env: { ...env, BACKUP_STORAGE_METRICS_TOKEN_FILE: '/run/secrets/metrics', BACKUP_STORAGE_METRICS_TOTAL: 'own_total', BACKUP_STORAGE_METRICS_FREE: 'own_free' }, readFile: async () => 'file-token\n', answer: () => new Response(text) });
  c = await probeCapacity(d);
  assert.deepEqual([c.totalBytes, c.freeBytes, d.calls[0]!.auth], [8e9, 2e9, 'Bearer file-token']);
  d = deps({ env: { ...env, BACKUP_STORAGE_METRICS_TOKEN: 'env-token', BACKUP_STORAGE_METRICS_TOKEN_FILE: '/x' }, answer: () => new Response(text) });
  await probeCapacity(d);
  assert.equal(d.calls[0]!.auth, 'Bearer env-token');
  assert.equal((await probeCapacity(deps({ env: { ...env, BACKUP_STORAGE_METRICS_TOKEN_FILE: '/gone' } }))).detail, 'endpoint:token-file-not-readable');

  for (const half of [{ BACKUP_STORAGE_METRICS_TOTAL: 'own_total' }, { BACKUP_STORAGE_METRICS_FREE: 'own_free' }]) {
    assert.equal((await probeCapacity(deps({ env: { ...env, ...half }, answer: () => new Response(text) }))).detail, 'endpoint:bad-metric-names');
  }
  d = deps({ env: { ...env, BACKUP_STORAGE_METRICS_TOTAL: 'own_total', BACKUP_STORAGE_METRICS_FREE: 'own_free' }, answer: () => new Response(text + 'own_free{mount="/tmp"} 5e9\n') });
  assert.equal((await probeCapacity(d)).detail, 'endpoint:no-capacity-metrics', 'several samples of a configured name');

  for (const bad of ['file:///etc/passwd', 'ftp://store/metrics', 'not a url', 'http://user:pw@store/metrics']) {
    d = deps({ env: { ...env, BACKUP_STORAGE_METRICS_URL: bad } });
    assert.equal((await probeCapacity(d)).detail, 'endpoint:bad-address', bad);
    assert.equal(d.calls.length, 0, bad);
  }
});

test('a node that leaves the name never adds room; a store made smaller on purpose counts after a day or when an admin asks again', async () => {
  resetCapacityCache();
  const free: Record<string, number> = { '10.0.0.1': 70, '10.0.0.2': 41, '10.0.0.3': 60 };
  let now = NOW;
  const d = deps({
    env: { BACKUP_STORAGE_METRICS_URL: 'http://store-headless:3903/metrics' }, now: () => now, lookup: async () => Object.keys(free),
    answer: ({ url }) => new Response(`garage_local_disk_total{volume="data"} ${200 * GB}\ngarage_local_disk_avail{volume="data"} ${free[new URL(url).hostname]! * GB}\n`),
  });
  assert.equal((await probeCapacity(d)).freeBytes, 41 * GB);
  // the fullest node is not ready and drops out of the name: two of two answer, and 60 would be shown
  delete free['10.0.0.2'];
  const fewer = await probeCapacity(d);
  assert.deepEqual([fewer.freeBytes, fewer.nodes], [41 * GB, { asked: 3, answered: 2 }]);
  // down to one address: still asked as a node of the three
  delete free['10.0.0.3'];
  assert.deepEqual([(await probeCapacity(d)).freeBytes, d.calls.at(-1)!.url], [41 * GB, 'http://10.0.0.1:3903/metrics']);
  free['10.0.0.3'] = 60;
  now += SCALE_DOWN_MS - 1;
  assert.equal((await probeCapacity(d)).freeBytes, 41 * GB);
  now += 1;
  const settled = await probeCapacity(d);
  assert.deepEqual([settled.freeBytes, settled.nodes], [60 * GB, { asked: 2, answered: 2 }]);
  // back to three, down to two again, and "Neu ermitteln" takes the two as they are
  free['10.0.0.2'] = 41;
  assert.equal((await detectCapacity({}, d)).freeBytes, 41 * GB);
  delete free['10.0.0.2'];
  now += 11_000;
  // the monthly copy asks again right before it is written: the missing node still counts
  const copy = await detectCapacity({ force: true }, d);
  assert.deepEqual([copy.freeBytes, copy.nodes], [41 * GB, { asked: 3, answered: 2 }]);
  now += 11_000;
  forgetNodes();
  assert.equal((await detectCapacity({ force: true }, d)).freeBytes, 60 * GB);
});

test('IPv4 and IPv6 addresses of one name are the same nodes: the family that answers counts, the other is no missing node', async () => {
  resetCapacityCache();
  const d = deps({
    env: { BACKUP_STORAGE_METRICS_URL: 'http://store:3903/metrics' }, lookup: async () => ['10.0.0.1', '10.0.0.2', 'fd00::1', 'fd00::2'],
    answer: ({ url }) => (url.includes('[') ? Promise.reject(new TypeError('fetch failed')) : new Response(`garage_local_disk_total{volume="data"} ${200 * GB}\ngarage_local_disk_avail{volume="data"} ${(url.includes('0.1') ? 50 : 40) * GB}\n`)),
  });
  const c = await probeCapacity(d);
  assert.deepEqual([c.source, c.freeBytes, c.nodes], ['endpoint', 40 * GB, { asked: 2, answered: 2 }]);
});

test('a request with a Host header arrives with it, ends at a redirect and at the time limit', async () => {
  const http = await import('node:http');
  const server = http.createServer((req, res) => {
    if (req.url === '/moved') { res.writeHead(302, { location: 'http://other.test/' }).end(); return; }
    if (req.url === '/slow') return; // never answers
    res.end(req.headers.host);
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const at = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    assert.equal(await (await hostFetch(`${at}/`, { headers: { host: 'store.svc:3903' } })).text(), 'store.svc:3903');
    await assert.rejects(hostFetch(`${at}/moved`, { headers: { host: 'store.svc' } }), /redirect/);
    await assert.rejects(hostFetch(`${at}/slow`, { headers: { host: 'store.svc' }, signal: AbortSignal.timeout(50) }), (err: Error) => [err.name, (err.cause as Error | undefined)?.name].includes('TimeoutError'));
  } finally {
    server.closeAllConnections(); server.close();
  }
});

test('a name that stands for several nodes: every one is asked and the fullest one counts; a silent node never adds room', async () => {
  // three nodes that each hold a copy of everything: 70, 41 and 42 GB free
  const free: Record<string, number | null> = { '10.0.0.1': 70, '10.0.0.2': 41, '10.0.0.3': 42 };
  const node = (total: number, gb: number): string => `garage_local_disk_total{volume="data"} ${total * GB}\ngarage_local_disk_avail{volume="data"} ${gb * GB}\n`;
  const d = deps({
    env: { BACKUP_STORAGE_METRICS_URL: 'http://store-headless.storage.svc.cluster.local:3903/metrics', BACKUP_STORAGE_METRICS_TOKEN: 'tok' },
    lookup: async () => Object.keys(free),
    answer: ({ url }) => { const gb = free[new URL(url).hostname]; return gb == null ? new Response('', { status: 503 }) : new Response(node(new URL(url).hostname === '10.0.0.2' ? 150 : 200, gb)); },
  });
  const all = await probeCapacity(d);
  assert.deepEqual([all.source, all.freeBytes, all.totalBytes, all.nodes], ['endpoint', 41 * GB, 150 * GB, { asked: 3, answered: 3 }]);
  assert.deepEqual(d.calls.map((c) => [c.url, c.auth]).sort(), ['10.0.0.1', '10.0.0.2', '10.0.0.3'].map((a) => [`http://${a}:3903/metrics`, 'Bearer tok']));
  // asked by address, under the name that was configured
  assert.deepEqual([...new Set(d.calls.map((c) => c.host))], ['store-headless.storage.svc.cluster.local:3903']);

  // the fullest node falls silent: the others have more, but what is shown stays at what all had together
  free['10.0.0.2'] = null;
  const part = await probeCapacity(d);
  assert.deepEqual([part.freeBytes, part.nodes], [41 * GB, { asked: 3, answered: 2 }]);
  // a node that answers got fuller meanwhile: that counts
  free['10.0.0.3'] = 30;
  assert.equal((await probeCapacity(d)).freeBytes, 30 * GB);

  // never all of them answered since the start: the smallest that answers is an upper bound, and one is told missing
  resetCapacityCache();
  const bound = await probeCapacity(d);
  assert.deepEqual([bound.source, bound.freeBytes, bound.nodes], ['endpoint', 30 * GB, { asked: 3, answered: 2 }]);
  free['10.0.0.1'] = null; free['10.0.0.3'] = null;
  assert.equal((await probeCapacity(d)).detail, 'endpoint:http-503');

  // one address, an address written as numbers, or HTTPS: asked as it is written
  for (const [url, addresses] of [['http://store:3903/metrics', ['10.0.0.9']], ['http://10.0.0.9:3903/metrics', ['10.0.0.1', '10.0.0.2']], ['https://store.ex.test/metrics', ['10.0.0.1', '10.0.0.2']]] as const) {
    const one = deps({ env: { BACKUP_STORAGE_METRICS_URL: url }, lookup: async () => [...addresses], answer: () => new Response(node(200, 50)) });
    assert.equal((await probeCapacity(one)).freeBytes, 50 * GB);
    assert.deepEqual(one.calls.map((c) => c.url), [url]);
  }
});

test('cache: five minutes, a refresh on demand asks again, and a failure is cached too', async () => {
  let at = NOW;
  let free = 40 * GB;
  const d = deps({ env: { ...KEYS }, now: () => at, answer: () => new Response(metrics(100 * GB, free)) });
  assert.equal((await detectCapacity({}, d)).freeBytes, 40 * GB);
  free = 30 * GB;
  at += 4 * 60_000;
  assert.equal((await detectCapacity({}, d)).freeBytes, 40 * GB);
  assert.equal(d.calls.length, 1);
  assert.equal((await detectCapacity({ force: true }, d)).freeBytes, 30 * GB);
  free = 20 * GB;
  assert.equal((await detectCapacity({ force: true }, d)).freeBytes, 30 * GB, 'not more often than every ten seconds');
  at += 5 * 60_000;
  assert.equal((await detectCapacity({}, d)).freeBytes, 20 * GB);
  assert.equal(d.calls.length, 3);

  resetCapacityCache();
  const down = deps({ env: { ...KEYS }, now: () => at, answer: () => { throw new TypeError('fetch failed'); } });
  const both = await Promise.all([detectCapacity({}, down), detectCapacity({}, down)]);
  assert.deepEqual(both.map((c) => c.source), ['unknown', 'unknown']);
  await detectCapacity({}, down);
  assert.equal(down.calls.length, 1, 'a storage that is down is asked once per five minutes');
});

test('budget: the smaller of detected room and limit; nothing detected = the limit as before', () => {
  assert.equal(detectedRoom({ freeBytes: 30 }, 20), 50, 'the rest of the volume belongs to other data');
  assert.equal(missingRoom({ budget: detectedRoom({ freeBytes: 30 }, 999), used: 999, reserve: 10 }, 20), 0, 'a count of the used bytes that is behind changes nothing: the free space decides');
  assert.equal(missingRoom({ budget: detectedRoom({ freeBytes: 30 }, 0), used: 0, reserve: 10 }, 21), 1);
  assert.equal(detectedRoom({ freeBytes: null }, 20), null);
  assert.equal(effectiveBudget(50, null), 50);
  assert.equal(effectiveBudget(50, 40), 40, 'limit lower than detected');
  assert.equal(effectiveBudget(50, 80), 50, 'limit higher than detected');
  assert.equal(effectiveBudget(null, 80), 80, 'nothing detected, with a manual value');
  assert.equal(effectiveBudget(null, null), null, 'nothing detected, no manual value: nothing is checked');
  assert.equal(missingRoom({ budget: effectiveBudget(null, null), used: 1e15, reserve: 0 }, 1e15), 0);
});

test('storageRoom: only a manual value decides exactly as before; a detected volume takes over', async () => {
  jobs.add({ id: 'a', scope: 'full', format: 'zip', status: 'COMPLETED', downloadUrl: 'full-backup/a.zip.enc', sizeBytes: 300n, createdAt: new Date(), progressMeta: { secondCopy: true } });
  let r = await storageRoom();
  assert.deepEqual([r.storageBudgetBytes, r.budgetBytes, r.detection.source, r.copy.fits], [null, null, 'unknown', true]);
  assert.deepEqual([r.usedBytes, r.detection.usedBytes, r.copy.storedBytes, r.peakBytes], [300, 300, 300, 300 + r.copy.expectedBytes]);

  settings.add({ id: 'singleton', storageBudgetBytes: 1000n });
  r = await storageRoom();
  assert.deepEqual([r.storageBudgetBytes, r.budgetBytes, r.detection.source, r.detection.totalBytes], [1000, 1000, 'manual', null]);
  assert.deepEqual([r.reserveBytes, r.copy.fits, r.copy.missingBytes], [100, true, 0], '300 used + 300 expected + 100 reserve');
  settings.rows[0]!['storageBudgetBytes'] = 600n;
  r = await storageRoom();
  assert.deepEqual([r.copy.fits, r.copy.missingBytes], [false, 60]);

  // a real directory: its volume is far larger than the limit, so the limit still decides
  process.env['BACKUP_STORAGE_PATH'] = tmpdir();
  r = await storageRoom();
  assert.equal(r.detection.source, 'manual', 'the cached answer is used until someone asks again');
  resetCapacityCache();
  r = await storageRoom();
  assert.equal(r.detection.source, 'volume');
  assert.ok(r.detection.totalBytes! > 0 && r.detection.freeBytes! <= r.detection.totalBytes!);
  assert.deepEqual([r.storageBudgetBytes, r.budgetBytes, r.copy.missingBytes], [600, 600, 60]);
  settings.rows.length = 0;
  r = await storageRoom();
  assert.equal(r.budgetBytes, 300 + r.detection.freeBytes!);
  assert.equal(r.storageBudgetBytes, null);
});
