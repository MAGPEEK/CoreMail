/** Storage tab of the backup settings: the parts of the usage bar and the limit an admin may set. No React, no DOM. */
import type { TranslationKey } from '../i18n/translations.js';
import { parseBudget, type StorageRoom } from './backupImport.ts';

export type SegmentId = 'used' | 'copy' | 'reserve' | 'free';
export interface BarSegment { id: SegmentId; bytes: number; percent: number }

export const SEGMENT_KEYS: Record<SegmentId, TranslationKey> = {
  used: 'bkst_seg_used', copy: 'bkst_seg_copy', reserve: 'bkst_seg_reserve', free: 'bkst_seg_free',
};

export const SOURCE_KEYS: Record<StorageRoom['detection']['source'], TranslationKey> = {
  endpoint: 'bkst_src_endpoint', volume: 'bkst_src_volume', manual: 'bkst_src_manual', unknown: 'bkst_src_unknown',
};

/**
 * The bar: used now, the next monthly copy, the reserve of the daily backups, and what is left. Without a known
 * budget only the first two, scaled to their sum. The percentages add up to 100; `overBytes` = what does not fit.
 */
export function barSegments(room: Pick<StorageRoom, 'budgetBytes' | 'usedBytes' | 'reserveBytes'> & { copy: { expectedBytes: number } }): { segments: BarSegment[]; overBytes: number } {
  const budget = room.budgetBytes;
  const parts: Array<[SegmentId, number]> = [['used', room.usedBytes], ['copy', room.copy.expectedBytes]];
  if (budget !== null) parts.push(['reserve', room.reserveBytes]);
  const needed = parts.reduce((n, [, bytes]) => n + Math.max(0, bytes), 0);
  if (budget !== null && budget > needed) parts.push(['free', budget - needed]);
  const whole = Math.max(needed, budget ?? 0);
  return {
    segments: whole > 0 ? parts.map(([id, bytes]) => ({ id, bytes: Math.max(0, bytes), percent: (Math.max(0, bytes) / whole) * 100 })) : [],
    overBytes: budget === null ? 0 : Math.max(0, needed - budget),
  };
}

/** The limit as typed: `bytes` null = no limit, undefined = not a number from 1 GB up; `belowUsed` = less than what is stored now. */
export function limitInput(on: boolean, text: string, usedBytes: number): { bytes: number | null | undefined; belowUsed: boolean } {
  if (!on) return { bytes: null, belowUsed: false };
  const bytes = parseBudget(text) ?? undefined; // switched on, an empty field is no limit
  return { bytes, belowUsed: bytes !== undefined && bytes < usedBytes };
}

// ── External storage for the ZIP copy ──

export type TargetKind = 's3' | 'azure' | 'sftp' | 'folder';
export type TargetField = 'endpoint' | 'region' | 'bucket' | 'accessKey' | 'containerUrl' | 'host' | 'port' | 'user' | 'directory';
export type StoredTarget = { kind: TargetKind; mode: 'overflow' | 'always'; hostKey: string; hasSecret: boolean } & Partial<Record<TargetField, string>>;
/** `elsewhere`: copies on an external storage that is not the one set up now. */
export interface CopyTargetView { target: StoredTarget | null; folderPath: string | null; folder?: { totalBytes: number; freeBytes: number } | null; elsewhere?: number }
export interface TargetForm { kind: TargetKind; mode: 'overflow' | 'always'; fields: Partial<Record<TargetField, string>>; secret: string }

export const TARGET_KINDS: readonly TargetKind[] = ['s3', 'azure', 'sftp', 'folder'];
export const TARGET_FIELDS: Record<TargetKind, readonly TargetField[]> = {
  s3: ['endpoint', 'region', 'bucket', 'accessKey'], azure: ['containerUrl'], sftp: ['host', 'port', 'user', 'directory'], folder: [],
};
export const KIND_KEYS: Record<TargetKind, TranslationKey> = { s3: 'bkxt_kind_s3', azure: 'bkxt_kind_azure', sftp: 'bkxt_kind_sftp', folder: 'bkxt_kind_folder' };
export const FIELD_KEYS: Record<TargetField, TranslationKey> = {
  endpoint: 'bkxt_f_endpoint', region: 'bkxt_f_region', bucket: 'bkxt_f_bucket', accessKey: 'bkxt_f_accessKey', containerUrl: 'bkxt_f_containerUrl',
  host: 'bkxt_f_host', port: 'bkxt_f_port', user: 'bkxt_f_user', directory: 'bkxt_f_directory',
};
export const FIELD_HINTS: Partial<Record<TargetField, string>> = {
  endpoint: 'https://s3.example.com', region: 'us-east-1', containerUrl: 'https://account.blob.example.net/container', port: '22', directory: '/backups',
};

/** Where a target is, in one line and without anything secret. */
export function targetPlace(t: StoredTarget, folderPath: string | null): string {
  if (t.kind === 's3') return `${t.endpoint ?? ''}/${t.bucket ?? ''}`;
  if (t.kind === 'azure') return t.containerUrl ?? '';
  if (t.kind === 'sftp') return `${t.user ?? ''}@${t.host ?? ''}${t.port && t.port !== '22' ? `:${t.port}` : ''}${t.directory ?? ''}`;
  return folderPath ?? '';
}

export const formOf = (t: StoredTarget | null): TargetForm => ({
  kind: t?.kind ?? 's3', mode: t?.mode ?? 'overflow', secret: '',
  fields: Object.fromEntries(TARGET_FIELDS[t?.kind ?? 's3'].map((f) => [f, t?.[f] ?? ''])),
});

/** Body of the save: only the fields of the chosen kind; the secret and a confirmed host key only when there is one. */
export function targetBody(form: TargetForm, hostKey?: string): Record<string, string> {
  return {
    kind: form.kind, mode: form.mode,
    ...Object.fromEntries(TARGET_FIELDS[form.kind].map((f) => [f, (form.fields[f] ?? '').trim()]).filter(([, v]) => v)),
    ...(form.kind !== 'folder' && form.secret.trim() ? { secret: form.secret.trim() } : {}),
    ...(form.kind === 'sftp' && hostKey ? { hostKey } : {}),
  };
}
