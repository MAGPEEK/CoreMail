// Opt-in step (10.9): TLS passthrough + PROXY protocol on the integrated HTTPS server.
// Needs the overlay infra/docker/docker-compose.e2e-proxy.yml (HAProxy, mode tcp,
// `send-proxy-v2`, fixed address <prefix>.3 = the only HTTPS_PROXY_PROTOCOL_FROM entry).
//  (a) HTTPS through HAProxy: TLS handshake, GET /healthz 200, the certificate is the one
//      the app serves directly (same SHA-256 fingerprint for the same SNI);
//  (b) a web login through HAProxy records the client address HAProxy saw (its log),
//      never HAProxy's own address (GET /auth/sessions → ipAddress of the session);
//  (c) a PROXY v2 header sent by the runner straight to the app's HTTPS port (a peer that
//      is not listed) is refused: connection closed, no TLS handshake;
//  (d) direct TLS without a header to the app's HTTPS port still works.
// Not part of the default run: `node scripts/e2e/run.mjs proxy-protocol` (after setup + users).
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { check, assert, creds, waitFor, HOST, PORTS, DOMAIN, CONTAINER } from '../lib.mjs';

const HAPROXY = process.env.E2E_HAPROXY_CONTAINER ?? 'coremail-e2e-haproxy';
const PROXY_PORT = +(process.env.E2E_PROXY_HTTPS_PORT ?? 18444);
const NET_PREFIX = process.env.E2E_PROXY_NET_PREFIX ?? '10.253.255';
const HAPROXY_IP = `${NET_PREFIX}.3`;
const SERVERNAME = `mail.${DOMAIN}`;

