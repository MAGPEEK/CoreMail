/**
 * 10.8: progressive wait time of the web/API login (docs/mail-protocol-limits.md).
 * Counted per (account, client IP lock id) pair, only by the 'web' lockout:
 * failures 1–2 no wait, then 5, 10, 15 … 30 s (MAIL_AUTH_DELAY_*). A refused
 * attempt is not counted; locks keep priority; success clears the pair.
 * Infra-free: Prisma via globalThis.__prisma, one FakeRedis for
 * globalThis.__authRedis and globalThis.__mailAuthRedis.
 * Run: node --import tsx --test src/auth/login-wait.test.ts  (in packages/storage)
 */
import { test, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
delete process.env['MFA_ENCRYPTION_KEY'];
// the defaults under test: after 3 failures, step 5 s, max 30 s
delete process.env['MAIL_AUTH_DELAY_AFTER_FAILURES'];
delete process.env['MAIL_AUTH_DELAY_STEP_SEC'];
delete process.env['MAIL_AUTH_DELAY_MAX_SEC'];
process.env['MAIL_AUTH_EXEMPT_CIDRS'] = '10.0.0.0/8';

const { createFakePrisma, createFakeRedis } = await import('./testing.js');
const db = createFakePrisma();
const redis = createFakeRedis();
(globalThis as Record<string, unknown>)['__prisma'] = db;
(globalThis as Record<string, unknown>)['__authRedis'] = redis;
(globalThis as Record<string, unknown>)['__mailAuthRedis'] = redis;

const core = await import('@coremail/core');
const auth = await import('./index.js');
const mailAuth = await import('../mail-auth.js');
const { createLoginLockout, loginDelayFor, DEFAULT_MAIL_AUTH_LIMITS, LOCKOUT_KEYS, accountLockId, ipLockIdOf } = mailAuth;

const PUBLIC = { ip: '203.0.113.7', userAgent: 'test' };
const OTHER = { ip: '198.51.100.9', userAgent: 'test' };
const PW = 'correct horse battery';
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
let pwHash = '';

async function addUser(email: string, extra: Record<string, unknown> = {}) {
  pwHash ||= await core.hashPassword(PW);
  return db.user.create({ data: { email, passwordHash: pwHash, ...extra } });
}

/** Lets the pending wait of a pair end now (the fake Redis keeps real TTLs). */
function endWait(email: string, ip: string): void {
  redis.store.delete(LOCKOUT_KEYS.pairWait(accountLockId(email), ipLockIdOf(ip)));
}

const pairFailures = (email: string, ip: string): number =>
  Number(redis.store.get(LOCKOUT_KEYS.pairFail(accountLockId(email), ipLockIdOf(ip)))?.v ?? 0);

beforeEach(() => {
  for (const t of ['user', 'userMfa', 'session', 'appPassword', 'serverSettings', 'domain'] as const) db[t].rows = [];
  redis.store.clear();
  mailAuth.configureMailAuth({ onLockoutEvent: () => undefined });
});

describe('loginDelayFor', () => {
  test('defaults: 0, 0, 5, 10, 15, 20, 25, 30, 30 …', () => {
    const got = Array.from({ length: 10 }, (_, i) => loginDelayFor(i + 1, DEFAULT_MAIL_AUTH_LIMITS));
    assert.deepEqual(got, [0, 0, 5, 10, 15, 20, 25, 30, 30, 30]);
  });
  test('delayAfterFailures 0 disables it', () => {
    assert.equal(loginDelayFor(50, { delayAfterFailures: 0, delayStepSec: 5, delayMaxSec: 30 }), 0);
  });
});

describe('createLoginLockout (progressiveDelay)', () => {
  const email = 'alice@example.test';
  const ip = '203.0.113.20';

  test('schedule per pair: 0, 0, 5, 10, 15, 20, 25, 30, 30 (cap)', async () => {
    const lockout = createLoginLockout({ redis, progressiveDelay: true, limits: { accountMaxFailures: 100 } });
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      await lockout.fail(email, ip);
      const s = await lockout.check(email, ip);
      waits.push(s.locked ? s.retryAfterSec : 0);
      if (s.locked) assert.equal(s.scope, 'delay');
    }
    assert.deepEqual(waits, [0, 0, 5, 10, 15, 20, 25, 30, 30]);
  });

  test('a refused check is not counted (neither pair, account nor IP)', async () => {
    const lockout = createLoginLockout({ redis, progressiveDelay: true });
    for (let i = 0; i < 3; i++) await lockout.fail(email, ip);
    const acctBefore = redis.store.get(LOCKOUT_KEYS.fail('acct', accountLockId(email)))?.v;
    const ipBefore = redis.store.get(LOCKOUT_KEYS.fail('ip', ipLockIdOf(ip)))?.v;
    for (let i = 0; i < 5; i++) assert.equal((await lockout.check(email, ip)).scope, 'delay');
    assert.equal(pairFailures(email, ip), 3);
    assert.equal(redis.store.get(LOCKOUT_KEYS.fail('acct', accountLockId(email)))?.v, acctBefore);
    assert.equal(redis.store.get(LOCKOUT_KEYS.fail('ip', ipLockIdOf(ip)))?.v, ipBefore);
  });

  test('another IP for the same account is not delayed; IPv6 counts per /64', async () => {
    const lockout = createLoginLockout({ redis, progressiveDelay: true });
    for (let i = 0; i < 3; i++) await lockout.fail(email, ip);
    assert.equal((await lockout.check(email, ip)).locked, true);
    assert.deepEqual(await lockout.check(email, '198.51.100.30'), { locked: false, retryAfterSec: 0 });
    for (let i = 0; i < 3; i++) await lockout.fail(email, '2001:db8:1:2::10');
    assert.equal((await lockout.check(email, '2001:db8:1:2::ffff')).scope, 'delay', 'same /64');
    assert.equal((await lockout.check(email, '2001:db8:1:3::10')).locked, false, 'other /64');
  });

  test('no usable IP (unknown, invalid, exempt) → no wait, never keyed by the account alone', async () => {
    const lockout = createLoginLockout({ redis, progressiveDelay: true, isExemptIp: (a) => mailAuth.isLoopbackIp(a) || a.startsWith('10.') });
    for (const raw of [null, undefined, '', 'not-an-ip', '127.0.0.1', '10.0.0.5']) {
      for (let i = 0; i < 6; i++) await lockout.fail(email, raw);
      assert.deepEqual(await lockout.check(email, raw), { locked: false, retryAfterSec: 0 }, String(raw));
      redis.store.clear();
    }
    assert.equal([...redis.store.keys()].some((k) => k.startsWith('mailauth:pair:')), false);
  });

  test('success clears the pair (counter and wait)', async () => {
    const lockout = createLoginLockout({ redis, progressiveDelay: true });
    await lockout.fail(email, ip);
    await lockout.fail(email, ip);
    await lockout.success(email, ip);
    await lockout.fail(email, ip);
    await lockout.fail(email, ip);
    assert.equal((await lockout.check(email, ip)).locked, false, 'counter was reset');
    await lockout.fail(email, ip);
    assert.equal((await lockout.check(email, ip)).scope, 'delay');
    await lockout.success(email, ip);
    assert.equal((await lockout.check(email, ip)).locked, false, 'wait was cleared');
    assert.equal(pairFailures(email, ip), 0);
  });

  test('disabled: delayAfterFailures 0, or progressiveDelay not set (mail / mcp)', async () => {
    for (const lockout of [
      createLoginLockout({ redis, progressiveDelay: true, limits: { delayAfterFailures: 0 } }),
      createLoginLockout({ redis }),
      createLoginLockout({ redis, protocol: 'mcp' }),
    ]) {
      for (let i = 0; i < 6; i++) await lockout.fail(email, ip);
      assert.equal((await lockout.check(email, ip)).locked, false);
      redis.store.clear();
    }
  });

  test('the account lock still wins at 10 failures', async () => {
    const lockout = createLoginLockout({ redis, progressiveDelay: true });
    for (let i = 0; i < 10; i++) await lockout.fail(email, ip);
    const s = await lockout.check(email, ip);
    assert.equal(s.locked, true);
    assert.equal(s.scope, 'account');
    assert.ok(s.retryAfterSec > 30, 'the lock time, not the wait time');
  });

  test('Redis errors fail open', async () => {
    const broken = {
      incr: async () => { throw new Error('down'); },
      decr: async () => { throw new Error('down'); },
      expire: async () => { throw new Error('down'); },
      ttl: async () => { throw new Error('down'); },
      set: async () => { throw new Error('down'); },
      del: async () => { throw new Error('down'); },
    };
    const lockout = createLoginLockout({ redis: broken, progressiveDelay: true });
    for (let i = 0; i < 4; i++) await lockout.fail(email, ip);
    assert.deepEqual(await lockout.check(email, ip), { locked: false, retryAfterSec: 0 });
    const none = createLoginLockout({ redis: null, progressiveDelay: true });
    for (let i = 0; i < 4; i++) await none.fail(email, ip);
    assert.deepEqual(await none.check(email, ip), { locked: false, retryAfterSec: 0 });
  });
});

