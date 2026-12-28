/** Types, queries, formats and small parts used by every section of the Backup & Restore page. */
import type { ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, Clock, HardDriveDownload, Info, Loader2, RotateCcw, Trash2, XCircle } from 'lucide-react';
import toast from 'react-hot-toast';
import { api, downloadFileNamed } from '../../api/client.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { Can } from '../../components/Can.js';
import { useT } from '../../i18n/useT.js';
import { useLanguageStore } from '../../store/language.js';
import { ApiError, errorMessage } from '../../lib/errors.js';
import type { StorageRoom } from '../../lib/backupImport.js';
import { moveLive, type CopyTargetView } from '../../lib/backupStorage.js';
import { restoreErrorKey } from '../../lib/backupItems.js';
import { backupFileName, contentDispositionName } from '../../lib/backupNames.js';
import type { ArchiveObjectLite, JobLite } from '../../lib/backupRestore.js';
import { fill, newlyExpiring, relativeDay, type KeepRules, type Label, type RetentionPreview, type Tone } from '../../lib/backupOverview.js';

export interface BackupJob extends JobLite {
  errorClass: string | null;
  caseReference?: string | null;
}

export interface BackupSchedule extends KeepRules {
  id: string;
  name: string;
  cron: string;
  enabled: boolean;
  scope: string;
  format: string;
  targetUserId: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastJobId?: string | null;
  /** IANA zone of the cron expression; null = UTC. */
  timeZone?: string | null;
  /** Next start, also of a paused one. */
  nextRunAt?: string | null;
  secondCopy?: boolean;
}

export interface UserItem { id: string; email: string; displayName: string | null }

/** One prefix for every query of the page: a single invalidate refreshes all of it. */
export const BACKUPS_KEY = 'admin-backups';

/**
 * Same look as .btn-primary. That class is blocked for read-only roles on this page, but
 * COMPLIANCE_MANAGEMENT (action backupMailboxData) starts backups and restores here.
 */
export const ACTION_BTN = 'btn bg-accent text-white hover:bg-accent-hover active:bg-accent-active disabled:opacity-50 disabled:cursor-not-allowed';
const ICON_BTN = 'btn-icon p-1.5 disabled:opacity-50';

/** "1 Tag" / "5 Tage". */
export const daysText = (t: ReturnType<typeof useT>, n: number): string => (n === 1 ? t('arx_rt_day_one') : fill(t('arx_rt_days'), { n }));

// ─── Queries ────────────────────────────────────────────────────────────────

const RUNNING = ['RUNNING', 'PROCESSING', 'PENDING', 'RETRYING'];

export function useJobs(enabled = true) {
  return useQuery<BackupJob[]>({
    queryKey: [BACKUPS_KEY, 'jobs'],
    queryFn: () => api.get<BackupJob[]>('/admin/backups/jobs?limit=200'),
    refetchInterval: (q) => (q.state.data?.some((j) => RUNNING.includes(j.status)) ? 3_000 : 60_000),
    enabled,
  });
}

/** Dry run of the keep rules of a schedule; `nextRunAt`: judged after a run at that time instead of the scheduled one. */
const previewOf = (id: string, change: object, nextRunAt?: string | null) =>
  api.post<RetentionPreview>(`/admin/backups/schedules/${id}/retention-preview${nextRunAt ? `?nextRunAt=${encodeURIComponent(nextRunAt)}` : ''}`, change);

export function useRetentionPreview(id: string, rules: KeepRules | null) {
  return useQuery<RetentionPreview>({
    queryKey: [BACKUPS_KEY, 'retention-preview', id, rules], queryFn: () => previewOf(id, rules!), enabled: !!rules, staleTime: 60_000, meta: { silentError: true },
  });
}

/** Asks before a change of a schedule (rules, time zone) that deletes backups the stored rules keep; false = do not save. */
export function useConfirmExpiry(): (id: string, change: object) => Promise<boolean> {
  const t = useT();
  const fmt = useFmt();
  const confirm = useConfirm();
  return async (id, change) => {
    const after = await previewOf(id, change);
    // both judged at the same moment: a changed time alone is no loss by the change
    const before = await previewOf(id, {}, after.nextRunAt);
    const { runs, archives, bytes } = newlyExpiring(after, before);
    return archives === 0 || confirm({
      title: t('bkp_rules_confirm_title'), confirmLabel: t('bkp_rules_confirm_ok'), message: fill(t('bkp_rules_confirm'), { runs, archives, size: fmt.bytes(bytes) }),
    });
  };
}

const fetchArchives = () => api.get<ArchiveObjectLite[]>('/admin/backups/list');

/** Every stored archive file. */
export function useArchives() {
  return useQuery<ArchiveObjectLite[]>({ queryKey: [BACKUPS_KEY, 'list'], queryFn: fetchArchives, staleTime: 60_000 });
}

export function useBackupUsers() {
  return useQuery<UserItem[]>({
    queryKey: [BACKUPS_KEY, 'users'], queryFn: () => api.get<UserItem[]>('/admin/backups/users'), staleTime: 60_000,
  });
}

