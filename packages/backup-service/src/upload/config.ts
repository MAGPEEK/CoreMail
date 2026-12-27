/** Backup S3 target from the environment (pure, unit-testable — no CoreMail imports). */

export class BackupStorageConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'BackupStorageConfigError'; }
}

export interface BackupS3Options {
  endpoint: string;
  region: string;
  credentials: { accessKeyId: string; secretAccessKey: string };
  forcePathStyle: boolean;
}

/**
 * S3_ENDPOINT (default http://minio:9000), S3_REGION (default us-east-1),
 * S3_ACCESS_KEY + S3_SECRET_KEY (required). Fails closed — no fallback
 * to the well-known minioadmin/minioadmin credentials.
 *
 * BACKUP_S3_ENDPOINT puts all backups on a storage of their own (docs/backup.md 5f), with
 * BACKUP_S3_ACCESS_KEY + BACKUP_S3_SECRET_KEY (required then: the keys of the mail store are never
 * sent to another address) and BACKUP_S3_REGION.
 */
export function backupS3Options(env: Record<string, string | undefined> = process.env): BackupS3Options {
  const own = (env['BACKUP_S3_ENDPOINT'] ?? '').trim();
  if (own) {
    const id = (env['BACKUP_S3_ACCESS_KEY'] ?? '').trim();
    const secret = env['BACKUP_S3_SECRET_KEY'] ?? '';
    if (!/^https?:\/\//.test(own) || !id || !secret.trim()) throw new BackupStorageConfigError('BACKUP_S3_ENDPOINT needs an http(s) address and its own BACKUP_S3_ACCESS_KEY and BACKUP_S3_SECRET_KEY');
    // the backups and their keys never travel in the clear, unless the operator says so (a store in the own network without a certificate)
    if (own.startsWith('http://') && env['BACKUP_STORAGE_ALLOW_INSECURE'] !== 'true') throw new BackupStorageConfigError('BACKUP_S3_ENDPOINT must be an https address (plain HTTP only with BACKUP_STORAGE_ALLOW_INSECURE=true)');
    return { endpoint: own, region: (env['BACKUP_S3_REGION'] ?? '').trim() || 'us-east-1', credentials: { accessKeyId: id, secretAccessKey: secret }, forcePathStyle: true };
  }
  // half a configuration would put the backups on the store of the mail data without anybody noticing
  if ((env['BACKUP_S3_ACCESS_KEY'] ?? '').trim() || (env['BACKUP_S3_SECRET_KEY'] ?? '').trim()) throw new BackupStorageConfigError('BACKUP_S3_ACCESS_KEY / BACKUP_S3_SECRET_KEY are set, but BACKUP_S3_ENDPOINT is not: set the address of the storage or remove the keys');
  const accessKeyId = (env['S3_ACCESS_KEY'] ?? '').trim();
  const secretAccessKey = env['S3_SECRET_KEY'] ?? '';
  if (!accessKeyId || !secretAccessKey.trim()) {
    throw new BackupStorageConfigError('Backup storage needs S3_ACCESS_KEY and S3_SECRET_KEY (no default credentials; '
      + 'bundled MinIO: S3_ACCESS_KEY=$MINIO_ROOT_USER, S3_SECRET_KEY=$MINIO_ROOT_PASSWORD)');
  }
  return {
    endpoint: (env['S3_ENDPOINT'] ?? '').trim() || 'http://minio:9000',
    region: (env['S3_REGION'] ?? '').trim() || 'us-east-1',
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true, // Required for MinIO
  };
}
