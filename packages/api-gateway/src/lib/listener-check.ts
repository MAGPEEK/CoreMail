/**
 * Does a configured mail port (ServiceListener) really listen? The row only says
 * what should run: a port that cannot be bound is given up, and an address this
 * server does not have falls back to all interfaces (core net/listen.ts).
 */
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

export async function checkListener(l: { address: string; port: number }, deps: ListenerCheckDeps = defaults): Promise<ListenState> {
  const host = probeHost(l.address, '127.0.0.1');
  // never probe an address of another machine: its answer would look like ours
  const unknown = host !== '127.0.0.1' && !deps.localAddresses().includes(host);
  if (!(await deps.probe(unknown ? '127.0.0.1' : host, l.port))) return 'closed';
  return unknown ? 'fallback' : 'ok';
}

/** Ports the server's own HTTP services use in the same container. */
export function internalPorts(httpsPort: number, env: NodeJS.ProcessEnv = process.env): Set<number> {
  const own = httpServiceDefs(env).map((s) => hostPort(s.url)).filter((h) => h && ['localhost', '127.0.0.1', '::1'].includes(h.host));
  return new Set([Number(env['API_PORT'] ?? 3000), httpsPort, ...own.map((h) => h!.port)]);
}
