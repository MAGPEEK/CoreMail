import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { SaveBar } from '../components/SaveBar.js';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges.js';
import { errorMessage } from '../lib/errors.js';
import { Modal } from '../components/Modal.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { Tabs, type TabItem } from '../components/Tabs.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import type { TranslationKey } from '../i18n/translations.js';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  HardDriveDownload, Play, RefreshCw, Upload, AlertCircle, CheckCircle2,
  Loader2, Clock, Database, X, User as UserIcon, CalendarClock, Plus, Trash2,
  Pencil, PauseCircle, Archive, ListChecks, KeyRound, RotateCcw, ShieldCheck, MinusCircle, Info,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { api, downloadFileNamed } from '../api/client.js';
import { backupFileName, contentDispositionName } from '../lib/backupNames.js';
import {
  restoreSources, sourceLabel, restoreFolderPreview, restoreFormError, restoreRequestBody, uploadQuery, restoreSummary, withRestoreConfirmations, confirmationQuery,
  jobScopeLabel, canRestoreJob, canDownloadJob, scheduleStatusLabel, describeCron, needsRecommendedSetup, backupCoverage,
  archiveKeyInfo, type RestoreSource, type RestoreMode, type CoverageState,
} from '../lib/backupRestore.js';
import { useT } from '../i18n/useT.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useAccessStore } from '../store/access.js';
import { backupCapabilities } from '../lib/permissions.js';
import { Can } from '../components/Can.js';
import { DataTable, type Column } from '../components/DataTable.js';

/**
 * v3.18.28 BackupsPage v3 — tab-based UI with:
 * - Tab "Backup Jobs" (status log with delete + download via stream proxy)
 * - Tab "Quick Actions" (full backup + mailbox backup)
 * - Tab "Schedules" (cron CRUD with dropdown editor)
 * - Tab "Archive" (formerly S3 snapshots, renamed)
 * - Tab "Restore" (MBOX import)
 *
 * Fixes:
 * - "S3 snapshots" → "Backup archive" (avoid AWS term)
 * - Backup jobs can be deleted
 * - Download works (stream proxy via api-gateway)
 * - Cron editor with weekday/hour/minute dropdowns (instead of free text)
 *
 * 9.1: COMPLIANCE_MANAGEMENT (action backupMailboxData, no 'servers' area) opens
 * this page too and sees only the mailbox-data parts: jobs list + download,
 * per-mailbox backup, archive list + download, restore. Schedules, the full
 * backup and every delete stay with 'servers' (lib/permissions.ts backupCapabilities).
 *
 * 9.3: "Wiederherstellen" restores STORED archives (archive / job row → restore,
 * encrypted archives decrypted server-side) and uploaded ZIP/MBOX files as a job
 * (into "Wiederhergestellt <Datum>", the original folders or one folder; duplicates
 * skipped). "Zeitpläne" shows what the automation covers and offers
 * "Empfohlene Sicherung einrichten" (nightly system + full backup). Pure logic:
 * lib/backupRestore.ts.
 */

type JobStatus =
  | 'PENDING' | 'SCHEDULED' | 'PROCESSING' | 'RUNNING' | 'RETRYING'
  | 'COMPLETED' | 'FAILED' | 'ABORTED' | 'EXPIRED';

interface BackupJob {
  id: string;
  userId: string | null;
  scope: string;
  format: string;
  status: JobStatus;
  progress: number;
  downloadUrl: string | null;
  expiresAt: string | null;
  errorMsg: string | null;
  errorClass: string | null;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  sizeBytes: string | null;
  messageCount: number | null;
  triggeredBy: string;
  createdAt: string;
  /** 10.13: export evidence — optional case reference and the archive's SHA-256 */
  caseReference?: string | null;
  sha256?: string | null;
  /** 9.3: restore counts / heartbeat / target folder */
  progressMeta?: unknown;
}

interface BackupSchedule {
  id: string;
  name: string;
  cron: string;
  enabled: boolean;
  scope: string;
  format: string;
  targetUserId: string | null;
  retentionDays: number;
  lastRunAt: string | null;
  lastStatus: string | null;
  createdAt: string;
}

interface UserItem { id: string; email: string; displayName: string | null }
interface EncryptionState { encrypted: boolean; keySource: 'env' | 'derived' | null; keyId?: string; decryptKeys?: number; error?: string }
interface S3BackupObject { key: string; size: number; lastModified: string }
// 10.13: GET /admin/backups/object-lock (backup-service upload/object-lock.ts)
type LockMode = 'GOVERNANCE' | 'COMPLIANCE';
interface ObjectLockSettings { enabled: boolean; mode: LockMode; days: number }
interface ObjectLockState {
  settings: ObjectLockSettings;
  bucket: { available: true } | { available: false; reason: 'not-enabled' | 'unreachable'; detail?: string };
}

const STATUS_LABEL: Record<string, { label: TranslationKey; color: string; icon: React.ReactNode }> = {
  PENDING:    { label: 'arx_bk_st_pending',   color: 'text-fg-subtle',  icon: <Clock      size={13} /> },
  SCHEDULED:  { label: 'arx_bk_st_scheduled', color: 'text-info-fg',icon: <CalendarClock size={13} /> },
  PROCESSING: { label: 'arx_bk_st_running',   color: 'text-info-fg',  icon: <Loader2    size={13} className="animate-spin" /> },
  RUNNING:    { label: 'arx_bk_st_running',   color: 'text-info-fg',  icon: <Loader2    size={13} className="animate-spin" /> },
  RETRYING:   { label: 'arx_bk_st_retrying',  color: 'text-warning-fg', icon: <RefreshCw  size={13} className="animate-spin" /> },
  COMPLETED:  { label: 'arx_bk_st_completed', color: 'text-success-fg', icon: <CheckCircle2 size={13} /> },
  FAILED:     { label: 'arx_bk_st_failed',    color: 'text-danger-fg',   icon: <AlertCircle size={13} /> },
  ABORTED:    { label: 'arx_bk_st_aborted',   color: 'text-fg-subtle',  icon: <X          size={13} /> },
  EXPIRED:    { label: 'arx_bk_st_expired',   color: 'text-fg-subtle',  icon: <Clock      size={13} /> },
};

/** Tab label: icon, text and an optional count badge. */
function tabLabel(icon: ReactNode, text: string, badge?: number) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      {icon}{text}
      {badge !== undefined && badge > 0 && <span className="ml-1 px-1.5 py-0.5 text-[10px] rounded-full bg-surface-3 text-fg-muted">{badge}</span>}
    </span>
  );
}