/** `enabled`: COMPLIANCE_MANAGEMENT has no schedules (403). */
export function useSchedules(enabled: boolean) {
  return useQuery<BackupSchedule[]>({
    queryKey: [BACKUPS_KEY, 'schedules'], queryFn: () => api.get<BackupSchedule[]>('/admin/backups/schedules'), staleTime: 30_000, enabled, refetchInterval: 60_000,
  });
}

const fetchStorageRoom = () => api.get<StorageRoom>('/admin/backups/settings/storage');

/** Storage used, storage available and the room the monthly ZIP copy needs. */
export function useStorageRoom() {
  return useQuery<StorageRoom>({ queryKey: [BACKUPS_KEY, 'storage'], queryFn: fetchStorageRoom, staleTime: 30_000 });
}

/** The external storage with its last check. */
export function useCopyTarget() {
  return useQuery<CopyTargetView>({
    queryKey: [BACKUPS_KEY, 'copy-target'], queryFn: () => api.get('/admin/backups/settings/copy-target'),
    // a move copies for hours: its progress and its end show without a reload
    refetchInterval: (q) => (moveLive(q.state.data?.main) ? 4_000 : false),
  });
}

/** Text of a failed request: the page's own text for a known code, else what the server says. */
export function useErrorText(): (err: unknown) => string {
  const t = useT();
  return (err) => {
    const key = restoreErrorKey(err instanceof ApiError ? err.code : undefined);
    const text = key ? t(key) : '{';
    return text.includes('{') ? errorMessage(err) : text; // texts with placeholders belong to the guided restore
  };
}

/** A write of this page: success text, everything on the page is loaded again, errors as a toast. */
export function useBackupWrite<V, R = unknown>(write: (vars: V) => Promise<R>, done?: (result: R, vars: V) => string | void) {
  const qc = useQueryClient();
  const errorText = useErrorText();
  return useMutation({
    mutationFn: write,
    onSuccess: (r, vars) => { const text = done?.(r, vars); if (text) toast.success(text); },
    onError: (err: Error) => toast.error(errorText(err)),
    onSettled: () => qc.invalidateQueries({ queryKey: [BACKUPS_KEY] }),
  });
}

const deleteArchive = (key: string) => api.delete(`/admin/backups/archive?key=${encodeURIComponent(key)}`);

/** Loads the list of stored files again (never from the cache: it decides what is deleted). */
export function useFreshArchiveKeys(): () => Promise<string[]> {
  const qc = useQueryClient();
  return async () => (await qc.fetchQuery({ queryKey: [BACKUPS_KEY, 'list'], queryFn: fetchArchives, staleTime: 0 })).map((o) => o.key);
}

/** Deletes one after the other and stops at the first refusal (e.g. the storage does not delete a file). */
// shortcut: one request per archive (API limit 3000 per user in 15 min; a stopped delete can be repeated), use a server-side delete of the whole run above that
export async function deleteArchives(keys: readonly string[]): Promise<void> {
  for (const k of keys) await deleteArchive(k);
}

// ─── Formats ────────────────────────────────────────────────────────────────

const DAY_KEYS = { today: 'bsc_today', tomorrow: 'bsc_tomorrow', yesterday: 'bsc_yesterday' } as const;

export interface Fmt {
  date: (iso: string | null) => string;
  /** "Heute, 03:01"; other days as `date`. */
  when: (iso: string) => string;
  /** Calendar day (`2026-12-26`, UTC). */
  day: (day: string) => string;
  month: (month: string) => string;
  bytes: (n: number | string | null) => string;
  duration: (ms: number | null) => string;
}

export function useFmt(): Fmt {
  const t = useT();
  const locale = useLanguageStore((s) => s.lang) === 'de' ? 'de-DE' : 'en-GB';
  const date = (iso: string | null) => (iso ? new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : '—');
  return {
    date,
    when: (iso) => {
      const at = new Date(iso);
      const day = relativeDay(at);
      return day ? fill(t('bkp_day_at'), { day: t(DAY_KEYS[day]), time: at.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) }) : date(iso);
    },
    day: (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString(locale, { dateStyle: 'long', timeZone: 'UTC' }),
    month: (month) => new Date(`${month}-01T00:00:00Z`).toLocaleDateString(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }),
    bytes: (value) => {
      let n = value === null ? NaN : Number(value);
      if (!Number.isFinite(n) || n < 0) return '—';
      let i = 0;
      while (n >= 1024 && i < 4) { n /= 1024; i++; }
      return `${n.toLocaleString(locale, { maximumFractionDigits: i ? 1 : 0 })} ${['B', 'KB', 'MB', 'GB', 'TB'][i]}`;
    },
    duration: (ms) => {
      if (ms === null || ms < 0) return '—';
      const s = Math.round(ms / 1000);
      return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
    },
  };
}

// ─── State (always icon + text) ─────────────────────────────────────────────

