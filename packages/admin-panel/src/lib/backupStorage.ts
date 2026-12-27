/** Storage tab of the backup settings: the parts of the usage bar and the limit an admin may set. No React, no DOM. */
import type { TranslationKey } from '../i18n/translations.js';
import { parseBudget, type StorageRoom } from './backupImport.ts';

export type SegmentId = 'backups' | 'other' | 'copy' | 'free';
export interface BarSegment { id: SegmentId; bytes: number; percent: number }

export const SEGMENT_KEYS: Record<SegmentId, TranslationKey> = {
  backups: 'bkst_seg_backups', other: 'bkst_seg_other', copy: 'bkst_seg_copy', free: 'bkst_seg_free',
};

type BarRoom = Pick<StorageRoom, 'usedBytes'> & { detection: Pick<StorageRoom['detection'], 'totalBytes' | 'freeBytes'>; copy: { expectedBytes: number }; external?: { next: boolean } | null };

/**
 * The bar over the whole storage: the backups, what else lies there (total - free - backups), the next monthly
 * copy as far as it fits into the free part, and what stays free. A copy that goes to the external storage takes
 * nothing here. Size not known: only the backups and the next copy, scaled to their sum. The percentages add up to 100.
 */
export function barSegments(room: BarRoom): BarSegment[] {
  const { totalBytes: total, freeBytes: free } = room.detection;
  const copy = room.external?.next ? 0 : Math.max(0, room.copy.expectedBytes);
  let parts: Array<[SegmentId, number]>;
  if (total === null || free === null) parts = [['backups', Math.max(0, room.usedBytes)], ['copy', copy]];
  else {
    const taken = Math.max(0, total - free);
    const backups = Math.min(Math.max(0, room.usedBytes), taken);
    const planned = Math.min(copy, Math.max(0, free));
    parts = [['backups', backups], ['other', taken - backups], ['copy', planned], ['free', Math.max(0, free) - planned]];
  }
  const whole = parts.reduce((n, [, bytes]) => n + bytes, 0);
  return whole > 0 ? parts.filter(([, bytes]) => bytes > 0).map(([id, bytes]) => ({ id, bytes, percent: (bytes / whole) * 100 })) : [];
}

/**
 * The one line under the figure: where the next monthly ZIP copy goes and whether it fits. `bytes` = what stays
 * free after it ('fits') or what is missing ('missing'). `check` = the last check of the external storage; one that
 * was never checked has not failed.
 */
export function forecast(room: Pick<StorageRoom, 'budgetBytes' | 'usedBytes' | 'copy'> & { external?: { next: boolean } | null }, check?: Pick<TargetCheck, 'ok'> | null): { state: 'external' | 'external-failed' | 'unknown' | 'fits' | 'missing'; bytes: number } {
  if (room.external?.next) return { state: check?.ok === false ? 'external-failed' : 'external', bytes: 0 };
  if (room.budgetBytes === null) return { state: 'unknown', bytes: 0 };
  if (!room.copy.fits) return { state: 'missing', bytes: room.copy.missingBytes };
  return { state: 'fits', bytes: Math.max(0, room.budgetBytes - room.usedBytes - room.copy.expectedBytes) };
}

/** The limit as typed: `bytes` null = no limit, undefined = not a number from 1 GB up; `belowUsed` = less than what is stored now. */
export function limitInput(on: boolean, text: string, usedBytes: number): { bytes: number | null | undefined; belowUsed: boolean } {
  if (!on) return { bytes: null, belowUsed: false };
  const bytes = parseBudget(text) ?? undefined; // switched on, an empty field is no limit
  return { bytes, belowUsed: bytes !== undefined && bytes < usedBytes };
}

// ── External storage for the ZIP copy ──

