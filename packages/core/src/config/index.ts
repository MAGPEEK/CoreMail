import { z } from 'zod';

/**
 * A numeric env variable with a default. 8.0.0: an EMPTY value counts as unset — compose
 * passes `MINIO_PORT: ${MINIO_PORT:-}`, and `z.coerce.number()` alone turns "" into 0.
 */
const envNumber = (fallback: number) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.coerce.number().default(fallback));

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().default('redis://redis:6379'),
  MINIO_ENDPOINT: z.string().default('minio'),
  MINIO_PORT: envNumber(9000),
  // No well-known default credentials. The object store reads and
  // validates these itself (`@coremail/storage` parseObjectStorageConfig fails
  // closed when the minio/s3 driver is selected without them).
  MINIO_ACCESS_KEY: z.string().optional(),
  MINIO_SECRET_KEY: z.string().optional(),
  MINIO_BUCKET_ATTACHMENTS: z.string().default('coremail-attachments'),
  JWT_SECRET: z.string().min(32),
  JWT_ACCESS_TTL: envNumber(900),        // 15 minutes
  JWT_REFRESH_TTL: envNumber(2592000),   // 30 days
  PEPPER: z.string().min(32),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
  PORT: envNumber(3000),
});

/** Parses an environment (exported for tests); `config` below is `process.env` parsed once. */
export function parseEnvConfig(env: Record<string, string | undefined>) {
  return EnvSchema.safeParse(env);
}

/**
 * Secrets that still hold a template placeholder (CHANGE-ME…). Older Compose
 * files fell back to such public values.
 */
export function placeholderSecrets(env: Record<string, string | undefined>): string[] {
  return ['JWT_SECRET', 'PEPPER', 'MFA_ENCRYPTION_KEY', 'BACKUP_ENCRYPTION_KEY']
    .filter((k) => /CHANGE-?ME/i.test(env[k] ?? ''));
}

/**
 * Placeholder secrets the services refuse to start with. A public JWT_SECRET
 * lets anyone sign an admin token, so it is fatal. PEPPER stays a warning: it
 * is part of every password hash and cannot be rotated without resetting every
 * password (old Synology installs still run on the placeholder, see
 * docs/deployment-security.md §9); a known pepper alone grants no access.
 */
const FATAL_PLACEHOLDER_SECRETS = ['JWT_SECRET'];

/** The startup error for a fatal placeholder secret, or null when there is none. */
export function fatalPlaceholderSecretError(env: Record<string, string | undefined>): string | null {
  const fatal = placeholderSecrets(env).filter((k) => FATAL_PLACEHOLDER_SECRETS.includes(k));
  if (fatal.length === 0) return null;
  return `${fatal.join(', ')} still contains the public CHANGE-ME placeholder — anyone could sign login tokens. `
    + 'Refusing to start. Generate a new value with `openssl rand -hex 32`. Before replacing JWT_SECRET on an '
    + 'existing install, pin MFA_ENCRYPTION_KEY and BACKUP_ENCRYPTION_KEY (both are derived from it), e.g. by '
    + 'running scripts/synology-setup.sh — see docs/deployment-security.md §9.';
}

function loadConfig() {
  const result = EnvSchema.safeParse(process.env);
  if (!result.success) {
    console.error('Invalid environment configuration:');
    console.error(z.flattenError(result.error).fieldErrors);
    process.exit(1);
  }
  const fatal = fatalPlaceholderSecretError(process.env);
  if (fatal) {
    console.error(`SECURITY ERROR: ${fatal}`);
    process.exit(1);
  }
  const weak = placeholderSecrets(process.env);
  if (weak.length > 0) {
    console.warn(`SECURITY WARNING: ${weak.join(', ')} still contain the public CHANGE-ME placeholder — `
      + 'replace them (openssl rand -hex 32; see docs/deployment-security.md)');
  }
  return result.data;
}

export const config = loadConfig();
export type Config = z.infer<typeof EnvSchema>;
