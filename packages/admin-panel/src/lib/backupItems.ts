/**
 * BCP → Backup & Restore → guided restore: API types and the pure logic behind the
 * five steps (address, selection, request bodies, error texts).
 * Only type imports — unit-tested with `node --test`.
 */
import type { TranslationKey } from '../i18n/translations.js';
import type { OverviewMailbox } from './backupOverview.js';
import type { RestoreSource } from './backupRestore.js';

// ─── API ────────────────────────────────────────────────────────────────────

export interface RestorePoint {
  jobId: string;
  createdAt: string;
  sizeBytes: number;
  messageCount: number | null;
  format: 'zip' | 'mbox' | 'snapshot';
  logicalBytes?: number | null;
  browsable: boolean;
  indexed: boolean;
  triggeredBy: string;
  scheduleId: string | null;
  pinned: boolean;
}

/** 202: the backup is being indexed; the same route is asked again. */
export interface Preparing { status: 'preparing'; jobId: string; progress: number }
export interface BrowseFolder { id: number; name: string; messages: number }
export interface BrowseFolders {
  status: 'ready';
  archive: { jobId: string | null; key: string; createdAt: string };
  owner: { email: string | null; mailboxId: string | null; exists: boolean };
  restoreFolder: string;
  messages: number;
  /** Messages of the backup that are not readable and not listed. */
  skipped: number;
  folders: BrowseFolder[];
}
export interface BrowseMessage {
  path: string;
  folder: number;
  received: string | null;
  from: { name: string; address: string };
  subject: string;
  size: number;
  attachments: boolean;
}
/** A contact, note or task of a backup. */
export interface BrowseEntry {
  path: string;
  type: 'contact' | 'group' | 'note' | 'task';
  title: string;
  detail: string;
  /** Last change of a note, due date of a task. */
  date: string | null;
  trashed: boolean;
  size: number;
}
export type BrowseItem = BrowseMessage | BrowseEntry;
/** `skipped` = unreadable entries, only with a kind (messages: BrowseFolders). */
export interface BrowseMessages { status: 'ready'; items: BrowseItem[]; total: number; totalBytes: number; nextCursor: string | null; skipped?: number }

// ─── State of the flow and its place in the address ─────────────────────────

export type Step = 1 | 2 | 3 | 4 | 5;
export type Target = 'original' | 'restore-folder' | 'mailbox';
export interface Filter { q: string; from: string; to: string }
/** What is restored instead of messages. */
export type ItemKind = 'contacts' | 'notes' | 'tasks';
export type PickedMessage = Pick<BrowseMessage, 'path' | 'size'>;
export type Selection = { all: true } | { folder: number } | { items: PickedMessage[] };

export interface RestoreFlow {
  /** `file` / `archive` = the forms for an uploaded file and for a whole archive. */
  view: 'guided' | 'file' | 'archive';
  step: Step;
  /** Mailbox id, or the user id of a deleted mailbox. */
  mailbox: string | null;
  job: string | null;
  /** Archive key, used when the flow is opened from a stored file. */
  key: string | null;
  /** null = messages. */
  kind: ItemKind | null;
  folder: number | null;
  filter: Filter;
  selection: Selection | null;
  target: Target | null;
  /** Mailbox id for the target `mailbox`. */
  to: string | null;
  /** Job of the started restore. */
  run: string | null;
}

export const NO_FILTER: Filter = { q: '', from: '', to: '' };
export const NEW_FLOW: RestoreFlow = {
  view: 'guided', step: 1, mailbox: null, job: null, key: null, kind: null, folder: null, filter: NO_FILTER, selection: null, target: null, to: null, run: null,
};
export const ITEM_KINDS: readonly ItemKind[] = ['contacts', 'notes', 'tasks'];
const TARGETS: readonly Target[] = ['original', 'restore-folder', 'mailbox'];

/**
 * Ids go into the URL. The archive key (holds an address), the search text and the picked
 * messages go into the history entry: a reload keeps them, a copied link does not show them.
 */
export function flowAddress(f: RestoreFlow): { params: Record<string, string>; state: unknown } {
  const params: Record<string, string> = { tab: 'restore' };
  if (f.view !== 'guided') params['view'] = f.view;
  else if (f.step > 1) params['step'] = String(f.step);
  const put = (name: string, v: string | number | null): void => { if (v !== null) params[name] = String(v); };
  put('mailbox', f.mailbox); put('backup', f.job); put('kind', f.kind); put('folder', f.folder); put('target', f.target); put('to', f.to); put('run', f.run);
  return { params, state: { key: f.key, filter: f.filter, selection: f.selection } };
}

