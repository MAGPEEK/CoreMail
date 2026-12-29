/** The openssl program of this machine, for tests that let another implementation judge. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const works = (...args: string[]): boolean => spawnSync('openssl', args).status === 0;
export const NO_OPENSSL = works('version') ? false : 'openssl is not installed';
/** RC2 and other old algorithms are in a provider that not every installation has. */
export const NO_LEGACY = works('list', '-providers', '-provider', 'legacy') ? false : 'openssl without the legacy provider';

export interface OpensslDir {
  run(...args: string[]): { ok: boolean; output: string };
  write(name: string, data: string | Buffer): void;
  read(name: string): Buffer;
}

/** Runs `fn` with an own directory, the working directory of its openssl calls. */
export async function withOpenssl(fn: (o: OpensslDir) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'coremail-smime-'));
  try {
    await fn({
      run: (...args) => {
        const r = spawnSync('openssl', args, { cwd: dir });
        return { ok: r.status === 0, output: `${r.stdout}${r.stderr}` };
      },
      write: (name, data) => writeFileSync(join(dir, name), data),
      read: (name) => readFileSync(join(dir, name)),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