describe('login service (sharedLoginLockout web)', () => {
  test('password step: third failure → 429 LOGIN_THROTTLED + Retry-After; refused before any password work', async () => {
    await addUser('alice@example.test');
    let authenticatorCalls = 0;
    auth.registerAuthenticator({ name: 'spy', authenticate: async () => { authenticatorCalls++; return null; } });
    try {
      for (let i = 0; i < 3; i++) assert.equal((await auth.login('alice@example.test', `wrong-${i}`, PUBLIC)).kind, 'invalid');
      assert.equal(authenticatorCalls, 3);
      const o = await auth.login('alice@example.test', PW, PUBLIC);
      assert.equal(o.kind, 'throttled');
      const http = auth.loginOutcomeToHttp(o);
      assert.equal(http.status, 429);
      assert.equal(http.body['code'], 'LOGIN_THROTTLED');
      assert.equal(http.body['error'], 'Please wait before trying again.');
      assert.equal(http.body['retryAfter'], 5);
      assert.equal(http.headers?.['Retry-After'], '5');
      // a wrong password during the wait: refused the same way, no password work, not counted
      assert.equal((await auth.login('alice@example.test', 'wrong-again', PUBLIC)).kind, 'throttled');
      assert.equal(authenticatorCalls, 3, 'no first-factor work while waiting');
      assert.equal(pairFailures('alice@example.test', PUBLIC.ip), 3);
      assert.equal(db.session.rows.length, 0);
      // another address is not slowed down; after the wait the right password works and resets the pair
      assert.equal((await auth.login('alice@example.test', PW, OTHER)).kind, 'tokens');
      endWait('alice@example.test', PUBLIC.ip);
      assert.equal((await auth.login('alice@example.test', PW, PUBLIC)).kind, 'tokens');
      assert.equal(pairFailures('alice@example.test', PUBLIC.ip), 0);
    } finally {
      auth.unregisterAuthenticator('spy');
    }
  });

  test('unknown accounts get the same answer (no oracle)', async () => {
    await addUser('alice@example.test');
    for (let i = 0; i < 3; i++) await auth.login('ghost@example.test', `wrong-${i}`, PUBLIC);
    for (let i = 0; i < 3; i++) await auth.login('alice@example.test', `wrong-${i}`, PUBLIC);
    const ghost = auth.loginOutcomeToHttp(await auth.login('ghost@example.test', PW, PUBLIC));
    const alice = auth.loginOutcomeToHttp(await auth.login('alice@example.test', PW, PUBLIC));
    assert.equal(ghost.status, 429);
    assert.equal(alice.status, 429);
    // the remaining seconds may differ by the time between the two waits (bcrypt work)
    assert.deepEqual({ ...ghost.body, retryAfter: 0 }, { ...alice.body, retryAfter: 0 });
    assert.equal(ghost.body['code'], 'LOGIN_THROTTLED');
  });

  test('exempt client network → no wait for the web login', async () => {
    await addUser('alice@example.test');
    const trusted = { ip: '10.0.0.5', userAgent: 'test' };
    for (let i = 0; i < 5; i++) assert.equal((await auth.login('alice@example.test', `wrong-${i}`, trusted)).kind, 'invalid');
    assert.equal((await auth.login('alice@example.test', PW, trusted)).kind, 'tokens');
  });

  test('ACCOUNT_LOCKED keeps priority over the wait', async () => {
    await addUser('alice@example.test');
    const lockout = mailAuth.sharedLoginLockout('web');
    for (let i = 0; i < 10; i++) await lockout.fail('alice@example.test', PUBLIC.ip);
    const http = auth.loginOutcomeToHttp(await auth.login('alice@example.test', PW, PUBLIC));
    assert.equal(http.status, 429);
    assert.equal(http.body['code'], 'ACCOUNT_LOCKED');
  });

  test('MFA step: failed codes start the wait; a correct code during the wait → 429 LOGIN_THROTTLED, not counted', async () => {
    const u = await addUser('dave@example.test');
    await db.userMfa.create({ data: { userId: u['id'], totpSecret: auth.encryptMfaSecret(SECRET), totpEnabled: true } });
    const o = await auth.login('dave@example.test', PW, PUBLIC);
    assert.equal(o.kind, 'mfa');
    const challengeToken = (o as { challengeToken: string }).challengeToken;
    for (let i = 0; i < 3; i++) {
      assert.equal((await auth.completeMfaLogin({ challengeToken, code: `00000${i}` }, PUBLIC)).kind, 'mfa_failed');
    }
    const refused = await auth.completeMfaLogin({ challengeToken, code: auth.totpCode(SECRET) }, PUBLIC);
    assert.equal(refused.kind, 'throttled');
    const http = auth.loginOutcomeToHttp(refused);
    assert.equal(http.status, 429);
    assert.equal(http.body['code'], 'LOGIN_THROTTLED');
    assert.equal(http.headers?.['Retry-After'], '5');
    assert.equal(pairFailures('dave@example.test', PUBLIC.ip), 3);
    assert.equal(db.session.rows.length, 0);
    // the challenge survives the wait (the refused attempt did not use it up)
    endWait('dave@example.test', PUBLIC.ip);
    assert.equal((await auth.completeMfaLogin({ challengeToken, code: auth.totpCode(SECRET) }, PUBLIC)).kind, 'tokens');
  });
});

