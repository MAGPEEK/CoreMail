/**
 * Where the external storage may lie: an admin enters its address, the server connects to it. Never this host
 * itself, a link-local address or a metadata service; private ranges stay allowed (a NAS in the own network).
 * Checked on the address that is connected to, for the check of a target and for every run alike.
 */
import { BlockList, isIP } from 'node:net';
import dns from 'node:dns';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { request } from 'node:https';
import { Readable } from 'node:stream';
import { normalizeIp } from '@coremail/core';

const never = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ['100.100.100.200', 32], ['192.0.0.192', 32], // metadata services outside the link-local range
] as const) never.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [['::', 128], ['::1', 128], ['fe80::', 10], ['ff00::', 8], ['fd00:ec2::', 32],
  // no way to tell what they reach: local-use NAT64, Teredo (the IPv4 address is hidden in it) and the old site-local range
  ['64:ff9b:1::', 48], ['2001::', 32], ['fec0::', 10]] as const) never.addSubnet(net, prefix, 'ipv6');

export type AddressRule = (ip: string) => boolean;

/** The 16 bytes of an IPv6 address (also with a dotted quad at its end); null = not one. */
function v6Bytes(ip: string): number[] | null {
  if (isIP(ip) !== 6) return null;
  const quad = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  const text = quad ? `${quad[1]}${((Number(quad[2]) << 8) | Number(quad[3])).toString(16)}:${((Number(quad[4]) << 8) | Number(quad[5])).toString(16)}` : ip;
  const [head, tail] = text.split('::') as [string, string | undefined];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  return groups.length === 8 ? groups.flatMap((g) => { const n = parseInt(g, 16); return [n >> 8, n & 255]; }) : null;
}

/** The IPv4 address an IPv6 address stands for: IPv4-compatible and -mapped forms, NAT64 and 6to4. */
function embeddedV4(ip: string): string | null {
  const b = v6Bytes(ip);
  if (!b) return null;
  const zero = (from: number, to: number): boolean => b.slice(from, to).every((x) => x === 0);
  const last = b.slice(12).join('.');
  if (zero(0, 12)) return b[12] || b[13] ? last : null; // ::a.b.c.d (:: and ::1 are judged as IPv6)
  if (zero(0, 10) && b[10] === 255 && b[11] === 255) return last; // ::ffff:a.b.c.d
  if (zero(0, 8) && b[8] === 255 && b[9] === 255 && zero(10, 12)) return last; // ::ffff:0:a.b.c.d
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return last; // 64:ff9b::/96
  if (b[0] === 0x20 && b[1] === 0x02) return b.slice(2, 6).join('.'); // 2002::/16
  return null;
}

export const addressAllowed: AddressRule = (ip) => {
  const v = normalizeIp(ip);
  const family = isIP(v);
  if (family === 4) return !never.check(v, 'ipv4');
  if (family !== 6 || never.check(v, 'ipv6')) return false;
  const inner = embeddedV4(v);
  return inner === null || !never.check(inner, 'ipv4');
};

/** One text for every refused address, whatever it is: the answer must not tell what runs where. */
export class AddressError extends Error {
  constructor() { super('the address of the external storage is not allowed'); this.name = 'AddressError'; }
}

/** A host that is written as an address is never looked up: checked here. */
export function assertHost(host: string, allowed: AddressRule): void {
  const v = normalizeIp(host);
  if (isIP(v) !== 0 && !allowed(v)) throw new AddressError();
}

/** The address to connect to: every address of the name must be allowed (a name that answers differently later is looked up again). */
export async function resolveHost(host: string, allowed: AddressRule): Promise<string> {
  const v = normalizeIp(host);
  if (isIP(v) !== 0) { assertHost(v, allowed); return v; }
  const found = await dns.promises.lookup(host, { all: true });
  if (!found.length || found.some((a) => !allowed(a.address))) throw new AddressError();
  return found[0]!.address;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** `lookup` of an HTTP agent: the connection goes to the address that was checked. */
export const guardedLookup = (allowed: AddressRule) => (hostname: string, options: LookupOptions | number | LookupCallback, callback?: LookupCallback): void => {
  const cb = (typeof options === 'function' ? options : callback) as LookupCallback;
  const opts: LookupOptions = typeof options === 'object' && options !== null ? options : {};
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) { cb(err, ''); return; }
    const list = addresses as LookupAddress[];
    if (!list.length || list.some((a) => !allowed(a.address))) { cb(new AddressError(), ''); return; }
    if (opts.all) cb(null, list);
    else cb(null, list[0]!.address, list[0]!.family);
  });
};

/**
 * `fetch` over HTTPS with the guarded lookup; follows no redirect. No byte for two minutes ends a request before
 * its headers, no byte for ten minutes after them (an archive may take hours to read, but not stand still).
 */
export const guardedFetch = (allowed: AddressRule, send: typeof request = request): typeof fetch => (input, init = {}) => new Promise((done, fail) => {
  const req = send(String(input), { method: init.method ?? 'GET', headers: init.headers as Record<string, string>, lookup: guardedLookup(allowed) as never, timeout: 120_000 }, (res) => {
    // reading may take hours, but not without a byte for ten minutes
    req.setTimeout(600_000);
    const status = res.statusCode ?? 0;
    const empty = init.method === 'HEAD' || status === 204 || status === 205 || status === 304;
    if (empty) res.resume();
    try {
      done(new Response(empty ? null : Readable.toWeb(res) as never, { status, headers: Object.entries(res.headers).map(([k, v]) => [k, String(v)] as [string, string]) }));
    } catch (err) {
      // a status no answer may have (below 200, above 599): an error of this request, never of the process
      req.destroy();
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  });
  req.on('timeout', () => req.destroy(new Error('no answer within two minutes'))).on('error', fail);
  req.end(init.body as Buffer | string | undefined);
});
