// Step 12: brute-force lockout on IMAP (account lock after repeated failures), cleared via Redis.
// 10.8: the web login's wait time per (account, client IP) pair (docs/mail-protocol-limits.md,
// "Wait time after failed web logins"): from the 3rd failure the pair gets 429 LOGIN_THROTTLED
// with Retry-After; another account and another client IP are unaffected; the correct password
// works after the wait and clears the pair.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  check, assert, creds, clearMailAuthLocks, redisCli, http, isLoginThrottled, retryAfterMs, sleep,
  resetGatewayRateLimits,
} from '../lib.mjs';
import { imapLogin } from './imap.mjs';
import { stackNetwork } from './attack.mjs';

const IMAGE = process.env.E2E_IMAGE ?? 'coremail-app:e2e';
const docker = (args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Web login without the harness' automatic 429 handling (the throttle answer is what is tested). */
const webLogin = (email, password) => http('POST', '/auth/login', { body: { email, password }, retry429: false });

/** A web login from the helper container (another client IP on the stack network). */
function helperLogin(helper, appIp, email, password) {
  const js = `
fetch('http://${appIp}:3000/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(${JSON.stringify({ email, password })}) })
  .then(async (r) => { const j = await r.json().catch(() => ({})); console.log(JSON.stringify({ status: r.status, code: j.code, token: !!j.accessToken })); })
  .catch((e) => console.log(JSON.stringify({ status: 0, code: String(e.cause?.code || e.message) })));`;
  return JSON.parse(docker(['exec', helper, 'node', '-e', js]).split('\n').at(-1));
}

export async function run(state) {
  const c = creds();
  const A = state.users.a.email;
  const B = state.users.b.email;
  await check('lockout: repeated wrong IMAP passwords lock the account temporarily', async () => {
    const results = [];
    for (let i = 0; i < 12; i++) {
      const s = await imapLogin(B, `wrong-${i}-password`);
      results.push(s.loginResult.text.replace(/^T\d+ /, ''));
      s.close();
    }
    const ok = await imapLogin(B, c.userB);
    const okText = ok.loginResult.text;
    ok.close();
    assert(!/^T\d+ OK/.test(okText), `correct password accepted while locked: ${okText}`);
    const keys = redisCli(['--scan', '--pattern', 'mailauth:*:lock:*']).trim().split('\n').filter(Boolean);
    const ttl = keys.length ? redisCli(['ttl', keys[0]]).trim() : 'n/a';
    return `after 12 failures correct password → "${okText.replace(/^T\d+ /, '')}"; lock keys ${keys.length}, ttl ${ttl}s; last failure: "${results.at(-1)}"`;
  });
  await check('lockout: cleared via Redis → login works again', async () => {
    const n = clearMailAuthLocks();
    const ok = await imapLogin(B, c.userB);
    const t = ok.loginResult;
    ok.close();
    assert(t.status === 'OK', t.text);
    return `${n} keys removed, LOGIN OK`;
  });

  // ── 10.8: wait time after failed web logins ──────────────────────────────────
  // The helper container is started first: the wait after the 3rd failure is only 5 s.
  const helper = `coremail-e2e-login-${randomBytes(3).toString('hex')}`;
  let net;
  try {
    try {
      net = stackNetwork();
      docker(['run', '-d', '--rm', '--name', helper, '--network', net.name, '--entrypoint', 'sh', IMAGE, '-c', 'sleep 300']);
    } catch (err) { net = undefined; console.log(`  (helper container not available: ${err.message.split('\n')[0]})`); }
    clearMailAuthLocks();
    await resetGatewayRateLimits(); // fresh gateway auth budget: no limiter restart in the middle of the 5 s window

    let throttled;
    await check('lockout (10.8): 3 wrong web logins → the next attempt of that account + IP gets 429 LOGIN_THROTTLED with Retry-After', async () => {
      const fails = [];
      for (let i = 1; i <= 3; i++) fails.push((await webLogin(B, `wrong-web-${i}`)).status);
      assert(fails.every((s) => s === 401), `wrong passwords 1–3 → ${fails.join(', ')} (expected 401)`);
      throttled = await webLogin(B, c.userB); // even the correct password has to wait
      assert(isLoginThrottled(throttled), `4th attempt → ${throttled.status} ${throttled.text.slice(0, 160)}`);
      const ra = Number(throttled.headers.get('retry-after'));
      assert(Number.isInteger(ra) && ra >= 1 && ra <= 5, `Retry-After ${throttled.headers.get('retry-after')} (expected 1–5 after the 3rd failure)`);
      assert(throttled.json.retryAfter >= 1 && throttled.json.retryAfter <= 5, `body retryAfter ${throttled.json.retryAfter}`);
      return `401 ×3, then 429 LOGIN_THROTTLED, Retry-After ${ra} s`;
    });

    await check('lockout (10.8): the wait is per pair — another account from the same IP and the same account from another IP are not throttled', async () => {
      const other = await webLogin(A, 'wrong-web-other-account');
      assert(other.status === 401, `other account, same IP → ${other.status} ${other.json?.code ?? ''} (expected 401)`);
      if (!net) return 'other account 401; other IP not tested (no helper container)';
      const h = helperLogin(helper, net.appIp, B, c.userB);
      assert(h.status === 200 && h.token, `same account, other IP → ${JSON.stringify(h)} (expected 200 with tokens)`);
      return 'other account → 401 (not 429); same account from the helper IP → 200 with tokens';
    });

    await check('lockout (10.8): after Retry-After the correct password works and clears the pair', async () => {
      assert(throttled, 'no throttled answer from the previous check');
      // Honour Retry-After; repeat a few times because the server's clock (Docker VM)
      // can lag the runner's by a second, but the whole wait must stay near the 5 s step.
      const t0 = Date.now();
      let ok = await webLogin(B, c.userB);
      for (let n = 0; n < 4 && isLoginThrottled(ok); n++) {
        await sleep(retryAfterMs(ok));
        ok = await webLogin(B, c.userB);
      }
      const waited = Date.now() - t0;
      assert(waited < 12_000, `throttled for ${waited} ms after the 5 s wait began`);
      assert(ok.status === 200 && ok.json?.accessToken, `correct password after the wait → ${ok.status} ${ok.text.slice(0, 160)}`);
      const next = await webLogin(B, 'wrong-web-after-success');
      assert(next.status === 401, `wrong password after the success → ${next.status} ${next.json?.code ?? ''} (expected 401, pair cleared)`);
      const after = await webLogin(B, c.userB);
      assert(after.status === 200, `correct password right after one new failure → ${after.status} ${after.json?.code ?? ''}`);
      return `correct password → 200 after ${Math.round(waited / 100) / 10} s; one new failure is 401 and does not throttle`;
    });
  } finally {
    if (net) { try { docker(['rm', '-f', helper]); } catch { /* already gone */ } }
    clearMailAuthLocks();
  }
}
