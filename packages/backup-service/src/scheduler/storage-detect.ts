/**
 * How much room the backup storage has. The S3 protocol has no call for it, so up to three sources are asked, all of
 * them named by the configuration only, never by a request:
 *   1. BACKUP_STORAGE_PATH        — a directory on the volume that holds the backups (statfs)
 *   2. BACKUP_STORAGE_METRICS_URL — metrics of the storage in the Prometheus text format
 *   3. the metrics of the bundled object store at S3_ENDPOINT, with the credentials of the backups; only at an
 *      address inside the own network, or with BACKUP_STORAGE_ASK_ENDPOINT=true
 * The figures are those of the whole volume or storage, also where other data shares it. Never throws and never
 * waits long: what cannot be read is 'unknown', and the budget then falls back to what an admin entered.
 */
import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request } from 'node:http';
import { Readable } from 'node:stream';
import { readFile, statfs } from 'node:fs/promises';
import { createLogger } from '@coremail/core';
import { backupS3Options } from '../upload/config.js';

const log = createLogger('backup:storage-detect');

export interface Capacity {
  totalBytes: number | null;
  freeBytes: number | null;
  source: 'volume' | 'endpoint' | 'unknown';
  detectedAt: Date;
  /** Why nothing was read, as a short code (docs/backup.md). */
  detail?: string;
  /** The metrics address stands for several nodes: how many there are and how many answered now. */
  nodes?: { asked: number; answered: number };
}

const TIMEOUT_MS = 5_000;
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
const CACHE_MS = 5 * 60_000;
/** A refresh on demand asks the storage at most this often. */
const FORCE_MIN_MS = 10_000;

/**
 * Metric names for total and free bytes, and what several samples of one name mean: 'min' = the same figure of the
 * whole storage repeated (the smallest is the careful one), 'sum' = one per data directory, 'one' = more than one
 * sample is not a figure to trust.
 */
export type MetricPair = readonly [total: string, free: string, many: 'min' | 'sum' | 'one'];
const KNOWN_METRICS: readonly MetricPair[] = [
  ['minio_cluster_capacity_usable_total_bytes', 'minio_cluster_capacity_usable_free_bytes', 'min'],
  ['garage_local_disk_total', 'garage_local_disk_avail', 'sum'],
];
const BUNDLED_METRICS_PATH = '/minio/v2/metrics/cluster';

export interface DetectDeps {
  env: Record<string, string | undefined>;
  statfs: (path: string) => Promise<{ bsize: number | bigint; blocks: number | bigint; bavail: number | bigint }>;
  fetch: typeof fetch;
  readFile: (path: string) => Promise<string>;
  now: () => number;
  /** Every address a name stands for; without it a name is asked as one address. */
  lookup?: (host: string) => Promise<string[]>;
}

const realDeps = (): DetectDeps => ({
  env: process.env, statfs: (p) => statfs(p), fetch: hostFetch, readFile: (p) => readFile(p, 'utf8'), now: Date.now,
  lookup: async (host) => (await lookup(host, { all: true })).map((a) => a.address),
});

/** The samples of one metric as one figure; null = it is not there, not a size, or (`one`) there twice. Samples of a metadata directory do not count. */
export function metricValue(text: string, name: string, many: MetricPair[2] = 'sum'): number | null {
  let found: number | null = null;
  for (const line of text.split('\n')) {
    if (!line.startsWith(name)) continue;
    const rest = line.slice(name.length);
    if (rest[0] !== '{' && rest[0] !== ' ') continue; // a longer name
    if (rest.includes('volume="metadata"')) continue;
    const value = Number(rest.slice(rest.lastIndexOf('}') + 1).trim().split(/\s+/)[0] || NaN);
    if (!Number.isFinite(value) || value < 0) return null;
    if (found !== null && many === 'one') return null;
    found = found === null ? value : many === 'min' ? Math.min(found, value) : found + value;
  }
  return found;
}

/** Total and free bytes out of a metrics answer; null = none of the known pairs is in it. */
export function capacityFromMetrics(text: string, names: readonly MetricPair[] = KNOWN_METRICS): { total: number; free: number } | null {
  for (const [totalName, freeName, many] of names) {
    const total = metricValue(text, totalName, many);
    const free = metricValue(text, freeName, many);
    if (total !== null && free !== null) return { total, free };
  }
  return null;
}

