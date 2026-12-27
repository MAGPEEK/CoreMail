// Regression tests for container-build defects found by the e2e run.
// Run: node --test scripts/e2e/repo-hygiene.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

test('e2e results file names stay short (Windows MAX_PATH)', async () => {
  const { resultsFileName } = await import('./results-name.mjs');
  const all = [...read('scripts/e2e/run.mjs').match(/const ALL = \[([^\]]+)\]/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(all.length > 20);
  assert.equal(resultsFileName(all, all), 'results-all.json');
  assert.equal(resultsFileName(['mapi'], all), 'results-mapi.json');
  assert.equal(resultsFileName(['setup', 'users', 'mapi'], all), 'results-setup+users+mapi.json');
  const long = all.slice(0, -1);
  const name = resultsFileName(long, all);
  assert.match(name, /^results-\d+-steps-[0-9a-f]{10}\.json$/);
  assert.ok(name.length < 40);
  assert.equal(resultsFileName(long, all), name, 'deterministic');
  assert.notEqual(resultsFileName(all.slice(1), all), name);
});

test('Dockerfile.app strips CR from the entrypoint (Windows checkouts)', () => {
  const df = read('infra/docker/Dockerfile.app');
  assert.match(df, /sed -i 's\/\\r\$\/\/' \/entrypoint\.sh/);
});

test('.gitattributes keeps shell scripts and infra/docker files LF', () => {
  const ga = read('.gitattributes');
  assert.match(ga, /^\*\.sh\s+text eol=lf$/m);
  assert.match(ga, /^infra\/docker\/\*\*\s+text eol=lf$/m);
});

test('IMAP/POP3/SMTP protocol replies are 7-bit ASCII (RFC 9051 TEXT-CHAR, RFC 5321 textstring)', () => {
  const files = [
    'packages/imap-server/src/commands/index.ts', 'packages/imap-server/src/server/index.ts',
    'packages/pop3-server/src/session.ts', 'packages/smtp-server/src/core/session.ts',
  ];
  const offenders = [];
  for (const f of files) {
    read(f).split('\n').forEach((line, i) => {
      if (/(sendNo|sendBad|sendOk|socket\.write|\.send)\(/.test(line) && /[^\x00-\x7f]/.test(line)) offenders.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test('release version is consistent: Helm appVersion and compose image tags follow package.json', () => {
  // Review 8.0.0: a chart whose appVersion lags behind deploys the previous image (e.g. the
  // 7.0.0 image reads RSPAMD_HOST/PORT and ignores OBJECT_STORAGE) — keep them in lockstep.
  const version = JSON.parse(read('package.json')).version;
  assert.match(read('infra/k8s/Chart.yaml'), new RegExp(`^appVersion: "${version.replace(/\./g, '\\.')}"$`, 'm'), 'infra/k8s/Chart.yaml appVersion');
  assert.match(read('infra/docker/docker-compose.yml'), new RegExp(`image: magpeek/coremail-app:\\$\\{COREMAIL_VERSION:-${version.replace(/\./g, '\\.')}\\}`), 'docker-compose.yml default tag');
  assert.match(read('infra/docker/docker-compose.synology.yml'), new RegExp(`image: magpeek/coremail-app:${version.replace(/\./g, '\\.')}\\n`), 'docker-compose.synology.yml tag');
  // the release asset (scripts/release-assets.sh pins the same default)
  const images = [...read('deploy/docker-compose.yml').matchAll(/image: magpeek\/coremail-app:(\S+)/g)].map((m) => m[1]);
  assert.ok(images.length >= 1, 'deploy/docker-compose.yml: coremail image');
  for (const i of images) assert.equal(i, `\${COREMAIL_VERSION:-${version}}`, 'deploy/docker-compose.yml default tag');
});

test('standalone deployment (10.4): deploy/docker-compose.yml needs no other repository file', () => {
  const dc = read('deploy/docker-compose.yml');
  // relative host paths: only the secrets directory and the read-only compose directory
  const binds = [...dc.matchAll(/^\s*- (\.[^:\s]*|\$\{[A-Z_]+:-\.[^}]*\}):/gm)].map((m) => m[1]);
  assert.ok(binds.length > 0);
  for (const b of binds) assert.ok(b === '${COREMAIL_SECRETS_PATH:-./secrets}' || b === '.', `unexpected bind mount ${b}`);
  assert.match(dc, /^\s*- \.:\/compose-dir:ro$/m, 'the compose directory is mounted read-only');
  assert.doesNotMatch(dc, /^\s*(build|env_file|extends):/m, 'no build context, env_file or extends');
  // profiles: default = coremail, postgres, redis
  const profileOf = (svc) => {
    const block = dc.slice(dc.indexOf(`\n  ${svc}:\n`) + 1).split(/\n  [a-z][a-z0-9-]*:\n/)[0];
    return block.match(/^ {4}profiles: \[([^\]]*)\]/m)?.[1] ?? '';
  };
  for (const svc of ['coremail', 'postgres', 'redis']) assert.equal(profileOf(svc), '', `${svc} has no profile`);
  assert.equal(profileOf('rspamd'), 'scanner');
  assert.equal(profileOf('clamav'), 'scanner');
  assert.equal(profileOf('pg-backup'), 'backup');
  assert.equal(profileOf('minio'), 's3');
  // never switch the storage driver of existing data silently; scanners follow the profile
  assert.match(dc, /OBJECT_STORAGE: \$\{OBJECT_STORAGE:-filesystem\}/);
  assert.match(dc, /RSPAMD_ENABLED: \$\{RSPAMD_ENABLED:-auto\}/);
  assert.match(dc, /CLAMAV_ENABLED: \$\{CLAMAV_ENABLED:-auto\}/);
  // the config volumes come from the image, mounted read-only where the containers expect them
  assert.match(dc, /- coremail-config-postgres:\/docker-entrypoint-initdb\.d:ro/);
  assert.match(dc, /- coremail-config-rspamd:\/etc\/rspamd\/local\.d:ro/);
  assert.match(dc, /- coremail-config-pg-backup:\/pg-backup:ro/);
  // … and written by the coremail container itself (no init service, see the next test)
  assert.match(dc, /- coremail-config-postgres:\/config\/postgres\n/);
  assert.match(dc, /- coremail-config-rspamd:\/config\/rspamd\/local\.d\n/);
  assert.match(dc, /- coremail-config-pg-backup:\/config\/pg-backup\n/);
  assert.match(dc, /COREMAIL_CONFIG_OVERRIDE_DIR: \/compose-dir\/config/);
  // the consumers wait for the ready markers; postgres only on an empty data directory
  assert.match(dc, /\[ -s "\$\$\{PGDATA\}\/PG_VERSION" \] \|\| \[ -f \/docker-entrypoint-initdb\.d\/\.ready \]/);
  assert.match(dc, /\[ -f \/etc\/rspamd\/local\.d\/\.ready \]/);
  assert.match(dc, /\[ -f \/pg-backup\/\.ready \]/);
  const dockerfile = read('infra/docker/Dockerfile.app');
  for (const f of ['postgres/01-init.sql', 'postgres/02-app-role.sh', 'rspamd/local.d/', 'pg-backup/pg-backup.sh']) {
    assert.ok(dockerfile.includes(`/usr/share/coremail/config/${f}`), `image bundles ${f}`);
  }
});

test('no init container: the coremail container prepares the stack, the others wait for its files', () => {
  const files = ['deploy/docker-compose.yml', 'infra/docker/docker-compose.yml', 'infra/docker/docker-compose.minimal.yml',
    'infra/docker/docker-compose.full.yml', 'infra/docker/docker-compose.synology.yml',
    'infra/docker/docker-compose.e2e.yml', 'infra/docker/docker-compose.e2e-filesystem.yml'];
  const serviceBlock = (dc, svc) => {
    const at = dc.indexOf(`\n  ${svc}:\n`);
    return at < 0 ? '' : dc.slice(at + 1).split(/\n  [a-z][a-z0-9-]*:\n|\n[a-z]/)[0];
  };
  for (const f of files) {
    const dc = read(f).replace(/\r\n/g, '\n');
    assert.doesNotMatch(dc, /^ {2}[a-z0-9-]+-init:$/m, `${f}: no init service`);
    assert.doesNotMatch(dc, /service_completed_successfully/, `${f}: nothing waits for a one-shot service`);
    // waiting for "healthy" would deadlock: postgres/redis/minio wait for files coremail writes
    const deps = serviceBlock(dc, 'coremail').match(/ {4}depends_on:[^\n]*\n((?: {6}.*\n)*)/)?.[1] ?? '';
    for (const svc of ['postgres', 'redis', 'minio']) {
      assert.doesNotMatch(deps, new RegExp(`${svc}:\\s*\\{ condition: service_healthy`), `${f}: coremail must not wait for ${svc} healthy`);
    }
    if (f.includes('e2e')) continue;
    // every password consumer waits (bounded) for its file unless .env sets the variable
    for (const [svc, file] of [['postgres', 'postgres-password'], ['redis', 'redis-password'],
      ['minio', 'minio-root-password'], ['rspamd', 'rspamd-controller-password'], ['pg-backup', 'postgres-password']]) {
      const block = serviceBlock(dc, svc);
      if (!block) continue;
      assert.match(block, new RegExp(`/run/coremail/${file}`), `${f}: ${svc} reads ${file}`);
      assert.match(block, /-ge 600 \]; then echo/, `${f}: ${svc} waits at most 10 minutes`);
      assert.match(block, /% 10\)\) -eq 0 \]; then echo/, `${f}: ${svc} logs every 10 s while it waits`);
    }
    assert.match(serviceBlock(dc, 'postgres'), /POSTGRES_PASSWORD: \$\{POSTGRES_PASSWORD:-\}/, `${f}: .env password needs no file`);
    assert.match(serviceBlock(dc, 'postgres'), /unset POSTGRES_PASSWORD_FILE/, `${f}: POSTGRES_PASSWORD and _FILE are exclusive`);
  }
  // the entrypoint does both steps itself, calling the internal libraries by path
  const ep = read('infra/docker/entrypoint-app.sh');
  const waitDb = ep.indexOf('# ── 1. Wait for PostgreSQL');
  assert.ok(ep.indexOf('/usr/local/lib/coremail/init-config.mjs') > 0, 'entrypoint runs init-config.mjs');
  assert.ok(ep.indexOf('/usr/local/lib/coremail/init-config.mjs') < waitDb, 'config before waiting for the database');
  assert.ok(ep.indexOf('/usr/local/lib/coremail/init-secrets.mjs') > 0, 'entrypoint runs init-secrets.mjs');
  assert.ok(ep.indexOf('/usr/local/lib/coremail/init-secrets.mjs') < waitDb, 'secrets before waiting for the database');
  const dockerfile = read('infra/docker/Dockerfile.app');
  for (const f of ['init-secrets.mjs', 'init-config.mjs']) {
    assert.match(dockerfile, new RegExp(`COPY infra/docker/${f} /usr/local/lib/coremail/${f}\n`), `image carries ${f}`);
  }
});

test('no init commands: no Compose file, Dockerfile or doc mentions the removed coremail-init commands', async () => {
  // 10.4.1: the one-shot init service and the standalone commands (coremail-init,
  // -secrets, -config) are gone; only the release history may still name them.
  const { readdirSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  let files;
  const git = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' });
  if (git.status === 0 && git.stdout) {
    files = git.stdout.split('\0').filter(Boolean);
  } else {
    files = [];
    const walk = (rel) => {
      for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
        if (['node_modules', 'dist', '.git', '.claude'].includes(e.name)) continue;
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(p); else files.push(p);
      }
    };
    walk('');
  }
  const inScope = (f) => /(^|\/)docker-compose[^/]*\.ya?ml$/.test(f) || /(^|\/)Dockerfile[^/]*$/.test(f) || /\.md$/.test(f);
  const history = (f) => f === 'CHANGELOG.md' || f.startsWith('docs/releases/') || /^docs\/version-history[^/]*\.md$/.test(f);
  const checked = files.filter((f) => inScope(f) && !history(f));
  assert.ok(checked.includes('deploy/docker-compose.yml') && checked.includes('infra/docker/Dockerfile.app') && checked.includes('docs/deploy.md'),
    'the scan covers the deployment files');
  const offenders = checked.filter((f) => /coremail-init/.test(read(f))).sort();
  assert.deepEqual(offenders, []);
});

test('object storage (8.0): unchanged .env keeps MinIO; new .env uses the filesystem volume', () => {
  for (const f of ['infra/docker/docker-compose.yml', 'infra/docker/docker-compose.synology.yml']) {
    const dc = read(f);
    assert.match(dc, /OBJECT_STORAGE: \$\{OBJECT_STORAGE:-minio\}/, `${f}: default driver must stay minio for existing installs`);
    assert.match(dc, /^ {2}minio:\n(?: {4}#.*\n)* {4}image:/m, `${f}: minio service must stay enabled by default`);
    const minioBlock = dc.slice(dc.indexOf('\n  minio:'));
    assert.doesNotMatch(minioBlock.split('\n  rspamd:')[0].split('\nnetworks:')[0], /profiles:/, `${f}: no profile on minio`);
    assert.match(dc, /:\/data(\/objects)?\n/, `${f}: storage volume mounted`);
  }
  assert.match(read('infra/docker/docker-compose.yml'), /- coremail-data:\/data\n/);
  assert.match(read('.env.example'), /^OBJECT_STORAGE=filesystem$/m);
  assert.match(read('scripts/setup.sh'), /OBJECT_STORAGE=filesystem/);
});

test('TypeScript sources imported by the e2e steps use erasable syntax only (Node strip-only mode)', async () => {
  // e.g. a TS parameter property in activesync/src/wbxml.ts aborted the eas steps
  const { stripTypeScriptTypes } = await import('node:module');
  const { readdirSync } = await import('node:fs');
  const stepsDir = join(root, 'scripts', 'e2e', 'steps');
  const files = new Set();
  for (const f of readdirSync(stepsDir)) {
    for (const m of read(`scripts/e2e/steps/${f}`).matchAll(/from '(\.\.\/[^']+\.ts)'/g)) {
      files.add(join(stepsDir, m[1]));
    }
  }
  assert.ok(files.size > 0, 'the eas steps import packages/activesync/src/wbxml.ts');
  for (const f of files) {
    assert.doesNotThrow(() => stripTypeScriptTypes(readFileSync(f, 'utf8'), { mode: 'strip' }), f);
  }
});

test('rspamd local.d/actions.conf has no nested actions { } block (rspamd 4 refuses it)', () => {
  const conf = read('infra/docker/rspamd/local.d/actions.conf')
    .split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  assert.doesNotMatch(conf, /\bactions\s*\{/);
  assert.match(conf, /^\s*reject\s*=\s*\d+;/m);
});

test('no source file imports a module both by name and again as a bare side-effect import', async () => {
  // 8.0.0 review: routes/admin/storage.ts had `import '../../middleware/auth.js'`
  // right after the named import from the same module.
  const { readdirSync } = await import('node:fs');
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const offenders = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'dist') continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(e.name) && !e.name.endsWith('.d.ts')) {
        const src = readFileSync(p, 'utf8');
        for (const m of src.matchAll(/^import\s+['"]([^'"]+)['"];?\s*$/gm)) {
          if (new RegExp(`^import\\s[^'"]*\\sfrom\\s+['"]${escape(m[1])}['"]`, 'm').test(src)) offenders.push(`${p}: ${m[1]}`);
        }
      }
    }
  };
  for (const pkg of readdirSync(join(root, 'packages'))) {
    try { walk(join(root, 'packages', pkg, 'src')); } catch { /* package without src */ }
  }
  assert.deepEqual(offenders, []);
});