export function readFlow(params: Pick<URLSearchParams, 'get'>, state: unknown): RestoreFlow {
  const s = (state && typeof state === 'object' ? state : {}) as Partial<Pick<RestoreFlow, 'key' | 'filter' | 'selection'>>;
  const id = (name: string): string | null => { const v = params.get(name); return v && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null; };
  const view = params.get('view');
  const step = Number(params.get('step'));
  const folder = params.get('folder');
  return {
    view: view === 'file' || view === 'archive' ? view : 'guided',
    step: step >= 2 && step <= 5 && Number.isInteger(step) ? step as Step : 1,
    mailbox: id('mailbox'), job: id('backup'), key: s.key ?? null,
    kind: ITEM_KINDS.find((k) => k === params.get('kind')) ?? null,
    folder: folder !== null && /^\d{1,7}$/.test(folder) ? Number(folder) : null,
    filter: s.filter ?? NO_FILTER, selection: s.selection ?? null,
    target: TARGETS.find((x) => x === params.get('target')) ?? null, to: id('to'), run: id('run'),
  };
}

/** The step that can be shown: never beyond the first question without an answer. */
export function reachableStep(f: RestoreFlow): Step {
  const last = !f.job && !f.key ? (f.mailbox ? 2 : 1)
    : !f.selection ? 3
      : !f.target || (f.target === 'mailbox' && !f.to) ? 4 : 5;
  const step = Math.min(f.step, last) as Step;
  return step === 2 && !f.mailbox ? 1 : step; // opened from a stored file: the backups of no mailbox cannot be listed
}

/** Another kind has other entries and targets: the answers from "Was?" on start again. */
export const chooseKind = (kind: ItemKind | null): Partial<RestoreFlow> => ({ kind, folder: null, filter: NO_FILTER, selection: null, target: null, to: null });

/** Answers for "Wohin?": a deleted mailbox has no original place any more; a folder of its own is for messages only. */
export function targetsFor(ownerExists: boolean, kind: ItemKind | null): readonly Target[] {
  return ownerExists ? TARGETS.filter((x) => !kind || x !== 'restore-folder') : ['mailbox'];
}

/** Owners of stored backups whose mailbox is gone (known by their user id). */
export function deletedOwners(sources: readonly RestoreSource[], mailboxes: readonly Pick<OverviewMailbox, 'userId'>[]): Array<{ id: string; email: string | null }> {
  const known = new Set(mailboxes.map((m) => m.userId));
  const gone = new Map<string, string | null>();
  for (const s of sources) if (s.ownerUserId && !known.has(s.ownerUserId)) gone.set(s.ownerUserId, gone.get(s.ownerUserId) ?? s.ownerEmail);
  return [...gone].map(([id, email]) => ({ id, email }));
}

// ─── Selection ──────────────────────────────────────────────────────────────

/** Most single messages the API takes in one request. */
export const MAX_ITEMS = 1000;

/** Ticks or unticks messages. null = more than MAX_ITEMS would be ticked. */
export function pickMessages(sel: Selection | null, items: readonly PickedMessage[], on: boolean): { selection: Selection | null } | null {
  const picked = new Map((sel && 'items' in sel ? sel.items : []).map((m) => [m.path, m.size]));
  for (const m of items) if (on) picked.set(m.path, m.size); else picked.delete(m.path);
  if (picked.size > MAX_ITEMS) return null;
  return { selection: picked.size ? { items: [...picked].map(([path, size]) => ({ path, size })) } : null };
}

export const isFiltered = (f: Filter): boolean => !!(f.q.trim() || f.from || f.to);

/** `job` or `key` of a request. */
export const sourceFields = (f: Pick<RestoreFlow, 'job' | 'key'>): Record<string, string> => (f.job ? { job: f.job } : f.key ? { key: f.key } : {});

/** What is listed: the backup and, unless messages are meant, the kind. */
export const listFields = (f: Pick<RestoreFlow, 'job' | 'key' | 'kind'>): Record<string, string> => ({ ...sourceFields(f), ...(f.kind ? { kind: f.kind } : {}) });

/** Body of POST /archives/download-items. */
export function downloadBody(f: Pick<RestoreFlow, 'job' | 'key'>, sel: Selection): Record<string, unknown> {
  return { ...sourceFields(f), ...('items' in sel ? { paths: sel.items.map((m) => m.path) } : sel) };
}

/** What the admin confirmed after a refusal. */
export interface Confirmed { confirmTarget?: string; force?: true }

/** Body of POST /restore-items. */
export function restoreItemsBody(f: Pick<RestoreFlow, 'job' | 'key' | 'kind' | 'to'>, sel: Selection, target: Target, confirmed: Confirmed): Record<string, unknown> {
  return { ...downloadBody(f, sel), ...(f.kind ? { kind: f.kind } : {}), target, ...(target === 'mailbox' ? { mailboxId: f.to } : {}), ...confirmed };
}

/** Number of unreadable messages: a field of an answer or job, or the header X-Backup-Skipped. 0 when absent. */
export function skippedCount(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 0;
}

// ─── Errors ─────────────────────────────────────────────────────────────────