class DetectError extends Error {}
const timedOut = (err: unknown): boolean => [err, (err as { cause?: unknown } | null)?.cause].some((e) => (e as { name?: string } | null | undefined)?.name === 'TimeoutError');

/**
 * fetch never sends a Host header of the caller. A request that carries one (a node of a store, asked by its
 * address under the configured name; plain HTTP only) goes out through node:http. No redirects, as with fetch.
 */
export const hostFetch: typeof fetch = (input, init = {}) => {
  const headers = init.headers as Record<string, string> | undefined;
  if (!headers?.['host']) return fetch(input, init);
  return new Promise((done, fail) => {
    const req = request(String(input), { headers, ...(init.signal ? { signal: init.signal } : {}) }, (res) => {
      const status = res.statusCode ?? 0;
      try {
        if (status >= 300 && status < 400) throw new TypeError('redirect');
        done(new Response(Readable.toWeb(res) as never, { status }));
      } catch (err) {
        req.destroy();
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on('error', fail).end();
  });
};

/** Only sizes that can be true: a wrong figure would skip a copy that fits, or start one that does not. */
function plausible(total: number, free: number): { totalBytes: number; freeBytes: number } {
  if (!Number.isFinite(total) || !Number.isFinite(free) || total <= 0 || free < 0 || free > total || total > Number.MAX_SAFE_INTEGER) throw new DetectError('implausible');
  return { totalBytes: Math.round(total), freeBytes: Math.round(free) };
}

/** `host`: the name the address stands for, sent as Host header (a proxy in front of the nodes routes by it). */
async function fetchText(url: URL, token: string | null, deps: DetectDeps, host?: string): Promise<string> {
  let res: Response;
  try {
    // no redirects: the answer comes from the configured address or not at all
    res = await deps.fetch(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(host ? { host } : {}) } });
  } catch (err) {
    throw new DetectError(timedOut(err) ? 'timeout' : 'unreachable');
  }
  if (!res.ok) { await res.body?.cancel().catch(() => undefined); throw new DetectError(`http-${res.status}`); }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_ANSWER_BYTES) throw new DetectError('answer-too-large');
      chunks.push(chunk);
    }
  } catch (err) {
    throw err instanceof DetectError ? err : new DetectError(timedOut(err) ? 'timeout' : 'unreachable');
  }
  return Buffer.concat(chunks).toString('utf8');
}

function httpUrl(value: string, path?: string): URL {
  let url: URL;
  try { url = path ? new URL(path, value) : new URL(value); } catch { throw new DetectError('bad-address'); }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) throw new DetectError('bad-address');
  return url;
}

/** A file system call with the time limit of the requests: a dead network mount never answers. */
function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DetectError('timeout')), TIMEOUT_MS); timer.unref(); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The look at the directory that has not answered yet: no second one is started beside it (each holds a thread). */
let statPending: Promise<unknown> | null = null;

async function fromVolume(path: string, deps: DetectDeps) {
  if (statPending) throw new DetectError('timeout');
  const work = deps.statfs(path);
  const pending = statPending = work.catch(() => undefined).finally(() => { if (statPending === pending) statPending = null; });
  let s: Awaited<ReturnType<DetectDeps['statfs']>>;
  try { s = await inTime(work); } catch (err) { throw err instanceof DetectError ? err : new DetectError('path-not-readable'); }
  // bavail: what a process without privileges may still write, quota included
  return plausible(Number(s.blocks) * Number(s.bsize), Number(s.bavail) * Number(s.bsize));
}

type Sizes = { totalBytes: number; freeBytes: number; nodes?: { asked: number; answered: number } };

async function oneNode(url: URL, token: string | null, names: readonly MetricPair[], deps: DetectDeps, host?: string): Promise<Sizes> {
  const found = capacityFromMetrics(await fetchText(url, token, deps, host), names);
  if (!found) throw new DetectError('no-capacity-metrics');
  return plausible(found.total, found.free);
}

const MAX_NODES = 32;
/** After this long with fewer nodes, all of them answering, the smaller set counts as the store (a scale-down). */
export const SCALE_DOWN_MS = 24 * 3_600_000;
/**
 * The largest set of nodes of an address that answered completely, and the smallest free space they had then: the
 * ceiling while fewer answer. `smallerSince`: since when fewer nodes are there and all of those answer.
 */
