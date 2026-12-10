/**
 * Regression (10.8.2): the MFA enrolment of a signed-in account (/auth/mfa/totp/setup,
 * /totp/confirm, backup codes, passkeys) shared the strict 20-per-IP login budget.
 * Behind a reverse proxy / ingress that does not pass the client address (every user
 * then has the proxy's address), the confirmation of a correct authenticator code
 * answered 429 and the enrolment could not be finished; the user started again,
 * which replaced the scanned secret (second authenticator entry).
 * Now: login steps and requests without a valid access token keep the per-IP login
 * limiter; management requests of a signed-in account count per account.
 * Run: node --import tsx --test --test-force-exit src/middleware/mfa-rate-limit.test.ts
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';

setTestEnv();
installFakePrisma(); // security.ts records rate-limit events through @coremail/storage
const express = (await import('express')).default;
const { createMfaRateLimit, MFA_MANAGE_LIMIT } = await import('./security.js');

// fake token check: "tok-<user>" is a valid access token of <user>
const verify = (t: string): string | null => (t.startsWith('tok-') ? t.slice(4) : null);
const app = express();
app.use('/auth/mfa', createMfaRateLimit(verify));
app.use('/auth/mfa', (_req, res) => { res.json({ ok: true }); });
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => server.close());

const post = async (path: string, token?: string) =>
  (await fetch(`${base}/auth/mfa${path}`, { method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {} })).status;

test('signed-in MFA management does not consume (and is not blocked by) the per-IP login budget', async () => {
  // 20 login-step attempts (/verify) from this address exhaust the login budget …
  const verifyCodes: number[] = [];
  for (let i = 0; i < 21; i++) verifyCodes.push(await post('/verify'));
  assert.deepEqual(verifyCodes, [...Array(20).fill(200), 429], '/verify keeps 20 per IP');
  assert.equal(await post('/webauthn/auth/start'), 429, 'WebAuthn login start shares the login budget');
  assert.equal(await post('/totp/confirm'), 429, 'without an access token: login budget');
  assert.equal(await post('/totp/confirm', 'garbage'), 429, 'invalid token: login budget');

  // … but a signed-in user from the same address still sets up and confirms TOTP
  assert.equal(await post('/totp/setup', 'tok-alice'), 200);
  assert.equal(await post('/totp/confirm', 'tok-alice'), 200);
  assert.equal(await post('/backup-codes/generate', 'tok-alice'), 200);
  // GET (status) is never limited
  assert.equal((await fetch(`${base}/auth/mfa/status`)).status, 200);
});

test('the per-account budget is per account (bounded, not shared between accounts on one address)', async () => {
  const codes: number[] = [];
  for (let i = 0; i < MFA_MANAGE_LIMIT + 1; i++) codes.push(await post('/totp/confirm', 'tok-bob'));
  assert.deepEqual(codes, [...Array(MFA_MANAGE_LIMIT).fill(200), 429], `${MFA_MANAGE_LIMIT} per account, then 429`);
  assert.equal(await post('/totp/confirm', 'tok-carol'), 200, 'another account on the same address is not affected');
});
