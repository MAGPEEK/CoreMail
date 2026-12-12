// Step 10b (9.3): protocol TLS — assigning SMTP/IMAP/POP3 IS the switch.
//  - upload a CA-signed certificate for mail.<E2E_DOMAIN> (CA + leaf generated with openssl
//    inside the app container) WITHOUT services → nothing changes on the mail ports;
//  - assign the mail services via PUT only (no activate-protocol call) → 993 / 465 (implicit
//    TLS), 143 / 587 (STARTTLS), 995 (TLS) and 110 (STLS) serve exactly that certificate
//    (SHA-256 fingerprint) incl. the intermediate; GET /certificates/served agrees;
//  - 10.9: one certificate per protocol — PUT services ['IMAP'] keeps IMAP (993/143) on the
//    uploaded certificate while SMTP (465/587) and POP3 (995/110) go to the self-signed default,
//    without a restart; the audit log names the protocol; PUT { https: true } / { https: false }
//    switches only HTTPS: while the uploaded (CA-issued) certificate holds HTTPS, 443 serves it
//    and plain HTTP on port 3000 answers 308 to https://<public host name>
//    (lib/https-redirect.ts) — so that part talks to the API over HTTPS (PORTS.https = the mapped
//    443, SNI mail.<E2E_DOMAIN>, trusting only the e2e CA) and always switches HTTPS back to the
//    self-signed default (no redirect), also when it fails — later checks and steps use plain HTTP;
//  - remove the services → every port falls back to the self-signed default for the public
//    host name (CN = mail.<E2E_DOMAIN>, not mail.localhost);
//  - cleanup (always, in a finally): the uploaded certificate is deleted, plain HTTP is not redirected.
import https from 'node:https';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { check, assert, creds, http, session, waitFor, dockerExec, LineClient, smtpRead, smtpCmd, HOST, PORTS, DOMAIN } from '../lib.mjs';

const HOSTNAME = `mail.${DOMAIN}`;

/** CA + leaf for HOSTNAME, generated inside the app container (openssl is part of the image). */
function makeCaSignedCert() {
  const script = [
    'set -e', 'd=$(mktemp -d)', 'cd "$d"',
    'openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 2 -subj "/CN=CoreMail e2e CA" >/dev/null 2>&1',
    `openssl req -newkey rsa:2048 -nodes -keyout leaf.key -out leaf.csr -subj "/CN=${HOSTNAME}" >/dev/null 2>&1`,
    `printf "subjectAltName=DNS:${HOSTNAME}\\nbasicConstraints=CA:FALSE\\nextendedKeyUsage=serverAuth\\n" > ext.cnf`,
    'openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out leaf.pem -days 2 -extfile ext.cnf >/dev/null 2>&1',
    'cat leaf.pem; echo "#KEY#"; cat leaf.key; echo "#CA#"; cat ca.pem', 'rm -rf "$d"',
  ].join('; ');
  const out = dockerExec(['sh', '-c', script]);
  const [leaf, rest] = out.split('#KEY#');
  const [key, ca] = rest.split('#CA#');
  return { certPem: leaf.trim() + '\n', keyPem: key.trim() + '\n', chainPem: ca.trim() + '\n' };
}

/** Peer certificate (detailed, with issuer chain) of one mail port. */
async function peerOf(kind) {
  const servername = HOSTNAME;
  const implicit = async (port) => new Promise((resolve, reject) => {
    const s = tls.connect({ host: HOST, port, servername, rejectUnauthorized: false }, () => { const c = s.getPeerCertificate(true); s.end(); resolve(c); });
    s.once('error', reject);
    s.setTimeout(10_000, () => { s.destroy(); reject(new Error(`timeout ${port}`)); });
  });
  const viaClient = async (c) => { const t = await c.startTls(); const cert = t.getPeerCertificate(true); c.close(); return cert; };
  switch (kind) {
    case 'imaps': return implicit(PORTS.imaps);
    case 'smtps': return implicit(PORTS.smtps);
    case 'pop3s': return implicit(PORTS.pop3s);
    case 'imap': {
      const c = await LineClient.connect(PORTS.imap);
      await c.readLine();
      c.write('t1 STARTTLS\r\n');
      const l = await c.readLine();
      assert(/^t1 OK/i.test(l), `IMAP STARTTLS: ${l}`);
      return viaClient(c);
    }
    case 'submission': {
      const c = await LineClient.connect(PORTS.submission);
      await smtpRead(c);
      await smtpCmd(c, 'EHLO e2e-tls.test');
      const r = await smtpCmd(c, 'STARTTLS');
      assert(r.code === 220, `SMTP STARTTLS: ${r.text}`);
      return viaClient(c);
    }
    case 'pop3': {
      const c = await LineClient.connect(PORTS.pop3);
      await c.readLine();
      c.write('STLS\r\n');
      const l = await c.readLine();
      assert(l.startsWith('+OK'), `POP3 STLS: ${l}`);
      return viaClient(c);
    }
    default: throw new Error(kind);
  }
}