export type TargetKind = 's3' | 'azure' | 'sftp' | 'folder';
export type TargetField = 'endpoint' | 'region' | 'bucket' | 'accessKey' | 'containerUrl' | 'host' | 'port' | 'user' | 'directory' | 'sizeGb';
export type StoredTarget = { kind: TargetKind; mode: 'overflow' | 'always'; hostKey: string; hasSecret: boolean } & Partial<Record<TargetField, string>>;
/** `elsewhere`: copies on an external storage that is not the one set up now. */
/** A step is null when it was not reached, or must not be told (before the storage returned what was written to it). */
export interface TargetCheck { at: string; ok: boolean; write: boolean | null; read: boolean | null; delete: boolean | null; code?: string }
export interface CopyTargetView {
  target: StoredTarget | null; folderPath: string | null; folder?: { totalBytes: number; freeBytes: number } | null; elsewhere?: number;
  /** The last check of the storage that is set up; null = never checked. */
  check?: TargetCheck | null;
  /** The newest archive that was sent there, and whether the storage took it. */
  lastTransfer?: { at: string; ok: boolean } | null;
  /** Where all backups lie, and a move of them to the other storage. */
  main?: MainStore;
}

/** Copying all backups to the other storage: `pausing` = the switch, `done` = switched; `cleanup` = clearing the storage they left. */
export interface StoreMove {
  id: string; to: 'target' | 'default'; state: 'copying' | 'pausing' | 'done' | 'failed'; pass: number; copied: number; bytes: number;
  waiting?: boolean; error?: string; doneAt?: string;
  /** top-level names at the storage the backups leave that are not backups: they stay there */
  others?: string[];
  cleanup?: { state: 'running' | 'done' | 'failed'; deleted: number; kept: number; at: string; error?: string };
}
/** `fixed` = the configuration names the storage of all backups; `can` = they may go to the external one now, `why` says what is in the way. */
export interface MainStore { where: 'default' | 'target'; fixed: boolean; can: boolean; why?: 'config' | 'kind' | 'place' | 'check'; move: StoreMove | null }

/** A move that is not over: it copies, switches, or stands still after an error. */
export const activeMove = (main: MainStore | undefined): StoreMove | null => (main?.move && main.move.state !== 'done' ? main.move : null);

/** What "what goes there" shows: 'all' while all backups lie on the external storage or are on their way to it. */
export function storeChoice(view: CopyTargetView): 'overflow' | 'always' | 'all' {
  const move = activeMove(view.main);
  return (move ? move.to === 'target' : view.main?.where === 'target') ? 'all' : view.target?.mode ?? 'overflow';
}

export const WHY_KEYS = { config: 'bkmv_why_config', kind: 'bkmv_why_kind', place: 'bkmv_why_place', check: 'bkmv_why_check' } as const;

/** The previous storage may be cleared, again after a clean-up that failed or left something. */
export const mayClean = ({ cleanup: c }: StoreMove): boolean => !c || c.state === 'failed' || (c.state === 'done' && c.kept > 0);

/** The external storage with all backups may be given up: its last check failed and nothing moves or is cleared. */
export const mayLeave = ({ main, check }: CopyTargetView): boolean => main?.where === 'target' && check?.ok === false && !moveLive(main);

/** One sentence on what a move is doing now. */
export function movePhase(m: StoreMove): 'bkmv_ph_failed' | 'bkmv_ph_switch' | 'bkmv_ph_waiting' | 'bkmv_ph_first' | 'bkmv_ph_rest' {
  return m.state === 'failed' ? 'bkmv_ph_failed' : m.state === 'pausing' ? 'bkmv_ph_switch' : m.waiting ? 'bkmv_ph_waiting' : m.pass <= 1 ? 'bkmv_ph_first' : 'bkmv_ph_rest';
}

/** Something changes without the admin doing anything: the card asks again every few seconds. */
export const moveLive = (main: MainStore | undefined): boolean => main?.move?.state === 'copying' || main?.move?.state === 'pausing' || main?.move?.cleanup?.state === 'running';
/** What the form offers: the kinds of the server, and Synology C2 as a preset that is saved as kind 's3'. */
export type FormKind = TargetKind | 'c2';
export interface TargetForm { kind: FormKind; mode: 'overflow' | 'always'; fields: Partial<Record<TargetField, string>>; secret: string }