const docker = (args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const plainIp = (ip) => String(ip ?? '').replace(/^::ffff:/i, '');

/** One HTTPS request (self-signed certificates accepted) → status, JSON body and the peer certificate. */
function httpsRequest(port, method, path, { body, token } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers = { Host: SERVERNAME };
  if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(payload); }
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: HOST, port, method, path, headers, servername: SERVERNAME, rejectUnauthorized: false, agent: false, timeout: 15_000,
    }, (res) => {
      const cert = res.socket.getPeerCertificate();
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json; try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
        resolve({ status: res.statusCode, text, json, fingerprint: cert?.raw ? new X509Certificate(cert.raw).fingerprint256 : null, subject: cert?.subject?.CN });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`timeout ${method} ${path} on :${port}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** PROXY protocol v2 header, PROXY command, TCP over IPv4 (spec section 2.2). */
function proxyV2Header(src, dst, srcPort, dstPort) {
  const sig = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);
  const addr = Buffer.alloc(12);
  src.split('.').forEach((o, i) => { addr[i] = +o; });
  dst.split('.').forEach((o, i) => { addr[4 + i] = +o; });
  addr.writeUInt16BE(srcPort, 8);
  addr.writeUInt16BE(dstPort, 10);
  return Buffer.concat([sig, Buffer.from([0x21, 0x11, 0x00, 0x0c]), addr]);
}

/**
 * Sends a PROXY v2 header to the port, then starts a TLS handshake on the same
 * connection. Resolves with what happened: bytes received before the close and
 * whether the handshake completed.
 */
function sendForgedHeader(port) {
  return new Promise((resolve) => {
    const raw = net.connect({ host: HOST, port });
    let received = 0;
    let handshake = false;
    let settled = false;
    const finish = (how) => { if (settled) return; settled = true; clearTimeout(timer); raw.destroy(); resolve({ how, received, handshake }); };
    const timer = setTimeout(() => finish('still open after 8 s'), 8000);
    raw.on('data', (c) => { received += c.length; });
    raw.on('error', (e) => finish(`error ${e.code ?? e.message}`));
    raw.on('close', () => finish('closed'));
    raw.on('connect', () => {
      raw.write(proxyV2Header('203.0.113.77', '10.0.0.1', 40000, 443));
      // A real ClientHello after the header (as a proxy would forward it).
      setTimeout(() => {
        if (settled || raw.destroyed) return;
        const t = tls.connect({ socket: raw, servername: SERVERNAME, rejectUnauthorized: false }, () => { handshake = true; finish('TLS handshake completed'); });
        t.on('error', () => { /* the close of raw decides */ });
      }, 300);
    });
  });
}

export async function run(state) {
  // ── Preconditions: the overlay is up ───────────────────────────────────────
  let haproxyIp = null;
  let trusted = null;
  try {
    const nets = JSON.parse(docker(['inspect', '-f', '{{json .NetworkSettings.Networks}}', HAPROXY]));
    haproxyIp = Object.values(nets).map((n) => n.IPAddress).find(Boolean) ?? null;
    const env = JSON.parse(docker(['inspect', '-f', '{{json .Config.Env}}', CONTAINER]));
    trusted = env.find((e) => e.startsWith('HTTPS_PROXY_PROTOCOL_FROM='))?.split('=')[1] ?? '';
  } catch { /* reported below */ }
  const ready = await check('proxy-protocol: overlay up (HAProxy at its fixed address, the only trusted PROXY peer)', async () => {
    assert(haproxyIp, `container ${HAPROXY} not found — start the stack with -f infra/docker/docker-compose.e2e-proxy.yml (docs/e2e.md)`);
    assert(haproxyIp === HAPROXY_IP, `HAProxy at ${haproxyIp}, expected ${HAPROXY_IP} (E2E_PROXY_NET_PREFIX)`);
    assert(trusted === HAPROXY_IP, `HTTPS_PROXY_PROTOCOL_FROM of ${CONTAINER} is "${trusted}", expected ${HAPROXY_IP}`);
    return `${HAPROXY} ${haproxyIp}; HTTPS_PROXY_PROTOCOL_FROM=${trusted}`;
  });
  if (!ready) return;

  // ── (d) direct TLS without a header ────────────────────────────────────────
  let direct = null;
  await check('proxy-protocol: direct TLS to the app (no header) still works', async () => {
    direct = await waitFor(async () => {
      const r = await httpsRequest(PORTS.https, 'GET', '/healthz').catch(() => null);
      return r?.status === 200 ? r : null;
    }, { timeout: 60_000, interval: 2000, what: `GET /healthz on :${PORTS.https}` });
    return `:${PORTS.https} GET /healthz 200, certificate CN=${direct.subject}`;
  });

  // ── (a) HTTPS through HAProxy ──────────────────────────────────────────────
  await check('proxy-protocol: HTTPS through HAProxy (send-proxy-v2): handshake, /healthz 200, CoreMail certificate', async () => {
    const r = await waitFor(async () => {
      const x = await httpsRequest(PROXY_PORT, 'GET', '/healthz').catch(() => null);
      return x?.status === 200 ? x : null;
    }, { timeout: 30_000, interval: 1000, what: `GET /healthz through HAProxy :${PROXY_PORT}` });
    assert(r.fingerprint, 'no peer certificate through HAProxy');
    assert(direct && r.fingerprint === direct.fingerprint,
      `certificate through HAProxy ${r.fingerprint} differs from the app's own ${direct?.fingerprint}`);
    return `:${PROXY_PORT} → ${HAPROXY_IP} → app:443; /healthz 200; same certificate as direct (CN=${r.subject}, ${r.fingerprint.slice(0, 23)}…)`;
  });

  // ── (b) the client address CoreMail records is the one HAProxy saw ────────
  await check('proxy-protocol: a login through HAProxy records the real client address, not HAProxy\'s', async () => {
    const email = state.users?.b?.email;
    assert(email, 'state.users.b missing — run the setup and users steps first');
    const since = new Date(Date.now() - 2000).toISOString();
    const login = await httpsRequest(PROXY_PORT, 'POST', '/auth/login', { body: { email, password: creds().userB } });
    assert(login.status === 200 && login.json?.accessToken, `login through HAProxy: ${login.status} ${login.text.slice(0, 200)}`);
    const list = await httpsRequest(PROXY_PORT, 'GET', '/auth/sessions', { token: login.json.accessToken });
    assert(list.status === 200 && Array.isArray(list.json), `GET /auth/sessions: ${list.status} ${list.text.slice(0, 200)}`);
    const current = list.json.find((s) => s.current);
    assert(current, 'current session not in /auth/sessions');
    const recorded = plainIp(current.ipAddress);
    // Addresses HAProxy saw on its frontend (log line per connection, logged at its start).
    const logs = execFileSync('docker', ['logs', '--since', since, HAPROXY], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const seen = [...new Set([...logs.matchAll(/e2e-haproxy client=([0-9a-f.:]+):\d+ /gi)].map((m) => plainIp(m[1])))];
    // End the test session again (B's other sessions stay).
    await httpsRequest(PROXY_PORT, 'DELETE', `/auth/sessions/${current.id}`, { token: login.json.accessToken }).catch(() => null);
    assert(recorded, `session without ipAddress: ${JSON.stringify(current)}`);
    assert(recorded !== HAPROXY_IP, `CoreMail recorded HAProxy's own address ${recorded} — the PROXY header was not applied`);
    assert(seen.length > 0, `no client line in the HAProxy log since ${since}`);
    assert(seen.includes(recorded), `CoreMail recorded ${recorded}, HAProxy saw ${seen.join(', ')}`);
    return `session ipAddress ${recorded} = client address in the HAProxy log (HAProxy itself: ${HAPROXY_IP})`;
  });

  // ── (c) a forged header from an unlisted peer is refused ──────────────────
  await check('proxy-protocol: a PROXY v2 header sent directly to the app (unlisted peer) is refused, no TLS', async () => {
    const r = await sendForgedHeader(PORTS.https);
    assert(!r.handshake, 'TLS handshake completed after a forged PROXY header');
    assert(r.how === 'closed' || r.how.startsWith('error'), `connection ${r.how}`);
    assert(r.received === 0, `${r.received} bytes received from the app after the forged header`);
    // The app's refusal log line, when the container log carries it (informational).
    let logged = 'refusal not checked in the container log';
    try {
      const out = execFileSync('docker', ['logs', '--since', '2m', CONTAINER], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      if (/PROXY header from a peer not in HTTPS_PROXY_PROTOCOL_FROM/.test(out)) logged = 'refusal logged by the app';
    } catch { /* informational only */ }
    return `connection ${r.how}, 0 bytes, no handshake; ${logged}`;
  });
}
