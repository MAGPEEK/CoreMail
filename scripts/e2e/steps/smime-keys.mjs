// Step: smime-keys (12.8.0) — S/MIME with the keys on the server, the whole story at API level.
// The numbers are the e2e rows of docs/plans/smime-security.md section 10.
//  - "Eve" (eve@external-e2e.test) and "Frank" are people outside: their certificates, signatures and
//    encrypted mail are made and opened with openssl in the app container. Their mail arrives on port 25,
//    ours to them is taken from the SMTP sink.
//  - Row 18 replaces the database by the dump of a system backup and starts the app once with another
//    master key; it needs the backup bucket (skipped with E2E_STORAGE=filesystem).
//  - Everything created here is removed at the end, the mail CA too: the steps after this one run
//    without mail certificates.
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  check, record, assert, creds, setCred, http, session, mailPassword, waitFor, sleep, dockerExec, compose, imapCmd, imapQuote,
  redisCli, smtpOpen, smtpCmd, smtpSend, BASE, CONTAINER, DOMAIN, HOST, PORTS, STORAGE_MODE,
} from '../lib.mjs';
import { imapLogin } from './imap.mjs';
import {
  CERT_SCRIPT, DIR, NEW_DIR, detail, expectSmime, headers, inDir, openGate, psql, search, sign, signaturePart, sinkMail, textPart, wrap,
} from './smime.mjs';

const PG = process.env.E2E_PG_CONTAINER ?? 'coremail-e2e-postgres';
const ADMIN = '/api/v1/admin/smime', SMIME = '/api/v1/smime', MAIL = '/api/v1/mail';
const EVE = 'eve@external-e2e.test', FRANK = 'frank@external-e2e.test';
const OPENED = { encrypted: true, decrypted: true, decryptError: null, signed: true };
const HEX64 = /^[0-9a-f]{64}$/;