export const TONE_TEXT: Record<Tone, string> = {
  ok: 'text-success-fg', warn: 'text-warning-fg', error: 'text-danger-fg', info: 'text-info-fg', muted: 'text-fg-muted',
};
export const TONE_BOX: Record<Tone, string> = {
  ok: 'border-success-line bg-success-bg text-success-fg', warn: 'border-warning-line bg-warning-bg text-warning-fg',
  error: 'border-danger-line bg-danger-bg text-danger-fg', info: 'border-info-line bg-info-bg text-info-fg',
  muted: 'border-line bg-surface-2 text-fg-muted',
};

export function ToneIcon({ tone, size = 14 }: { tone: Tone; size?: number }) {
  const Icon = tone === 'ok' ? CheckCircle2 : tone === 'warn' ? AlertCircle : tone === 'error' ? XCircle : tone === 'info' ? Loader2 : Clock;
  return <Icon size={size} aria-hidden="true" className={`shrink-0 ${tone === 'info' ? 'animate-spin motion-reduce:animate-none' : ''}`} />;
}

export function StateText({ label }: { label: Label }) {
  const t = useT();
  return <span className={`inline-flex items-center gap-1.5 ${TONE_TEXT[label.tone]}`}><ToneIcon tone={label.tone} />{t(label.key)}</span>;
}

export function Notice({ tone, action, children }: { tone: Exclude<Tone, 'ok'>; action?: ReactNode; children: ReactNode }) {
  return (
    <div role={tone === 'error' ? 'alert' : 'status'} className={`flex flex-wrap items-start gap-2 rounded border px-3 py-2 text-sm ${TONE_BOX[tone]}`}>
      {tone === 'info' ? <Info size={16} className="mt-0.5 shrink-0" aria-hidden="true" /> : <span className="mt-0.5"><ToneIcon tone={tone} size={16} /></span>}
      <div className="min-w-0 flex-1">{children}</div>
      {action}
    </div>
  );
}

/** A failed query says so and offers to load again. */
export function LoadError({ onRetry }: { onRetry: () => void }) {
  const t = useT();
  return (
    <Notice tone="error" action={<button type="button" className="underline hover:no-underline" onClick={onRetry}>{t('bkp_retry_load')}</button>}>
      {t('bkp_load_failed')}
    </Notice>
  );
}

// ─── Anchors ────────────────────────────────────────────────────────────────

export const scheduleCardId = (id: string): string => `bk-ret-${id}`;

// ─── Actions of a stored archive ────────────────────────────────────────────

/** Restore / download (mailbox content: action backupMailboxData) and delete (servers write). */
export function ArchiveActions(props: {
  name: string;
  /** API path of the download. */
  download?: { path: string; file: string };
  onRestore?: () => void;
  onDelete?: () => void;
  deleteLabel: string;
  busy?: boolean;
}) {
  const t = useT();
  const { download, onRestore, onDelete } = props;
  const startDownload = async (d: { path: string; file: string }) => {
    try {
      // `.enc` objects are decrypted by the server — the file is the plaintext archive (incremental: a ZIP)
      await downloadFileNamed(d.path, d.file, contentDispositionName);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('arx_bk_download_failed'));
    }
  };
  return (
    <>
      {onRestore && (
        <Can action="backupMailboxData">
          <button type="button" className={ICON_BTN} onClick={onRestore} title={t('arx_bk_restore_backup')} aria-label={`${t('arx_bk_restore_backup')}: ${props.name}`}>
            <RotateCcw size={16} aria-hidden="true" />
          </button>
        </Can>
      )}
      {download && (
        <Can action="backupMailboxData">
          <button type="button" className={ICON_BTN} onClick={() => void startDownload(download)} title={t('arx_bk_download')} aria-label={`${t('arx_bk_download')}: ${props.name}`}>
            <HardDriveDownload size={16} aria-hidden="true" />
          </button>
        </Can>
      )}
      {onDelete && (
        <Can area="servers" access="write">
          <button type="button" className={`${ICON_BTN} hover:text-danger-fg`} onClick={onDelete} disabled={props.busy} title={props.deleteLabel} aria-label={`${props.deleteLabel}: ${props.name}`}>
            <Trash2 size={16} aria-hidden="true" />
          </button>
        </Can>
      )}
    </>
  );
}

export const archiveDownload = (key: string) => ({
  path: `/admin/backups/archive/download?key=${encodeURIComponent(key)}`, file: backupFileName(key),
});

/** Asks, then deletes one stored archive file. */
export function useDeleteArchive() {
  const t = useT();
  const confirm = useConfirm();
  const remove = useBackupWrite((key: string) => deleteArchive(key), () => t('arx_bk_archive_deleted'));
  return {
    busy: remove.isPending,
    ask: async (key: string) => {
      if (await confirm({
        title: t('arx_bk_archive_delete_title'), message: t('arx_bk_archive_delete_msg').replace('{key}', key), confirmLabel: t('action_delete'),
      })) remove.mutate(key);
    },
  };
}
