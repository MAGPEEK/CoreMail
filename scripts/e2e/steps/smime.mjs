// Step: smime (12.8.0, stage 1) — signature status and "encrypted" of received mail, API level.
// Rows 1–11 of docs/plans/smime-security.md section 8 "End to end"; expectations follow section 7.3.
// openssl inside the app container makes the test CA, the certificates, signatures and encrypted
// content; the messages are put together here, so that the broken ones are broken on purpose.
//  - Mail arrives on port 25 with a local From. For the step the runner's (private) address is on
//    the spoofing allow list and greylisting is off; both settings are restored at the end.
//  - CA_IS_ANCHOR: the product trusts no certification authority for mail yet (the list in
//    packages/storage/src/smime/trust-anchors.ts is empty, there is no organisation CA).
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  check, assert, creds, http, session, mailPassword, buildMime, imapCmd, imapQuote, waitFor, sleep, dockerExec,
  smtpOpen, smtpCmd, smtpSend, CONTAINER, HOST, PORTS,
} from '../lib.mjs';
import { imapLogin } from './imap.mjs';

/**
 * SWITCH: set to true once the step can register its test CA as organisation CA for E2E_DOMAIN
 * (and does so in the first check). Then rows 1, 5, 10 and the delivery checks expect the results of
 * the plan. Until then a correct signature of the CA is `untrusted-issuer`: that reason comes before
 * `address-mismatch` (7.3 no. 6), so row 5 is told apart by `fromMatches: false`.
 */
const CA_IS_ANCHOR = false;
const issuedByCa = (planned) => (CA_IS_ANCHOR ? planned : { status: 'valid-untrusted', reason: 'untrusted-issuer', signerName: null });

const PG = process.env.E2E_PG_CONTAINER ?? 'coremail-e2e-postgres';
const DIR = '/tmp/e2e-smime';
const PRIVATE_NETS = ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];
const ENVELOPE = 'sender@external-e2e.test';
const FIELDS = ['checkedAt', 'encrypted', 'fromMatches', 'reason', 'signed', 'signerEmail', 'signerName', 'status'];
const NO_RESULT = { status: null, reason: null, signerEmail: null, signerName: null, fromMatches: null, checkedAt: null };