test('every service that checks mail credentials drops the webmail policy cache on its reload signal', async () => {
  // 9.4 e2e: the IMAP/JMAP servers kept the module "App-Passwörter" off for 30 s
  // after it was switched back on — switching on publishes only the reload
  // signal (no auth event), which they did not subscribe to.
  const { readdirSync, existsSync } = await import('node:fs');
  const callsVerifier = (dir) => readdirSync(dir, { withFileTypes: true }).some((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return callsVerifier(p);
    return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) && /\bverifyMailCredentials\(/.test(readFileSync(p, 'utf8'));
  });
  const services = readdirSync(join(root, 'packages'))
    .filter((pkg) => existsSync(join(root, 'packages', pkg, 'src', 'server.ts')) && callsVerifier(join(root, 'packages', pkg, 'src')));
  assert.ok(services.includes('imap-server') && services.includes('jmap-server'), `services found: ${services.join(', ')}`);
  const missing = services.filter((pkg) => !/startWebmailPolicySubscriber\(\)|isWebmailPolicyReload\(/.test(read(`packages/${pkg}/src/server.ts`)));
  assert.deepEqual(missing, []);
});

test('10.0: the room/equipment resource feature stays removed (schema, code, admin API)', async () => {
  // Removed like distribution groups (v5.6.1), public folders and eDiscovery: no
  // model, table, Prisma accessor, booking module or admin route may come back.
  // Only schema-sync's RETIRED_TABLES (infra/docker) and the upgrade e2e step name them.
  const { readdirSync } = await import('node:fs');
  const FORBIDDEN = /\bmodel Resource(Mailbox|Calendar|Booking)\b|\benum ResourceType\b|resource_(mailboxes|calendars|bookings)|\.resource(Mailbox|Calendar|Booking)\b|\bResource(Mailbox|Calendar|Booking)\b|room-booking|resource-booking|calendar-rooms|RoomPicker|\/admin\/resources\b|\/calendar\/rooms\b/;
  const offenders = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'dist') continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|mjs|js|prisma)$/.test(e.name) && FORBIDDEN.test(readFileSync(p, 'utf8'))) offenders.push(p.slice(root.length + 1));
      else if (/^(room-booking|resource-booking|resource-reply|resource-lock|calendar-rooms|RoomPicker)\b/.test(e.name)) offenders.push(p.slice(root.length + 1));
    }
  };
  for (const pkg of readdirSync(join(root, 'packages'))) {
    try { walk(join(root, 'packages', pkg, 'src')); } catch { /* package without src */ }
  }
  walk(join(root, 'packages', 'storage', 'prisma'));
  assert.deepEqual(offenders, []);
  // the retirement list itself must keep naming the dropped tables
  assert.match(read('infra/docker/schema-sync-classify.mjs'), /resource_mailboxes:[\s\S]*resource_calendars:[\s\S]*resource_bookings:/);
});

