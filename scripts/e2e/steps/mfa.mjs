// Step 11: TOTP MFA for A → web login needs MFA; mail protocols refuse the primary
// password; an app password works on IMAP/SMTP/POP3/JMAP/CalDAV/ActiveSync.
import {
  check, assert, creds, setCred, http, basic, totp, nextTotpWindow, imapCmd, PORTS, LineClient, popCmd,
  smtpOpen, smtpStartTls, smtpAuthPlain, smtpSend, buildMime, rememberTotpSecret,
} from '../lib.mjs';
import { decodeQrDataUrl } from '../qr-decode.mjs';
import { imapLogin } from './imap.mjs';
import { popLogin } from './pop3.mjs';

async function protocolLogins(user, pass, state) {
  const out = {};
  const im = await imapLogin(user, pass); out.imap = im.loginResult.status === 'OK' ? 'ok' : im.loginResult.text; im.close();
  const s = await smtpOpen(PORTS.submission); await smtpStartTls(s);
  const a = await smtpAuthPlain(s, user, pass); out.smtp = a.code === 235 ? 'ok' : a.text;
  if (a.code === 235) {
    const r = await smtpSend(s, user, [state.users.b.email], buildMime({ from: user, to: state.users.b.email, subject: `E2E app-password send ${Date.now()}`, text: 'x' }));
    out.smtpSend = r.code === 250 ? 'ok' : r.text;
  }
  s.close();
  const p = await popLogin(user, pass); out.pop3 = p.loginResult.ok ? 'ok' : p.loginResult.text; p.close();
  const j = await http('GET', '/jmap/session', { headers: { Authorization: basic(user, pass) } }); out.jmap = j.status === 200 ? 'ok' : `${j.status}`;
  const d = await http('PROPFIND', `/dav/calendars/${state.users.a.id}`, { headers: { Authorization: basic(user, pass), Depth: '0' } }); out.caldav = d.status === 207 ? 'ok' : `${d.status}`;
  const e = await http('OPTIONS', '/Microsoft-Server-ActiveSync', { headers: { Authorization: basic(user, pass) } });
  const e2 = await http('POST', `/Microsoft-Server-ActiveSync?Cmd=Ping&User=${encodeURIComponent(user)}&DeviceId=E2EMFA&DeviceType=iPhone`, { headers: { Authorization: basic(user, pass), 'MS-ASProtocolVersion': '14.1' } });
  out.eas = e2.status === 200 ? 'ok' : `${e2.status}`;
  void e;
  return out;
}