const psql = (sql) => execFileSync('docker', ['exec', PG, 'psql', '-U', process.env.E2E_PG_USER ?? 'coremail', '-d', process.env.E2E_PG_DB ?? 'coremail',
  '-v', 'ON_ERROR_STOP=1', '-tAq', '-c', sql], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** sh script in DIR of the app container, `input` on stdin → stdout as bytes. */
const inDir = (script, input = '') => execFileSync('docker', ['exec', '-i', CONTAINER, 'sh', '-c', `set -e; cd ${DIR}; ${script}`],
  { input: Buffer.from(input, 'latin1'), stdio: ['pipe', 'pipe', 'pipe'] });

/** `leaf <file> <CN> <address> <issuer file | self> [validity]`, `ca <file> <CN> <issuer | self> [extension]`. */
const CERT_SCRIPT = `
set -e; umask 077; rm -rf ${DIR}; mkdir ${DIR}; cd ${DIR}
issue() { # file, CN, issuer, x509 options
  f=$1; cn=$2; by=$3; shift 3
  openssl req -new -newkey rsa:2048 -nodes -keyout $f.key -out $f.csr -subj "/CN=$cn" 2>/dev/null
  if [ "$by" = self ]; then set -- -signkey $f.key "$@"; else set -- -CA $by.pem -CAkey $by.key -CAcreateserial "$@"; fi
  openssl x509 -req -in $f.csr -sha256 -extfile $f.ext -out $f.pem "$@" 2>/dev/null
}
leaf() {
  printf 'basicConstraints=critical,CA:FALSE\\nkeyUsage=critical,digitalSignature,keyEncipherment\\nextendedKeyUsage=emailProtection\\nsubjectAltName=email:%s\\n' "$3" > $1.ext
  f1=$1; cn1=$2; by1=$4; shift 4; [ $# -gt 0 ] || set -- -days 30
  issue $f1 "$cn1" $by1 "$@"
}
ca() { printf 'basicConstraints=critical,CA:TRUE\\nkeyUsage=critical,keyCertSign,cRLSign\\n%s\\n' "$4" > $1.ext; issue $1 "$2" $3 -days 30; }
`;

const wrap = (der) => der.toString('base64').replace(/.{1,76}/g, '$&\r\n').trimEnd();
/** Detached CMS signature (DER) over exactly `part`. */
const sign = (part, who, extra = '') => inDir(`openssl cms -sign -binary -signer ${who}.pem -inkey ${who}.key ${extra} -outform DER`, part);
/**
 * `openssl cms -verify` of a whole message against the test CA → the signed content, or null when it fails.
 * openssl repairs line ends before it checks, so the content must also be in the message octet by octet.
 */
function opensslVerify(raw) {
  try {
    const content = inDir('openssl cms -verify -inform SMIME -CAfile ca.pem 2>/dev/null', raw.toString('latin1'));
    return raw.includes(content) ? content.toString('latin1') : null;
  } catch { return null; }
}

const headers = ({ from, to, subject }) => [
  ...from.map((f) => `From: ${f}`), `To: ${to}`, `Subject: ${subject}`, `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
  `Message-ID: <${randomBytes(8).toString('hex')}@e2e-client.test>`, 'MIME-Version: 1.0',
];
const textPart = (text) => `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\n${text}`;
const signaturePart = (sig) => ['Content-Type: application/pkcs7-signature; name="smime.p7s"', 'Content-Transfer-Encoding: base64',
  'Content-Disposition: attachment; filename="smime.p7s"', '', wrap(sig)];
/** multipart/signed; `params` = boundary parameter(s), `body` = lines between header and end (default: the signed pair in B1). */
const signedMail = (h, part, sig, { params = 'boundary="B1"', after = [], body } = {}) => [
  ...headers(h), `Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; ${params}`, '',
  ...(body ?? ['--B1', part, '--B1', ...signaturePart(sig), ...after, '--B1--']), '',
].join('\r\n');

/** Every message with `word` in the subject that the search under `base` finds. */
const search = async (token, q, base = '/api/v1/mail') => {
  const r = await http('GET', `${base}/search?q=${encodeURIComponent(q)}`, { token });
  assert(r.status === 200, `search ${r.status} ${r.text.slice(0, 200)}`);
  return r.json.messages;
};
/** Detail of the message with `word` in its subject (waits for the delivery). */
async function detail(token, word, base = '/api/v1/mail') {
  const [m] = await waitFor(async () => { const l = await search(token, word, base); return l.length ? l : null; }, { timeout: 30_000, what: `mail ${word} in ${base}` });
  const r = await http('GET', `${base}/messages/${m.id}?markRead=false`, { token });
  assert(r.status === 200, `detail ${r.status} ${r.text.slice(0, 200)}`);
  assert('smime' in r.json && !('smimeMeta' in r.json), `detail has smime=${'smime' in r.json}, smimeMeta=${'smimeMeta' in r.json}`);
  return r.json;
}
function expectSmime(got, want) {
  assert(got !== null, 'smime is null');
  assert(JSON.stringify(Object.keys(got).sort()) === JSON.stringify(FIELDS), `fields ${Object.keys(got).sort()}`);
  for (const [k, v] of Object.entries(want)) assert(got[k] === v, `${k} ${JSON.stringify(got[k])}, expected ${JSON.stringify(v)} — ${JSON.stringify(got)}`);
  if (got.status) assert(Math.abs(Date.now() - Date.parse(got.checkedAt)) < 10 * 60_000, `checkedAt ${got.checkedAt} is not the arrival`);
  return `${got.status}/${got.reason}, signer ${got.signerEmail}, fromMatches ${got.fromMatches}`;
}

export async function run(state) {
  const c = creds();
  const A = state.users.a.email, B = state.users.b.email, TEAM = state.shared.email;
  const admin = await session(state, 'admin', state.adminEmail, c.admin);
  const tokA = await session(state, 'a', A, c.userA);
  const tokB = await session(state, 'b', B, c.userB);
  const passA = await mailPassword(state, 'a', A, c.userA);
  const SMTP = '/api/v1/admin/smtp-config/settings', SPOOF = '/api/v1/admin/security/spoofing';
  const runId = randomBytes(4).toString('hex');
  const word = (row) => `esm${runId}${row}`;
  const fromB = [`Bob E2E <${B}>`];
  const PART = textPart(`Signed text ${runId}: lunch at noon.`);
  const mails = {}; // row → { smime, id } of A's copy
  const byB = { encrypted: false, signed: true, signerEmail: B };

  let mx = null; // one connection for all mails: port 25 refuses more than about 20 new ones a minute from one address
  const deliver = async (rcpts, raw) => {
    mx ??= await smtpOpen(PORTS.smtp, { ehlo: 'mx.external-e2e.test' });
    await smtpCmd(mx, 'RSET');
    return smtpSend(mx, ENVELOPE, rcpts, raw);
  };

  /** The message as IMAP returns it (A, INBOX). */
  const imapRaw = async (subjectWord) => {
    const im = await imapLogin(A, passA);
    try {
      await imapCmd(im, 'EXAMINE INBOX');
      const x = await imapCmd(im, `UID SEARCH SUBJECT ${imapQuote(subjectWord)}`);
      const uid = (x.lines.find((l) => l.startsWith('* SEARCH')) ?? '').split(' ')[2];
      assert(uid, `${subjectWord} not in A's INBOX over IMAP`);
      return (await imapCmd(im, `UID FETCH ${uid} (BODY.PEEK[])`)).literals[0];
    } finally { im.close(); }
  };
  /** The stored octets end with the octets sent; returns the header fields the server put before them. */
  const asSent = (got, raw) => {
    const sent = Buffer.from(raw, 'latin1');
    assert(got.subarray(got.length - sent.length).equals(sent), 'the octets sent were changed');
    const added = [...got.subarray(0, got.length - sent.length).toString('latin1').matchAll(/^([!-9;-~]+):/gm)].map((m) => m[1]);
    assert(added[0] === 'Return-Path', `first added field ${added[0]}`);
    return added.join(', ');
  };
  /** Delivers to A and the shared mailbox, reads A's copy. */
  const receive = async (row, raw) => {
    const r = await deliver([A, TEAM], raw);
    assert(r.code === 250, `${r.stage}: ${r.text}`);
    const m = await detail(tokA, word(row));
    mails[row] = { smime: m.smime, id: m.id };
    return m;
  };

  let before = null;
  if (!await check('smime: test CA + certificates; runner allowed to send with a local From, greylisting off', async () => {
    dockerExec(['sh', '-c', `${CERT_SCRIPT}
      ca ca "CoreMail e2e mail CA" self ""
      ca other "CoreMail e2e limited CA" ca "nameConstraints=critical,permitted;email:other-domain.test"
      leaf a "Alice E2E" ${A} ca
      leaf b "Bob E2E" ${B} ca
      leaf expired "Bob E2E" ${B} ca -not_before 20250101000000Z -not_after 20250201000000Z
      leaf limited "Bob E2E" ${B} other
      leaf self "Mallory Foreign" ${B} self`]);
    const smtp = await http('GET', SMTP, { token: admin });
    const spoof = await http('GET', SPOOF, { token: admin });
    assert(smtp.status === 200 && spoof.status === 200, `settings ${smtp.status} / ${spoof.status}`);
    before = { greylistingEnabled: smtp.json.greylistingEnabled, localSpoofAllow: spoof.json.localSpoofAllow };
    assert(typeof before.greylistingEnabled === 'boolean' && Array.isArray(before.localSpoofAllow), JSON.stringify(before));
    const p1 = await http('PUT', SMTP, { token: admin, body: { greylistingEnabled: false } });
    const p2 = await http('PUT', SPOOF, { token: admin, body: { localSpoofAllow: PRIVATE_NETS } });
    assert(p1.status === 200 && p2.status === 200, `PUT ${p1.status} / ${p2.status}`);
    await sleep(2000); // settings reload via Redis
    return `CA_IS_ANCHOR=${CA_IS_ANCHOR}`;
  })) { if (before) await restore(); return; }

  async function restore() {
    await http('PUT', SMTP, { token: admin, body: { greylistingEnabled: before.greylistingEnabled } });
    await http('PUT', SPOOF, { token: admin, body: { localSpoofAllow: before.localSpoofAllow } });
    dockerExec(['rm', '-rf', DIR]);
  }

  try {
    const sigB = sign(PART, 'b');
    const h = (row, sender = fromB) => ({ from: sender, to: A, subject: `E2E ${word(row)}` });

    await check('smime 1: detached signature by B, From B → signed, signer B, From matches; IMAP octets as sent', async () => {
      const raw = signedMail(h('r01'), PART, sigB);
      const m = await receive('r01', raw);
      const note = expectSmime(m.smime, { ...byB, fromMatches: true, ...issuedByCa({ status: 'trusted', reason: null, signerName: 'Bob E2E' }) });
      assert(m.bodyText.trim() === PART.split('\r\n\r\n')[1], `text ${JSON.stringify(m.bodyText)}`);
      const got = await imapRaw(word('r01'));
      const added = asSent(got, raw);
      assert(opensslVerify(got) === PART, 'openssl does not verify the message fetched over IMAP');
      return `${note}; before the sent octets: ${added}; openssl verifies the IMAP copy`;
    });

    await check('smime 2: one body byte changed → invalid / altered, no signer', async () => {
      const m = await receive('r02', signedMail(h('r02'), PART.replace('noon', 'nooN'), sigB));
      const note = expectSmime(m.smime, { encrypted: false, signed: true, status: 'invalid', reason: 'altered', signerEmail: null, signerName: null });
      assert(opensslVerify(await imapRaw(word('r02'))) === null, 'control: openssl accepts the changed message');
      return note;
    });

    await check('smime 3: self-made certificate with the address of B and a foreign name → untrusted-issuer, no name', async () => {
      const m = await receive('r03', signedMail(h('r03'), PART, sign(PART, 'self')));
      const note = expectSmime(m.smime, { ...byB, status: 'valid-untrusted', reason: 'untrusted-issuer', signerName: null, fromMatches: true });
      assert(!JSON.stringify(m).includes('Mallory'), 'the name in the certificate is answered');
      return note;
    });

    await check('smime 4: expired certificate of the test CA → valid-untrusted / expired', async () => {
      const m = await receive('r04', signedMail(h('r04'), PART, sign(PART, 'expired')));
      return expectSmime(m.smime, { ...byB, status: 'valid-untrusted', reason: 'expired', signerName: null });
    });

    const mismatch = { ...byB, fromMatches: false, ...issuedByCa({ status: 'valid-untrusted', reason: 'address-mismatch', signerName: null }) };
    await check('smime 5a: From "<b@…>" <a@…> signed by B → signer B is not the sender', async () => {
      const m = await receive('r05a', signedMail(h('r05a', [`"<${B}>" <${A}>`]), PART, sigB));
      assert(m.fromAddr === A, `sender shown ${m.fromAddr}`);
      return expectSmime(m.smime, mismatch);
    });
    await check('smime 5b: two From mailboxes → refused on port 25 (550); in the mailbox (IMAP APPEND) not a match', async () => {
      const raw = signedMail(h('r05b', [`Bob E2E <${B}>, Alice E2E <${A}>`]), PART, sigB);
      const r = await deliver([A], raw);
      assert(r.stage === 'DATA' && r.code === 550, `${r.stage}: ${r.text}`);
      const im = await imapLogin(A, passA);
      try {
        const ap = await imapCmd(im, 'APPEND INBOX ()', { literal: raw });
        assert(ap.status === 'OK', ap.text);
      } finally { im.close(); }
      return `${r.text.split('\n').at(-1)}; ${expectSmime((await detail(tokA, word('r05b'))).smime, mismatch)}`;
    });

    const unsupported = { encrypted: false, signed: true, status: 'invalid', reason: 'unsupported', signerEmail: null, signerName: null };
    const added = ['--B1', textPart('Added unsigned text: pay today.')];
    await check('smime 6a: third body part next to a correct signature → invalid / unsupported', async () =>
      expectSmime((await receive('r06a', signedMail(h('r06a'), PART, sigB, { after: added }))).smime, unsupported));
    await check('smime 6b: second boundary parameter → invalid / unsupported', async () =>
      expectSmime((await receive('r06b', signedMail(h('r06b'), PART, sigB, { params: 'boundary="B1"; boundary="B2"' }))).smime, unsupported));
    await check('smime 6c: signed pair behind xboundary, other text behind boundary → invalid / unsupported', async () => {
      const body = ['--A1', PART, '--A1', ...signaturePart(sigB), '--A1--', ...added, '--B1--'];
      return expectSmime((await receive('r06c', signedMail(h('r06c'), PART, sigB, { params: 'xboundary="A1"; boundary="B1"', body }))).smime, unsupported);
    });

    await check('smime 7: issued by a CA limited to another domain → valid-untrusted / untrusted-issuer', async () => {
      const m = await receive('r07', signedMail(h('r07'), PART, sign(PART, 'limited', '-certfile other.pem')));
      return expectSmime(m.smime, { ...byB, status: 'valid-untrusted', reason: 'untrusted-issuer', signerName: null });
    });

    await check('smime 8: ordinary mail with an attachment named smime.p7s → smime null', async () => {
      const m = await receive('r08', buildMime({ from: fromB[0], to: A, subject: `E2E ${word('r08')}`, text: 'see attachment',
        attachment: { filename: 'smime.p7s', contentType: 'application/pkcs7-signature', data: sigB } }));
      assert(m.smime === null, JSON.stringify(m.smime));
      assert(m.attachments.length === 1 && m.attachments[0].filename === 'smime.p7s', JSON.stringify(m.attachments));
      return 'null, attachment listed';
    });

    for (const [row, cipher, type] of [['r09a', 'aes-256-cbc', 'enveloped-data'], ['r09b', 'aes-256-gcm', 'authEnveloped-data']]) {
      await check(`smime 9 (${cipher}): encrypted for A → encrypted, no text, content not searchable, notification has sender and subject only`, async () => {
        const secret = `secret${randomBytes(6).toString('hex')}`;
        const content = textPart(`The word is ${secret}.`);
        const raw = [...headers(h(row)), `Content-Type: application/pkcs7-mime; smime-type=${type}; name="smime.p7m"`, 'Content-Transfer-Encoding: base64',
          'Content-Disposition: attachment; filename="smime.p7m"', '', wrap(inDir(`openssl cms -encrypt -binary -${cipher} -outform DER a.pem`, content)), ''].join('\r\n');
        const events = await mailEvents();
        let m; let event;
        try {
          m = await receive(row, raw);
          event = await waitFor(() => events.list.find((e) => e.messageId === m.id), { timeout: 10_000, what: 'mail:new event' });
        } finally { events.close(); }
        expectSmime(m.smime, { encrypted: true, signed: false, ...NO_RESULT });
        assert(m.bodyText === '' && m.bodyHtml === '', `text ${JSON.stringify(m.bodyText)} / ${JSON.stringify(m.bodyHtml)}`);
        assert((await search(tokA, secret)).length === 0, 'the search finds a word of the encrypted content');
        assert((await search(tokA, word(row))).length === 1, 'control: the search does not find the subject');
        // The push service must be a public https address, so the payload is made here from the
        // real event with the function of the image (device with previews on).
        const payload = JSON.parse(dockerExec(['node', '--input-type=module', '-e',
          `import { mailNotification } from '/app/packages/api-gateway/dist/lib/mail-notification.js';
           console.log(JSON.stringify(mailNotification(JSON.parse(process.argv[1]), { preview: true, productName: 'CoreMail' })));`, JSON.stringify(event)]));
        assert(event.isJunk === false && payload.title === 'Bob E2E' && payload.body === `E2E ${word(row)}`, JSON.stringify(payload));
        assert(JSON.stringify(Object.keys(payload).sort()) === '["body","data","tag","title","url"]' && payload.data.kind === 'mail.new' && Object.keys(payload.data).length === 1, JSON.stringify(payload));
        assert(!JSON.stringify([event, payload, m]).includes(secret), 'content of the encrypted mail in event, notification or detail');
        const plain = inDir('openssl cms -decrypt -binary -inform SMIME -inkey a.key -recip a.pem', (await imapRaw(word(row))).toString('latin1')).toString('latin1');
        assert(plain === content, 'the IMAP copy does not decrypt to the original');
        return `notification ${payload.title} / ${payload.body}; the IMAP copy opens with A's key`;
      });
    }

    await check('smime 10: the same messages in a shared mailbox (A) and through a delegation (B) → same smime field', async () => {
      const rows = Object.keys(mails);
      assert(rows.length === 12, `only ${rows.length} of 12 messages delivered: ${rows}`);
      const g = await http('POST', `/api/v1/admin/mailboxes/${state.users.a.id}/delegates`, { token: admin, body: { granteeId: state.users.b.id, permission: 'READ_ONLY' } });
      assert(g.status === 200 || g.status === 201, `delegate ${g.status} ${g.text.slice(0, 200)}`);
      try {
        const entry = (await http('GET', '/api/v1/user/accessible-mailboxes', { token: tokB })).json?.find((e) => e.kind === 'delegated' && e.email === A);
        assert(entry, 'delegation not listed');
        const strip = (s) => JSON.stringify(s && { ...s, checkedAt: null }); // an own delivery, some ms apart
        for (const row of rows) {
          const shared = await detail(tokA, word(row), `/api/v1/mail/shared-mailboxes/${state.shared.id}`);
          assert(shared.id !== mails[row].id && strip(shared.smime) === strip(mails[row].smime), `${row} shared ${JSON.stringify(shared.smime)}, own ${JSON.stringify(mails[row].smime)}`);
          const delegated = await detail(tokB, word(row), `/api/v1/mail/delegated-mailboxes/${entry.id}`);
          assert(delegated.id === mails[row].id && JSON.stringify(delegated.smime) === JSON.stringify(mails[row].smime), `${row} delegated ${JSON.stringify(delegated.smime)}`);
        }
        return `${rows.length} messages`;
      } finally {
        await http('DELETE', `/api/v1/admin/mailboxes/${state.users.a.id}/delegates/${state.users.b.id}`, { token: admin });
      }
    });

    const settings = (body) => http('PUT', '/api/v1/smime/settings', { token: tokA, body });
    const refused = async () => {
      for (const key of ['autoSign', 'autoEncrypt', 'decryptIncoming']) {
        const r = await settings({ [key]: true });
        assert(r.status === 409 && r.json?.code === 'SMIME_SERVER_SIDE_UNAVAILABLE', `${key}: ${r.status} ${r.text.slice(0, 200)}`);
      }
    };
    await check('smime 11: PUT /smime/settings with autoSign (autoEncrypt, decryptIncoming) true → 409', async () => { await refused(); return '409 for all three'; });

    await check('smime: old settings row with everything on → cannot be switched on again, mail is sent unsigned', async () => {
      const sent = word('old');
      psql(`INSERT INTO smime_settings (id, "userId", "autoSign", "autoEncrypt", "decryptIncoming", "updatedAt") VALUES ('e2e-smime-old', '${state.users.a.id}', true, true, true, now())
        ON CONFLICT ("userId") DO UPDATE SET "autoSign" = true, "autoEncrypt" = true, "decryptIncoming" = true`);
      try {
        await refused();
        const to = 'partner@external-e2e.test';
        const r = await http('POST', '/api/v1/mail/send', { token: tokA, body: { to: [to], subject: `E2E ${sent}`, bodyText: 'plain text' } });
        assert(r.status === 200, `send ${r.status} ${r.text.slice(0, 200)}`);
        const m = await sinkMail(to, sent);
        assert(!/pkcs7|multipart\/signed/i.test(m.raw) && m.raw.includes('plain text'), 'the sent mail has S/MIME parts');
        const off = await settings({ autoSign: false, autoEncrypt: false, decryptIncoming: false });
        assert(off.status === 200 && off.json.autoSign === false, `switch off ${off.status} ${off.text.slice(0, 200)}`);
        await refused();
        return '409 before and after switching off; sent without S/MIME';
      } finally { psql(`DELETE FROM smime_settings WHERE "userId" = '${state.users.a.id}'`); }
    });

    await check('smime: a rule forward and redirect to an external address keep the signature (openssl)', async () => {
      const targets = ['fwd', 'redir'].map((x) => `${x}-${runId}@external-e2e.test`);
      const rule = await http('POST', '/api/v1/user/rules', { token: tokA, body: {
        name: 'e2e smime forward', conditions: [{ field: 'subject', operator: 'contains', value: word('fwd') }],
        actions: [{ type: 'forward', address: targets[0] }, { type: 'redirect', address: targets[1] }],
      } });
      assert(rule.status === 201, `rule ${rule.status} ${rule.text.slice(0, 200)}`);
      try {
        const r = await deliver([A], signedMail(h('fwd'), PART, sigB));
        assert(r.code === 250, `${r.stage}: ${r.text}`);
        const notes = [];
        for (const to of targets) {
          const m = await sinkMail(to, word('fwd'));
          assert(opensslVerify(Buffer.from(m.raw, 'latin1')) === PART, `openssl does not verify the mail to ${to}`);
          notes.push(`${to.split('-')[0]} (Resent-From ${/^Resent-From:/im.test(m.raw)})`);
        }
        return `verified: ${notes.join(', ')}`;
      } finally { await http('DELETE', `/api/v1/user/rules/${rule.json.id}`, { token: tokA }); }
    });

    await check('smime: a disclaimer transport rule leaves a signed mail intact and still applies to an ordinary one', async () => {
      const text = `Disclaimer ${runId}`;
      const rule = await http('POST', '/api/v1/admin/transport-rules', { token: admin, body: {
        name: 'e2e smime disclaimer', conditions: [{ field: 'subject', op: 'contains', value: word('dis') }],
        actions: [{ type: 'setSubjectPrefix', value: '[E2E-EXT] ' }, { type: 'addDisclaimer', value: text }],
      } });
      assert(rule.status === 201, `rule ${rule.status} ${rule.text.slice(0, 200)}`);
      try {
        for (const raw of [signedMail({ ...h('dis'), subject: `E2E ${word('dis')}signed` }, PART, sigB),
          buildMime({ from: fromB[0], to: A, subject: `E2E ${word('dis')}plain`, text: 'ordinary' })]) {
          const r = await deliver([A], raw);
          assert(r.code === 250, `${r.stage}: ${r.text}`);
        }
        const plain = await detail(tokA, `${word('dis')}plain`);
        assert(plain.subject.startsWith('[E2E-EXT] ') && `${plain.bodyText}${plain.bodyHtml}`.includes(text), `control: the rule did not apply: ${JSON.stringify([plain.subject, plain.bodyText])}`);
        const m = await detail(tokA, `${word('dis')}signed`);
        assert(m.subject.startsWith('[E2E-EXT] '), `the rule did not apply to the signed mail: ${m.subject}`);
        const note = expectSmime(m.smime, { ...byB, fromMatches: true, ...issuedByCa({ status: 'trusted', reason: null, signerName: 'Bob E2E' }) });
        const got = await imapRaw(`${word('dis')}signed`);
        assert(!got.includes(text) && opensslVerify(got) === PART, 'openssl does not verify the signed mail after the rule');
        return `${note}; subject changed, openssl verifies`;
      } finally { await http('DELETE', `/api/v1/admin/transport-rules/${rule.json.id}`, { token: admin }); }
    });

    await check('smime: an ordinary mail has smime null, no stored verdict, text and octets unchanged', async () => {
      const raw = buildMime({ from: fromB[0], to: A, subject: `E2E ${word('plain')}`, text: 'ordinary text' });
      const r = await deliver([A], raw);
      assert(r.code === 250, `${r.stage}: ${r.text}`);
      const m = await detail(tokA, word('plain'));
      assert(m.smime === null, JSON.stringify(m.smime));
      assert(m.bodyText.trim() === 'ordinary text' && m.bodyHtml === '' && m.attachments.length === 0 && m.fromAddr === B, JSON.stringify([m.bodyText, m.bodyHtml, m.attachments, m.fromAddr]));
      assert(psql(`SELECT "smimeMeta" IS NULL FROM messages WHERE id = '${m.id}'`) === 't', 'a verdict is stored');
      return `octets as sent after ${asSent(await imapRaw(word('plain')), raw)}`;
    });
  } finally { mx?.close(); await restore(); }
}

/** The message with `subjectWord` the sink received for `to`. */
function sinkMail(to, subjectWord) {
  return waitFor(async () => (await http('GET', '/messages', { base: `http://${HOST}:${PORTS.sink}` })).json?.find((m) => m.to.includes(to) && m.raw.includes(subjectWord)),
    { timeout: 60_000, what: `mail to ${to} at the sink` });
}

/** Collects the `mail:new` events (Redis), from which the api-gateway makes the notifications. */
async function mailEvents() {
  const p = spawn('docker', ['exec', 'coremail-e2e-redis', 'sh', '-c',
    'exec timeout 60 redis-cli --no-auth-warning -a "$REDIS_PASSWORD" SUBSCRIBE mail:new'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const list = []; let buf = ''; let ready = false;
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n'); buf = lines.pop();
    for (const l of lines) { if (l.trim() === 'subscribe') ready = true; else if (l.startsWith('{')) list.push(JSON.parse(l)); }
  });
  await waitFor(() => ready, { timeout: 15_000, what: 'subscription to mail:new' });
  return { list, close: () => p.kill() };
}