test('11.0: log forwarding stays removed (schema, code, admin API, admin panel)', async () => {
  // No model, table, Prisma accessor, storage module, service start-up call, admin
  // route or page may come back. Only schema-sync's RETIRED_TABLES (infra/docker), the
  // labels of old audit rows (AuditLogPage), the unchanged HMAC salt (address-redaction),
  // the 404 test of the admin API and the redirect of old bookmarks name the feature.
  const { existsSync, readdirSync } = await import('node:fs');
  const FORBIDDEN = /\bmodel LogForwarding|log_forwarding_settings|\blogForwarding|\b\w*LogForwarding\w*|LOG_FORWARDING|\b(emitLogEvent|emitAuditRow|emitSignIn|setLogEventSink)\b|\/log-forwarding(\/|\.js|\.ts|['"`])|nav_log_forwarding|logfwd:/;
  const REDIRECT = '<Route path="/log-forwarding" element={<Navigate to="/audit-log" replace />} />';
  const NAMES = /^(log-?forwarding|sign-in-events)/i;
  const offenders = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'dist') continue;
      const p = join(dir, e.name);
      if (NAMES.test(e.name)) offenders.push(p.slice(root.length + 1));
      else if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|mjs|js|prisma)$/.test(e.name) && FORBIDDEN.test(readFileSync(p, 'utf8').replace(REDIRECT, ''))) offenders.push(p.slice(root.length + 1));
    }
  };
  for (const pkg of readdirSync(join(root, 'packages'))) {
    const src = join(root, 'packages', pkg, 'src');
    if (existsSync(src)) walk(src);
  }
  walk(join(root, 'packages', 'storage', 'prisma'));
  assert.deepEqual(offenders, []);
  // the retirement list itself must keep naming the dropped table
  assert.match(read('infra/docker/schema-sync-classify.mjs'), /^ {2}log_forwarding_settings: '.*11\.0\.0'/m);
});