export const FORM_KINDS: readonly FormKind[] = ['s3', 'c2', 'azure', 'sftp', 'folder'];
export const TARGET_FIELDS: Record<TargetKind, readonly TargetField[]> = {
  s3: ['endpoint', 'region', 'bucket', 'accessKey', 'sizeGb'], azure: ['containerUrl', 'sizeGb'], sftp: ['host', 'port', 'user', 'directory'], folder: [],
};
export const KIND_KEYS: Record<FormKind, TranslationKey> = { s3: 'bkxt_kind_s3', c2: 'bkxt_kind_c2', azure: 'bkxt_kind_azure', sftp: 'bkxt_kind_sftp', folder: 'bkxt_kind_folder' };
export const FIELD_KEYS: Record<TargetField, TranslationKey> = {
  endpoint: 'bkxt_f_endpoint', region: 'bkxt_f_region', bucket: 'bkxt_f_bucket', accessKey: 'bkxt_f_accessKey', containerUrl: 'bkxt_f_containerUrl',
  host: 'bkxt_f_host', port: 'bkxt_f_port', user: 'bkxt_f_user', directory: 'bkxt_f_directory', sizeGb: 'bkxt_f_sizeGb',
};
export const FIELD_HINTS: Partial<Record<TargetField, string>> = {
  endpoint: 'https://s3.example.com', region: 'us-east-1', containerUrl: 'https://account.blob.example.net/container', port: '22', directory: '/backups',
};

/** Regions of Synology C2 Object Storage in published client profiles and eu-005 (seen in use); any other code is typed. */
export const C2_REGIONS: ReadonlyArray<readonly [TranslationKey, readonly string[]]> = [
  ['bkxt_c2_europe', ['eu-001', 'eu-002', 'eu-003', 'eu-004', 'eu-005']], ['bkxt_c2_usa', ['us-001', 'us-002', 'us-003']], ['bkxt_c2_asia', ['tw-001']],
];

/** Endpoint and region of a code; no endpoint for something that is no code (it would name another host). */
export const c2Fields = (code: string): { endpoint: string; region: string } => ({ endpoint: /^[a-z0-9-]+$/.test(code) ? `https://${code}.s3.synologyc2.net` : '', region: code });

/** The code in an endpoint exactly as c2Fields writes it; null = another address. */
export const c2Code = (endpoint: string | undefined): string | null => /^https:\/\/([a-z0-9-]+)\.s3\.synologyc2\.net$/.exec(endpoint ?? '')?.[1] ?? null;

/** The entry of the form a stored target belongs to. */
export const formKind = (t: Pick<StoredTarget, 'kind' | 'endpoint'>): FormKind => (t.kind === 's3' && c2Code(t.endpoint) ? 'c2' : t.kind);

/** Where a target is, in one line and without anything secret. */
export function targetPlace(t: StoredTarget, folderPath: string | null): string {
  if (t.kind === 's3') return `${t.endpoint ?? ''}/${t.bucket ?? ''}`;
  if (t.kind === 'azure') return t.containerUrl ?? '';
  if (t.kind === 'sftp') return `${t.user ?? ''}@${t.host ?? ''}${t.port && t.port !== '22' ? `:${t.port}` : ''}${t.directory ?? ''}`;
  return folderPath ?? '';
}

export const formOf = (t: StoredTarget | null): TargetForm => ({
  kind: t ? formKind(t) : 's3', mode: t?.mode ?? 'overflow', secret: '',
  fields: Object.fromEntries(TARGET_FIELDS[t?.kind ?? 's3'].map((f) => [f, t?.[f] ?? ''])),
});

/** Body of the save: only the fields of the chosen kind; the secret and a confirmed host key only when there is one. */
export function targetBody(form: TargetForm, hostKey?: string): Record<string, string> {
  const kind = form.kind === 'c2' ? 's3' : form.kind;
  return {
    kind, mode: form.mode,
    ...Object.fromEntries(TARGET_FIELDS[kind].map((f) => [f, (form.fields[f] ?? '').trim()]).filter(([, v]) => v)),
    ...(form.kind !== 'folder' && form.secret.trim() ? { secret: form.secret.trim() } : {}),
    ...(form.kind === 'sftp' && hostKey ? { hostKey } : {}),
  };
}