describe('mail protocols are not affected', () => {
  test('mail-protocol failures never start a wait, and a web wait never refuses a mail login', async () => {
    await addUser('bob@example.test');
    for (let i = 0; i < 5; i++) {
      const r = await mailAuth.verifyMailCredentials('bob@example.test', `bad-${i}`, { ip: PUBLIC.ip, protocol: 'imap' });
      assert.equal(r.status, 'invalid');
    }
    assert.equal(pairFailures('bob@example.test', PUBLIC.ip), 0);
    assert.equal((await auth.login('bob@example.test', PW, PUBLIC)).kind, 'tokens', 'web login not delayed by mail failures');

    for (let i = 0; i < 3; i++) await auth.login('bob@example.test', `wrong-${i}`, PUBLIC);
    assert.equal((await auth.login('bob@example.test', PW, PUBLIC)).kind, 'throttled');
    const mail = await mailAuth.verifyMailCredentials('bob@example.test', PW, { ip: PUBLIC.ip, protocol: 'smtp' });
    assert.notEqual(mail.status, 'locked');
    assert.equal(mail.status, 'ok');
  });

  test('the admin MCP lockout never waits', async () => {
    const mcp = mailAuth.sharedLoginLockout('mcp');
    for (let i = 0; i < 6; i++) await mcp.fail('carol@example.test', PUBLIC.ip);
    assert.equal((await mcp.check('carol@example.test', PUBLIC.ip)).locked, false);
  });
});
