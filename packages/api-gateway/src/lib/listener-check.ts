/**
 * Does a configured mail port (ServiceListener) really listen? The row only says
 * what should run: a port that cannot be bound is given up, and an address this
 * server does not have falls back to all interfaces (core net/listen.ts).
 */
import { isIPv6 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { hostPort, httpServiceDefs, probeHost, tcpProbe } from './service-health.js';

/** ok · closed = nothing answers · fallback = the address is unknown here, it listens on all interfaces. */
export type ListenState = 'ok' | 'closed' | 'fallback';

export interface ListenerCheckDeps {
  probe: (host: string, port: number) => Promise<boolean>;
  localAddresses: () => string[];
}

const defaults: ListenerCheckDeps = {
  probe: tcpProbe,
  localAddresses: () => Object.values(networkInterfaces()).flatMap((i) => (i ?? []).map((a) => a.address)),
};

/** One spelling per address: IPv6 lower case and shortened, without the zone. */
function canonical(address: string): string {
  const a = address.trim().replace(/%.*$/, '');
  return isIPv6(a) ? new URL(`http://[${a}]`).hostname.slice(1, -1) : a;
}

export async function checkListener(l: { address: string; port: number }, deps: ListenerCheckDeps = defaults): Promise<ListenState> {
  const wildcard = probeHost(canonical(l.address), '') === '';
  const host = wildcard ? '127.0.0.1' : l.address;
  // never probe an address of another machine: its answer would look like ours
  const unknown = !host.startsWith('127.') && !deps.localAddresses().map(canonical).includes(canonical(host));
  if (!(await deps.probe(unknown ? '127.0.0.1' : host, l.port))) return 'closed';
  return unknown ? 'fallback' : 'ok';
}

/** Ports the server's own HTTP services use in the same container. */
export function internalPorts(httpsPort: number, env: NodeJS.ProcessEnv = process.env): Set<number> {
  const own = httpServiceDefs(env).map((s) => hostPort(s.url)).filter((h) => h && ['localhost', '127.0.0.1', '::1'].includes(h.host));
  return new Set([Number(env['API_PORT'] ?? 3000), httpsPort, ...own.map((h) => h!.port)]);
}
