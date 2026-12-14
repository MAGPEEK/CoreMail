// Step 10c (10.9.8): several certificates for several mail domains side by side.
//  The mail ports pick the certificate per SNI since 10.9.5 (core MailSni): the certificate
//  assigned to the protocol by default and for every name it covers, else any other usable
//  certificate that covers the requested name. HTTPS (tls-proxy) picks per SNI as well.
//  - three mail domains (DOMAIN + two created here), one e2e CA, six CA-signed certificates:
//    mail.<D1> (POP3), imap.<D1> (IMAP), smtp.<D1> (SMTP), imap.<D2>, *.<D3> and webmail.<D2>
//    (no service);
//  - every mail port (993/143 IMAP, 465/587/25 SMTP, 995/110 POP3) and 443 is asked under
//    several names (no SNI, the protocol's own name, the public host name, names of the other
//    domains, a wildcard name, an unknown name) and must serve exactly the expected certificate;
//  - GET /certificates/served names the assigned certificate per protocol (the chips of the
//    certificate page), without a problem or note, and counts imap.<D2> / imap.<D3> as covered;
//  - 10.9.9: new certificates are served by name only on the protocols their names fit
//    (imap.<…> → IMAP; mail./webmail./wildcard → all four) — imap.<D2> is not served on SMTP,
//    POP3 or HTTPS; switching SMTP on for it (PUT sniProtocols) serves it there, switching IMAP
//    off for the wildcard stops it on IMAP;
//  - moving IMAP to the mail.<D1> certificate: 993 without SNI serves it, imap.<D1> keeps its
//    own certificate by SNI;
//  - cleanup (always): the six certificates and the two domains are deleted; every protocol
//    falls back to the self-signed default.
import tls from 'node:tls';
import { check, assert, creds, http, session, waitFor, dockerExec, LineClient, smtpRead, smtpCmd, HOST, PORTS, DOMAIN } from '../lib.mjs';

const D1 = DOMAIN;
const D2 = 'tlsmulti-b.test';
const D3 = 'tlsmulti-c.test';
const LEAVES = {
  mail: `mail.${D1}`, imap: `imap.${D1}`, smtp: `smtp.${D1}`,
  imapB: `imap.${D2}`, wildC: `*.${D3}`, webB: `webmail.${D2}`,
};

