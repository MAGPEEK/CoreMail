/**
 * TEST-ONLY runner for the loopback IMAP protocol suite (src/server/imap-protocol.test.ts).
 * The suite replaces @coremail/core / @coremail/storage through module hooks
 * (test-hooks.mjs: module.registerHooks, Node >= 22.15) and runs the
 * TypeScript sources directly (--experimental-transform-types). Node 26 dropped that
 * flag and plain type stripping rejects parameter properties, so there the sources go
 * through this package's tsx (like the unit tests). On older Node versions the suite
 * is skipped with a notice instead of failing the whole test run.
 * Run (in packages/imap-server): node src/run-protocol-tests.mjs
 */
import { spawnSync } from 'node:child_process';
import module from 'node:module';
import { fileURLToPath } from 'node:url';

if (typeof module.registerHooks !== 'function') {
  console.log(`imap-protocol.test.ts skipped: needs Node >= 22.15 (running ${process.version})`);
  process.exit(0);
}
const typescript = process.allowedNodeEnvironmentFlags.has('--experimental-transform-types')
  ? ['--experimental-transform-types']
  : ['--import', import.meta.resolve('tsx')]; // resolved from this package: works from any cwd
const run = spawnSync(process.execPath, [
  ...typescript, '--no-warnings',
  '--import', new URL('./test-hooks.mjs', import.meta.url).href,
  '--test', fileURLToPath(new URL('./server/imap-protocol.test.ts', import.meta.url)),
  // v9.1: shared / delegated mailboxes (multi-mailbox fake)
  fileURLToPath(new URL('./server/imap-shared.test.ts', import.meta.url)),
], { stdio: 'inherit' });
process.exit(run.status ?? 1);