test('12.0: Object Lock for backups stays removed (code, admin API, admin panel, e2e, settings, docs)', async () => {
  // No setting, route, S3 lock call, panel text or e2e step may come back. Only the unused columns of
  // BackupSettings, the 404 tests of the removed routes, the history files and the notes for
  // operators with locked objects (docs/backup.md) name the feature.
  const { existsSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const FORBIDDEN = /object[ _-]?lock|objektsperre|retain-?until|LOCK_STATE_UNKNOWN|BACKUP_LOCK_PERIOD|backup-lock|bpr_lock_|rte_lock_/i;
  // file → the only lines in it that may match
  const ALLOWED = {
    'packages/storage/prisma/schema.prisma': /^\s*(\/\/ objectLock\*: unused since 12\.0|objectLock(Enabled|Mode|Days)\s)/,
    'packages/api-gateway/src/routes/admin/backups-import.test.ts': /12\.0: the Object Lock routes are gone|backups\/object-lock`/,
    'docs/backup.md': /before, only to one with Object Lock|\(Object Lock was removed\)|create a bucket, with versioning and object lock off/,
    // the hint of the Synology C2 entry: leave the lock of the bucket itself off
    'packages/admin-panel/src/i18n/ux/backups.ts': /Synology C2/,
  };
  const scope = ['packages/backup-service', 'packages/admin-panel', 'packages/storage/prisma', 'packages/storage/src', 'packages/api-gateway/src', 'packages/cli', 'scripts', 'infra', 'deploy', 'docs', '.env.example'];
  const files = execFileSync('git', ['ls-files', '--', ...scope], { cwd: root, encoding: 'utf8' }).split('\n')
    .filter((f) => /\.(ts|tsx|mjs|js|json|prisma|md|ya?ml|sh|py|tpl|example)$/.test(f) && f !== 'scripts/e2e/repo-hygiene.test.mjs' && !/^docs\/(releases|plans|version-history)/.test(f));
  const offenders = [];
  for (const f of files) {
    if (!existsSync(join(root, f))) continue; // deleted, not committed yet
    read(f).split(/\r?\n/).forEach((line, i) => { if (FORBIDDEN.test(line) && !ALLOWED[f]?.test(line)) offenders.push(`${f}:${i + 1}`); });
  }
  assert.deepEqual(offenders, []);
  assert.match(read('packages/storage/prisma/schema.prisma'), /objectLockEnabled Boolean/);
});

test('10.6: nothing reads the deprecated UserMfa.webAuthnCredentials JSON outside the passkey backfill', async () => {
  // Passkeys / security keys live in WebAuthnCredential; every "has MFA?" decision
  // goes through getAuthFactors() / authFactorsOf() (storage). The JSON column stays
  // (deprecated until the next MAJOR) for the startup backfill only; the MFA reset
  // clears it. Test fakes may still carry the column.
  const { readdirSync } = await import('node:fs');
  const ALLOWED = new Set([
    'packages/storage/src/auth/webauthn/migration.ts', // the one reader (backfill)
    'packages/storage/src/legacy-security-keys.ts', // 10.6 review: un-migrated keys count as a factor (select + pure rule)
    'packages/storage/src/auth/passkeys.ts', // MFA reset writes [] (never reads)
    'packages/storage/src/auth/testing.ts', // fake defaults
  ]);
  const offenders = [];
  // code only — comments may name the deprecated column
  const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'dist') continue;
      const p = join(dir, e.name);
      const rel = p.slice(root.length + 1).replace(/\\/g, '/');
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.ts$/.test(e.name) && !ALLOWED.has(rel)
        && /\bwebAuthnCredentials\b/.test(code(readFileSync(p, 'utf8')))) offenders.push(rel);
    }
  };
  for (const pkg of readdirSync(join(root, 'packages'))) {
    try { walk(join(root, 'packages', pkg, 'src')); } catch { /* package without src */ }
  }
  assert.deepEqual(offenders, []);
});

test('10.6: the WebAuthn library stays out of the mail services and @coremail/storage/auth', async () => {
  const { readdirSync, existsSync } = await import('node:fs');
  const MAIL = ['smtp-server', 'imap-server', 'pop3-server', 'jmap-server', 'caldav-server', 'activesync', 'mapi-server', 'autodiscover'];
  const offenders = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.ts$/.test(e.name) && /@coremail\/storage\/auth\/webauthn|@simplewebauthn\//.test(readFileSync(p, 'utf8'))) offenders.push(p.slice(root.length + 1));
    }
  };
  for (const pkg of MAIL) if (existsSync(join(root, 'packages', pkg, 'src'))) walk(join(root, 'packages', pkg, 'src'));
  assert.deepEqual(offenders, []);
  // the shared auth index never pulls in the ceremonies (its own subpath)
  assert.doesNotMatch(read('packages/storage/src/auth/index.ts'), /['"]\.\/webauthn/);
  assert.doesNotMatch(read('packages/storage/src/index.ts'), /auth\/webauthn/);
  const pkgJson = JSON.parse(read('packages/storage/package.json'));
  assert.equal(pkgJson.dependencies['@simplewebauthn/server'], '14.1.0', 'pinned exactly');
  assert.equal(pkgJson.exports['./auth/webauthn'], './dist/auth/webauthn/index.js');
});

// 11.0.0: the backups may lie on a storage of their own. An installation that sets none of the new settings must
// keep the bucket it had: 10.26.0 did not hand BACKUP_BUCKET to the containers, although the docs named it.
test('with an unchanged .env or values file every deployment file gives the backup bucket of 10.26.0', async () => {
  const { execFileSync } = await import('node:child_process');
  const before = (p) => {
    try { return execFileSync('git', ['show', `v10.26.0:${p}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
  };
  /** The bucket the backup service gets: the compose value with the variables of `env`, else the default of the code. */
  const bucket = (text, env) => {
    const lines = [...text.matchAll(/^\s+BACKUP_BUCKET:\s*(.+?)\s*$/gm)].map((m) => m[1]);
    assert.ok(lines.length <= 1, 'one backup service per file');
    if (!lines.length) return 'coremail-backups';
    return lines[0].replace(/\$\{(\w+):-([^}]*)\}/g, (_, name, fallback) => env[name] || fallback);
  };
  const files = ['deploy/docker-compose.yml', 'infra/docker/docker-compose.yml', 'infra/docker/docker-compose.full.yml',
    'infra/docker/docker-compose.minimal.yml', 'infra/docker/docker-compose.synology.yml'];
  // an .env as it may exist today: BACKUP_BUCKET was documented, the keys of the mail store are always there
  const envs = [{}, { BACKUP_BUCKET: 'left-over' }, { BACKUP_BUCKET: 'left-over', MINIO_BUCKET_ATTACHMENTS: 'mail' }];
  let compared = 0;
  for (const f of files) {
    const now = read(f);
    const old = before(f);
    for (const env of envs) {
      assert.equal(bucket(now, env), old === null ? 'coremail-backups' : bucket(old, env), `${f} with ${JSON.stringify(env)}`);
      if (old !== null) compared++;
    }
    // the new setting works in every file an installation uses
    assert.equal(bucket(now, { BACKUP_S3_BUCKET: 'own' }), 'own', f);
  }
  if (before('deploy/docker-compose.yml') !== null) assert.equal(compared, files.length * envs.length); // the tag is there: every file was compared with it

  // chart: the bucket of the bundled store unless an own storage is named; the default values name none
  const map = read('infra/k8s/templates/configmap.yaml');
  const lines = [...map.matchAll(/^\s+BACKUP_BUCKET:.*$/gm)].map((m) => m[0].trim());
  assert.deepEqual(lines, ['BACKUP_BUCKET: {{ .Values.minio.backupBucket | quote }}', 'BACKUP_BUCKET: {{ $a.backup.s3.bucket | default $.Values.minio.backupBucket | quote }}']);
  const own = map.slice(map.indexOf('{{- with ($a.backup.s3 | default dict).endpoint }}'));
  assert.ok(own.indexOf(lines[1]) > 0 && own.indexOf(lines[1]) < own.indexOf('{{- end }}'), 'the bucket of the own storage only inside the block of its endpoint');
  assert.match(map, /\{\{- if not \(\.Values\.app\.backup\.s3 \| default dict\)\.endpoint \}\}\s+BACKUP_BUCKET: \{\{ \.Values\.minio\.backupBucket \| quote \}\}/);
  const oldMap = before('infra/k8s/templates/configmap.yaml');
  if (oldMap !== null) assert.ok(oldMap.includes(lines[0]));
  const s3 = read('infra/k8s/values.yaml').match(/^    s3:\r?\n((?:      .*\r?\n|\s*#.*\r?\n)+)/m)?.[1] ?? '';
  assert.match(s3, /^\s+endpoint: ""\s*$/m);
});