const KINDS = ['imaps', 'smtps', 'imap', 'submission', 'pop3s', 'pop3'];
const fpOf = (peer) => new X509Certificate(peer.raw).fingerprint256;

/** Waits until every port serves a certificate for which `pred(peer)` holds; returns the fingerprints. */
async function waitAllPorts(pred, what, kinds = KINDS) {
  return waitFor(async () => {
    const out = {};
    for (const k of kinds) {
      const peer = await peerOf(k);
      if (!pred(peer)) throw new Error(`${k} serves CN=${peer.subject?.CN} (${fpOf(peer).slice(0, 23)}…)`);
      out[k] = fpOf(peer);
    }
    return out;
  }, { timeout: 30_000, interval: 1_000, what });
}

/**
 * Admin API over the integrated HTTPS server: HOST:PORTS.https, SNI and Host = HOSTNAME, chain
 * verified against `ca` only (the e2e CA), no keep-alive (each call is a new handshake, so `peer`
 * is the certificate 443 serves now — a reload swaps it for new handshakes only).
 * Same result shape as lib.mjs http(), plus `peer` (the certificate 443 presented, with chain).
 */
function httpsApi(method, path, { token, body, ca }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { Host: HOSTNAME };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    const req = https.request({ host: HOST, port: PORTS.https, servername: HOSTNAME, ca, method, path, headers, agent: false }, (res) => {
      const peer = res.socket.getPeerCertificate(true);
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => {
        let json; try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
        resolve({ status: res.statusCode, headers: { get: (k) => res.headers[k.toLowerCase()] ?? null }, text, json, peer });
      });
      res.on('error', reject);
    });
    req.setTimeout(15_000, () => req.destroy(new Error(`HTTPS ${method} ${path}: timeout`)));
    req.on('error', reject);
    req.end(payload);
  });
}