let allNodes: { host: string; count: number; freeBytes: number; smallerSince: number | null } | null = null;

/**
 * Total and free bytes from a metrics address. A name that stands for several addresses (the nodes of a store, as
 * behind a headless service) is asked at every one of them, under the name that was configured, and the node with
 * the least free space counts, with its total: a store that keeps a copy on every node is full when its fullest
 * node is. Asking one address at random would show the room of whichever node answered.
 * A node that does not answer, or that left the name (a headless service drops a pod that is not ready), could be
 * the fullest one. While fewer nodes answer than the largest set that answered completely, the smallest figure of
 * the others counts, but never more than what was free then. A store that was made smaller on purpose is taken as
 * it is after SCALE_DOWN_MS, or when an admin asks again (`forgetNodes`). Before any complete answer (after a
 * restart) the smallest answering node is an upper bound, and `nodes` tells that one is missing.
 * IPv4 and IPv6 addresses of one name are the same nodes twice: the family that answers counts.
 * Over HTTPS a name is asked as one address (the certificate is for the name).
 */
async function fromMetrics(url: URL, token: string | null, names: readonly MetricPair[], deps: DetectDeps): Promise<Sizes> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const seen = allNodes?.host === url.host ? allNodes : null;
  let addresses: string[] = [];
  if (url.protocol === 'http:' && isIP(host) === 0 && deps.lookup) addresses = [...new Set(await inTime(deps.lookup(host)).catch(() => [] as string[]))].sort();
  if (addresses.length < 2 && !seen) return oneNode(url, token, names, deps);
  if (addresses.length > MAX_NODES) throw new DetectError('too-many-nodes');
  const settled = await Promise.allSettled(addresses.length ? addresses.map((address) => {
    const node = new URL(url);
    node.hostname = isIP(address) === 6 ? `[${address}]` : address;
    return oneNode(node, token, names, deps, url.host);
  }) : [oneNode(url, token, names, deps)]);
  const family = (v: 4 | 6) => settled.filter((_, i) => isIP(addresses[i] ?? '') === v);
  const count = (list: typeof settled): number => list.filter((x) => x.status === 'fulfilled').length;
  const [v4, v6] = [family(4), family(6)];
  const answers = v4.length && v6.length ? (count(v6) > count(v4) ? v6 : v4) : settled;
  const good = answers.flatMap((x) => (x.status === 'fulfilled' ? [x.value] : []));
  if (!good.length) { const first = answers[0]!; throw first.status === 'rejected' && first.reason instanceof DetectError ? first.reason : new DetectError('unreachable'); }
  const least = good.reduce((x, y) => (y.freeBytes < x.freeBytes ? y : x));
  const complete = good.length === answers.length;
  const now = deps.now();
  if (complete && seen && answers.length < seen.count) seen.smallerSince ??= now;
  if (complete && (!seen || answers.length >= seen.count || now - seen.smallerSince! >= SCALE_DOWN_MS)) {
    allNodes = { host: url.host, count: answers.length, freeBytes: least.freeBytes, smallerSince: null };
    return { ...least, nodes: { asked: answers.length, answered: good.length } };
  }
  const nodes = { asked: Math.max(answers.length, seen?.count ?? 0), answered: good.length };
  return { totalBytes: least.totalBytes, freeBytes: Math.min(least.freeBytes, seen?.freeBytes ?? Infinity), nodes };
}

/** An admin asked again: a store that got smaller on purpose is taken as it is now. */
export function forgetNodes(): void { allNodes = null; }

/** The token the bundled object store accepts for its metrics: signed with the credentials of the backups, valid a minute. */
function bundledToken(accessKeyId: string, secretAccessKey: string, now: number): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = `${part({ alg: 'HS512', typ: 'JWT' })}.${part({ exp: Math.floor(now / 1000) + 60, sub: accessKeyId, iss: 'prometheus' })}`;
  return `${head}.${createHmac('sha512', secretAccessKey).update(head).digest('base64url')}`;
}

/**
 * Is the storage endpoint inside the own network (a service name, a cluster or local name, a private address)?
 * Only there the token signed with the credentials of the backups is sent without being asked for.
 */
export function isInternalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number) as [number, number];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (isIP(host) === 6) return host === '::1' || /^f[cd]/.test(host);
  return !host.includes('.') || /\.(svc|local|internal|localhost|lan|home\.arpa)$/.test(host) || host.endsWith('.svc.cluster.local');
}