/** One CA and a leaf per LEAVES entry, generated inside the app container (openssl is part of the image). */
function makeCerts() {
  const leaf = (k, cn) => [
    `openssl req -newkey rsa:2048 -nodes -keyout ${k}.key -out ${k}.csr -subj "/CN=${cn}" >/dev/null 2>&1`,
    `printf "subjectAltName=DNS:${cn}\\nbasicConstraints=CA:FALSE\\nextendedKeyUsage=serverAuth\\n" > ${k}.cnf`,
    `openssl x509 -req -in ${k}.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out ${k}.pem -days 2 -extfile ${k}.cnf >/dev/null 2>&1`,
    `echo "#${k}#"; cat ${k}.pem; echo "#KEY#"; cat ${k}.key`,
  ];
  const script = [
    'set -e', 'd=$(mktemp -d)', 'cd "$d"',
    'openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 2 -subj "/CN=CoreMail e2e multi CA" >/dev/null 2>&1',
    ...Object.entries(LEAVES).flatMap(([k, cn]) => leaf(k, cn)),
    'echo "#CA#"; cat ca.pem', 'rm -rf "$d"',
  ].join('; ');
  const out = dockerExec(['sh', '-c', script]);
  const [body, ca] = out.split('#CA#');
  const certs = {};
  for (const k of Object.keys(LEAVES)) {
    const part = body.split(`#${k}#`)[1].split(/#(?:mail|imap|smtp|imapB|wildC|webB)#/)[0];
    const [certPem, keyPem] = part.split('#KEY#');
    certs[k] = { certPem: certPem.trim() + '\n', keyPem: keyPem.trim() + '\n', chainPem: ca.trim() + '\n' };
  }
  return certs;
}

/** CN of the certificate a port serves for `servername` (null = no SNI). */
async function servedCn(kind, servername) {
  const sni = servername ? { servername } : {};
  const implicit = (port) => new Promise((resolve, reject) => {
    const s = tls.connect({ host: HOST, port, rejectUnauthorized: false, ...sni }, () => { const c = s.getPeerCertificate(); s.end(); resolve(c.subject?.CN); });
    s.once('error', reject);
    s.setTimeout(10_000, () => { s.destroy(); reject(new Error(`timeout ${port}`)); });
  });
  const upgrade = async (c) => { try { const t = await c.startTls(servername); return t.getPeerCertificate().subject?.CN; } finally { c.close(); } };
  switch (kind) {
    case 'imaps': return implicit(PORTS.imaps);
    case 'smtps': return implicit(PORTS.smtps);
    case 'pop3s': return implicit(PORTS.pop3s);
    case 'https': return implicit(PORTS.https);
    case 'imap': {
      const c = await LineClient.connect(PORTS.imap);
      try {
        await c.readLine();
        c.write('t1 STARTTLS\r\n');
        const l = await c.readLine();
        assert(/^t1 OK/i.test(l), `IMAP STARTTLS: ${l}`);
      } catch (e) { c.close(); throw e; }
      return upgrade(c);
    }
    case 'submission':
    case 'smtp': {
      const c = await LineClient.connect(kind === 'smtp' ? PORTS.smtp : PORTS.submission);
      try {
        await smtpRead(c);
        await smtpCmd(c, 'EHLO e2e-tls-multi.test');
        const r = await smtpCmd(c, 'STARTTLS');
        assert(r.code === 220, `SMTP STARTTLS (${kind}): ${r.text}`);
      } catch (e) { c.close(); throw e; }
      return upgrade(c);
    }
    case 'pop3': {
      const c = await LineClient.connect(PORTS.pop3);
      try {
        await c.readLine();
        c.write('STLS\r\n');
        const l = await c.readLine();
        assert(l.startsWith('+OK'), `POP3 STLS: ${l}`);
      } catch (e) { c.close(); throw e; }
      return upgrade(c);
    }
    default: throw new Error(kind);
  }
}

/** Waits until every [kind, servername, expected CN] row holds; returns the number of handshakes. */
function waitMatrix(rows, what) {
  return waitFor(async () => {
    const wrong = [];
    for (const [kind, sni, want] of rows) {
      const got = await servedCn(kind, sni);
      const ok = typeof want === 'object' ? !!got && got !== want.not : got === want;
      if (!ok) wrong.push(`${kind} SNI=${sni ?? '(none)'}: ${got} (want ${typeof want === 'object' ? `not ${want.not}` : want})`);
    }
    if (wrong.length) throw new Error(wrong.join('; '));
    return rows.length;
  }, { timeout: 40_000, interval: 2_000, what });
}

export async function run(state) {
  const admin = await session(state, 'admin', state.adminEmail, creds().admin);
  const ids = {};
  const domainIds = [];
  try {
    await check('tls-multi: two more mail domains and six CA-signed certificates uploaded', async () => {
      const doms = (await http('GET', '/api/v1/admin/domains?limit=200', { token: admin })).json?.domains ?? [];
      for (const name of [D2, D3]) {
        const found = doms.find((d) => d.name === name);
        if (found) { domainIds.push(found.id); continue; }
        const d = await http('POST', '/api/v1/admin/domains', { token: admin, body: { name } });
        assert(d.status === 201, `domain ${name}: ${d.status} ${d.text.slice(0, 200)}`);
        domainIds.push(d.json.id);
      }
      const material = makeCerts();
      // HTTPS stays on the self-signed default: a CA certificate holding HTTPS would switch on the HTTP → HTTPS redirect the later steps rely on not having
      const services = { mail: ['POP3'], imap: ['IMAP'], smtp: ['SMTP'] };
      for (const [k, cn] of Object.entries(LEAVES)) {
        const r = await http('POST', '/api/v1/admin/certificates/upload', { token: admin, body: {
          name: `e2e-multi-${k}`, domains: [cn], services: services[k] ?? [], ...material[k],
        } });
        assert(r.status === 201 || r.status === 200, `upload ${cn}: ${r.status} ${r.text.slice(0, 300)}`);
        ids[k] = r.json.id ?? r.json.certificate?.id;
        assert(ids[k], `no id for ${cn}: ${r.text.slice(0, 200)}`);
      }
      // 10.9.9: pre-selection from the names
      const list = (await http('GET', '/api/v1/admin/certificates', { token: admin })).json ?? [];
      const sni = (k) => JSON.stringify(list.find((c) => c.id === ids[k])?.sniProtocols);
      const all = JSON.stringify(['SMTP', 'IMAP', 'POP3', 'HTTPS']);
      const want = { mail: all, imap: '["IMAP"]', smtp: '["SMTP"]', imapB: '["IMAP"]', wildC: all, webB: all };
      const wrong = Object.keys(want).filter((k) => sni(k) !== want[k]).map((k) => `${k}: ${sni(k)}`);
      assert(wrong.length === 0, `pre-selected sniProtocols: ${wrong.join('; ')}`);
      return Object.values(LEAVES).join(', ');
    });

    await check('tls-multi: every mail port serves the expected certificate per requested name (SNI)', async () => {
      const L = LEAVES;
      const rows = [];
      for (const k of ['imaps', 'imap']) {
        rows.push([k, null, L.imap], [k, L.imap, L.imap], [k, L.mail, L.mail], [k, L.imapB, L.imapB],
          [k, `imap.${D3}`, L.wildC], [k, 'unknown.invalid', L.imap]);
      }
      for (const k of ['smtps', 'submission', 'smtp']) {
        // imap.<D2> is not switched on for SMTP (pre-selection) → the SMTP default
        rows.push([k, null, L.smtp], [k, L.smtp, L.smtp], [k, L.mail, L.mail], [k, L.imapB, L.smtp]);
      }
      // imap.<D1> is IMAP only → POP3 serves its default for that name
      for (const k of ['pop3s', 'pop3']) rows.push([k, null, L.mail], [k, L.imap, L.mail], [k, `pop.${D3}`, L.wildC]);
      return `${await waitMatrix(rows, 'per-SNI certificates on the mail ports')} handshakes`;
    });

    await check('tls-multi: HTTPS (443) serves the certificate of each requested name', async () => {
      // imap.<D2> is not switched on for HTTPS → whatever 443 serves by default, never the imap.<D2> certificate
      const rows = [['https', LEAVES.webB, LEAVES.webB], ['https', LEAVES.imapB, { not: LEAVES.imapB }], ['https', `webmail.${D3}`, LEAVES.wildC]];
      return `${await waitMatrix(rows, 'per-SNI certificates on 443')} handshakes`;
    });

    await check('tls-multi: GET /certificates/served names the assigned certificate per protocol and covers every domain', async () => {
      return waitFor(async () => {
        const r = await http('GET', '/api/v1/admin/certificates/served', { token: admin });
        assert(r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
        const ports = (r.json.ports ?? []).filter((p) => p.ok);
        const want = { imap: ids.imap, smtp: ids.smtp, pop3: ids.mail };
        const wrong = ports.filter((p) => p.certId !== want[p.protocol] || p.problem || p.note);
        assert(wrong.length === 0, `ports: ${JSON.stringify(wrong.map((p) => [p.protocol, p.port, p.certName, p.problem, p.note]))}`);
        const imap = ports.find((p) => p.protocol === 'imap');
        const missing = [`imap.${D1}`, `imap.${D2}`, `imap.${D3}`].filter((n) => !(imap?.coveredNames ?? []).includes(n));
        assert(missing.length === 0, `IMAP names not covered: ${missing.join(', ')} (covered: ${imap?.coveredNames})`);
        // counter-check: no certificate covers smtp.<D2> — it must be reported uncovered
        const smtpPort = ports.find((p) => p.protocol === 'smtp');
        assert((smtpPort?.uncoveredNames ?? []).includes(`smtp.${D2}`), `smtp.${D2} not reported uncovered: ${smtpPort?.uncoveredNames}`);
        return `${ports.length} ports, IMAP covers ${imap.coveredNames.join(', ')}`;
      }, { timeout: 40_000, interval: 2_000, what: 'served report per protocol' });
    });

    await check('tls-multi: per-name switches — SMTP on for imap.<D2>, IMAP off for the wildcard', async () => {
      const a = await http('PUT', `/api/v1/admin/certificates/${ids.imapB}`, { token: admin, body: { sniProtocols: ['IMAP', 'SMTP'] } });
      assert(a.status === 200, `${a.status} ${a.text.slice(0, 300)}`);
      assert(JSON.stringify(a.json.sniProtocols) === '["SMTP","IMAP"]', `answer: ${JSON.stringify(a.json.sniProtocols)}`);
      const b = await http('PUT', `/api/v1/admin/certificates/${ids.wildC}`, { token: admin, body: { sniProtocols: ['SMTP', 'POP3', 'HTTPS'] } });
      assert(b.status === 200, `${b.status} ${b.text.slice(0, 300)}`);
      const rows = [
        ['smtps', LEAVES.imapB, LEAVES.imapB], ['submission', LEAVES.imapB, LEAVES.imapB],
        ['imaps', `imap.${D3}`, LEAVES.imap], ['pop3s', `pop.${D3}`, LEAVES.wildC], ['https', `webmail.${D3}`, LEAVES.wildC],
      ];
      return `${await waitMatrix(rows, 'per-name switches applied')} handshakes`;
    });

    await check('tls-multi: IMAP moved to the mail certificate — 993 without SNI serves it, imap.<D1> keeps its own by SNI', async () => {
      const r = await http('PUT', `/api/v1/admin/certificates/${ids.mail}`, { token: admin, body: { services: ['POP3', 'IMAP'] } });
      assert(r.status === 200, `${r.status} ${r.text.slice(0, 300)}`);
      const rows = [['imaps', null, LEAVES.mail], ['imap', null, LEAVES.mail], ['imaps', LEAVES.imap, LEAVES.imap], ['smtps', null, LEAVES.smtp]];
      return `${await waitMatrix(rows, 'IMAP on the mail certificate')} handshakes`;
    });
  } finally {
    await check('tls-multi: cleanup — certificates and domains deleted, self-signed default back on every port', async () => {
      for (const id of Object.values(ids)) {
        const r = await http('DELETE', `/api/v1/admin/certificates/${id}`, { token: admin });
        assert(r.status === 204 || r.status === 404, `delete cert: ${r.status} ${r.text.slice(0, 200)}`);
      }
      for (const id of domainIds) {
        const r = await http('DELETE', `/api/v1/admin/domains/${id}`, { token: admin });
        assert(r.status === 204 || r.status === 200 || r.status === 404, `delete domain: ${r.status} ${r.text.slice(0, 200)}`);
      }
      const rows = ['imaps', 'smtps', 'pop3s'].map((k) => [k, null, `mail.${D1}`]);
      await waitMatrix(rows, 'self-signed default after cleanup');
      return `${Object.keys(ids).length} certificates, ${domainIds.length} domains`;
    });
  }
}