export async function run(state) {
  const c = creds();
  const A = state.users.a.email;

  // Fresh, non-MFA web login (primary password)
  const l0 = await http('POST', '/auth/login', { body: { email: A, password: c.userA } });
  let secret;
  if (l0.json?.mfaRequired) {
    secret = state.totpSecretA;
    console.log('  A already has TOTP — reusing stored secret');
  } else {
    await check('mfa: enable TOTP for A (setup + confirm)', async () => {
      const tok = l0.json.accessToken;
      const noReauth = await http('POST', '/auth/mfa/totp/setup', { token: tok, body: {} });
      assert(noReauth.status === 401 || noReauth.status === 400 || noReauth.status === 403, `setup without re-auth → ${noReauth.status}`);
      // 10.8.2: a first setup that is never confirmed, then a second one — like a user who
      // starts again. The second answer must say that the first scanned entry is invalid.
      // retry429: false — the e2e harness must not hide a 429 on the enrolment of a
      // signed-in user (it shared the per-IP login budget before 10.8.2).
      const s1 = await http('POST', '/auth/mfa/totp/setup', { token: tok, body: { currentPassword: c.userA, accountName: A }, retry429: false });
      assert(s1.status === 200 && s1.json?.secret, `first setup ${s1.status} ${s1.text.slice(0, 200)}`);
      const s = await http('POST', '/auth/mfa/totp/setup', { token: tok, body: { currentPassword: c.userA, accountName: A }, retry429: false });
      assert(s.status === 200 && s.json?.secret, `${s.status} ${s.text.slice(0, 200)}`);
      assert(s.json.replacedPending === true, `second setup must report the replaced pending setup: ${s.json.replacedPending}`);
      // Do not trust the 'secret' field: what a user scans is the QR code. Decode it and
      // take the secret from the otpauth:// URI it carries.
      const qrText = decodeQrDataUrl(s.json.qrCodeDataUrl);
      assert(qrText === s.json.otpauthUrl, `QR code content differs from otpauthUrl: ${qrText}`);
      const uri = new URL(qrText);
      assert(uri.protocol === 'otpauth:' && uri.host === 'totp', `not a TOTP URI: ${qrText}`);
      const p = uri.searchParams;
      assert(p.get('algorithm') === 'SHA1' && p.get('digits') === '6' && p.get('period') === '30', `unexpected TOTP parameters: ${uri.search}`);
      assert(decodeURIComponent(uri.pathname).includes(A), `account name missing in the URI label: ${uri.pathname}`);
      secret = p.get('secret');
      assert(secret === s.json.secret, 'secret in the QR code differs from the displayed secret');
      // a code from the entry scanned from the FIRST QR code is refused as replaced
      const stale = await http('POST', '/auth/mfa/totp/confirm', { token: tok, body: { code: totp(s1.json.secret), setupId: s1.json.setupId }, retry429: false });
      assert(stale.status === 409 && stale.json?.code === 'TOTP_SETUP_REPLACED', `stale setup → ${stale.status} ${stale.text.slice(0, 200)}`);
      state.totpSecretA = secret; // test-only secret, kept in the state dir outside the repo
      rememberTotpSecret(A, secret); // lets lib.mjs session() log A in again with the second factor
      // Prime the jmap-server Basic-auth cache with the primary password right
      // before MFA is switched on (v7.1.0: the cache must not outlive the change).
      const primed = await http('GET', '/jmap/session', { headers: { Authorization: basic(A, c.userA) } });
      assert(primed.status === 200, `JMAP primary-password login before MFA → ${primed.status}`);
      const conf = await http('POST', '/auth/mfa/totp/confirm', { token: tok, body: { code: totp(secret), setupId: s.json.setupId }, retry429: false });
      assert(conf.status === 200, `confirm ${conf.status} ${conf.text}`);
      return `setup without re-auth → ${noReauth.status}; second setup reports the replaced one; QR decoded (${qrText.length} chars, secret matches); old QR → TOTP_SETUP_REPLACED; JMAP primed; confirmed with the QR secret`;
    });

    await check('mfa: JMAP Basic with the primary password → 401 immediately after enabling MFA (no cache window)', async () => {
      const j = await http('GET', '/jmap/session', { headers: { Authorization: basic(A, c.userA) } });
      assert(j.status === 401, `cached JMAP login survived the MFA change: ${j.status}`);
      return '401 on the immediate retry';
    });
  }
  state.mfaA = true;

  let mfaTok;
  await check('mfa: web login now requires the second factor', async () => {
    const l = await http('POST', '/auth/login', { body: { email: A, password: c.userA } });
    assert(l.status === 200 && l.json?.mfaRequired && l.json?.challengeToken && !l.json?.accessToken, `${l.status} ${l.text.slice(0, 200)}`);
    const wrong = await http('POST', '/auth/mfa/verify', { body: { challengeToken: l.json.challengeToken, code: '000000' } });
    assert(wrong.status === 401 || wrong.status === 400, `wrong code → ${wrong.status}`);
    await nextTotpWindow(); // the confirm step consumed the current step (replay protection)
    const v = await http('POST', '/auth/mfa/verify', { body: { challengeToken: l.json.challengeToken, code: totp(secret) } });
    assert(v.status === 200 && v.json?.accessToken, `verify ${v.status} ${v.text.slice(0, 200)}`);
    mfaTok = v.json.accessToken;
    state.sessions ??= {}; state.sessions.a = { access: v.json.accessToken, refresh: v.json.refreshToken, exp: Date.now() + v.json.expiresIn * 1000 };
    const replay = await http('POST', '/auth/login', { body: { email: A, password: c.userA } });
    const rv = await http('POST', '/auth/mfa/verify', { body: { challengeToken: replay.json.challengeToken, code: totp(secret) } });
    assert(rv.status !== 200, 'same TOTP code accepted twice (replay)');
    return `mfaRequired → verify 200; wrong code ${wrong.status}; replayed code ${rv.status}`;
  });

  await check('mfa: primary password refused on IMAP/SMTP/POP3/JMAP/CalDAV/EAS', async () => {
    // v7.1.0: no grace period — the JMAP Basic-auth cache is invalidated by the MFA change.
    const r = await protocolLogins(A, c.userA, state);
    const accepted = Object.entries(r).filter(([, v]) => v === 'ok');
    assert(accepted.length === 0, `accepted with primary password: ${accepted.map(([k]) => k).join(', ')} — ${JSON.stringify(r)}`);
    return JSON.stringify(r).slice(0, 400);
  });

  await check('mfa: app password created and works on IMAP/SMTP/POP3/JMAP/CalDAV/EAS', async () => {
    // Creating an app password needs re-authentication (currentPassword or mfaCode)
    const noReauth = await http('POST', '/auth/app-passwords', { token: mfaTok, body: { name: 'e2e no reauth' } });
    assert(noReauth.status === 403 && noReauth.json?.code === 'REAUTH_REQUIRED', `without re-auth → ${noReauth.status} ${noReauth.text.slice(0, 120)}`);
    const ap = await http('POST', '/auth/app-passwords', { token: mfaTok, body: { name: 'e2e client', currentPassword: c.userA } });
    assert(ap.status === 201 && ap.json?.password, `${ap.status} ${ap.text.slice(0, 200)}`);
    setCred('appPwA', ap.json.password);
    state.appPwId = ap.json.id;
    const r = await protocolLogins(A, ap.json.password, state);
    const failed = Object.entries(r).filter(([, v]) => v !== 'ok');
    assert(failed.length === 0, JSON.stringify(r));
    return JSON.stringify(r);
  });
  state.appPwA = creds().appPwA;

  await check('mfa: app password is not accepted for web login', async () => {
    const l = await http('POST', '/auth/login', { body: { email: A, password: creds().appPwA } });
    assert(l.status === 401, `${l.status} ${l.text.slice(0, 120)}`);
    return '401';
  });

  await check('mfa: revoked app password → JMAP 401 on the immediate retry (no cache window)', async () => {
    const ap = await http('POST', '/auth/app-passwords', { token: mfaTok, body: { name: 'e2e revoke', currentPassword: c.userA } });
    assert(ap.status === 201 && ap.json?.password, `${ap.status} ${ap.text.slice(0, 200)}`);
    const auth = basic(A, ap.json.password);
    const before = await http('GET', '/jmap/session', { headers: { Authorization: auth } });
    assert(before.status === 200, `fresh app password on JMAP → ${before.status}`);
    const del = await http('DELETE', `/auth/app-passwords/${ap.json.id}`, { token: mfaTok });
    assert(del.status === 200 || del.status === 204, `revoke → ${del.status} ${del.text.slice(0, 120)}`);
    const after = await http('GET', '/jmap/session', { headers: { Authorization: auth } });
    assert(after.status === 401, `revoked app password still accepted by JMAP: ${after.status}`);
    return 'JMAP 200 → revoke → 401';
  });
}