function fmtBytes(n: number | string | null): string {
  if (n === null || n === undefined) return '—';
  const num = typeof n === 'string' ? Number(n) : n;
  if (!isFinite(num) || num < 0) return '—';
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtDate(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
}

function fmtDuration(ms: number | null): string {
  if (!ms || ms < 0) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const min = Math.floor(ms / 60_000);
  const sec = Math.round((ms % 60_000) / 1000);
  return `${min}m ${sec}s`;
}

type Tab = 'jobs' | 'actions' | 'schedules' | 'archive' | 'restore';

export function BackupsPage() {
  const t = useT();
  const confirm = useConfirm();
  const { can, canAction } = usePermissions();
  const caps = backupCapabilities(useAccessStore((s) => s.areas), useAccessStore((s) => s.actions));
  const role = useAccessStore((s) => s.role);
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>('jobs');
  const [scheduleEditor, setScheduleEditor] = useState<Partial<BackupSchedule> | null>(null);
  // 9.3: archive preselected for the restore tab (archive / jobs row → "Wiederherstellen")
  const [restoreKey, setRestoreKey] = useState<string | null>(null);
  const openRestore = (key: string) => { setRestoreKey(key); setTab('restore'); };

  const { data: jobsData = [], isLoading: jobsLoading, isFetching: jobsFetching, refetch: refetchJobs } = useQuery<BackupJob[]>({
    queryKey: ['admin-backups-jobs'],
    queryFn:  () => api.get<BackupJob[]>('/admin/backups/jobs?limit=50'),
    refetchInterval: (q) => {
      const data = q.state.data as BackupJob[] | undefined;
      return data?.some((j) => ['RUNNING', 'PROCESSING', 'PENDING', 'RETRYING'].includes(j.status)) ? 3_000 : 60_000;
    },
  });

  const { data: s3Data = [] } = useQuery<S3BackupObject[]>({
    queryKey: ['admin-backups-s3'],
    queryFn:  () => api.get<S3BackupObject[]>('/admin/backups/list?limit=50'),
    staleTime: 60_000,
  });

  const { data: schedules = [], isSuccess: schedulesLoaded } = useQuery<BackupSchedule[]>({
    queryKey: ['admin-backups-schedules'],
    queryFn:  () => api.get<BackupSchedule[]>('/admin/backups/schedules'),
    staleTime: 30_000,
    enabled: caps.operations, // 9.1: COMPLIANCE_MANAGEMENT has no schedules (403)
  });

  // 9.1.x: key state of the backup encryption (servers read; never the key itself)
  const { data: encryption } = useQuery<EncryptionState>({
    queryKey: ['admin-backups-encryption'],
    queryFn:  () => api.get<EncryptionState>('/admin/backups/encryption'),
    staleTime: 5 * 60_000,
    enabled: caps.operations,
    meta: { silentError: true },
  });

  const { data: users = [] } = useQuery<UserItem[]>({
    queryKey: ['admin-backups-users'],
    queryFn:  () => api.get<UserItem[]>('/admin/backups/users'),
    staleTime: 5 * 60_000,
  });

  // ─── Mutations ────────────────────────────────────────────────────────────
  const triggerFullBackup = useMutation({
    mutationFn: () => api.post<{ jobId: string }>('/admin/backups/full', {}),
    onSuccess: (r) => {
      toast.success(t('arx_bk_full_started').replace('{id}', r.jobId.slice(0, 8)));
      void qc.invalidateQueries({ queryKey: ['admin-backups-jobs'] });
      setTab('jobs');
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const triggerMailboxBackup = useMutation({
    mutationFn: (vars: { userId: string; format: 'zip' | 'mbox'; caseReference: string }) =>
      api.post<{ jobId: string; userEmail: string }>(`/admin/backups/mailbox/${vars.userId}`, {
        format: vars.format, ...(vars.caseReference.trim() ? { caseReference: vars.caseReference.trim() } : {}),
      }),
    onSuccess: (r) => {
      toast.success(t('arx_bk_mailbox_started').replace('{email}', r.userEmail));
      void qc.invalidateQueries({ queryKey: ['admin-backups-jobs'] });
      setTab('jobs');
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const deleteJob = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/backups/jobs/${id}`),
    onSuccess: () => {
      toast.success(t('arx_bk_deleted'));
      void qc.invalidateQueries({ queryKey: ['admin-backups-jobs'] });
      void qc.invalidateQueries({ queryKey: ['admin-backups-s3'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  // v3.18.29: Delete archive object (DELETE by S3 key)
  const deleteArchive = useMutation({
    mutationFn: (key: string) => api.delete(`/admin/backups/archive?key=${encodeURIComponent(key)}`),
    onSuccess: () => {
      toast.success(t('arx_bk_archive_deleted'));
      void qc.invalidateQueries({ queryKey: ['admin-backups-s3'] });
      void qc.invalidateQueries({ queryKey: ['admin-backups-jobs'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  // v3.18.29: Archive object download (stream proxy by S3 key) — Bearer header + token refresh
  const downloadArchive = async (key: string) => {
    try {
      // v8.1: `.enc` objects are decrypted by the server — the file is the plaintext archive
      await downloadFileNamed(`/admin/backups/archive/download?key=${encodeURIComponent(key)}`, backupFileName(key), contentDispositionName);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('arx_bk_download_failed'));
    }
  };

  const createSchedule = useMutation({
    mutationFn: (s: Partial<BackupSchedule>) => api.post('/admin/backups/schedules', s),
    onSuccess: () => { toast.success(t('arx_bk_sched_created')); setScheduleEditor(null); void qc.invalidateQueries({ queryKey: ['admin-backups-schedules'] }); },
    onError: (err: Error) => toast.error(err.message),
  });
  const updateSchedule = useMutation({
    mutationFn: (vars: { id: string; data: Partial<BackupSchedule> }) =>
      api.put(`/admin/backups/schedules/${vars.id}`, vars.data),
    onSuccess: () => { toast.success(t('arx_bk_sched_updated')); setScheduleEditor(null); void qc.invalidateQueries({ queryKey: ['admin-backups-schedules'] }); },
    onError: (err: Error) => toast.error(err.message),
  });
  const deleteSchedule = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/backups/schedules/${id}`),
    onSuccess: () => { toast.success(t('arx_bk_sched_deleted')); void qc.invalidateQueries({ queryKey: ['admin-backups-schedules'] }); },
    onError: (err: Error) => toast.error(err.message),
  });
  const runScheduleNow = useMutation({
    mutationFn: (id: string) => api.post(`/admin/backups/schedules/${id}/run-now`, {}),
    onSuccess: () => { toast.success(t('arx_bk_sched_triggered')); void qc.invalidateQueries({ queryKey: ['admin-backups-jobs'] }); setTab('jobs'); },
    onError: (err: Error) => toast.error(err.message),
  });
  // 9.3: "Empfohlene Sicherung einrichten" — explicit one click, never silently
  const setupRecommended = useMutation({
    mutationFn: () => api.post<{ created: BackupSchedule[] }>('/admin/backups/schedules/recommended', {}),
    onSuccess: (r) => {
      toast.success(r.created.length ? t('arx_bk_recommended_created').replace('{n}', String(r.created.length)) : t('arx_bk_recommended_exists'));
      void qc.invalidateQueries({ queryKey: ['admin-backups-schedules'] });
      setTab('schedules');
    },
    onError: (err: Error) => toast.error(err.message),
  });

  // 9.3: restorable mailbox archives (archive objects ∪ completed jobs)
  const sources = useMemo(() => restoreSources(s3Data, jobsData, users), [s3Data, jobsData, users]);
  const noAutomation = caps.operations && schedulesLoaded && !schedules.some((s) => s.enabled && s.scope === 'full');

  const userEmailById = (id: string | null): string => {
    if (!id) return '—';
    const u = users.find((x) => x.id === id);
    return u?.email ?? id.slice(0, 8);
  };

  // Download via Authorization header (no direct href — backend needs Bearer)
  const downloadJob = async (jobId: string, filenameHint?: string) => {
    try {
      await downloadFileNamed(
        `/admin/backups/download/${encodeURIComponent(jobId)}`,
        backupFileName(filenameHint, `backup-${jobId.slice(0, 8)}.bin`),
        contentDispositionName,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('arx_bk_download_failed'));
    }
  };

  const askDeleteJob = async (j: BackupJob) => {
    if (!(await confirm({ title: t('arx_bk_job_delete_title').replace('{date}', fmtDate(j.createdAt)), message: t('arx_bk_job_delete_msg'), confirmLabel: t('action_delete') }))) return;
    deleteJob.mutate(j.id);
  };
  const askDeleteSchedule = async (s: BackupSchedule) => {
    if (!(await confirm({ title: t('arx_bk_sched_delete_title').replace('{name}', s.name), message: t('arx_bk_sched_delete_msg'), confirmLabel: t('action_delete') }))) return;
    deleteSchedule.mutate(s.id);
  };
  const askDeleteArchive = async (key: string) => {
    if (!(await confirm({ title: t('arx_bk_archive_delete_title'), message: t('arx_bk_archive_delete_msg').replace('{key}', key), confirmLabel: t('action_delete') }))) return;
    deleteArchive.mutate(key);
  };

  const jobColumns: Column<BackupJob>[] = [
    {
      key: 'created', header: t('bk_col_created'), sortValue: (j) => new Date(j.createdAt), className: 'whitespace-nowrap text-xs text-fg-muted',
      cell: (j) => fmtDate(j.createdAt),
    },
    {
      key: 'scope', header: t('bk_col_scope'), sortValue: (j) => `${j.scope} ${j.userId ? userEmailById(j.userId) : ''}`, className: 'text-xs',
      cell: (j) => (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-surface-2 rounded text-fg-muted">
          {jobScopeLabel(j.scope)}{j.userId ? ` · ${userEmailById(j.userId)}` : ''}{j.caseReference ? ` · ${j.caseReference}` : ''}
        </span>
      ),
    },
    { key: 'format', header: t('bk_col_format'), sortValue: (j) => j.format, className: 'uppercase text-xs text-fg-muted', cell: (j) => j.format },
    { key: 'trigger', header: t('bk_col_trigger'), sortValue: (j) => j.triggeredBy, className: 'text-xs text-fg-subtle', cell: (j) => j.triggeredBy },
    {
      key: 'status', header: t('bk_col_status'), sortValue: (j) => j.status,
      cell: (j) => {
        const st = STATUS_LABEL[j.status];
        return (
          <div className={`${st?.color ?? 'text-fg-subtle'} text-xs`}>
            <span className="inline-flex items-center gap-1.5">{st?.icon} {st ? t(st.label) : j.status}</span>
            {(j.status === 'RUNNING' || j.status === 'PROCESSING') && j.progress > 0 && (
              <div className="mt-1 w-20 h-1.5 bg-surface-3 rounded-full overflow-hidden" role="progressbar"
                aria-valuenow={j.progress} aria-valuemin={0} aria-valuemax={100}>
                <div className="h-full bg-accent transition-all" style={{ width: `${j.progress}%` }} />
              </div>
            )}
            {j.scope === 'restore' && restoreSummary(j.progressMeta) && (
              <div className="text-[10px] text-fg-muted mt-1">{restoreSummary(j.progressMeta)}</div>
            )}
            {j.errorMsg && (
              <div className="text-[10px] text-danger-fg mt-1" title={j.errorMsg}>
                {j.errorClass ? `[${j.errorClass}] ` : ''}{j.errorMsg.slice(0, 40)}{j.errorMsg.length > 40 ? '…' : ''}
              </div>
            )}
          </div>
        );
      },
    },
    { key: 'duration', header: t('bk_col_duration'), sortValue: (j) => j.durationMs, className: 'text-xs text-fg-muted', cell: (j) => fmtDuration(j.durationMs) },
    {
      key: 'size', header: t('bk_col_size'), sortValue: (j) => (j.sizeBytes === null ? null : Number(j.sizeBytes)),
      headerClassName: 'text-right', className: 'text-right text-xs text-fg-muted', cell: (j) => fmtBytes(j.sizeBytes),
    },
    {
      key: 'mails', header: t('arx_bk_col_mails'), sortValue: (j) => j.messageCount,
      headerClassName: 'text-right', className: 'text-right text-xs text-fg-muted', cell: (j) => j.messageCount ?? '—',
    },
    {
      key: 'actions', header: t('mbox_col_actions'), srOnlyHeader: true,
      cell: (j) => (
        <div className="flex items-center justify-end gap-1">
          {canRestoreJob(j) && (
            // 9.3: restore this archive (mailbox content: action backupMailboxData)
            <Can action="backupMailboxData">
              <button
                onClick={() => openRestore(j.downloadUrl!)}
                className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded"
                title={t('arx_bk_restore')} aria-label={t('arx_bk_restore_backup')}
              >
                <RotateCcw size={13} />
              </button>
            </Can>
          )}
          {j.status === 'COMPLETED' && j.downloadUrl && canDownloadJob(role, j) && (
            // mailbox content: ORGANIZATION_MANAGEMENT / COMPLIANCE_MANAGEMENT only (action backupMailboxData);
            // 9.3: system dumps ORGANIZATION_MANAGEMENT only
            <Can action="backupMailboxData">
              <button
                onClick={() => void downloadJob(j.id, j.downloadUrl ?? undefined)}
                className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded"
                title={t('arx_bk_download')} aria-label={t('arx_bk_download')}
              >
                <HardDriveDownload size={13} />
              </button>
            </Can>
          )}
          <Can area="servers" access="write">
            <button
              onClick={() => void askDeleteJob(j)}
              disabled={deleteJob.isPending}
              className="p-1.5 text-fg-subtle hover:text-danger-fg hover:bg-danger-bg rounded disabled:opacity-50"
              title={t('arx_bk_job_delete')} aria-label={t('arx_bk_job_delete')}
            >
              <Trash2 size={13} />
            </button>
          </Can>
        </div>
      ),
    },
  ];

  return (
    <div className={`${PAGE_CLASS} space-y-4`}>
      <PageHeader titleKey="nav_backups" description={t('arx_bk_desc')} action={
        <button
          type="button"
          onClick={() => { void refetchJobs(); toast.success(t('arx_bk_refreshed')); }}
          disabled={jobsLoading}
          className="btn-secondary"
        >
          <RefreshCw size={14} className={jobsLoading ? 'animate-spin' : ''} aria-hidden="true" />
          {t('action_refresh')}
        </button>
      } />

      {encryption && (
        encryption.encrypted ? (
          <div role="status" className={`flex items-start gap-2 px-3 py-2 rounded border text-xs ${encryption.keySource === 'env' ? 'border-success-line bg-success-bg text-success-fg' : 'border-warning-line bg-warning-bg text-warning-fg'}`}>
            <KeyRound size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              {t('arx_bk_enc_on')} <code className="font-mono">{encryption.keyId?.slice(0, 8)}</code>).{' '}
              {encryption.keySource === 'env' ? t('arx_bk_enc_env') : t('arx_bk_enc_derived')}
            </span>
          </div>
        ) : (
          <div role="alert" className="flex items-start gap-2 px-3 py-2 rounded border border-danger-line bg-danger-bg text-danger-fg text-xs">
            <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
            <span>{t('arx_bk_enc_missing')}: {encryption.error}</span>
          </div>
        )
      )}

      {/* 9.3: no nightly full backup configured — say so instead of implying one exists */}
      {noAutomation && (
        <div role="status" className="flex items-start gap-2 px-3 py-2 rounded border border-warning-line bg-warning-bg text-warning-fg text-xs">
          <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
          <span className="flex-1">
            {t('arx_bk_no_automation')}
          </span>
          {caps.manage ? (
            <button onClick={() => setupRecommended.mutate()} disabled={setupRecommended.isPending}
              className="shrink-0 underline hover:no-underline disabled:opacity-50">
              {t('arx_bk_setup_recommended')}
            </button>
          ) : (
            <button onClick={() => setTab('schedules')} className="shrink-0 underline hover:no-underline">{t('arx_bk_view_schedules')}</button>
          )}
        </div>
      )}

      <Tabs label={t('nav_backups')} active={tab} onSelect={setTab} tabs={[
        { id: 'jobs', label: tabLabel(<ListChecks size={14} aria-hidden="true" />, t('arx_bk_tab_jobs'), jobsData.length) },
        ...((caps.manage || caps.mailboxData) ? [{ id: 'actions', label: tabLabel(<Play size={14} aria-hidden="true" />, t('arx_bk_tab_actions')) } as TabItem<Tab>] : []),
        ...(caps.operations ? [{ id: 'schedules', label: tabLabel(<CalendarClock size={14} aria-hidden="true" />, t('arx_bk_tab_schedules'), schedules.length) } as TabItem<Tab>] : []),
        { id: 'archive', label: tabLabel(<Archive size={14} aria-hidden="true" />, t('arx_bk_tab_archive'), s3Data.length) },
        ...(canAction('backupMailboxData') ? [{ id: 'restore', label: tabLabel(<RotateCcw size={14} aria-hidden="true" />, t('arx_bk_restore')) } as TabItem<Tab>] : []),
      ]}>

      {/* TAB: Jobs — client-side list (API returns the newest 50 jobs) */}
      {tab === 'jobs' && (
        <DataTable<BackupJob>
          caption={t('arx_bk_jobs')}
          rows={jobsData}
          columns={jobColumns}
          rowKey={(j) => j.id}
          loading={jobsLoading}
          initialSort={{ key: 'created', dir: 'desc' }}
          search={{ text: (j) => [j.scope, j.format, j.status, j.triggeredBy, j.userId ? userEmailById(j.userId) : null, j.errorMsg] }}
          selectable={can('servers', 'write')}
          emptyText={
            <span className="inline-flex flex-col items-center gap-2">
              <ListChecks size={32} className="opacity-50" aria-hidden="true" />
              {t('arx_bk_no_jobs')}
              <Can area="servers" access="write" mode="hide">
                <button onClick={() => setTab('actions')} className="text-accent-fg hover:underline text-sm">→ {t('arx_bk_first_backup')}</button>
              </Can>
            </span>
          }
          toolbar={({ selectedRows, clearSelection }) => (
            <>
              <Can area="servers" access="write">
                <button onClick={() => setTab('actions')} className="btn-primary flex items-center gap-1.5">
                  <Play size={14} aria-hidden="true" /> {t('tb_new')}
                </button>
              </Can>
              <Can area="servers" access="write">
                <button
                  className="btn-secondary flex items-center gap-1.5 text-xs text-danger-fg disabled:opacity-40"
                  disabled={selectedRows.length === 0 || deleteJob.isPending}
                  onClick={async () => {
                    if (!(await confirm({ title: t('arx_bk_jobs_delete_title').replace('{n}', String(selectedRows.length)), message: t('arx_bk_jobs_delete_msg'), confirmLabel: t('action_delete') }))) return;
                    void Promise.allSettled(selectedRows.map((j) => deleteJob.mutateAsync(j.id))).then(clearSelection);
                  }}>
                  <Trash2 size={13} aria-hidden="true" /> {t('tb_delete')}
                </button>
              </Can>
              <button onClick={() => void refetchJobs()} className="btn-secondary flex items-center gap-1.5 text-xs">
                <RefreshCw size={13} className={jobsFetching ? 'animate-spin' : ''} aria-hidden="true" /> {t('tb_refresh')}
              </button>
            </>
          )}
        />
      )}

      {/* TAB: Quick actions */}
      {tab === 'actions' && (caps.manage || caps.mailboxData) && (
        <ActionsTab
          showFullBackup={caps.manage}
          users={users}
          onFullBackup={() => triggerFullBackup.mutate()}
          fullPending={triggerFullBackup.isPending}
          onMailboxBackup={(uid, fmt, caseReference) => triggerMailboxBackup.mutate({ userId: uid, format: fmt, caseReference })}
          mailboxPending={triggerMailboxBackup.isPending}
        />
      )}

      {/* TAB: Schedules */}
      {tab === 'schedules' && caps.operations && (
        <div className="space-y-3">
          <AutomationPanel
            schedules={schedules}
            onSetup={() => setupRecommended.mutate()}
            setupPending={setupRecommended.isPending}
          />
          <div className="flex justify-end">
            <Can area="servers" access="write">
            <button
              onClick={() => setScheduleEditor({ name: '', cron: '0 2 * * *', scope: 'full', format: 'zip', retentionDays: 30, enabled: true })}
              className="text-xs px-3 py-1.5 bg-accent text-white rounded hover:bg-accent/90 flex items-center gap-1.5"
            >
              <Plus size={12} /> {t('arx_bk_sched_new')}
            </button>
            </Can>
          </div>
          <div className="bg-surface border border-line rounded overflow-hidden">
            {schedules.length === 0 ? (
              <div className="p-12 text-center text-fg-subtle">
                <CalendarClock size={32} className="mx-auto mb-2 opacity-50" />
                <p className="text-sm">{t('arx_bk_no_schedules')}</p>
              </div>
            ) : (
              <table className="w-full text-sm">
                <thead className="bg-surface-2 text-xs uppercase text-fg-subtle">
                  <tr>
                    <th className="px-4 py-2 text-left font-medium">{t('arx_rt_name')}</th>
                    <th className="px-4 py-2 text-left font-medium">{t('arx_bk_col_when')}</th>
                    <th className="px-4 py-2 text-left font-medium">{t('bk_col_scope')}</th>
                    <th className="px-4 py-2 text-left font-medium">{t('arx_active')}</th>
                    <th className="px-4 py-2 text-left font-medium">{t('arx_rt_last_run')}</th>
                    <th className="px-4 py-2 text-left font-medium">{t('arx_col_status')}</th>
                    <th className="px-4 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {schedules.map((s) => (
                    <tr key={s.id} className="hover:bg-surface-2">
                      <td className="px-4 py-2 font-medium text-fg">{s.name}</td>
                      <td className="px-4 py-2 text-xs text-fg-muted">
                        <div>{describeCron(s.cron)}</div>
                        <div className="font-mono text-[10px] text-fg-subtle">{s.cron}</div>
                      </td>
                      <td className="px-4 py-2 text-fg-muted text-xs">
                        {s.scope === 'full' ? t('arx_bk_scope_full') : s.scope === 'system' ? t('arx_bk_scope_system') : t('arx_bk_scope_user').replace('{email}', userEmailById(s.targetUserId))}
                        {s.scope !== 'system' ? ` · ${s.format}` : ''} · {t('arx_rt_days').replace('{n}', String(s.retentionDays))}
                      </td>
                      <td className="px-4 py-2">
                        {s.enabled ? <CheckCircle2 size={14} className="text-success-fg" /> : <PauseCircle size={14} className="text-fg-subtle" />}
                      </td>
                      <td className="px-4 py-2 text-xs text-fg-subtle">{fmtDate(s.lastRunAt)}</td>
                      <td className={`px-4 py-2 text-xs ${TONE_CLASS[scheduleStatusLabel(s.lastStatus).tone]}`}>{scheduleStatusLabel(s.lastStatus).label}</td>
                      <td className="px-4 py-2">
                        <Can area="servers" access="write" mode="hide">
                        <div className="flex items-center justify-end gap-1">
                          <button aria-label={t('arx_bk_run_now')} onClick={() => runScheduleNow.mutate(s.id)} disabled={runScheduleNow.isPending}
                            className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded disabled:opacity-50" title={t('arx_bk_run_now')}>
                            <Play size={13} />
                          </button>
                          <button aria-label={t('action_edit')} onClick={() => setScheduleEditor(s)}
                            className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded" title={t('action_edit')}>
                            <Pencil size={13} />
                          </button>
                          <button aria-label={t('action_delete')} onClick={() => void askDeleteSchedule(s)}
                            disabled={deleteSchedule.isPending}
                            className="p-1.5 text-fg-subtle hover:text-danger-fg hover:bg-danger-bg rounded disabled:opacity-50" title={t('action_delete')}>
                            <Trash2 size={13} />
                          </button>
                        </div>
                        </Can>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {/* 10.13: S3 Object Lock (servers read; only ORGANIZATION_MANAGEMENT may change it) */}
      {tab === 'schedules' && caps.operations && <ObjectLockCard canWrite={role === 'ORGANIZATION_MANAGEMENT'} />}

      {/* TAB: Backup archive (formerly "S3 snapshots") */}
      {tab === 'archive' && (
        <div className="bg-surface border border-line rounded overflow-hidden">
          <div className="px-4 py-2 bg-surface-2 border-b border-line text-xs text-fg-muted">
            {(s3Data.length === 1 ? t('arx_bk_archive_count_one') : t('arx_bk_archive_count').replace('{n}', String(s3Data.length)))} {t('arx_bk_archive_note')}
          </div>
          {s3Data.length === 0 ? (
            <div className="p-12 text-center text-fg-subtle">
              <Archive size={32} className="mx-auto mb-2 opacity-50" />
              <p className="text-sm">{t('arx_bk_archive_empty')}</p>
            </div>
          ) : (
            <div className="max-h-[60vh] overflow-y-auto">
              <table className="w-full text-sm">
                <thead className="bg-surface-2 text-xs uppercase text-fg-subtle sticky top-0">
                  <tr>
                    <th className="px-4 py-2 text-left font-medium">{t('arx_bk_col_location')}</th>
                    <th className="px-4 py-2 text-right font-medium">{t('bk_col_size')}</th>
                    <th className="px-4 py-2 text-left font-medium">{t('arx_bk_col_modified')}</th>
                    <th className="px-4 py-2 text-right font-medium">{t('mbox_col_actions')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {s3Data.map((b) => (
                    <tr key={b.key} className="hover:bg-surface-2">
                      <td className="px-4 py-2 font-mono text-xs text-fg-muted truncate max-w-md" title={b.key}>{b.key}</td>
                      <td className="px-4 py-2 text-right text-fg-muted">{fmtBytes(b.size)}</td>
                      <td className="px-4 py-2 text-fg-muted">{fmtDate(b.lastModified)}</td>
                      <td className="px-4 py-2">
                        <div className="flex items-center justify-end gap-1">
                          {archiveKeyInfo(b.key).format !== null && (
                            <Can action="backupMailboxData">
                              <button aria-label={t('arx_bk_restore_backup')}
                                onClick={() => openRestore(b.key)}
                                className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded"
                                title={t('arx_bk_restore')}
                              >
                                <RotateCcw size={13} />
                              </button>
                            </Can>
                          )}
                          {canDownloadJob(role, { scope: '', downloadUrl: b.key }) && (
                          <Can action="backupMailboxData">
                            <button aria-label={t('arx_bk_download')}
                              onClick={() => void downloadArchive(b.key)}
                              className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded"
                              title={t('arx_bk_download')}
                            >
                              <HardDriveDownload size={13} />
                            </button>
                          </Can>
                          )}
                          {/* 9.1: deleting archive objects is 'servers' write only (API: DELETE /archive) */}
                          <Can area="servers" access="write">
                          <button aria-label={t('arx_bk_archive_delete')}
                            onClick={() => void askDeleteArchive(b.key)}
                            disabled={deleteArchive.isPending}
                            className="p-1.5 text-fg-subtle hover:text-danger-fg hover:bg-danger-bg rounded disabled:opacity-50"
                            title={t('arx_bk_archive_delete')}
                          >
                            <Trash2 size={13} />
                          </button>
                          </Can>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB: Restore */}
      {tab === 'restore' && canAction('backupMailboxData') && (
        <RestoreTab
          users={users}
          sources={sources}
          initialKey={restoreKey}
          onStarted={() => {
            setRestoreKey(null);
            void qc.invalidateQueries({ queryKey: ['admin-backups-jobs'] });
            setTab('jobs');
          }}
        />
      )}
      </Tabs>

      {/* Schedule-Editor */}
      {scheduleEditor && (
        <ScheduleEditorModal
          initial={scheduleEditor}
          users={users}
          onClose={() => setScheduleEditor(null)}
          onSave={(data) => {
            if (scheduleEditor.id) updateSchedule.mutate({ id: scheduleEditor.id, data });
            else createSchedule.mutate(data);
          }}
          saving={createSchedule.isPending || updateSchedule.isPending}
        />
      )}
    </div>
  );
}

// ─── Tab: Quick actions ─────────────────────────────────────────────────────
function ActionsTab(props: {
  /** 9.1: false for COMPLIANCE_MANAGEMENT (mailbox data only, no full backup) */
  showFullBackup: boolean;
  users: UserItem[];
  onFullBackup: () => void;
  fullPending: boolean;
  onMailboxBackup: (userId: string, format: 'zip' | 'mbox', caseReference: string) => void;
  mailboxPending: boolean;
}) {
  const t = useT();
  const [mailboxUserId, setMailboxUserId] = useState('');
  const [mailboxFormat, setMailboxFormat] = useState<'zip' | 'mbox'>('zip');
  const [caseReference, setCaseReference] = useState('');

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      {/* Full backup */}
      {props.showFullBackup && (
      <div className="bg-surface border border-line rounded p-5">
        <div className="flex items-start gap-3 mb-3">
          <Database size={20} className="text-accent-fg mt-0.5" />
          <div>
            <h3 className="text-sm font-semibold text-fg">{t('arx_bk_full_title')}</h3>
            <p className="text-xs text-fg-subtle mt-1">
              {t('arx_bk_full_desc')}
            </p>
          </div>
        </div>
        <button
          onClick={props.onFullBackup}
          disabled={props.fullPending}
          className="w-full flex items-center justify-center gap-1.5 px-4 py-2 text-sm bg-accent hover:bg-accent/90 text-white rounded disabled:opacity-50"
        >
          <Play size={14} />
          {props.fullPending ? t('arx_bk_starting') : t('arx_bk_full_start')}
        </button>
      </div>
      )}

      {/* Mailbox backup */}
      <div className="bg-surface border border-line rounded p-5">
        <div className="flex items-start gap-3 mb-3">
          <UserIcon size={20} className="text-accent-fg mt-0.5" />
          <div>
            <h3 className="text-sm font-semibold text-fg">{t('arx_bk_mailbox_title')}</h3>
            <p className="text-xs text-fg-subtle mt-1">
              {t('arx_bk_mailbox_desc')}
            </p>
          </div>
        </div>
        <div className="space-y-2">
          <div>
            <label htmlFor="bk-mailbox-user" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_bk_mailbox')}</label>
            <select
              id="bk-mailbox-user"
              value={mailboxUserId}
              onChange={(e) => setMailboxUserId(e.target.value)}
              className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg"
            >
              <option value="">{t('arx_bk_please_choose')}</option>
              {props.users.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.displayName ? `${u.displayName} — ${u.email}` : u.email}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="bk-mailbox-format" className="block text-xs font-medium text-fg-muted mb-1">{t('bk_col_format')}</label>
            <select
              id="bk-mailbox-format"
              value={mailboxFormat}
              onChange={(e) => setMailboxFormat(e.target.value as 'zip' | 'mbox')}
              className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg"
            >
              <option value="zip">{t('arx_bk_fmt_zip')}</option>
              <option value="mbox">{t('arx_bk_fmt_mbox')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="bk-mailbox-case" className="block text-xs font-medium text-fg-muted mb-1">{t('rte_case_reference')}</label>
            <input
              id="bk-mailbox-case"
              value={caseReference}
              maxLength={100}
              onChange={(e) => setCaseReference(e.target.value)}
              aria-describedby="bk-mailbox-case-hint"
              className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg"
            />
            <p id="bk-mailbox-case-hint" className="text-[11px] text-fg-subtle mt-1">{t('rte_case_reference_hint')}</p>
          </div>
          <Can action="backupMailboxData">
          <button
            onClick={() => props.onMailboxBackup(mailboxUserId, mailboxFormat, caseReference)}
            disabled={!mailboxUserId || props.mailboxPending}
            className="w-full flex items-center justify-center gap-1.5 px-4 py-2 text-sm bg-accent hover:bg-accent/90 text-white rounded disabled:opacity-50 mt-2"
          >
            <Play size={14} />
            {props.mailboxPending ? t('arx_bk_starting') : t('arx_bk_mailbox_start')}
          </button>
          </Can>
        </div>
      </div>
    </div>
  );
}

// ─── 10.13: S3 Object Lock card (Zeitpläne tab) ─────────────────────────────
function ObjectLockCard({ canWrite }: { canWrite: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const { data } = useQuery<ObjectLockState>({
    queryKey: ['admin-backups-object-lock'],
    queryFn: () => api.get<ObjectLockState>('/admin/backups/object-lock'),
    staleTime: 60_000,
    meta: { silentError: true },
  });
  const [form, setForm] = useState<ObjectLockSettings | null>(null);
  useEffect(() => { if (data) setForm(data.settings); }, [data]);
  const save = useMutation({
    mutationFn: (s: ObjectLockSettings) => api.put<ObjectLockState>('/admin/backups/object-lock', s),
    onSuccess: () => { toast.success(t('rte_lock_saved')); void qc.invalidateQueries({ queryKey: ['admin-backups-object-lock'] }); },
  });
  const dirty = !!data && !!form && (form.enabled !== data.settings.enabled || form.mode !== data.settings.mode || form.days !== data.settings.days);
  useUnsavedChanges(dirty);
  if (!data || !form) return null;
  const unavailable = !data.bucket.available;
  // enabling needs a lock-capable bucket; switching it off always works
  const locked = !canWrite || (unavailable && !data.settings.enabled);
  const daysValid = Number.isInteger(form.days) && form.days >= 1 && form.days <= 3650;
  return (
    <div className="bg-surface border border-line rounded p-5 mt-3 space-y-3">
      <div className="flex items-start gap-3">
        <ShieldCheck size={20} className="text-accent-fg mt-0.5" aria-hidden="true" />
        <div>
          <h3 className="text-sm font-semibold text-fg">{t('rte_lock_title')}</h3>
          <p className="text-xs text-fg-subtle mt-1">{t('rte_lock_desc')}</p>
        </div>
      </div>
      {!data.bucket.available && (
        <div role="status" className="flex items-start gap-2 px-3 py-2 rounded border border-warning-line bg-warning-bg text-warning-fg text-xs">
          <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
          <span>{t(data.bucket.reason === 'not-enabled' ? 'rte_lock_unavailable_not_enabled' : 'rte_lock_unavailable_unreachable')}</span>
        </div>
      )}
      {!canWrite && <p className="text-xs text-fg-subtle">{t('rte_lock_readonly')}</p>}
      <fieldset disabled={locked} className="space-y-3 disabled:opacity-60">
        <label className="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} className="accent-accent" />
          <span className="text-sm text-fg-muted">{t('rte_lock_enabled')}</span>
        </label>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label htmlFor="bk-lock-mode" className="block text-xs font-medium text-fg-muted mb-1">{t('rte_lock_mode')}</label>
            <select id="bk-lock-mode" value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value as LockMode })}
              className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg">
              <option value="GOVERNANCE">{t('rte_lock_mode_governance')}</option>
              <option value="COMPLIANCE">{t('rte_lock_mode_compliance')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="bk-lock-days" className="block text-xs font-medium text-fg-muted mb-1">{t('rte_lock_days')}</label>
            <input id="bk-lock-days" type="number" min={1} max={3650} value={form.days}
              onChange={(e) => setForm({ ...form, days: Number(e.target.value) })}
              className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg" />
          </div>
        </div>
        {form.enabled && form.mode === 'COMPLIANCE' && <p className="text-xs text-warning-fg">{t('rte_lock_compliance_warn')}</p>}
      </fieldset>
      {dirty && (
        <SaveBar count={1} saving={save.isPending} canWrite={canWrite && daysValid}
          error={save.error ? errorMessage(save.error) : null}
          onSave={() => save.mutate(form)} onDiscard={() => { save.reset(); setForm(data.settings); }} />
      )}
    </div>
  );
}

// ─── Tab: Restore (9.3: stored archives + uploaded files) ────────────────────
const MODE_OPTIONS: Array<{ value: RestoreMode; label: TranslationKey }> = [
  { value: 'subfolder', label: 'arx_bk_mode_subfolder' },
  { value: 'original', label: 'arx_bk_mode_original' },
  { value: 'folder', label: 'arx_bk_mode_folder' },
];

type FolderItem = { id: string; name: string; displayName: string };

function useUserFolders(userId: string, enabled: boolean) {
  return useQuery<FolderItem[]>({
    queryKey: ['admin-backups-user-folders', userId],
    queryFn: () => api.get(`/admin/backups/users/${encodeURIComponent(userId)}/folders`),
    enabled: enabled && !!userId,
  });
}

/** Restore mode radios + folder picker (shared by both restore forms). */
function ModePicker(props: {
  name: string; mode: RestoreMode; onMode: (m: RestoreMode) => void;
  folderId: string; onFolder: (id: string) => void; folders: FolderItem[]; folderPreview: string | null; disabled?: boolean;
}) {
  const t = useT();
  return (
    <fieldset className="space-y-1.5">
      <legend className="block text-xs font-medium text-fg-muted mb-1">{t('arx_bk_where')}</legend>
      {MODE_OPTIONS.map((o) => (
        <label key={o.value} className="flex items-start gap-2 text-sm text-fg-muted">
          <input type="radio" name={props.name} value={o.value} checked={props.mode === o.value}
            onChange={() => props.onMode(o.value)} className="mt-1" />
          <span>
            {t(o.label).replace('{folder}', o.value === 'subfolder' && props.folderPreview ? props.folderPreview : t('arx_bk_restored_folder'))}
          </span>
        </label>
      ))}
      {props.mode === 'folder' && (
        <select value={props.folderId} onChange={(e) => props.onFolder(e.target.value)} disabled={props.disabled}
          aria-label={t('arx_bk_target_folder')}
          className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg disabled:opacity-50">
          <option value="">{t('arx_bk_pick_target_folder')}</option>
          {props.folders.map((f) => <option key={f.id} value={f.id}>{f.displayName || f.name}</option>)}
        </select>
      )}
    </fieldset>
  );
}

function RestoreTab(props: { users: UserItem[]; sources: RestoreSource[]; initialKey: string | null; onStarted: () => void }) {
  const t = useT();
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-2 px-3 py-2 rounded border border-info-line bg-info-bg text-info-fg text-xs">
        <Info size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
        <span>{t('arx_bk_restore_info')}</span>
      </div>
      <ArchiveRestoreCard {...props} />
      <UploadRestoreCard users={props.users} onStarted={props.onStarted} />
    </div>
  );
}

function ArchiveRestoreCard(props: { users: UserItem[]; sources: RestoreSource[]; initialKey: string | null; onStarted: () => void }) {
  const t = useT();
  const confirm = useConfirm();
  const [key, setKey] = useState(props.initialKey ?? '');
  const [filter, setFilter] = useState('');
  const [targetUserId, setTargetUserId] = useState('');
  const [mode, setMode] = useState<RestoreMode>('subfolder');
  const [folderId, setFolderId] = useState('');
  const [busy, setBusy] = useState(false);
  const source = props.sources.find((s) => s.key === key) ?? null;
  const effectiveTarget = targetUserId || source?.ownerUserId || '';
  const { data: folders = [] } = useUserFolders(effectiveTarget, mode === 'folder');

  const q = filter.trim().toLowerCase();
  const visible = props.sources.filter((s) => !q || (s.ownerEmail ?? '').toLowerCase().includes(q) || s.key.toLowerCase().includes(q)).slice(0, 300);
  if (source && !visible.includes(source)) visible.unshift(source);

  const start = async () => {
    const form = { source, targetUserId, mode, folderId };
    const err = restoreFormError(form);
    if (err) { toast.error(err); return; }
    setBusy(true);
    try {
      const r = await withRestoreConfirmations(
        (extra) => api.post<{ jobId: string; targetEmail?: string; targetFolder?: string | null }>('/admin/backups/restore', { ...restoreRequestBody(form), ...extra }),
        (message) => confirm({ title: t('arx_bk_restore_anyway_title'), message, confirmLabel: t('arx_bk_restore_anyway') }),
      );
      if (!r) return;
      toast.success(`${t('arx_bk_restore_started')}${r.targetEmail ? ` → ${r.targetEmail}` : ''}${r.targetFolder ? ` („${r.targetFolder}“)` : ''}`);
      props.onStarted();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('arx_bk_restore_failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-surface border border-line rounded p-5">
      <div className="flex items-start gap-3 mb-4">
        <Archive size={20} className="text-accent-fg mt-0.5" />
        <div>
          <h3 className="text-sm font-semibold text-fg">{t('arx_bk_from_archive_title')}</h3>
          <p className="text-xs text-fg-subtle mt-1">
            {t('arx_bk_from_archive_desc')}
          </p>
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-3">
        <div className="md:col-span-2">
          <label className="block text-xs font-medium text-fg-muted mb-1" htmlFor="restore-archive">{t('arx_bk_tab_archive')}</label>
          <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t('arx_bk_filter_ph')}
            aria-label={t('arx_bk_filter')}
            className="w-full border border-line-strong rounded px-3 py-1.5 text-sm mb-1.5 focus:outline-none focus:ring-1 focus:ring-accent-fg" />
          <select id="restore-archive" value={key} onChange={(e) => { setKey(e.target.value); setFolderId(''); }}
            className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg">
            <option value="">{t('arx_bk_pick_archive').replace('{n}', String(props.sources.length))}</option>
            {visible.map((s) => <option key={s.key} value={s.key}>{sourceLabel(s, fmtDate)}</option>)}
          </select>
          {source && (
            <p className="text-[11px] text-fg-subtle mt-1 font-mono truncate" title={source.key}>{source.key} · {fmtBytes(source.size)}</p>
          )}
        </div>
        <div>
          <label className="block text-xs font-medium text-fg-muted mb-1" htmlFor="restore-target">{t('arx_bk_target_mailbox')}</label>
          <select id="restore-target" value={targetUserId} onChange={(e) => { setTargetUserId(e.target.value); setFolderId(''); }}
            className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg">
            <option value="">{source?.ownerEmail ? `${t('arx_bk_original_mailbox')} (${source.ownerEmail})` : t('arx_bk_original_mailbox')}</option>
            {props.users.map((u) => <option key={u.id} value={u.id}>{u.email}</option>)}
          </select>
        </div>
        <div>
          <ModePicker name="restore-archive-mode" mode={mode} onMode={setMode} folderId={folderId} onFolder={setFolderId}
            folders={folders} folderPreview={source ? restoreFolderPreview(source.date) : null} disabled={!effectiveTarget} />
        </div>
      </div>
      <div className="flex justify-end">
        <button onClick={() => void start()} disabled={busy || !source}
          className="flex items-center gap-1.5 px-4 py-2 text-sm bg-accent hover:bg-accent/90 text-white rounded disabled:opacity-50">
          {busy ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />}
          {busy ? t('arx_bk_starting') : t('arx_bk_restore_start')}
        </button>
      </div>
    </div>
  );
}

function UploadRestoreCard(props: { users: UserItem[]; onStarted: () => void }) {
  const t = useT();
  const confirm = useConfirm();
  const [importUserId, setImportUserId] = useState('');
  const [mode, setMode] = useState<RestoreMode>('subfolder');
  const [importFolderId, setImportFolderId] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const { data: folders = [] } = useUserFolders(importUserId, mode === 'folder');

  const handleImport = async () => {
    if (!importUserId.trim()) { toast.error(t('arx_bk_need_target')); return; }
    if (mode === 'folder' && !importFolderId) { toast.error(t('arx_bk_need_folder')); return; }
    const file = fileRef.current?.files?.[0];
    if (!file) { toast.error(t('arx_bk_need_file')); return; }
    if (file.size > 500 * 1024 * 1024) { toast.error(t('arx_bk_file_too_large')); return; }
    setImporting(true);
    try {
      // Send the File itself as raw bytes — the browser streams it; file.text()
      // would load up to 500 MB into a JS string and corrupt encrypted (.enc)
      // backups and non-UTF-8 mailboxes.
      const result = await withRestoreConfirmations(
        (extra) => api.postFile<{ jobId?: string; encrypted?: boolean; format?: string; targetFolder?: string | null }>(
          `/admin/backups/import/${encodeURIComponent(importUserId.trim())}?${uploadQuery(mode, importFolderId)}${confirmationQuery(extra)}`,
          file,
          'application/octet-stream',
        ),
        (message) => confirm({ title: t('arx_bk_restore_anyway_title'), message, confirmLabel: t('arx_bk_restore_anyway') }),
      );
      if (!result) return;
      toast.success(`${t('arx_bk_restore_started')} (${(result.format ?? t('arx_bk_file')).toUpperCase()}${result.encrypted ? `, ${t('arx_bk_encrypted')}` : ''})${result.targetFolder ? ` → „${result.targetFolder}“` : ''}`);
      setImportUserId('');
      setImportFolderId('');
      if (fileRef.current) fileRef.current.value = '';
      props.onStarted();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('arx_bk_import_failed'));
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="bg-surface border border-line rounded p-5">
      <div className="flex items-start gap-3 mb-4">
        <Upload size={20} className="text-accent-fg mt-0.5" />
        <div>
          <h3 className="text-sm font-semibold text-fg">{t('arx_bk_upload_title')}</h3>
          <p className="text-xs text-fg-subtle mt-1">
            {t('arx_bk_upload_desc')}
          </p>
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-3">
        <div>
          <label className="block text-xs font-medium text-fg-muted mb-1" htmlFor="upload-target">{t('arx_bk_target_mailbox')}</label>
          <select id="upload-target" value={importUserId}
            onChange={(e) => { setImportUserId(e.target.value); setImportFolderId(''); }}
            className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg">
            <option value="">{t('arx_bk_please_choose')}</option>
            {props.users.map((u) => <option key={u.id} value={u.id}>{u.email}</option>)}
          </select>
          <label className="block text-xs font-medium text-fg-muted mb-1 mt-3" htmlFor="upload-file">{t('arx_bk_file_label')}</label>
          <input id="upload-file" ref={fileRef} type="file" accept=".zip,.mbox,.enc,.txt"
            className="w-full text-sm text-fg-muted file:mr-3 file:py-1.5 file:px-3 file:rounded file:border-0 file:text-sm file:font-medium file:bg-accent/10 file:text-accent-fg hover:file:bg-accent/20" />
        </div>
        <div>
          <ModePicker name="restore-upload-mode" mode={mode} onMode={setMode} folderId={importFolderId} onFolder={setImportFolderId}
            folders={folders} folderPreview={null} disabled={!importUserId} />
        </div>
      </div>
      <div className="flex justify-end">
        <button onClick={() => void handleImport()} disabled={importing || !importUserId}
          className="flex items-center gap-1.5 px-4 py-2 text-sm bg-accent hover:bg-accent/90 text-white rounded disabled:opacity-50">
          {importing ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
          {importing ? t('arx_bk_uploading') : t('arx_bk_upload_start')}
        </button>
      </div>
    </div>
  );
}

// ─── Automation overview (9.3) ──────────────────────────────────────────────
const TONE_CLASS: Record<'ok' | 'warn' | 'error' | 'muted', string> = {
  ok: 'text-success-fg', warn: 'text-warning-fg', error: 'text-danger-fg', muted: 'text-fg-subtle',
};

const COVERAGE_UI: Record<CoverageState, { label: TranslationKey; className: string; icon: React.ReactNode }> = {
  covered: { label: 'arx_bk_cov_covered', className: 'text-success-fg', icon: <CheckCircle2 size={14} aria-hidden="true" /> },
  partial: { label: 'arx_bk_cov_partial', className: 'text-warning-fg', icon: <AlertCircle size={14} aria-hidden="true" /> },
  missing: { label: 'arx_bk_cov_missing', className: 'text-danger-fg', icon: <X size={14} aria-hidden="true" /> },
  manual: { label: 'arx_bk_cov_manual', className: 'text-fg-subtle', icon: <MinusCircle size={14} aria-hidden="true" /> },
};

function AutomationPanel(props: { schedules: BackupSchedule[]; onSetup: () => void; setupPending: boolean }) {
  const t = useT();
  const coverage = backupCoverage(props.schedules);
  return (
    <div className="bg-surface border border-line rounded p-4">
      <div className="flex items-start justify-between gap-3 flex-wrap mb-3">
        <div className="flex items-start gap-2">
          <ShieldCheck size={18} className="text-accent-fg mt-0.5" aria-hidden="true" />
          <div>
            <h3 className="text-sm font-semibold text-fg">{t('arx_bk_auto_title')}</h3>
            <p className="text-xs text-fg-subtle mt-0.5">
              {t('arx_bk_auto_desc')}
            </p>
          </div>
        </div>
        {needsRecommendedSetup(props.schedules) && (
          <Can area="servers" access="write" mode="hide">
            <button onClick={props.onSetup} disabled={props.setupPending}
              className="text-xs px-3 py-1.5 bg-accent text-white rounded hover:bg-accent/90 flex items-center gap-1.5 disabled:opacity-50">
              {props.setupPending ? <Loader2 size={12} className="animate-spin" /> : <CalendarClock size={12} />}
              {t('arx_bk_setup_recommended')}
            </button>
          </Can>
        )}
      </div>
      <ul className="divide-y divide-line text-xs">
        {coverage.map((c) => (
          <li key={c.what} className="py-1.5 flex items-start gap-2">
            <span className={`inline-flex items-center gap-1 shrink-0 w-32 ${COVERAGE_UI[c.state].className}`}>
              {COVERAGE_UI[c.state].icon}{t(COVERAGE_UI[c.state].label)}
            </span>
            <span className="text-fg">{c.what}<span className="block text-fg-subtle">{c.detail}</span></span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ─── Schedule editor with cron dropdowns ────────────────────────────────────
type ScheduleFreq = 'hourly' | 'daily' | 'weekly' | 'monthly' | 'custom';

const WEEKDAYS: TranslationKey[] = ['arx_bk_wd_0', 'arx_bk_wd_1', 'arx_bk_wd_2', 'arx_bk_wd_3', 'arx_bk_wd_4', 'arx_bk_wd_5', 'arx_bk_wd_6'];

/** Parse cron string into ScheduleFreq + components, or 'custom' if unknown. */
function parseCron(cron: string): { freq: ScheduleFreq; minute: number; hour: number; weekday: number; day: number } {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return { freq: 'custom', minute: 0, hour: 2, weekday: 1, day: 1 };
  const [m, h, dom, , dow] = parts;
  const minute = m && /^\d+$/.test(m) ? parseInt(m, 10) : 0;
  const hour = h && /^\d+$/.test(h) ? parseInt(h, 10) : 2;
  const weekday = dow && /^\d+$/.test(dow) ? parseInt(dow, 10) : 1;
  const day = dom && /^\d+$/.test(dom) ? parseInt(dom, 10) : 1;

  // Heuristic: hourly = "M * * * *", daily = "M H * * *", weekly = "M H * * D", monthly = "M H D * *"
  if (h === '*' && dom === '*' && dow === '*') return { freq: 'hourly', minute, hour, weekday, day };
  if (dom === '*' && dow === '*') return { freq: 'daily', minute, hour, weekday, day };
  if (dom === '*' && dow && dow !== '*') return { freq: 'weekly', minute, hour, weekday, day };
  if (dow === '*' && dom && dom !== '*') return { freq: 'monthly', minute, hour, weekday, day };
  return { freq: 'custom', minute, hour, weekday, day };
}

function buildCron(freq: ScheduleFreq, minute: number, hour: number, weekday: number, day: number, raw?: string): string {
  if (freq === 'custom') return raw ?? '0 2 * * *';
  switch (freq) {
    case 'hourly':  return `${minute} * * * *`;
    case 'daily':   return `${minute} ${hour} * * *`;
    case 'weekly':  return `${minute} ${hour} * * ${weekday}`;
    case 'monthly': return `${minute} ${hour} ${day} * *`;
  }
}

function ScheduleEditorModal(props: {
  initial: Partial<BackupSchedule>;
  users: UserItem[];
  onClose: () => void;
  onSave: (data: Partial<BackupSchedule>) => void;
  saving: boolean;
}) {
  const t = useT();
  const initialCron = props.initial.cron ?? '0 2 * * *';
  const parsed = parseCron(initialCron);

  const [name, setName] = useState(props.initial.name ?? '');
  const [freq, setFreq] = useState<ScheduleFreq>(parsed.freq);
  const [minute, setMinute] = useState(parsed.minute);
  const [hour, setHour] = useState(parsed.hour);
  const [weekday, setWeekday] = useState(parsed.weekday);
  const [day, setDay] = useState(parsed.day);
  const [customCron, setCustomCron] = useState(initialCron);
  const [scope, setScope] = useState(props.initial.scope ?? 'full');
  const [format, setFormat] = useState(props.initial.format ?? 'zip');
  const [targetUserId, setTargetUserId] = useState<string | null>(props.initial.targetUserId ?? null);
  const [retentionDays, setRetentionDays] = useState(props.initial.retentionDays ?? 30);
  const [enabled, setEnabled] = useState(props.initial.enabled !== false);

  const effectiveCron = buildCron(freq, minute, hour, weekday, day, customCron);
  const titleId = useId();

  return (
    <Modal
      onClose={props.onClose}
      labelledBy={titleId}

      closeOnBackdrop={false}
      overlayClassName="fixed inset-0 bg-scrim/40 flex items-center justify-center z-50 p-4"
      className="bg-surface rounded-lg shadow-xl w-full max-w-lg max-h-[92vh] flex flex-col"
    >
        <div className="px-5 py-3 border-b border-line flex items-center justify-between">
          <h2 id={titleId} className="text-base font-semibold text-fg">
            {props.initial.id ? t('arx_bk_sched_edit') : t('arx_bk_sched_new')}
          </h2>
          <button type="button" onClick={props.onClose} aria-label={t('action_close')} className="text-fg-subtle hover:text-fg-muted text-xl leading-none">×</button>
        </div>

        <div className="px-5 py-4 space-y-3 overflow-y-auto">
          <div>
            <label htmlFor="bk-sched-name" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_rt_name')}</label>
            <input
              id="bk-sched-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('arx_bk_sched_name_ph')}
              className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg"
            />
          </div>

          {/* Frequency */}
          <div>
            <label htmlFor="bk-sched-freq" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_bk_how_often')}</label>
            <select
              id="bk-sched-freq"
              value={freq}
              onChange={(e) => setFreq(e.target.value as ScheduleFreq)}
              className="w-full border border-line-strong rounded px-3 py-1.5 text-sm"
            >
              <option value="hourly">{t('arx_bk_hourly')}</option>
              <option value="daily">{t('arx_bk_daily')}</option>
              <option value="weekly">{t('arx_bk_weekly')}</option>
              <option value="monthly">{t('arx_bk_monthly')}</option>
              <option value="custom">{t('arx_bk_custom')}</option>
            </select>
          </div>

          {/* Time dropdowns depending on frequency */}
          {freq !== 'custom' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {freq === 'weekly' && (
                <div>
                  <label htmlFor="bk-sched-weekday" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_bk_weekday')}</label>
                  <select id="bk-sched-weekday" value={weekday} onChange={(e) => setWeekday(parseInt(e.target.value, 10))}
                    className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
                    {WEEKDAYS.map((d, i) => <option key={i} value={i}>{t(d)}</option>)}
                  </select>
                </div>
              )}
              {freq === 'monthly' && (
                <div>
                  <label htmlFor="bk-sched-day" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_bk_day_of_month')}</label>
                  <select id="bk-sched-day" value={day} onChange={(e) => setDay(parseInt(e.target.value, 10))}
                    className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
                    {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d}.</option>)}
                  </select>
                </div>
              )}
              {(freq === 'daily' || freq === 'weekly' || freq === 'monthly') && (
                <div>
                  <label htmlFor="bk-sched-hour" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_bk_hour_utc')}</label>
                  <select id="bk-sched-hour" value={hour} onChange={(e) => setHour(parseInt(e.target.value, 10))}
                    className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
                    {Array.from({ length: 24 }, (_, i) => i).map((h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
                  </select>
                </div>
              )}
              <div>
                <label htmlFor="bk-sched-minute" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_bk_minute')}</label>
                <select id="bk-sched-minute" value={minute} onChange={(e) => setMinute(parseInt(e.target.value, 10))}
                  className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
                  {/* v3.18.34: minute precision (0..59) instead of a 5-minute grid */}
                  {Array.from({ length: 60 }, (_, m) => (
                    <option key={m} value={m}>{String(m).padStart(2, '0')}</option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {freq === 'custom' && (
            <div>
              <label htmlFor="bk-sched-cron" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_bk_cron_label')}</label>
              <input
                id="bk-sched-cron"
                type="text"
                value={customCron}
                onChange={(e) => setCustomCron(e.target.value)}
                placeholder="0 2 * * *"
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm font-mono focus:outline-none focus:ring-1 focus:ring-accent-fg"
              />
            </div>
          )}

          <div className="text-[10px] text-fg-subtle bg-surface-2 px-3 py-2 rounded border border-line">
            {t('arx_bk_active_cron')}: <code className="font-mono">{effectiveCron}</code>
          </div>

          {/* Scope + Format */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="bk-sched-scope" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_bk_what')}</label>
              <select id="bk-sched-scope" value={scope} onChange={(e) => setScope(e.target.value)}
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
                <option value="full">{t('arx_bk_scope_full')}</option>
                <option value="user">{t('arx_bk_scope_single')}</option>
                <option value="system">{t('arx_bk_scope_system')}</option>
              </select>
            </div>
            <div>
              <label htmlFor="bk-sched-format" className="block text-xs font-medium text-fg-muted mb-1">{t('bk_col_format')}</label>
              <select id="bk-sched-format" value={scope === 'full' ? 'zip' : scope === 'system' ? 'pgdump' : format} onChange={(e) => setFormat(e.target.value)}
                disabled={scope === 'full' || scope === 'system'}
                title={scope === 'full' ? t('arx_bk_full_is_zip') : scope === 'system' ? t('arx_bk_system_is_dump') : undefined}
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm disabled:opacity-60">
                <option value="zip">ZIP</option>
                <option value="mbox">MBOX</option>
                {scope === 'system' && <option value="pgdump">{t('arx_bk_db_dump')}</option>}
              </select>
            </div>
          </div>

          {scope === 'user' && (
            <div>
              <label htmlFor="bk-sched-user" className="block text-xs font-medium text-fg-muted mb-1">{t('arx_bk_mailbox')}</label>
              <select id="bk-sched-user" value={targetUserId ?? ''} onChange={(e) => setTargetUserId(e.target.value || null)}
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
                <option value="">{t('arx_bk_please_choose')}</option>
                {props.users.map((u) => <option key={u.id} value={u.id}>{u.email}</option>)}
              </select>
            </div>
          )}

          {/* Retention + Active */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="bk-sched-retention" className="block text-xs font-medium text-fg-muted mb-1" title={t('arx_bk_retention_title')}>{t('arx_bk_retention')}</label>
              <select id="bk-sched-retention" value={retentionDays} onChange={(e) => setRetentionDays(parseInt(e.target.value, 10))}
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
                {[7, 14, 30, 60, 90, 180, 365, 730, 1825, 3650].map((d) => <option key={d} value={d}>{t('arx_rt_days').replace('{n}', String(d))}</option>)}
              </select>
              <p className="text-[11px] text-fg-subtle mt-0.5">{t('hint_default')}: {t('arx_rt_days').replace('{n}', '30')}</p>
            </div>
            <div className="flex items-end">
              <label className="flex items-center gap-2 text-sm text-fg-muted">
                <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="rounded border-line-strong" />
                {t('arx_enabled')}
              </label>
            </div>
          </div>
        </div>

        <div className="px-5 py-3 border-t border-line bg-surface-2 flex justify-end gap-2">
          <button onClick={props.onClose}
            className="px-4 py-1.5 text-sm border border-line-strong text-fg-muted rounded hover:bg-surface-2">
            {t('action_cancel')}
          </button>
          <button onClick={() => props.onSave({
              name: name.trim(), cron: effectiveCron.trim(), scope,
              format: scope === 'full' ? 'zip' : scope === 'system' ? 'pgdump' : format === 'pgdump' ? 'zip' : format,
              ...(scope === 'user' && targetUserId ? { targetUserId } : { targetUserId: null }),
              retentionDays, enabled,
            })}
            disabled={!name.trim() || !effectiveCron.trim() || (scope === 'user' && !targetUserId) || props.saving}
            className="px-4 py-1.5 text-sm bg-accent text-white rounded hover:bg-accent/90 disabled:opacity-50">
            {props.saving ? t('action_saving') : t('action_save')}
          </button>
        </div>
    </Modal>
  );
}