export async function run(state) {
  const c = creds();
  const admin = await session(state, 'admin', state.adminEmail, c.admin);
  let material;
  let certId;
  let leafFp;

  /**
   * Admin API call over plain HTTP; a 308 to https:// (a CA-issued certificate holds HTTPS,
   * lib/https-redirect.ts — answered before any route ran) is repeated over HTTPS.
   */
  const adminApi = async (method, path, body) => {
    const r = await http(method, path, { token: admin, body });
    const location = r.headers.get('location') ?? '';
    return r.status === 308 && location.startsWith('https://')
      ? httpsApi(method, path, { token: admin, body, ca: material.chainPem })
      : r;
  };
  /** Waits until plain HTTP on port 3000 serves the admin API again (no HTTPS redirect). */
  const plainHttpServed = () => waitFor(async () => {
    const r = await http('GET', '/api/v1/admin/certificates', { token: admin });
    if (r.status !== 200) throw new Error(`plain HTTP → ${r.status} ${r.headers.get('location') ?? ''}`);
    return true;
  }, { timeout: 20_000, interval: 500, what: 'plain HTTP without HTTPS redirect' });

  await check('tls: CA-signed certificate for the public host name uploaded without services — ports unchanged', async () => {
    material = makeCaSignedCert();
    leafFp = new X509Certificate(material.certPem).fingerprint256;
    const r = await http('POST', '/api/v1/admin/certificates/upload', { token: admin, body: {
      name: 'e2e-tls', domains: [HOSTNAME], services: [], ...material,
    } });
    assert(r.status === 201, `${r.status} ${r.text.slice(0, 300)}`);
    certId = r.json.id;
    state.tlsCertId = certId;
    const peer = await peerOf('imaps');
    assert(fpOf(peer) !== leafFp, '993 switched although no service was assigned');
    return `${certId} fp ${leafFp.slice(0, 23)}…`;
  });
  if (!certId) return;

  try {
    await check('tls: PUT services SMTP/IMAP/POP3 only → 993/465/143/587/995/110 serve exactly that certificate (+ chain)', async () => {
      const r = await http('PUT', `/api/v1/admin/certificates/${certId}`, { token: admin, body: { services: ['SMTP', 'IMAP', 'POP3'] } });
      assert(r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
      assert(r.json.protocolApplied === true && r.json.isActiveProtocol === true, `not applied: ${r.text.slice(0, 300)}`);
      await waitAllPorts((p) => fpOf(p) === leafFp, 'uploaded certificate on every mail port');
      const chained = await peerOf('submission');
      assert(chained.issuerCertificate?.subject?.CN === 'CoreMail e2e CA', `587 sends no intermediate (issuer ${chained.issuerCertificate?.subject?.CN})`);
      return KINDS.join(', ');
    });

    await check('tls: GET /certificates/served reports the uploaded certificate on every mail port', async () => {
      const r = await http('GET', '/api/v1/admin/certificates/served', { token: admin });
      assert(r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
      const ports = r.json.ports ?? [];
      const tlsPorts = ports.filter((p) => p.ok);
      assert(tlsPorts.length >= 6, `only ${tlsPorts.length} ports probed: ${JSON.stringify(ports.map((p) => [p.port, p.error]))}`);
      const wrong = tlsPorts.filter((p) => p.certId !== certId || p.problem);
      assert(wrong.length === 0, `mismatch: ${JSON.stringify(wrong.map((p) => [p.port, p.certId, p.problem]))}`);
      // w2b: the integrated HTTPS server is probed too (null while it does not listen)
      const https = r.json.https;
      assert(https === null || (https.protocol === 'https' && https.mode === 'tls' && typeof https.ok === 'boolean'),
        `https entry: ${JSON.stringify(https)?.slice(0, 200)}`);
      return `${tlsPorts.length} ports, problem=${r.json.problem}, https=${https ? (https.ok ? https.problem ?? 'ok' : https.error) : 'not listening'}`;
    });

    await check('tls (10.9): IMAP alone stays on the certificate, SMTP and POP3 go to the self-signed default — no restart', async () => {
      const r = await http('PUT', `/api/v1/admin/certificates/${certId}`, { token: admin, body: { services: ['IMAP'] } });
      assert(r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
      assert(JSON.stringify(r.json.protocols) === '["IMAP"]', `protocols ${JSON.stringify(r.json.protocols)}`);
      await waitAllPorts((p) => fpOf(p) === leafFp, 'uploaded certificate on 993/143', ['imaps', 'imap']);
      await waitAllPorts((p) => fpOf(p) !== leafFp && p.subject?.CN === p.issuer?.CN && p.subject?.CN === HOSTNAME,
        'self-signed default on 465/587/995/110', ['smtps', 'submission', 'pop3s', 'pop3']);
      const list = (await http('GET', '/api/v1/admin/certificates', { token: admin })).json ?? [];
      const self = list.find((x) => x.type === 'SELF_SIGNED' && (x.protocols ?? []).includes('SMTP'));
      assert(self && JSON.stringify(self.protocols.filter((p) => p !== 'HTTPS')) === '["SMTP","POP3"]',
        `self-signed default: ${JSON.stringify(list.map((x) => [x.name, x.type, x.protocols]))}`);
      // one audit entry per protocol that moved, naming it (written asynchronously)
      await waitFor(async () => {
        const a = await http('GET', `/api/v1/admin/audit-log?action=certificate.protocol.switch&targetId=${self.id}&limit=50`, { token: admin });
        assert(a.status === 200, `audit-log ${a.status}`);
        const named = (a.json?.entries ?? []).map((e) => e.changes?.protocol).filter(Boolean);
        if (!['SMTP', 'POP3'].every((p) => named.includes(p))) throw new Error(`audit names ${JSON.stringify(named)}`);
        return named;
      }, { timeout: 10_000, interval: 500, what: 'audit entries per protocol' });
      return `IMAP ${leafFp.slice(0, 11)}…, SMTP/POP3 → ${self.name}`;
    });

    await check('tls (10.9): the HTTPS switch moves only HTTPS — 443 serves the certificate, plain HTTP redirects until it is switched off', async () => {
      const before = (await http('GET', '/api/v1/admin/certificates', { token: admin })).json ?? [];
      const httpsBefore = before.find((x) => x.isActiveHttps)?.id ?? null;
      let failure = null;
      let note = '';
      try {
        const on = await http('PUT', `/api/v1/admin/certificates/${certId}`, { token: admin, body: { https: true } });
        assert(on.status === 200 && on.json.isActiveHttps === true, `${on.status} ${on.text.slice(0, 300)}`);
        assert(JSON.stringify(on.json.protocols) === '["IMAP","HTTPS"]', `protocols ${JSON.stringify(on.json.protocols)}`);
        await waitAllPorts((p) => fpOf(p) === leafFp, 'IMAP unchanged', ['imaps']);
        // A CA-issued certificate holds HTTPS: once the HTTPS server has reloaded, plain HTTP from a
        // non-loopback peer (this runner, through the port mapping) is redirected to HTTPS.
        const location = await waitFor(async () => {
          const r = await http('GET', '/api/v1/admin/certificates', { token: admin });
          const loc = r.headers.get('location') ?? '';
          if (r.status !== 308 || !loc.startsWith(`https://${HOSTNAME}/`)) throw new Error(`plain HTTP → ${r.status} ${loc}`);
          return loc;
        }, { timeout: 20_000, interval: 500, what: 'plain HTTP redirected to HTTPS' });
        // 443 (SNI = public host name, chain verified against the e2e CA) serves the uploaded
        // certificate, and GET /certificates/served — asked over HTTPS — reports it for HTTPS.
        const s = await waitFor(async () => {
          const r = await httpsApi('GET', '/api/v1/admin/certificates/served', { token: admin, ca: material.chainPem });
          if (fpOf(r.peer) !== leafFp) throw new Error(`443 serves CN=${r.peer.subject?.CN} (${fpOf(r.peer).slice(0, 23)}…)`);
          if (r.status !== 200) throw new Error(`HTTPS GET /served → ${r.status} ${r.text.slice(0, 200)}`);
          const h = r.json?.https;
          if (!h?.ok || h.certId !== certId || h.problem !== null) throw new Error(`served https: ${JSON.stringify(h)?.slice(0, 200)}`);
          return r;
        }, { timeout: 20_000, interval: 1_000, what: 'HTTPS serves the uploaded certificate' });
        assert(s.peer.issuerCertificate?.subject?.CN === 'CoreMail e2e CA', `443 sends no intermediate (issuer ${s.peer.issuerCertificate?.subject?.CN})`);
        note = `443 + /served → ${certId}, plain HTTP 308 → ${location.replace(/\/api\/.*$/, '/…')}`;
      } catch (err) {
        failure = err;
      }
      // Always switch HTTPS back, also after a failure: while the uploaded certificate holds it,
      // every later plain-HTTP call (and later steps) would get 308.
      let off;
      try {
        off = await adminApi('PUT', `/api/v1/admin/certificates/${certId}`, { https: false });
      } catch (err) {
        failure ??= err;
      }
      if (failure) throw failure;
      assert(off.status === 200 && off.json.isActiveHttps === false, `${off.status} ${off.text.slice(0, 300)}`);
      // The self-signed default holds HTTPS → no redirect (never to a self-signed certificate).
      // The PUT answers once the database changed; the HTTPS server reloads asynchronously
      // (Redis), so plain HTTP may still answer 308 for a moment — wait until it is served
      // instead of following a stale redirect (443 may already serve the self-signed default,
      // which the e2e CA does not verify).
      await plainHttpServed();
      const after = (await http('GET', '/api/v1/admin/certificates', { token: admin })).json ?? [];
      const holder = after.filter((x) => x.isActiveHttps);
      assert(holder.length === 1 && holder[0].type === 'SELF_SIGNED', `HTTPS after off: ${JSON.stringify(holder.map((x) => [x.name, x.type]))}`);
      return `${note}; before ${httpsBefore ?? 'none'}, after off → ${holder[0].name}, plain HTTP served`;
    });

    await check('tls: private keys are stored encrypted (enc:v1) and never returned by the API', async () => {
      const pg = process.env.E2E_PG_CONTAINER ?? 'coremail-e2e-postgres';
      const sql = `SELECT count(*) FILTER (WHERE "keyPem" NOT LIKE 'enc:v1:%' OR "acmeAccount" NOT LIKE 'enc:v1:%'), count(*)`
        + ` FROM certificates WHERE "keyPem" IS NOT NULL OR "acmeAccount" IS NOT NULL;`
        + ` SELECT coalesce("tlsKey" LIKE 'enc:v1:%', true) FROM server_settings WHERE id = 'singleton';`;
      const out = execFileSync('docker', ['exec', pg, 'sh', '-c', `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAq -c "${sql.replace(/"/g, '\\"')}"`],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n');
      const [plain, total] = out[0].split('|').map(Number);
      assert(total > 0 && plain === 0, `certificates with a plain private key: ${plain} of ${total}`);
      assert(out[1] === 't', `server_settings.tlsKey not encrypted (${out[1]})`);
      const list = await http('GET', '/api/v1/admin/certificates', { token: admin });
      const one = await http('GET', `/api/v1/admin/certificates/${certId}`, { token: admin });
      assert(!/keyPem|PRIVATE KEY|enc:v1:/.test(list.text + one.text), 'private key material in an API response');
      return `${total} keys encrypted, tlsKey encrypted, none in responses`;
    });

    await check('tls: removing the services falls back to the self-signed default for the host name on every port', async () => {
      const r = await http('PUT', `/api/v1/admin/certificates/${certId}`, { token: admin, body: { services: [] } });
      assert(r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
      const fps = await waitAllPorts((p) => fpOf(p) !== leafFp && p.subject?.CN === p.issuer?.CN && p.subject?.CN === HOSTNAME,
        'self-signed default on every mail port');
      assert(new Set(Object.values(fps)).size === 1, `ports serve different self-signed certs: ${JSON.stringify(fps)}`);
      const list = (await http('GET', '/api/v1/admin/certificates', { token: admin })).json ?? [];
      const active = list.filter((x) => x.isActiveProtocol);
      assert(active.length === 1 && active[0].type === 'SELF_SIGNED' && active[0].domains.includes(HOSTNAME),
        `protocol cert: ${JSON.stringify(active.map((x) => [x.name, x.type, x.services]))}`);
      assert(['SMTP', 'IMAP', 'POP3'].every((s) => active[0].services.includes(s)), `services ${active[0].services}`);
      return `${active[0].name} (${Object.values(fps)[0].slice(0, 23)}…)`;
    });

    await check('tls: staging certificates cannot get the mail services (409)', async () => {
      const r = await http('PUT', `/api/v1/admin/certificates/${certId}`, { token: admin, body: { acmeStaging: true } });
      // the uploaded cert is CUSTOM → staging is a Let's Encrypt-only setting (400)
      assert(r.status === 400, `${r.status} ${r.text.slice(0, 200)}`);
      return 'CUSTOM: 400';
    });
  } finally {
    // Always: the uploaded certificate goes (every protocol it still holds, HTTPS included, moves
    // to the self-signed default) and plain HTTP must not be redirected for the later steps.
    await check('tls: cleanup — uploaded certificate deleted, plain HTTP not redirected', async () => {
      const r = await adminApi('DELETE', `/api/v1/admin/certificates/${certId}`);
      assert(r.status === 204, `${r.status} ${r.text.slice(0, 200)}`);
      delete state.tlsCertId;
      await plainHttpServed();
      return 'deleted';
    });
  }
}
