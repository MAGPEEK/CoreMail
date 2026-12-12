/**
 * 8.0.0: numeric env variables treat an empty value as unset (compose passes
 * `MINIO_PORT: ${MINIO_PORT:-}`) — before, `z.coerce.number()` turned "" into 0.
 * Run: node --import tsx --test src/config/config.test.ts  (in packages/core)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';

const { parseEnvConfig } = await import('./index.js');

const base = {
  DATABASE_URL: 'postgresql://u:p@db:5432/coremail',
  JWT_SECRET: 'x'.repeat(32),
  PEPPER: 'y'.repeat(32),
};

test('empty numeric variables fall back to their defaults (not 0)', () => {
  const r = parseEnvConfig({ ...base, MINIO_PORT: '', PORT: '  ', JWT_ACCESS_TTL: '', JWT_REFRESH_TTL: '' });
  assert.ok(r.success);
  assert.equal(r.data.MINIO_PORT, 9000);
  assert.equal(r.data.PORT, 3000);
  assert.equal(r.data.JWT_ACCESS_TTL, 900);
  assert.equal(r.data.JWT_REFRESH_TTL, 2592000);
});

test('set numeric variables are coerced; unset ones use the default; garbage is rejected', () => {
  const r = parseEnvConfig({ ...base, MINIO_PORT: '9443' });
  assert.ok(r.success);
  assert.equal(r.data.MINIO_PORT, 9443);
  assert.equal(r.data.PORT, 3000);
  assert.equal(parseEnvConfig({ ...base, MINIO_PORT: 'abc' }).success, false);
});

test('placeholder secrets (old Compose fallbacks) are detected', async () => {
  const { placeholderSecrets } = await import('./index.js');
  assert.deepEqual(placeholderSecrets({ JWT_SECRET: 'CHANGE-ME-openssl-rand-hex-32', PEPPER: 'a'.repeat(64) }), ['JWT_SECRET']);
  assert.deepEqual(placeholderSecrets({ JWT_SECRET: 'x', PEPPER: 'change-me-pepper', BACKUP_ENCRYPTION_KEY: 'CHANGE-ME' }), ['PEPPER', 'BACKUP_ENCRYPTION_KEY']);
  assert.deepEqual(placeholderSecrets({ JWT_SECRET: 'b'.repeat(64), PEPPER: 'c'.repeat(64) }), []);
});

test('a placeholder JWT_SECRET is a fatal startup error naming the variable and how to generate one', async () => {
  const { fatalPlaceholderSecretError } = await import('./index.js');
  const msg = fatalPlaceholderSecretError({ JWT_SECRET: 'CHANGE-ME-openssl-rand-hex-32', PEPPER: 'a'.repeat(64) });
  assert.ok(msg);
  assert.match(msg, /JWT_SECRET/);
  assert.match(msg, /openssl rand -hex 32/);
  assert.ok(fatalPlaceholderSecretError({ JWT_SECRET: 'changeme'.repeat(4), PEPPER: 'a'.repeat(64) }));
  // PEPPER cannot be rotated without resetting every password: warning only
  assert.equal(fatalPlaceholderSecretError({ JWT_SECRET: 'b'.repeat(64), PEPPER: 'CHANGE-ME-openssl-rand-hex-32' }), null);
  assert.equal(fatalPlaceholderSecretError({ JWT_SECRET: 'b'.repeat(64), PEPPER: 'c'.repeat(64) }), null);
});

test('loading the config with a placeholder JWT_SECRET stops the process', () => {
  const configModule = pathToFileURL(fileURLToPath(new URL('./index.ts', import.meta.url))).href;
  const run = spawnSync(process.execPath, ['--import', 'tsx', '-e', `import(${JSON.stringify(configModule)})`], {
    // the stock placeholder (29 chars) already fails min(32); a padded one passed it before
    env: { ...process.env, ...base, JWT_SECRET: 'CHANGE-ME-openssl-rand-hex-32-padded' },
    encoding: 'utf8',
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /SECURITY ERROR: JWT_SECRET/);
});

test('no well-known MinIO default credentials (minioadmin) in the core config', () => {
  const r = parseEnvConfig(base);
  assert.ok(r.success);
  assert.equal(r.data.MINIO_ACCESS_KEY, undefined);
  assert.equal(r.data.MINIO_SECRET_KEY, undefined);
  const set = parseEnvConfig({ ...base, MINIO_ACCESS_KEY: 'u', MINIO_SECRET_KEY: 'p' });
  assert.ok(set.success);
  assert.equal(set.data.MINIO_SECRET_KEY, 'p');
});