const ERROR_KEYS: Record<string, TranslationKey> = {
  ITEMS_NOT_FOUND: 'bkr_err_items_not_found',
  ARCHIVE_NOT_FOUND: 'bkr_err_archive_not_found',
  BACKUP_NOT_BROWSABLE: 'bkr_err_not_browsable',
  BACKUP_PREPARING: 'bkr_err_preparing',
  RESTORE_TARGET_MISMATCH: 'bkr_err_target_mismatch',
  RESTORE_OVER_QUOTA: 'bkr_err_over_quota',
  RESTORE_BUSY: 'bkr_err_busy',
  ORIGINAL_MAILBOX_GONE: 'bkr_err_mailbox_gone',
  SELECTION_TOO_LARGE: 'bkr_err_too_large',
  BACKUP_INDEX_FAILED: 'bkr_err_index_failed',
  ITEM_UNREADABLE: 'bkr_err_unreadable',
  ITEM_LIST_TOO_LARGE: 'bkr_err_list_too_large',
  ITEM_LIST_UNREADABLE: 'bkr_err_list_unreadable',
  TARGET_NOT_PERSONAL: 'bkr_err_not_personal',
  BACKUP_PINNED: 'bkp_err_pinned',
  BACKUP_ELSEWHERE: 'bkp_err_elsewhere',
  BACKUP_STORE_UNKNOWN: 'bkp_err_store_unknown',
  BACKUP_NOT_ELSEWHERE: 'bkp_err_not_elsewhere',
  BACKUP_DELETE_FAILED: 'bkp_err_delete_failed',

  STORE_BUSY: 'bkp_err_store_busy',
  STORE_CHECK_RUNNING: 'bkp_err_check_running',
  GC_CONFIRM_INVALID: 'bkp_err_gc_confirm',
  STORE_IMPORT_RUNNING: 'bkp_err_import_running',
  STORE_IMPORT_IDLE: 'bkp_err_import_idle',
  BACKUP_COPY_EXISTS: 'bkp_err_copy_exists',
  BACKUP_COPY_FIXED: 'bkp_err_copy_fixed',
  BACKUP_COPY_MONTHLY: 'bkp_err_copy_monthly',
  BACKUP_COPY_SWITCH: 'bkp_err_copy_switch',
  SCHEDULE_LOCK_UNAVAILABLE: 'bkp_err_schedule_lock',
  COPY_TARGET_INVALID: 'bkxt_err_invalid',
  COPY_TARGET_INSECURE: 'bkxt_err_insecure',
  COPY_TARGET_SECRET: 'bkxt_err_secret',
  COPY_TARGET_KEY: 'bkxt_err_key',
  COPY_TARGET_FAILED: 'bkxt_err_failed',
  COPY_TARGET_VERSIONED: 'bkxt_err_versioned',
  COPY_TARGET_NOT_MOUNTED: 'bkxt_err_not_mounted',
  COPY_TARGET_NOT_WRITABLE: 'bkxt_err_not_writable',
  COPY_TARGET_BUSY: 'bkxt_err_busy',
  COPY_TARGET_NO_DELETE: 'bkxt_err_no_delete',
  COPY_TARGET_CHECK_SOON: 'bkxt_err_check_soon',
  COPY_TARGET_NONE: 'bkxt_err_none',
  STORE_MOVE_FIXED: 'bkmv_why_config',
  STORE_MOVE_ONE_PLACE: 'bkmv_err_one_place',
  STORE_MOVE_KIND: 'bkmv_why_kind',
  STORE_MOVE_PLACE: 'bkmv_why_place',
  STORE_MOVE_CHECK: 'bkmv_err_check',
  STORE_MOVE_SPACE: 'bkmv_err_space',
  STORE_MOVE_RUNNING: 'bkmv_err_running',
  STORE_MOVE_SAME: 'bkmv_err_same',
  STORE_MOVE_NO_LIST: 'bkmv_err_no_list',
  STORE_MOVE_IN_USE: 'bkmv_err_in_use',
  STORE_MOVE_LATE: 'bkmv_err_late',
  STORE_MOVE_NONE: 'bkmv_err_none',
  STORE_MOVE_CONFIRM: 'bkmv_err_confirm',
  STORE_MOVE_FOREIGN: 'bkmv_err_foreign',
  STORE_MOVE_ANSWERS: 'bkmv_err_answers',
  STORE_MOVE_BUSY: 'bkmv_err_busy',
  STORE_MOVE_SHARED: 'bkmv_err_shared',
  STORE_MOVE_INVALID: 'bkxt_err_invalid',
  COPY_TARGET_CHANGED: 'bkxt_err_changed',
  COPY_TARGET_HOST_CHANGED: 'bkxt_hostkey_changed_title',
};

/** Text of an error code; null = no known code, the message of the server says more. */
export function restoreErrorKey(code: string | undefined): TranslationKey | null {
  return code && Object.hasOwn(ERROR_KEYS, code) ? ERROR_KEYS[code]! : null;
}