const expectStatus = (r, status, what, code) => {
  assert(r.status === status && (code === undefined || r.json?.code === code), `${what}: ${r.status} ${r.text?.slice(0, 300)}, expected ${status} ${code ?? ''}`);
  return r.json;
};
const bytes = async (path, token) => {
  const r = await http('GET', path, { token, raw: true });
  assert(r.status === 200, `${path} ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
};
const put = (file, data) => inDir(`cat > ${file}`, data);
const sh = (script, input) => inDir(script, input).toString('latin1');
/** Exit status 0? */
const passes = (script, input) => { try { inDir(`${script} >/dev/null 2>&1`, input); return true; } catch { return false; } };
const form = (fields, file, name) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  if (file) f.append('file', new Blob([file]), name);
  return f;
};

/** Encrypted for `who` with openssl (their .pem file), named `times` times. */
const seal = (content, who, { cipher = 'aes-256-cbc', oaep = false, times = 1 } = {}) => inDir(`
  while [ $# -lt ${2 * times} ]; do set -- "$@" -recip ${who}.pem; done
  openssl cms -encrypt -binary -${cipher} -outform DER "$@" ${oaep ? '-keyopt rsa_padding_mode:oaep -keyopt rsa_oaep_md:sha256' : ''}`, content);
const sealedMail = (h, der, type = 'enveloped-data') => [...headers(h), `Content-Type: application/pkcs7-mime; smime-type=${type}; name="smime.p7m"`,
  'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="smime.p7m"', '', wrap(der), ''].join('\r\n');
const signedEntity = (part, who) => ['Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="S1"', '',
  '--S1', part, '--S1', ...signaturePart(sign(part, who)), '--S1--', ''].join('\r\n');
const signedOnly = (h, part, who) => [...headers(h), signedEntity(part, who)].join('\r\n');

/** What `who` reads: decrypts with openssl, then checks the signature inside against the CA in ca.pem. */
function openOutside(raw, who) {
  const signed = inDir(`openssl cms -decrypt -binary -inform SMIME -inkey ${who}.key -recip ${who}.pem`, raw);
  const text = sh('openssl cms -verify -inform SMIME -CAfile ca.pem -signer got.pem 2>/dev/null', signed.toString('latin1'));
  return { text, signer: sh('openssl x509 -in got.pem -noout -ext subjectAltName').match(/email:(\S+?),?\s/)?.[1] };
}
/** The key and certificate of a .p12 as <who>.key and <who>.pem; throws with a wrong password. */
function openP12(file, password, who) {
  put(`${who}.p12`, file);
  sh(`printf %s '${password}' > pw; openssl pkcs12 -in ${who}.p12 -passin file:pw -clcerts -nokeys -out ${who}.pem 2>/dev/null
    openssl pkcs12 -in ${who}.p12 -passin file:pw -nocerts -noenc -out ${who}.key 2>/dev/null; test -s ${who}.pem; test -s ${who}.key; rm pw`);
}
const algorithms = (raw) => {
  const text = sh('openssl cms -cmsout -print -inform SMIME', raw.toString('latin1'));
  // one key per recipient, in the order of the message
  const keys = [...text.matchAll(/algorithm: (rsaesOaep|rsaEncryption)/g)].map((m) => (m[1] === 'rsaesOaep' ? 'OAEP' : 'v1.5'));
  return `${/aes-256-gcm/i.test(text) ? 'GCM' : /aes-256-cbc/i.test(text) ? 'CBC' : '?'}+${[...new Set(keys)].sort().join('/')}`;
};
/** Serial numbers on the published list, read over plain HTTP and checked with openssl. */
async function publishedCrl() {
  put('list.crl', await bytes('/pki/mail-ca.crl'));
  const text = sh('openssl crl -inform DER -in list.crl -CAfile ca.pem -noout -text 2>&1');
  assert(/verify OK/.test(text), `openssl crl: ${text.slice(0, 200)}`);
  return [...text.matchAll(/Serial Number: ([0-9A-F]+)/g)].map((m) => m[1]);
}
const serialOf = (file) => sh(`openssl x509 -in ${file} -noout -serial`).trim().split('=')[1];

/** Names in the secrets file, also while the app is stopped. */
const secretNames = () => execFileSync('docker', ['cp', `${CONTAINER}:/secrets/coremail.env`, '-']).toString('latin1').match(/^[A-Z_]+(?==)/gm) ?? [];

/** Object names under a prefix of the store of this stack. */
function storedKeys(prefix) {
  const [container, dir] = STORAGE_MODE === 'filesystem' ? [CONTAINER, '/data/objects'] : [process.env.E2E_MINIO_CONTAINER ?? 'coremail-e2e-minio', '/data/coremail-attachments'];
  let at = '';
  return dockerExec(['sh', '-c', `ls -R ${dir}/${prefix} 2>/dev/null || true`], { container }).split('\n').flatMap((l) => {
    if (l.endsWith(':')) { at = l.slice(dir.length + 1, -1); return []; }
    return l ? [`${at}/${l}`] : [];
  });
}

async function appUp() {
  await waitFor(async () => (await fetch(`${BASE}/healthz`)).ok, { timeout: 180_000, interval: 2000, what: 'healthz' });
  await waitFor(() => dockerExec(['supervisorctl', '-c', '/etc/supervisord.conf', 'status']).trim().split('\n').every((l) => /\sRUNNING\s/.test(l)), { timeout: 60_000, what: 'all programs RUNNING' });
}

export async function run(state) {
  const c = creds();
  const A = state.users.a, B = state.users.b, TEAM = state.shared;
  const runId = randomBytes(4).toString('hex');
  const started = new Date(Date.now() - 1000).toISOString();
  const word = (row) => `esk${runId}${row}`;
  const admin = () => session(state, 'admin', state.adminEmail, c.admin);
  const tokA = () => session(state, 'a', A.email, c.userA);
  const tokB = () => session(state, 'b', B.email, c.userB);
  /** Never to be found in the database or in a log. */
  const secrets = [];
  const secret = (row) => { const s = `hidden${row}${randomBytes(6).toString('hex')}`; secrets.push(s); return s; };
  const p12Password = () => { const p = `p12 ${randomBytes(12).toString('hex')}`; secrets.push(p); return p; };
  const made = { users: [], shared: [], domains: [] };
  const refusedSubjects = [];
  const mails = {}; // row → id of the reader's copy

  const send = async (token, body) => http('POST', `${MAIL}/send`, { token, body: { bodyText: 'nothing secret', ...body } });
  const sent = async (token, row, body, mode) => {
    const r = await send(token, { subject: `E2E ${word(row)}`, ...body });
    assert(r.status === 200 && r.json.smime === mode, `send ${r.status} ${r.text.slice(0, 300)}, expected ${mode}`);
  };
  const refused = async (token, row, body, code) => {
    const subject = `E2E ${word(row)}`;
    refusedSubjects.push(subject);
    return expectStatus(await send(token, { subject, ...body }), 409, `${row} (${code})`, code);
  };
  const imapRaw = async (user, key, password, folder, subjectWord) => {
    const im = await imapLogin(user.email, await mailPassword(state, key, user.email, password));
    try {
      await imapCmd(im, `EXAMINE ${imapQuote(folder)}`);
      const x = await imapCmd(im, `UID SEARCH SUBJECT ${imapQuote(subjectWord)}`);
      const uid = (x.lines.find((l) => l.startsWith('* SEARCH')) ?? '').split(' ')[2];
      assert(uid, `${subjectWord} not in ${folder} of ${user.email} over IMAP`);
      return (await imapCmd(im, `UID FETCH ${uid} (BODY.PEEK[])`)).literals[0];
    } finally { im.close(); }
  };
  const rawOfA = (w, folder = 'INBOX') => imapRaw(A, 'a', c.userA, folder, w);
  const rawOfB = (w, folder = 'INBOX') => imapRaw(B, 'b', c.userB, folder, w);
  let mx = null;
  const deliver = async (rcpt, raw) => {
    mx ??= await smtpOpen(PORTS.smtp, { ehlo: 'mx.external-e2e.test' });
    await smtpCmd(mx, 'RSET');
    const r = await smtpSend(mx, 'sender@external-e2e.test', [rcpt].flat(), raw);
    assert(r.code === 250, `${r.stage}: ${r.text}`);
  };
  const fromEve = (row, to = A.email) => ({ from: [`Eve Outside <${EVE}>`], to, subject: `E2E ${word(row)}` });
  const fromB = (row) => ({ from: [`Bob E2E <${B.email}>`], to: A.email, subject: `E2E ${word(row)}` });

  const overview = async () => expectStatus(await http('GET', ADMIN, { token: await admin() }), 200, 'GET /admin/smime');
  const quiet = () => waitFor(async () => { const o = await overview(); return o.running ? null : o; }, { timeout: 180_000, interval: 1000, what: 'maintenance run to end' });
  const certs = async (kind, id, token) => expectStatus(await http('GET', `${ADMIN}/${kind}/${id}`, { token: token ?? await admin() }), 200, `certificates of ${id}`);
  const issued = (kind, id, not) => waitFor(async () => { const x = (await certs(kind, id)).active; return x && x.fingerprint !== not ? x : null; },
    { timeout: 180_000, interval: 1000, what: `certificate of ${kind} ${id}` });
  const createUser = async (name, role = 'USER', domainId = state.domainId, domain = DOMAIN) => {
    const email = `sm-${name}-${runId}@${domain}`, password = `Sm-${randomBytes(10).toString('hex')}`;
    const { id } = expectStatus(await http('POST', '/api/v1/admin/mailboxes', { token: await admin(), body: { email, displayName: `${name} E2E`, password, role, domainId } }), 201, `create ${email}`);
    made.users.push(id);
    return { id, email, token: () => session(state, `sm-${name}-${runId}`, email, password), login: async () => (await http('POST', '/auth/login', { body: { email, password } })).json?.accessToken };
  };
  const caName = `E2E mail CA ${runId}`;

  let closeGate = null;
  let recipientAdmin, viewer, orgPlain, orgPlainToken, other, fresh;
  if (!await check('smime-keys: no mail CA at the start; outside certificates, admins and settings prepared', async () => {
    const left = await overview();
    if (left.ca) expectStatus(await http('DELETE', `${ADMIN}/ca`, { token: await admin(), body: { confirmName: left.ca.name } }), 204, 'remove the CA of an earlier run');
    assert((await http('GET', '/pki/mail-ca.crt')).status === 404 && (await http('GET', '/pki/mail-ca.crl')).status === 404, '/pki answers without a CA');
    dockerExec(['sh', '-c', `${NEW_DIR}\n${CERT_SCRIPT}
      leaf eve "Eve Outside" ${EVE} self
      leaf eve2 "Eve Outside" ${EVE} self
      leaf frank "Frank Outside" ${FRANK} self`]);
    closeGate = await openGate(await admin());
    recipientAdmin = await createUser('rcpt', 'RECIPIENT_MANAGEMENT');
    viewer = await createUser('view', 'VIEW_ONLY_ORG');
    orgPlain = await createUser('org', 'ORGANIZATION_MANAGEMENT');
    orgPlainToken = await orgPlain.login(); // inside the grace period: password only
    assert(orgPlainToken, 'no password-only admin session');
    return `keys ${left.keys}, RSA v1.5 opened without telling why it failed: ${left.rsaV15}`;
  })) { await cleanup(); return; }

  async function cleanup() {
    mx?.close();
    await check('smime-keys: cleanup — the CA deleted, its certificates end, old mail still opens; the list is gone', async () => {
      const token = await admin();
      await closeGate?.(token);
      const o = await overview();
      if (o.ca) {
        expectStatus(await http('DELETE', `${ADMIN}/ca`, { token, body: { confirmName: 'another name' } }), 400, 'wrong name', 'NAME_MISMATCH');
        expectStatus(await http('DELETE', `${ADMIN}/ca`, { token, body: { confirmName: o.ca.name } }), 204, 'delete the CA');
      }
      await http('PUT', `${ADMIN}/settings`, { token, body: { autoIssue: true, signDefault: 'internal' } });
      const a = await certs('mailboxes', A.id);
      assert(a.active === null && a.earlier.every((x) => x.status === 'REVOKED'), JSON.stringify(a).slice(0, 300));
      const crl = await http('GET', '/pki/mail-ca.crl');
      assert(crl.status === 404, `/pki/mail-ca.crl ${crl.status}`);
      if (mails.r10a) {
        const m = await http('GET', `${MAIL}/messages/${mails.r10a}?markRead=false`, { token: await tokA() });
        assert(m.json?.smime?.decrypted === true, `mail of row 10: ${JSON.stringify(m.json?.smime)}`);
      }
      expectStatus(await http('PUT', `${SMIME}/settings`, { token: await tokA(), body: { sign: 'default', autoEncrypt: false, verifyIncoming: true } }), 200, 'settings of A');
      for (const x of (await http('GET', `${SMIME}/contacts`, { token: await tokA() })).json ?? []) await http('DELETE', `${SMIME}/contacts/${x.id}`, { token: await tokA() });
      for (const path of [...made.shared.map((id) => `shared-mailboxes/${id}`), ...made.users.map((id) => `mailboxes/${id}`), ...made.domains.map((id) => `domains/${id}`)]) {
        const r = await http('DELETE', `/api/v1/admin/${path}`, { token });
        assert(r.status < 300, `DELETE ${path}: ${r.status} ${r.text.slice(0, 200)}`);
      }
      for (const key of Object.keys(state.sessions ?? {})) if (key.startsWith('sm-')) delete state.sessions[key];
      dockerExec(['rm', '-rf', DIR]);
      return `${made.users.length} users, ${made.shared.length} shared mailbox, ${made.domains.length} domain removed`;
    });
  }

  try {
    // ── the organisation ─────────────────────────────────────────────────────
    await check('smime-keys: stop code without a certificate → signing and encrypting 409 SMIME_NO_OWN_CERT, the default sends as before', async () => {
      const token = await tokA();
      await refused(token, 'r00s', { to: [B.email], smime: 'sign' }, 'SMIME_NO_OWN_CERT');
      await refused(token, 'r00e', { to: [B.email], smime: 'encrypt' }, 'SMIME_NO_OWN_CERT');
      await sent(token, 'r00d', { to: [B.email] }, 'none');
      const m = await detail(await tokB(), word('r00d'));
      assert(m.smime === null, JSON.stringify(m.smime));
      return '409, 409, none';
    });

    await check('smime-keys 2: recipient admin, read-only admin, Organization Management without a second factor and a user cannot create the CA', async () => {
      for (const [who, token, code] of [['recipient admin', await recipientAdmin.token()], ['read-only admin', await viewer.token()],
        ['password only', orgPlainToken, 'MFA_NOT_VERIFIED'], ['user', await tokA()]]) {
        expectStatus(await http('POST', `${ADMIN}/ca`, { token, body: { name: 'x' } }), 403, `${who}: create`, code);
        expectStatus(await http('POST', `${ADMIN}/ca/renew`, { token, body: {} }), 403, `${who}: renew`, code);
        expectStatus(await http('DELETE', `${ADMIN}/ca`, { token, body: { confirmName: 'x' } }), 403, `${who}: delete`, code);
      }
      for (const path of ['', `/mailboxes/${A.id}`]) expectStatus(await http('GET', ADMIN + path, { token: await tokA() }), 403, `user: GET ${path}`);
      expectStatus(await http('POST', `${ADMIN}/mailboxes/${A.id}/issue`, { token: await viewer.token() }), 403, 'read-only admin: issue');
      assert((await overview()).ca === null, 'a CA exists');
      return '403 for all four, no CA made';
    });

    let certA, certB;
    if (!await check('smime-keys 1: CA with a verified session → every mailbox has a certificate; openssl accepts the CA (name constraints) and a certificate', async () => {
      const token = await admin();
      const o = expectStatus(await http('POST', `${ADMIN}/ca`, { token, body: { name: caName } }), 200, 'create');
      assert(o.ca.name === caName && HEX64.test(o.ca.fingerprint) && o.ca.domains.includes(DOMAIN) && o.keys === 'ok' && o.rsaV15 === true, JSON.stringify(o));
      expectStatus(await http('POST', `${ADMIN}/ca`, { token, body: { name: 'second' } }), 409, 'second CA', 'CA_EXISTS');
      const done = await waitFor(async () => { const x = await overview(); return !x.running && x.mailboxes.withCertificate === x.mailboxes.total ? x : null; },
        { timeout: 300_000, interval: 2000, what: 'a certificate for every mailbox' });
      put('ca.der', await bytes('/pki/mail-ca.crt'));
      const ca = sh('openssl x509 -inform DER -in ca.der -out ca.pem; openssl x509 -in ca.pem -noout -text');
      assert(/CA:TRUE/.test(ca) && /X509v3 Name Constraints: critical\s+Permitted:/.test(ca) && ca.includes(`email:${DOMAIN}`), `CA certificate:\n${ca}`);
      [certA, certB] = [(await certs('mailboxes', A.id)).active, (await certs('mailboxes', B.id)).active];
      put('a1.der', await bytes(`${SMIME}/certificate.cer`, await tokA()));
      const text = sh('openssl x509 -inform DER -in a1.der -out a1.pem; openssl verify -purpose smimesign -CAfile ca.pem a1.pem; openssl verify -purpose smimeencrypt -CAfile ca.pem a1.pem; openssl x509 -in a1.pem -noout -text');
      assert((text.match(/a1\.pem: OK/g) ?? []).length === 2 && text.includes(`email:${A.email}`) && /3072 bit/.test(text), text.slice(0, 600));
      assert(/URI:http:\/\/[^/\s]+\/pki\/mail-ca\.crl/.test(text), 'no address of the revocation list in the certificate');
      assert((await publishedCrl()).length === 0, 'the first list is not empty');
      return `${done.mailboxes.withCertificate} of ${done.mailboxes.total} mailboxes; list published over plain HTTP`;
    })) return;

    await check('smime-keys: a new mailbox and a new shared mailbox get their certificate without asking', async () => {
      fresh = await createUser('new');
      const s = expectStatus(await http('POST', '/api/v1/admin/shared-mailboxes', { token: await admin(), body: { email: `sm-box-${runId}@${DOMAIN}`, displayName: 'Box E2E', domainId: state.domainId } }), 201, 'shared mailbox');
      made.shared.push(s.id);
      const t0 = Date.now();
      const [u, b] = [await issued('mailboxes', fresh.id), await issued('shared-mailboxes', s.id)];
      assert(u.addresses[0] === fresh.email && b.addresses[0] === `sm-box-${runId}@${DOMAIN}`, JSON.stringify([u.addresses, b.addresses]));
      return `both after ${Math.round((Date.now() - t0) / 1000)} s`;
    });

    await check('smime-keys 3: a new domain needs a renewed CA; the admin of one domain gets 404 / 403 for the other', async () => {
      const token = await admin();
      const name = `sm-${runId}.${DOMAIN}`;
      const dom = expectStatus(await http('POST', '/api/v1/admin/domains', { token, body: { name } }), 201, 'domain');
      made.domains.push(dom.id);
      other = await createUser('other', 'USER', dom.id, name);
      assert((await overview()).ca.uncoveredDomains.includes(name), 'the new domain is not reported as uncovered');
      expectStatus(await http('POST', `${ADMIN}/mailboxes/${other.id}/issue`, { token }), 409, 'issue outside the CA', 'ADDRESS_NOT_COVERED');
      const before = sh('openssl x509 -in ca.pem -noout -pubkey');
      const o = expectStatus(await http('POST', `${ADMIN}/ca/renew`, { token, body: {} }), 200, 'renew the CA');
      assert(o.ca.uncoveredDomains.length === 0 && o.ca.domains.includes(name), JSON.stringify(o.ca));
      put('ca.der', await bytes('/pki/mail-ca.crt'));
      assert(sh('openssl x509 -inform DER -in ca.der -out ca.pem; openssl x509 -in ca.pem -noout -pubkey') === before, 'the renewed CA has another key');
      assert(passes('openssl verify -purpose smimesign -CAfile ca.pem a1.pem'), 'a certificate from before the renewal does not verify');
      const foreign = await issued('mailboxes', other.id);

      expectStatus(await http('PUT', `/api/v1/admin/organisation/role-assignments/${recipientAdmin.id}/scope`, { token, body: { domainIds: [state.domainId] } }), 200, 'scope');
      delete state.sessions[`sm-rcpt-${runId}`];
      const scoped = await recipientAdmin.token();
      const unknown = await http('GET', `${ADMIN}/mailboxes/c000000000000000000000000`, { token: scoped });
      const list = await http('GET', `${ADMIN}/mailboxes/${other.id}`, { token: scoped });
      assert(list.status === 404 && list.text === unknown.text, `list ${list.status} ${list.text}, unknown ${unknown.text}`);
      expectStatus(await http('POST', `${ADMIN}/mailboxes/${other.id}/issue`, { token: scoped }), 404, 'issue');
      expectStatus(await http('POST', `${ADMIN}/keys/${foreign.id}/revoke`, { token: scoped, body: { reason: 'x' } }), 404, 'revoke');
      const byDomain = (domainId) => http('POST', `${ADMIN}/issue-all`, { token: scoped, body: { domainId } });
      const [theirs, none] = [await byDomain(dom.id), await byDomain('c000000000000000000000000')];
      expectStatus(theirs, 403, 'issue-all for the other domain', 'OUT_OF_SCOPE');
      assert(none.status === 403 && none.text === theirs.text, `an unknown domain answers differently: ${none.status} ${none.text}`);
      expectStatus(await http('POST', `${ADMIN}/issue-all`, { token: scoped, body: {} }), 403, 'issue-all without a domain', 'OUT_OF_SCOPE');
      expectStatus(await http('GET', ADMIN, { token: scoped }), 403, 'overview');
      expectStatus(await http('POST', `${ADMIN}/keys/${certA.id}/export`, { token: scoped, body: { password: p12Password() } }), 403, 'export in the own domain');
      assert((await certs('mailboxes', A.id, scoped)).active.fingerprint === certA.fingerprint, 'control: the own domain');
      expectStatus(await http('POST', `${ADMIN}/issue-all`, { token: scoped, body: { domainId: state.domainId } }), 202, 'control: issue-all for the own domain');
      assert((await certs('mailboxes', other.id)).active.status === 'ACTIVE', 'the certificate of the other domain was touched');
      return '404 list / issue / revoke, 403 issue-all without a domain or for the other one, own domain works; CA renewed with the same key';
    });

    // ── inside ───────────────────────────────────────────────────────────────
    await check('smime-keys 4: internal mail is signed by default and reads trusted; openssl verifies it with the CA certificate inside', async () => {
      await sent(await tokA(), 'r04', { to: [B.email] }, 'sign');
      const m = await detail(await tokB(), word('r04'));
      const note = expectSmime(m.smime, { encrypted: false, decrypted: null, signed: true, status: 'trusted', reason: null, signerEmail: A.email, signerName: 'Alice E2E', fromMatches: true });
      assert(m.smime.cert?.state === 'organisation' && m.smime.cert.fingerprint === certA.fingerprint, JSON.stringify(m.smime.cert));
      const n = sh('openssl cms -verify -inform SMIME -CAfile ca.pem -certsout with.pem >/dev/null 2>&1; grep -c BEGIN with.pem', (await rawOfB(word('r04'))).toString('latin1')).trim();
      assert(n === '2', `${n} certificates in the message`);
      await sent(await tokB(), 'r04b', { to: [A.email] }, 'sign'); // for row 14
      const back = await detail(await tokA(), word('r04b'));
      assert(back.smime.status === 'trusted', JSON.stringify(back.smime));
      mails.r04b = back.id;
      return note;
    });

    await check('smime-keys: the signature is no attachment in list, thread, detail and shared mailbox; a file of that name is one; the original has both', async () => {
      const [token, alice] = [await tokB(), await tokA()];
      const names = (m) => m.attachments.map((x) => x.filename).join();
      const views = async (t, w, base = MAIL) => {
        const m = await detail(t, w, base);
        const row = (await search(t, w, base)).find((x) => x.id === m.id);
        const thread = expectStatus(await http('GET', `${base}/threads/${encodeURIComponent(row.threadId)}`, { token: t }), 200, 'thread').messages.find((x) => x.id === m.id);
        return [m, row, thread].map(names);
      };
      const same = (list, want, what) => assert(list.every((x) => x === want), `${what}: ${JSON.stringify(list)}, expected "${want}"`);
      const upload = async (row, smime, name) => {
        const f = new FormData();
        for (const [k, v] of Object.entries({ to: B.email, subject: `E2E ${word(row)}`, bodyText: 'with a file', smime })) f.append(k, v);
        f.append('attachments', new Blob(['not a signature'], { type: 'application/pkcs7-signature' }), name);
        expectStatus(await http('POST', `${MAIL}/send`, { token: alice, body: f }), 200, row);
      };
      same(await views(alice, word('r04b')), '', 'signed');
      await sent(token, 'r04t', { to: [TEAM.email] }, 'sign');
      same(await views(alice, word('r04t'), `${MAIL}/shared-mailboxes/${TEAM.id}`), '', 'signed to the shared mailbox');
      await upload('r04p', 'none', 'smime.p7s');
      same(await views(token, word('r04p')), 'smime.p7s', 'unsigned with a file of that name');
      await upload('r04q', 'sign', 'smime.p7s');
      same(await views(token, word('r04q')), 'smime.p7s', 'signed with a file of that name');
      const raw = (await rawOfB(word('r04q'))).toString('latin1');
      assert((raw.match(/filename="?smime\.p7s/g) ?? []).length === 2, 'the original lacks a part');
      return 'none, none, the file, the file';
    });

    const s5 = secret('r05'), s5file = secret('r05file'), findable = `findme${randomBytes(6).toString('hex')}`;
    await check('smime-keys 5: A encrypts to B with an attachment → B reads it, trusted; no plaintext over IMAP, in the row, in the search; the Sent copy opens', async () => {
      const f = new FormData();
      for (const [k, v] of Object.entries({ to: B.email, subject: `E2E ${word('r05')}`, bodyText: `The word is ${s5}, look for ${findable}.`, smime: 'encrypt' })) f.append(k, v);
      f.append('attachments', new Blob([`file ${s5file}`], { type: 'text/plain' }), 'secret-plan.txt');
      const r = await http('POST', `${MAIL}/send`, { token: await tokA(), body: f });
      assert(r.status === 200 && r.json.smime === 'encrypt', `send ${r.status} ${r.text.slice(0, 300)}`);
      const token = await tokB();
      const m = await detail(token, word('r05'));
      mails.r05 = m.id;
      const note = expectSmime(m.smime, { ...OPENED, status: 'trusted', reason: null, signerEmail: A.email, fromMatches: true, attachmentsBlocked: false });
      assert(m.bodyText.includes(s5), `text ${JSON.stringify(m.bodyText)}`);
      const files = m.attachments;
      assert(files.length === 1 && files[0].filename === 'secret-plan.txt', JSON.stringify(m.attachments));
      const answer = await http('GET', `${MAIL}/messages/${m.id}?markRead=false`, { token, raw: true });
      assert(/no-store/.test(answer.headers.get('cache-control') ?? ''), `Cache-Control ${answer.headers.get('cache-control')}`);
      assert((await bytes(`${MAIL}/messages/${m.id}/smime-parts/${files[0].id.split(':')[1]}`, token)).toString() === `file ${s5file}`, 'the attachment differs');

      const raws = [await rawOfB(word('r05')), await rawOfA(word('r05'), 'Sent')];
      for (const raw of raws) {
        const text = raw.toString('latin1');
        const decoded = Buffer.from(text.slice(text.indexOf('\r\n\r\n')).replace(/\s/g, ''), 'base64').toString('latin1');
        assert(![s5, s5file, findable, 'secret-plan'].some((x) => text.includes(x) || decoded.includes(x)), 'plaintext over IMAP');
      }
      assert(psql(`SELECT count(*) FROM messages WHERE subject LIKE '%${word('r05')}%' AND coalesce("bodyText",'') = '' AND coalesce("bodyHtml",'') = ''`) === '2', 'a body column is not empty');
      for (const t of [token, await tokA()]) assert((await search(t, findable)).length === 0, 'the search finds a word of the text');
      const copy = await detail(await tokA(), word('r05'));
      assert(copy.smime.decrypted === true && copy.bodyText.includes(s5), 'the Sent copy does not open for A');
      const alg = algorithms(raws[0]);
      assert(alg === 'GCM+OAEP', alg);
      return `${note}, ${alg}`;
    });

    await check('smime-keys: another user cannot read, open or take a certificate from the mail of row 5', async () => {
      const token = await fresh.token();
      expectStatus(await http('GET', `${MAIL}/messages/${mails.r05}`, { token }), 404, 'detail');
      expectStatus(await http('GET', `${MAIL}/messages/${mails.r05}/smime-parts/0`, { token }), 404, 'attachment');
      expectStatus(await http('GET', `${MAIL}/messages/${mails.r05}/raw?opened=1`, { token }), 404, 'opened original');
      expectStatus(await http('POST', `${SMIME}/contacts/inspect`, { token, body: { messageId: mails.r05 } }), 404, 'inspect');
      return '404 four times';
    });

    await check('smime-keys 16: encrypted to a shared mailbox → opens for its member, not for others; the member’s own key is not tried', async () => {
      const s = secret('r16');
      await sent(await tokB(), 'r16', { to: [TEAM.email], smime: 'encrypt', bodyText: `Team word ${s}` }, 'encrypt');
      const base = `${MAIL}/shared-mailboxes/${TEAM.id}`;
      const m = await detail(await tokA(), word('r16'), base);
      expectSmime(m.smime, { ...OPENED, status: 'trusted', signerEmail: B.email });
      assert(m.bodyText.includes(s), 'text');
      const no = await http('GET', `${base}/messages/${m.id}`, { token: await tokB() });
      assert([403, 404].includes(no.status) && !no.text.includes(s), `B: ${no.status}`);
      const own = secret('r16own');
      await deliver([A.email, TEAM.email], sealedMail(fromEve('r16b'), seal(textPart(own), 'a1')));
      const inA = await detail(await tokA(), word('r16b')), inTeam = await detail(await tokA(), word('r16b'), base);
      assert(inA.smime.decrypted === true && inA.bodyText.includes(own), 'control: A’s own copy does not open');
      expectSmime(inTeam.smime, { encrypted: true, decrypted: false, decryptError: 'no-key' });
      await sent(await tokA(), 'r16c', { to: [B.email], sendAs: TEAM.email, smime: 'sign' }, 'sign');
      const asTeam = await detail(await tokB(), word('r16c'));
      expectSmime(asTeam.smime, { status: 'trusted', signerEmail: TEAM.email });
      return `member opens it, B ${no.status}, no-key for a mail to A’s certificate only; sent as the shared mailbox: its certificate signs`;
    });

    // ── people outside ───────────────────────────────────────────────────────
    await check('smime-keys 6: encrypt to Eve without her certificate → 409 with her address; Bcc → 409; as a preset it goes out unencrypted, to nobody partly', async () => {
      const token = await tokA();
      const r = await refused(token, 'r06a', { to: [B.email, EVE], smime: 'encrypt' }, 'SMIME_RECIPIENT_CERT_MISSING');
      assert(JSON.stringify(r.missing) === JSON.stringify([EVE]), `missing ${JSON.stringify(r.missing)}`);
      await refused(token, 'r06b', { to: [B.email], bcc: [TEAM.email], smime: 'encrypt' }, 'SMIME_BCC');
      const rec = expectStatus(await http('POST', `${SMIME}/recipients`, { token, body: { addresses: [B.email, EVE] } }), 200, 'recipients');
      assert(rec.own === true && rec.recipients.map((x) => `${x.state}/${x.internal}`).join() === 'organisation/true,missing/false', JSON.stringify(rec));
      expectStatus(await http('PUT', `${SMIME}/settings`, { token, body: { autoEncrypt: true } }), 200, 'encrypt when possible');
      try {
        await sent(token, 'r06c', { to: [B.email, EVE], bodyText: 'open text' }, 'none');
        const [inside, outside] = [await detail(await tokB(), word('r06c')), await sinkMail(EVE, word('r06c'))];
        assert(inside.smime === null && inside.bodyText.includes('open text') && outside.raw.includes('open text') && !/pkcs7/i.test(outside.raw), 'not the same open mail for both');
        await sent(token, 'r06d', { to: [B.email] }, 'encrypt');
      } finally { await http('PUT', `${SMIME}/settings`, { token, body: { autoEncrypt: false } }); }
      return `missing ${EVE}; preset: open for both, and encrypted when every recipient has a certificate`;
    });

    await check('smime-keys 7: Eve signs with her self-made certificate → correct, not trusted, certificate new', async () => {
      await deliver(A.email, signedOnly(fromEve('r07'), textPart('Hello from outside'), 'eve'));
      const m = await detail(await tokA(), word('r07'));
      mails.r07 = m.id;
      assert(m.smime.cert?.state === 'new', JSON.stringify(m.smime.cert));
      return expectSmime(m.smime, { encrypted: false, signed: true, status: 'valid-untrusted', reason: 'untrusted-issuer', signerEmail: EVE, signerName: null });
    });

    const fingerprintOf = (who) => sh(`openssl x509 -in ${who}.pem -outform DER | openssl dgst -sha256 -r`).split(' ')[0];
    const inspect = async (token, source) => expectStatus(await http('POST', `${SMIME}/contacts/inspect`, { token, body: source }), 200, 'inspect').candidates;
    await check('smime-keys 8: A accepts the certificate: shown fingerprint = openssl, a wrong one 409, the right one stored; the signature stays "not trusted"', async () => {
      const token = await tokA();
      const [x] = await inspect(token, { messageId: mails.r07 });
      assert(x.fingerprint === fingerprintOf('eve') && x.addresses.includes(EVE) && x.selfSigned === true && x.problem === null && x.current === null, JSON.stringify(x));
      const accept = (fingerprint, address = EVE) => http('POST', `${SMIME}/contacts`, { token, body: { messageId: mails.r07, fingerprint, address } });
      expectStatus(await accept('0'.repeat(64)), 409, 'wrong fingerprint', 'FINGERPRINT_MISMATCH');
      expectStatus(await accept(x.fingerprint, FRANK), 422, 'another address', 'ADDRESS_MISMATCH');
      const row = expectStatus(await accept(x.fingerprint), 200, 'accept');
      assert(row.address === EVE && row.trust === 'ACCEPTED' && row.fingerprint === x.fingerprint, JSON.stringify(row));
      const m = await detail(token, word('r07'));
      assert(m.smime.status === 'valid-untrusted' && m.smime.cert.state === 'accepted', JSON.stringify(m.smime));
      assert(((await http('GET', `${SMIME}/contacts`, { token: await tokB() })).json ?? []).length === 0, 'B sees the certificate A accepted');
      expectStatus(await http('DELETE', `${SMIME}/contacts/${row.id}`, { token: await tokB() }), 404, 'B deletes it');
      return 'accepted by A only';
    });

    const s9 = secret('r09');
    await check('smime-keys 9: A encrypts to Eve → openssl opens it with her key, the signature inside verifies against our CA', async () => {
      await sent(await tokA(), 'r09', { to: [EVE], smime: 'encrypt', bodyText: `For Eve ${s9}` }, 'encrypt');
      const { raw } = await sinkMail(EVE, word('r09'));
      assert(!raw.includes(s9), 'plaintext on the way');
      const { text, signer } = openOutside(raw, 'eve');
      assert(text.includes(s9) && signer === A.email, `${signer}: ${text.slice(0, 200)}`);
      sh('cp got.pem afromeve.pem'); // the certificate Eve answers to
      return `${algorithms(Buffer.from(raw, 'latin1'))}, signer ${signer}`;
    });

    const s10 = { r10a: secret('r10a'), r10b: secret('r10b') };
    await check('smime-keys 10: Eve answers encrypted and signed to the certificate from our mail (RSA v1.5 + CBC, OAEP + GCM) → A reads both', async () => {
      assert(fingerprintOf('afromeve') === certA.fingerprint, 'not the certificate of A');
      const notes = [];
      for (const [row, opts, type] of [['r10a', {}, 'enveloped-data'], ['r10b', { cipher: 'aes-256-gcm', oaep: true }, 'authEnveloped-data']]) {
        const raw = sealedMail(fromEve(row), seal(signedEntity(textPart(`Answer ${s10[row]}`), 'eve'), 'afromeve', opts), type);
        notes.push(algorithms(Buffer.from(raw, 'latin1')));
        await deliver(A.email, raw);
        const m = await detail(await tokA(), word(row));
        mails[row] = m.id;
        expectSmime(m.smime, { ...OPENED, status: 'valid-untrusted', reason: 'untrusted-issuer', signerEmail: EVE, fromMatches: true });
        assert(m.bodyText.includes(s10[row]) && m.smime.cert.state === 'accepted', `${m.bodyText} ${JSON.stringify(m.smime.cert)}`);
      }
      assert(notes.join() === 'CBC+v1.5,GCM+OAEP', notes.join());
      return notes.join(', ');
    });

    await check('smime-keys 11: the answer to an encrypted mail stays encrypted; answering or forwarding in the clear → 409 until confirmed', async () => {
      const token = await tokA();
      const s = secret('r11');
      await sent(token, 'r11', { to: [EVE], inReplyTo: mails.r10a, bodyText: `Reply ${s}` }, 'encrypt');
      assert(openOutside((await sinkMail(EVE, word('r11'))).raw, 'eve').text.includes(s), 'Eve cannot read the answer');
      await refused(token, 'r11b', { to: [EVE], inReplyTo: mails.r10a, smime: 'none' }, 'SMIME_REPLY_PLAIN');
      await refused(token, 'r11c', { to: [EVE], inReplyTo: mails.r10a, smime: 'sign' }, 'SMIME_REPLY_PLAIN');
      await refused(token, 'r11d', { to: [FRANK], forwardOf: mails.r10a, smime: 'none' }, 'SMIME_REPLY_PLAIN');
      await refused(token, 'r11e', { to: [FRANK], forwardOf: mails.r10a }, 'SMIME_RECIPIENT_CERT_MISSING');
      await sent(token, 'r11f', { to: [EVE], inReplyTo: mails.r10a, smime: 'none', confirmPlain: true }, 'none');
      return 'encrypted without a choice; 409 for none, sign and forward; sent in the clear after the confirmation';
    });

    await check('smime-keys: the same with files — Frank’s .cer accepted, openssl opens our mail; Frank encrypts to the .cer A downloaded', async () => {
      const token = await tokA();
      const cer = inDir('openssl x509 -in frank.pem -outform DER');
      const [x] = expectStatus(await http('POST', `${SMIME}/contacts/inspect`, { token, body: form({}, cer, 'frank.cer') }), 200, 'inspect').candidates;
      assert(x.fingerprint === fingerprintOf('frank'), JSON.stringify(x));
      expectStatus(await http('POST', `${SMIME}/contacts/inspect`, { token, body: form({}, Buffer.from('no certificate'), 'x.cer') }), 422, 'another file', 'NO_CERTIFICATE');
      expectStatus(await http('POST', `${SMIME}/contacts`, { token, body: form({ fingerprint: x.fingerprint, address: FRANK }, cer, 'frank.cer') }), 200, 'accept');
      const [s, back] = [secret('frank'), secret('frankback')];
      await sent(token, 'cer', { to: [FRANK, B.email], smime: 'encrypt', bodyText: `For Frank ${s}` }, 'encrypt');
      assert(openOutside((await sinkMail(FRANK, word('cer'))).raw, 'frank').text.includes(s), 'Frank cannot read it');
      assert((await detail(await tokB(), word('cer'))).bodyText.includes(s), 'B cannot read the same mail');
      await deliver(A.email, sealedMail({ ...fromEve('cerback'), from: [`Frank <${FRANK}>`] }, seal(textPart(`Back ${back}`), 'a1')));
      const m = await detail(token, word('cerback'));
      expectSmime(m.smime, { encrypted: true, decrypted: true, signed: false, status: null });
      assert(m.bodyText.includes(back), 'text');
      return 'one mail to Frank and B, both read it; the unsigned encrypted answer opens';
    });

    await check('smime-keys: finished mail too long for the queue, signed and encrypted, scheduled; the app restarts before the time → both arrive unchanged, nothing stays behind', async () => {
      const token = await tokA(), data = randomBytes(150 * 1024), sha = (b) => createHash('sha256').update(b).digest('hex');
      const at = Date.now() + 90_000;
      const jobs = [];
      for (const [row, smime] of [['bigs', 'sign'], ['bige', 'encrypt']]) {
        const f = new FormData();
        for (const [k, v] of Object.entries({ to: `${B.email},${FRANK}`, subject: `E2E ${word(row)}`, bodyText: 'long', smime, scheduledAt: new Date(at).toISOString() })) f.append(k, v);
        f.append('attachments', new Blob([data], { type: 'application/octet-stream' }), 'long.bin');
        expectStatus(await http('POST', `${MAIL}/send`, { token, body: f }), 200, row);
        const id = psql(`SELECT "scheduledJobId" FROM messages WHERE subject = 'E2E ${word(row)}'`);
        const job = redisCli(['HGET', `bull:smtp-outbound:${id}`, 'data']);
        const { rawKey, rawMessage } = JSON.parse(job);
        assert(rawKey?.startsWith('outbound-queue/') && !rawMessage && job.length < 20_000, `${row}: job of ${job.length} B, rawKey ${rawKey}`);
        assert(storedKeys('outbound-queue').includes(rawKey), `control: ${rawKey} not in the store`);
        jobs.push(rawKey);
      }
      mx?.close(); mx = null;
      compose(['restart', 'coremail']);
      const early = Math.round((at - Date.now()) / 1000);
      assert(early > 0, 'the restart took longer than the time of sending');
      await appUp();
      await sleep(Math.max(0, at - Date.now()));
      const inbox = await tokB();
      for (const [row, path] of [['bigs', (m, x) => `${MAIL}/attachments/${x.id}`], ['bige', (m, x) => `${MAIL}/messages/${m.id}/smime-parts/${x.id.split(':')[1]}`]]) {
        await waitFor(async () => (await search(inbox, word(row))).length > 0, { timeout: 90_000, what: `${row} at B` });
        const m = await detail(inbox, word(row));
        assert(m.smime.status === 'trusted' && m.attachments.length === 1, `${row}: ${JSON.stringify([m.smime, m.attachments])}`);
        assert(sha(await bytes(path(m, m.attachments[0]), inbox)) === sha(data), `${row}: the file differs at B`);
      }
      const plain = data.toString('base64');
      const signed = sh('openssl cms -verify -inform SMIME -CAfile ca.pem 2>/dev/null', (await sinkMail(FRANK, word('bigs'))).raw);
      const opened = openOutside((await sinkMail(FRANK, word('bige'))).raw, 'frank').text;
      assert([signed, opened].every((x) => x.replace(/\s/g, '').includes(plain)), 'the file differs outside');
      await waitFor(async () => !storedKeys('outbound-queue').some((k) => jobs.includes(k)),
        { timeout: 30_000, what: 'the stored copies to go' });
      return `2 jobs with a key only, restarted ${early} s before the time`;
    });

    await check('smime-keys 13: Eve changes her certificate → "changed", the accepted one is used until A accepts the new one; an expired one counts as missing', async () => {
      const token = await tokA();
      await deliver(A.email, signedOnly(fromEve('r13'), textPart('New certificate'), 'eve2'));
      const m = await detail(token, word('r13'));
      assert(m.smime.status === 'valid-untrusted' && m.smime.cert.state === 'changed', JSON.stringify(m.smime));
      const [s1, s2] = [secret('r13a'), secret('r13b')];
      const opens = (raw, who) => passes(`openssl cms -decrypt -binary -inform SMIME -inkey ${who}.key -recip ${who}.pem`, raw);
      await sent(token, 'r13a', { to: [EVE], smime: 'encrypt', bodyText: s1 }, 'encrypt');
      const first = (await sinkMail(EVE, word('r13a'))).raw;
      assert(opens(first, 'eve') && !opens(first, 'eve2'), 'not encrypted to the accepted certificate');
      const [x] = await inspect(token, { messageId: m.id });
      assert(x.current?.fingerprint === fingerprintOf('eve') && x.fingerprint === fingerprintOf('eve2'), JSON.stringify(x));
      expectStatus(await http('POST', `${SMIME}/contacts`, { token, body: { messageId: m.id, fingerprint: x.fingerprint, address: EVE } }), 200, 'accept the new one');
      await sent(token, 'r13b', { to: [EVE], smime: 'encrypt', bodyText: s2 }, 'encrypt');
      const second = (await sinkMail(EVE, word('r13b'))).raw;
      assert(opens(second, 'eve2') && !opens(second, 'eve'), 'not encrypted to the new certificate');

      const gina = 'gina@external-e2e.test', end = Date.now() + 25_000;
      const asn1 = new Date(end).toISOString().replace(/[-:T]|\.\d+/g, '');
      dockerExec(['sh', '-c', `set -e; umask 077; cd ${DIR}\n${CERT_SCRIPT}\nleaf gina "Gina" ${gina} self -not_before 20260101000000Z -not_after ${asn1}`]);
      const file = inDir('cat gina.pem');
      expectStatus(await http('POST', `${SMIME}/contacts`, { token, body: form({ fingerprint: fingerprintOf('gina'), address: gina }, file, 'gina.crt') }), 200, 'accept a certificate that ends soon');
      const stateOf = async () => (await http('POST', `${SMIME}/recipients`, { token, body: { addresses: [gina] } })).json.recipients[0].state;
      const before = await stateOf();
      await sleep(Math.max(0, end - Date.now()) + 2000);
      const after = await stateOf();
      assert(before === 'accepted' && after === 'expired', `${before} → ${after}`);
      const r = await refused(token, 'r13c', { to: [gina], smime: 'encrypt' }, 'SMIME_RECIPIENT_CERT_MISSING');
      assert(r.missing.join() === gina, JSON.stringify(r));
      return 'old one used until accepted, then the new one; expired → 409';
    });

    // ── keys that leave, change and end ──────────────────────────────────────
    await check('smime-keys 15: A exports with the current password → openssl opens the .p12 and row 5; without it 403; audited', async () => {
      const token = await tokA(), password = p12Password();
      const ask = (body, raw = false) => http('POST', `${SMIME}/certificate/export`, { token, body, raw });
      expectStatus(await ask({ password }), 403, 'without the password of the account', 'STEP_UP_REQUIRED');
      expectStatus(await ask({ password, currentPassword: 'not it' }), 403, 'wrong password of the account', 'STEP_UP_REQUIRED');
      expectStatus(await ask({ password: 'short', currentPassword: c.userA }), 400, 'short file password', 'WEAK_PASSWORD');
      const r = await ask({ password, currentPassword: c.userA }, true);
      assert(r.status === 200, `export ${r.status}`);
      const file = Buffer.from(await r.arrayBuffer());
      let wrong = false;
      try { openP12(file, 'another password', 'aown'); } catch { wrong = true; }
      openP12(file, password, 'aown');
      assert(wrong && fingerprintOf('aown') === certA.fingerprint, 'the file opens with another password, or holds another certificate');
      const opened = openOutside((await rawOfA(word('r05'), 'Sent')).toString('latin1'), 'aown');
      assert(opened.text.includes(s5), 'the exported key does not open row 5');
      const rows = (await http('GET', `/api/v1/admin/audit-log?action=smime.key.export&targetId=${A.id}`, { token: await admin() })).json?.entries ?? [];
      assert(rows.some((x) => x.success) && rows.some((x) => !x.success), `${rows.length} audit entries`);
      assert((await certs('mailboxes', A.id)).active.exportedAt, 'exportedAt is not set');
      const s = secret('r15');
      await sent(await tokB(), 'r15', { to: [A.email], smime: 'encrypt', bodyText: `After the export ${s}` }, 'encrypt');
      const m = await detail(await tokA(), word('r15'));
      assert(m.bodyText.includes(s), 'text');
      mails.r15 = m.id;
      const alg = algorithms(await rawOfA(word('r15')));
      assert(alg === 'CBC+OAEP/v1.5', alg); // v1.5 for A, OAEP for the copy of B
      return `key opens row 5; ${rows.length} audit entries; mail after the export uses ${alg}`;
    });

    await check('smime-keys: import of a .p12 for a mailbox, admin export with a notice to the owner', async () => {
      const token = await admin(), password = p12Password();
      dockerExec(['sh', '-c', `set -e; umask 077; cd ${DIR}\n${CERT_SCRIPT}\nleaf imp "New E2E" ${fresh.email} self`]);
      const p12 = (who) => { sh(`printf %s '${password}' > pw`); const f = inDir(`openssl pkcs12 -export -in ${who}.pem -inkey ${who}.key -passout file:pw; rm pw`); return f; };
      const url = `${ADMIN}/mailboxes/${fresh.id}/import`;
      const file = p12('imp');
      expectStatus(await http('POST', url, { token: orgPlainToken, body: form({ password }, file, 'me.p12') }), 403, 'without a second factor', 'MFA_NOT_VERIFIED');
      expectStatus(await http('POST', url, { token, body: form({ password: 'not the password' }, file, 'me.p12') }), 422, 'wrong password', 'P12_WRONG_PASSWORD');
      expectStatus(await http('POST', url, { token, body: form({ password }, p12('eve'), 'eve.p12') }), 422, 'another address', 'ADDRESS_MISMATCH');
      const x = expectStatus(await http('POST', url, { token, body: form({ password }, file, 'me.p12') }), 200, 'import');
      assert(x.source === 'IMPORTED' && x.status === 'ACTIVE' && x.fingerprint === fingerprintOf('imp'), JSON.stringify(x));
      const s = secret('import');
      await sent(await tokB(), 'imp', { to: [fresh.email], smime: 'encrypt', bodyText: s }, 'encrypt');
      assert((await detail(await fresh.token(), word('imp'))).bodyText.includes(s), 'mail to the imported certificate does not open');
      await sent(await fresh.token(), 'impb', { to: [A.email], smime: 'sign' }, 'sign');
      const signed = await detail(await tokA(), word('impb'));
      assert(signed.smime.status === 'trusted' && signed.smime.cert.fingerprint === x.fingerprint, JSON.stringify(signed.smime));

      const pw = p12Password();
      expectStatus(await http('POST', `${ADMIN}/keys/${x.id}/export`, { token: orgPlainToken, body: { password: pw } }), 403, 'export without a second factor', 'MFA_NOT_VERIFIED');
      const out = await http('POST', `${ADMIN}/keys/${x.id}/export`, { token, body: { password: pw }, raw: true });
      assert(out.status === 200, `admin export ${out.status}`);
      openP12(Buffer.from(await out.arrayBuffer()), pw, 'again');
      assert(fingerprintOf('again') === x.fingerprint, 'the exported file holds another certificate');
      await waitFor(async () => (await search(await fresh.token(), 'exported by an administrator')).length > 0, { timeout: 30_000, what: 'notice to the owner' });
      return 'imported key reads and signs (trusted); wrong password / foreign address 422; notice delivered';
    });

    await check('smime-keys 12: a certificate near its end is renewed by the run → old mail opens, new mail goes to the new certificate, the old one is not on the list', async () => {
      // shortcut: the clock is not moved, the stored end of the certificate is
      psql(`UPDATE smime_keys SET "notAfter" = now() + interval '20 days' WHERE id = '${certA.id}'`);
      expectStatus(await http('POST', `${ADMIN}/issue-all`, { token: await admin(), body: {} }), 202, 'issue-all');
      const next = await issued('mailboxes', A.id, certA.fingerprint);
      const old = (await certs('mailboxes', A.id)).earlier.find((x) => x.id === certA.id);
      assert(old?.status === 'SUPERSEDED' && old.hasKey, JSON.stringify(old));
      const token = await tokA();
      for (const [row, s] of [['r05', s5], ['r10a', s10.r10a], ['r10b', s10.r10b]]) {
        const m = await detail(token, word(row));
        assert(m.smime.decrypted === true && m.bodyText.includes(s), `${row}: ${JSON.stringify(m.smime)}`);
      }
      const s = secret('r12');
      await sent(await tokB(), 'r12', { to: [A.email], smime: 'encrypt', bodyText: s }, 'encrypt');
      const m = await detail(token, word('r12'));
      assert(m.bodyText.includes(s), 'the new mail does not open');
      const raw = (await rawOfA(word('r12'))).toString('latin1');
      assert(!passes('openssl cms -decrypt -binary -inform SMIME -inkey aown.key -recip aown.pem', raw), 'the new mail opens with the old key');
      assert(!(await publishedCrl()).includes(serialOf('aown.pem')), 'the replaced certificate is on the list');
      certA = next;
      return `new until ${next.notAfter.slice(0, 10)}, old SUPERSEDED with its key; rows 5 and 10 open`;
    });

    await check('smime-keys 14: B’s certificate revoked → on the published list, later mail reads revoked, earlier stays trusted, nobody encrypts to it, old mail opens', async () => {
      const token = await admin(), password = p12Password();
      const r = await http('POST', `${SMIME}/certificate/export`, { token: await tokB(), body: { password, currentPassword: c.userB }, raw: true });
      assert(r.status === 200, `export ${r.status}`);
      openP12(Buffer.from(await r.arrayBuffer()), password, 'bown');
      expectStatus(await http('PUT', `${ADMIN}/settings`, { token, body: { autoIssue: false } }), 200, 'automatic issue off');
      await quiet();
      const x = expectStatus(await http('POST', `${ADMIN}/keys/${certB.id}/revoke`, { token, body: { reason: 'e2e' } }), 200, 'revoke');
      assert(x.status === 'REVOKED', JSON.stringify(x));
      expectStatus(await http('POST', `${ADMIN}/keys/${certB.id}/revoke`, { token, body: { reason: 'e2e' } }), 409, 'again', 'ALREADY_REVOKED');
      const list = await publishedCrl();
      assert(list.includes(serialOf('bown.pem')), `serial not on the list ${list}`);
      const check1 = sh('openssl crl -inform DER -in list.crl -out list.pem; openssl verify -crl_check -CAfile ca.pem -CRLfile list.pem bown.pem 2>&1 || true');
      assert(/certificate revoked/.test(check1), `openssl verify -crl_check: ${check1}`);
      await deliver(A.email, signedOnly(fromB('r14'), textPart('Signed after the revocation'), 'bown'));
      const late = await detail(await tokA(), word('r14'));
      expectSmime(late.smime, { status: 'valid-untrusted', reason: 'revoked', signerEmail: B.email, signerName: null });
      const early = await detail(await tokA(), word('r04b'));
      assert(early.smime.status === 'trusted', JSON.stringify(early.smime));
      const miss = await refused(await tokA(), 'r14b', { to: [B.email], smime: 'encrypt' }, 'SMIME_RECIPIENT_CERT_MISSING');
      assert(miss.missing.join() === B.email, JSON.stringify(miss));
      await refused(await tokB(), 'r14c', { to: [A.email], smime: 'sign' }, 'SMIME_NO_OWN_CERT');
      const old = await detail(await tokB(), word('r05'));
      assert(old.smime.decrypted === true && old.bodyText.includes(s5), 'B’s old mail does not open');
      expectStatus(await http('POST', `${ADMIN}/mailboxes/${B.id}/issue`, { token }), 200, 'a new one for B');
      await sent(await tokB(), 'r14d', { to: [A.email], smime: 'sign' }, 'sign');
      expectStatus(await http('PUT', `${ADMIN}/settings`, { token, body: { autoIssue: true } }), 200, 'automatic issue on');
      return `${list.length} on the list, openssl: certificate revoked`;
    });

    await check('smime-keys: a mailbox is deactivated → its certificate is revoked and on the list, nobody encrypts to it; reactivated → a new one, old mail opens', async () => {
      const gone = await createUser('gone');
      const first = await issued('mailboxes', gone.id);
      const box = `/api/v1/admin/mailboxes/${gone.id}`;
      put('gone.der', await bytes(`${SMIME}/certificate.cer`, await gone.token()));
      sh('openssl x509 -inform DER -in gone.der -out gone.pem');
      const s = secret('gone');
      await sent(await tokA(), 'gone', { to: [gone.email], smime: 'encrypt', bodyText: s }, 'encrypt');
      assert((await detail(await gone.token(), word('gone'))).bodyText.includes(s), 'control: the mail does not open');
      const t0 = Date.now();
      expectStatus(await http('PUT', box, { token: await admin(), body: { active: false } }), 200, 'deactivate');
      await waitFor(async () => (await publishedCrl()).includes(serialOf('gone.pem')), { timeout: 60_000, interval: 1000, what: 'the serial on the list' });
      const seconds = Math.round((Date.now() - t0) / 1000);
      const now = await certs('mailboxes', gone.id);
      assert(now.active === null && now.earlier.find((x) => x.id === first.id)?.status === 'REVOKED', JSON.stringify(now));
      assert(psql(`SELECT "revokeReason" FROM smime_keys WHERE id = '${first.id}'`) === 'mailbox-deactivated', 'reason');
      await refused(await tokA(), 'goneb', { to: [gone.email], smime: 'encrypt' }, 'SMIME_RECIPIENT_CERT_MISSING');
      expectStatus(await http('PUT', box, { token: await admin(), body: { active: true } }), 200, 'reactivate');
      await issued('mailboxes', gone.id, first.fingerprint);
      const m = await detail(await gone.login(), word('gone'));
      assert(m.smime.decrypted === true && m.bodyText.includes(s), JSON.stringify(m.smime));
      await sent(await tokA(), 'gonec', { to: [gone.email], smime: 'encrypt' }, 'encrypt');
      return `on the list after ${seconds} s; new certificate after the reactivation`;
    });

    await check('smime-keys: a hidden shared mailbox → its member finds the certificate, everybody else sees an unknown address; encrypted mail from both arrives', async () => {
      const token = await admin(), email = `sm-hidden-${runId}@${DOMAIN}`;
      const { id } = expectStatus(await http('POST', '/api/v1/admin/shared-mailboxes', { token, body: { email, displayName: 'Hidden E2E', domainId: state.domainId } }), 201, 'shared mailbox');
      made.shared.push(id);
      expectStatus(await http('POST', `/api/v1/admin/shared-mailboxes/${id}/permissions`, { token, body: { userId: A.id, permissions: ['FULL_ACCESS'] } }), 201, 'permission');
      await issued('shared-mailboxes', id);
      const seenBy = async (t, address = email) => {
        const { address: _own, ...x } = expectStatus(await http('POST', `${SMIME}/recipients`, { token: t, body: { addresses: [address] } }), 200, 'recipients').recipients[0];
        return JSON.stringify(x);
      };
      assert(JSON.parse(await seenBy(await tokB())).state === 'organisation', 'control: visible before');
      expectStatus(await http('PUT', `/api/v1/admin/shared-mailboxes/${id}/mail-flow`, { token, body: { hiddenFromGal: true } }), 200, 'hide');
      const [member, stranger, unknown] = [await seenBy(await tokA()), await seenBy(await tokB()), await seenBy(await tokB(), `nobody-${runId}@${DOMAIN}`)];
      assert(JSON.parse(member).state === 'organisation' && stranger === unknown && JSON.parse(stranger).state === 'missing', JSON.stringify({ member, stranger, unknown }));
      const nobody = 'nobody@external-e2e.test';
      const r = await refused(await tokB(), 'hidc', { to: [email, nobody], smime: 'encrypt' }, 'SMIME_RECIPIENT_CERT_MISSING');
      assert(r.missing.join() === `${email},${nobody}`, `the refusal tells them apart: ${r.missing}`);
      // whoever knows the address may write encrypted
      for (const [row, from] of [['hida', tokA], ['hidb', tokB]]) {
        const s = secret(row);
        await sent(await from(), row, { to: [email], smime: 'encrypt', bodyText: s }, 'encrypt');
        assert((await detail(await tokA(), word(row), `${MAIL}/shared-mailboxes/${id}`)).bodyText.includes(s), `the member cannot read ${row}`);
      }
      return `member ${member}, others ${stranger}`;
    });

    // ── hostile mail ─────────────────────────────────────────────────────────
    await check('smime-keys 17: encrypted part inside a multipart stays closed; altered or absurd mail gives the one error; remote images never load', async () => {
      put('a2.der', await bytes(`${SMIME}/certificate.cer`, await tokA()));
      sh('openssl x509 -inform DER -in a2.der -out a2.pem');
      const token = await tokA();
      const s = secret('r17');
      const der = seal(textPart(`Hostile ${s}`), 'a2');
      // Without the unclosed <img> of the known attack: the virus scanner of this stack quarantines that one.
      const hidden = [...headers(fromEve('r17a')), 'Content-Type: multipart/mixed; boundary="M1"', '', '--M1', 'Content-Type: text/html', '', '<p>before</p>', '--M1',
        'Content-Type: application/pkcs7-mime; smime-type=enveloped-data; name="smime.p7m"', 'Content-Transfer-Encoding: base64', '', wrap(der), '--M1', 'Content-Type: text/html', '', '<p>after</p>', '--M1--', ''].join('\r\n');
      const flip = (at) => { const b = Buffer.from(der); b[at] ^= 1; return b; };
      // the encrypted key is the last octet string of 384 bytes before the content
      const keyAt = der.indexOf(Buffer.from([0x04, 0x82, 0x01, 0x80])) + 4;
      assert(keyAt > 4, 'no key block found');
      const cases = [['r17b', flip(der.length - 20)], ['r17c', flip(keyAt + 100)], ['r17d', seal(textPart(s), 'a2', { times: 5000 })]];
      await deliver(A.email, hidden);
      const m = await detail(token, word('r17a'));
      assert(!JSON.stringify(m).includes(s) && m.smime?.decrypted !== true, `opened: ${JSON.stringify(m.smime)}`);
      const notes = [];
      for (const [row, data] of cases) {
        await deliver(A.email, sealedMail(fromEve(row), data));
        const t0 = Date.now();
        const x = await detail(token, word(row));
        expectSmime(x.smime, { encrypted: true, decrypted: false, decryptError: 'failed', signed: false, status: null });
        assert(x.bodyText === '' && !JSON.stringify(x).includes(s), `${row} shows something`);
        notes.push(`${row} ${data.length} B ${Date.now() - t0} ms`);
      }
      await deliver(A.email, sealedMail(fromEve('r17e'), seal('Content-Type: text/html\r\n\r\n<p>hello</p><img src="https://leak.external-e2e.test/x.png">', 'a2')));
      const h = await detail(token, word('r17e'));
      assert(h.smime.decrypted === true && h.bodyHtml.includes('hello') && h.externalImages === 'never', `externalImages ${h.externalImages}, ${JSON.stringify(h.smime)}`);
      return `one error for: ${notes.join(', ')}`;
    });

    await check('smime-keys: a virus inside an encrypted mail → delivered (nobody can look into it), its attachment is blocked when A opens it', async () => {
      const token = await tokA();
      const eicar = ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join(''); // split: virus scanners of the developers
      const mixed = ['Content-Type: multipart/mixed; boundary="V1"', '', '--V1', textPart('see the file'), '--V1',
        'Content-Type: application/octet-stream; name="tool.bin"', 'Content-Disposition: attachment; filename="tool.bin"', 'Content-Transfer-Encoding: base64', '', Buffer.from(eicar).toString('base64'), '--V1--', ''].join('\r\n');
      await deliver(A.email, sealedMail(fromEve('virus'), seal(mixed, 'a2')));
      const m = await detail(token, word('virus'));
      assert(m.smime.decrypted === true && m.smime.attachmentsBlocked === true && m.attachments.length === 0 && m.bodyText.includes('see the file'), JSON.stringify([m.smime, m.attachments]));
      const part = await http('GET', `${MAIL}/messages/${m.id}/smime-parts/0`, { token });
      assert(part.status >= 400 && !part.text.includes('EICAR'), `attachment ${part.status}`);
      return `text shown, attachment ${part.status}`;
    });

    await check('smime-keys: mail refused with a stop code was neither sent nor stored', async () => {
      await sleep(3000);
      const all = JSON.stringify((await http('GET', '/messages', { base: `http://${HOST}:${PORTS.sink}` })).json);
      const rows = psql('SELECT subject FROM messages').split('\n');
      const found = refusedSubjects.filter((s) => all.includes(s) || rows.includes(s));
      assert(found.length === 0, `found: ${found}`);
      return `${refusedSubjects.length} refused mails`;
    });

    // ── what is left behind ──────────────────────────────────────────────────
    const logsClean = () => {
      let size = 0;
      const names = execFileSync('docker', ['ps', '-a', '--filter', `name=^${CONTAINER}(-|$)`, '--format', '{{.Names}}'], { encoding: 'utf8' }).trim().split('\n');
      for (const name of names) {
        const r = spawnSync('docker', ['logs', '--since', started, name], { maxBuffer: 1 << 30, encoding: 'latin1' });
        const text = r.stdout + r.stderr;
        size += text.length;
        const hit = ['-----BEGIN', 'smk:v1:', ...secrets].find((x) => text.includes(x));
        assert(!hit, `"${hit}" in the log of ${name}: ${text.slice(Math.max(0, text.indexOf(hit) - 300), text.indexOf(hit) + 100)}`);
      }
      return `${names.length} containers, ${Math.round(size / 1024)} KB`;
    };
    await check('smime-keys 19: the logs of all containers have no key, no .p12 password and none of the encrypted texts', async () => logsClean());

    await check('smime-keys: a dump of the whole database has none of the encrypted texts and no open private key', async () => {
      const dump = execFileSync('docker', ['exec', PG, 'pg_dump', '-U', process.env.E2E_PG_USER ?? 'coremail', process.env.E2E_PG_DB ?? 'coremail'], { maxBuffer: 1 << 30 }).toString('latin1');
      assert(dump.includes('nothing secret') && dump.includes('smk:v1:'), 'control: the dump lacks an ordinary text or the sealed keys');
      const smime = dump.split('\n').filter((l) => l.includes('smk:v1:')).join('\n');
      const hit = [...secrets, findable].find((x) => dump.includes(x)) ?? (/PRIVATE KEY/.test(smime) ? 'PRIVATE KEY' : undefined);
      assert(!hit, `"${hit}" in the database: ${dump.slice(Math.max(0, dump.indexOf(hit) - 200), dump.indexOf(hit) + 50)}`);
      return `${Math.round(dump.length / 1024)} KB, ${secrets.length} texts and passwords`;
    });

    if (STORAGE_MODE === 'filesystem') {
      record('smime-keys 18: backup and restore of the keys', 'SKIP', 'E2E_STORAGE=filesystem runs without a backup bucket');
      return;
    }
    const BACKUPS = '/api/v1/admin/backups';
    const jobDone = (jobId) => waitFor(async () => {
      const j = ((await http('GET', `${BACKUPS}/jobs?limit=200`, { token: await admin() })).json ?? []).find((x) => x.id === jobId);
      return j && !['RUNNING', 'PENDING', 'PROCESSING', 'RETRYING', 'SCHEDULED'].includes(j.status) ? j : null;
    }, { timeout: 300_000, interval: 2000, what: `backup job ${jobId}` });
    await check('smime-keys 18a: the backup of a mailbox has the encrypted originals, no key and no plaintext', async () => {
      const { jobId } = expectStatus(await http('POST', `${BACKUPS}/mailbox/${A.id}`, { token: await admin(), body: { format: 'zip' } }), 202, 'backup');
      assert((await jobDone(jobId)).status === 'COMPLETED', 'backup failed');
      put('box.zip', await bytes(`${BACKUPS}/download/${jobId}`, await admin()));
      const n = sh(`rm -rf box; mkdir box; unzip -q box.zip -d box; grep -rl "Subject: E2E ${word('r10a')}" box | xargs grep -l "application/pkcs7-mime" | wc -l`).trim();
      assert(n === '1', `${n} files with the original of row 10`);
      put('forbidden', ['PRIVATE KEY', 'smk:v1:', ...secrets].join('\n'));
      const hit = sh('grep -rlFf forbidden box || true').trim();
      assert(!hit, `key or plaintext in ${hit}`);
      return 'original of row 10 inside, nothing to open it with';
    });

    let dump;
    if (!await check('smime-keys 18b: system backup', async () => {
      const token = await admin();
      const { created = [] } = (await http('POST', `${BACKUPS}/schedules/recommended`, { token, body: {} })).json ?? {};
      try {
        const sys = (await http('GET', `${BACKUPS}/schedules`, { token })).json.find((s) => s.enabled && s.scope === 'system');
        const { jobId } = expectStatus(await http('POST', `${BACKUPS}/schedules/${sys.id}/run-now`, { token, body: {} }), 200, 'run-now');
        assert((await jobDone(jobId)).status === 'COMPLETED', 'system backup failed');
        dump = await bytes(`${BACKUPS}/download/${jobId}`, token);
        assert(dump.subarray(0, 5).toString() === 'PGDMP', 'not a dump');
        assert(![...secrets, '-----BEGIN PRIVATE'].some((x) => dump.includes(x)), 'plaintext in the dump');
        return `${dump.length} B`;
      } finally { for (const s of created) await http('DELETE', `${BACKUPS}/schedules/${s.id}`, { token }); }
    })) return;

    const [a1, b1, adminToken] = [await tokA(), await tokB(), await admin()]; // two-factor secrets hang on the same master key
    const read = async (id, token) => (await http('GET', `${MAIL}/messages/${id}?markRead=false`, { token })).json;
    try {
      if (!await check('smime-keys 18c: database emptied and restored from the backup; MFA_ENCRYPTION_KEY set for the first time → row 10 opens', async () => {
        compose(['stop', 'coremail']);
        psql('TRUNCATE smime_org, smime_keys, smime_contact_certs, smime_settings, messages CASCADE');
        assert(psql('SELECT (SELECT count(*) FROM smime_keys) + (SELECT count(*) FROM messages)') === '0', 'not emptied');
        // docs/backup.md section 4
        const r = spawnSync('docker', ['run', '--rm', '-i', '--network', `container:${PG}`, 'postgres:18-alpine', 'pg_restore', '-h', '127.0.0.1',
          '-U', process.env.E2E_PG_USER ?? 'coremail', '-d', process.env.E2E_PG_DB ?? 'coremail', '--clean', '--if-exists'], { input: dump, maxBuffer: 1 << 28 });
        const errors = r.stderr.toString().split('\n').filter((l) => /error:/.test(l) && !/transaction_timeout/.test(l));
        assert(errors.length === 0 && (r.status === 0 || r.status === 1), `pg_restore ${r.status}: ${r.stderr.toString().slice(0, 600)}`);
        // In its own dump the system backup is still running; the server gives it up after 15 minutes only
        // (at the start when it is older than 3), and the import in the step backup waits for it.
        psql("DELETE FROM backup_jobs WHERE status = 'RUNNING'");
        // The stack starts without this key: the keys are sealed with one derived from JWT_SECRET + PEPPER and are
        // sealed again now. The secrets file keeps the value, so a second run of this step has it already.
        const first = !secretNames().includes('MFA_ENCRYPTION_KEY');
        compose(['up', '-d', '--no-deps', 'coremail'], first ? { env: { MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex') } } : {});
        await appUp();
        const m = await read(mails.r10a, a1);
        assert(m.smime.decrypted === true && m.bodyText.includes(s10.r10a), JSON.stringify(m.smime));
        return first ? 'opens, sealed again with the new key' : 'opens (the key was set by an earlier run)';
      })) return;
      await check('smime-keys 18d: the same database with another master key → keys unreadable, messages answer no-key, nothing is issued', async () => {
        const keys = psql('SELECT count(*) FROM smime_keys');
        compose(['up', '-d', '--no-deps', 'coremail'], { env: { MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex') } });
        await appUp();
        const o = expectStatus(await http('GET', ADMIN, { token: adminToken }), 200, 'overview');
        assert(o.ca?.name === caName && o.keys === 'unreadable', JSON.stringify(o));
        const m = await read(mails.r10a, a1);
        expectSmime(m.smime, { encrypted: true, decrypted: false, decryptError: 'no-key' });
        expectStatus(await send(a1, { to: [B.email], subject: `E2E ${word('r18')}`, smime: 'sign' }), 409, 'sign', 'SMIME_KEYS_UNREADABLE');
        await sleep(5000); // the first maintenance run
        assert(psql('SELECT count(*) FROM smime_keys') === keys, 'certificates were issued although the keys are unreadable');
        return `${keys} keys restored; unreadable, no-key, 409 SMIME_KEYS_UNREADABLE`;
      });
    } finally {
      compose(['up', '-d', '--no-deps', 'coremail']);
      await appUp();
    }
    await check('smime-keys 18e: the same database with the right master key → rows 5 and 10 open, sending works', async () => {
      assert((await overview()).keys === 'ok', 'keys not readable');
      for (const [id, token, s] of [[mails.r05, b1, s5], [mails.r10a, a1, s10.r10a], [mails.r10b, a1, s10.r10b]]) {
        const m = await read(id, token);
        assert(m?.smime?.decrypted === true && m.bodyText.includes(s), `${id}: ${JSON.stringify(m?.smime ?? m)}`);
      }
      const s = secret('r18');
      await sent(a1, 'r18b', { to: [B.email], smime: 'encrypt', bodyText: s }, 'encrypt');
      assert((await detail(b1, word('r18b'))).bodyText.includes(s), 'new mail');
      return `rows 5, 10 and a new mail; logs since the restart clean: ${logsClean()}`;
    });
  } finally { await cleanup(); }
}