/** One uncached look at every configured source, in order; the first that answers with usable figures wins. */
export async function probeCapacity(deps: DetectDeps = realDeps()): Promise<Capacity> {
  const env = (name: string): string => (deps.env[name] ?? '').trim();
  const sources: Array<{ source: 'volume' | 'endpoint'; read: () => Promise<Sizes> }> = [];
  if (env('BACKUP_STORAGE_PATH')) sources.push({ source: 'volume', read: () => fromVolume(env('BACKUP_STORAGE_PATH'), deps) });
  if (env('BACKUP_STORAGE_METRICS_URL')) {
    sources.push({
      source: 'endpoint',
      read: async () => {
        const url = httpUrl(env('BACKUP_STORAGE_METRICS_URL'));
        const file = env('BACKUP_STORAGE_METRICS_TOKEN_FILE');
        let token = env('BACKUP_STORAGE_METRICS_TOKEN') || null;
        if (!token && file) token = (await inTime(deps.readFile(file)).catch(() => { throw new DetectError('token-file-not-readable'); })).trim() || null;
        const [total, free] = [env('BACKUP_STORAGE_METRICS_TOTAL'), env('BACKUP_STORAGE_METRICS_FREE')];
        if (!total !== !free) throw new DetectError('bad-metric-names'); // one name alone would silently use the built-in ones
        return fromMetrics(url, token, total ? [[total, free, 'one']] : KNOWN_METRICS, deps);
      },
    });
  } else {
    sources.push({
      source: 'endpoint',
      read: async () => {
        let s3: ReturnType<typeof backupS3Options>;
        try { s3 = backupS3Options(deps.env); } catch { throw new DetectError('storage-not-configured'); }
        const { accessKeyId, secretAccessKey } = s3.credentials;
        const url = httpUrl(s3.endpoint, BUNDLED_METRICS_PATH);
        if (!isInternalHost(url.hostname) && !/^(1|true|yes)$/i.test(env('BACKUP_STORAGE_ASK_ENDPOINT'))) throw new DetectError('not-asked');
        return fromMetrics(url, bundledToken(accessKeyId, secretAccessKey, deps.now()), KNOWN_METRICS, deps);
      },
    });
  }
  const failed: string[] = [];
  for (const { source, read } of sources) {
    try {
      return { ...(await read()), source, detectedAt: new Date(deps.now()) };
    } catch (err) {
      // never the message of a foreign error: it may carry an address
      failed.push(`${source}:${err instanceof DetectError ? err.message : 'error'}`);
    }
  }
  return { totalBytes: null, freeBytes: null, source: 'unknown', detectedAt: new Date(deps.now()), detail: failed.join(',') };
}

let cached: { at: number; value: Promise<Capacity> } | null = null;
let lastLogged: string | undefined;

/**
 * The capacity of the backup storage, at most five minutes old; `force` asks again (at most every ten seconds).
 * Resolves within the time limits above, also while the storage is down.
 */
export function detectCapacity(opts: { force?: boolean } = {}, deps: DetectDeps = realDeps()): Promise<Capacity> {
  const age = cached ? deps.now() - cached.at : Infinity;
  if (cached && age >= 0 && age < (opts.force ? FORCE_MIN_MS : CACHE_MS)) return cached.value;
  if (opts.force) forgetNodes();
  const value = probeCapacity(deps).catch((): Capacity => ({ totalBytes: null, freeBytes: null, source: 'unknown', detectedAt: new Date(deps.now()), detail: 'error' })).then((c) => {
    const state = `${c.source}:${c.detail ?? ''}`;
    // once per change, not once per look
    if (state !== lastLogged) {
      lastLogged = state;
      if (c.source === 'unknown') log.warn({ detail: c.detail }, 'Capacity of the backup storage not readable; the limit entered by an admin applies');
      else log.info({ source: c.source, totalBytes: c.totalBytes, freeBytes: c.freeBytes }, 'Capacity of the backup storage read');
    }
    return c;
  });
  cached = { at: deps.now(), value };
  return value;
}

/** For tests. */
export function resetCapacityCache(): void {
  cached = null;
  allNodes = null;
  lastLogged = undefined;
  statPending = null;
}
