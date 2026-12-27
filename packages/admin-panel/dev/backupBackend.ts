/** Values the backup-service can send, read from its source: the panel must have a text for each (tests only). */
import { readdirSync, readFileSync } from 'node:fs';

const SRC = new URL('../../backup-service/src/', import.meta.url);

/** Values of `export const <name> = [ … ] as const` in a file of the backup-service. */
export function backendList(file: string, name: string): string[] {
  const body = new RegExp(`export const ${name} = \\[([^\\]]*)\\] as const`).exec(readFileSync(new URL(file, SRC), 'utf8'))?.[1];
  const values = [...(body ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  if (!values.length) throw new Error(`${name} not found in ${file}`);
  return values;
}

/** Codes that never reach the Backup & Restore page as such. */
const OTHER = new Set([
  'ETIMEDOUT',       // connection error inside the service
  'SESSION_REVOKED', // sign-in, handled by the API client
  'PREVIEW_RUNNING', // retention policies page
]);

/** Error codes of the answers: `code: 'X'` and `new …Error('X'`. */
export function backendErrorCodes(): string[] {
  const codes = new Set<string>();
  for (const f of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    if (!f.endsWith('.ts') || f.endsWith('.test.ts') || f.startsWith('test-support')) continue;
    const text = readFileSync(new URL(f.replaceAll('\\', '/'), SRC), 'utf8');
    for (const m of text.matchAll(/(?:\bcode: |Error\()'([A-Z][A-Z_]+)'/g)) if (!OTHER.has(m[1]!)) codes.add(m[1]!);
  }
  return [...codes].sort();
}
