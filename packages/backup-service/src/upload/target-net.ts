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
for (const [net, prefix] of [['::', 128], ['::1', 128], ['fe80::', 10], ['ff00::', 8], ['fd00:ec2::', 32]] as const) never.addSubnet(net, prefix, 'ipv6');

export type AddressRule = (ip: string) => boolean;

export const addressAllowed: AddressRule = (ip) => {
  const v = normalizeIp(ip);
  const family = isIP(v);
  return family === 4 ? !never.check(v, 'ipv4') : family === 6 ? !never.check(v, 'ipv6') : false;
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
 * `fetch` over HTTPS with the guarded lookup; follows no redirect. No answer for two minutes ends a request;
 * once the headers are there nothing is limited any more (an archive may take hours to read).
 */
export const guardedFetch = (allowed: AddressRule): typeof fetch => (input, init = {}) => new Promise((done, fail) => {
  const req = request(String(input), { method: init.method ?? 'GET', headers: init.headers as Record<string, string>, lookup: guardedLookup(allowed) as never, timeout: 120_000 }, (res) => {
    req.setTimeout(0);
    const status = res.statusCode ?? 0;
    const empty = init.method === 'HEAD' || status === 204 || status === 304;
    if (empty) res.resume();
    done(new Response(empty ? null : Readable.toWeb(res) as never, { status, headers: Object.entries(res.headers).map(([k, v]) => [k, String(v)] as [string, string]) }));
  });
  req.on('timeout', () => req.destroy(new Error('no answer within two minutes'))).on('error', fail);
  req.end(init.body as Buffer | string | undefined);
});
