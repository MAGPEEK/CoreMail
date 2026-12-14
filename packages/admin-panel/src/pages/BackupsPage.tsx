import { useId, useMemo, useRef, useState } from 'react';
import { Modal } from '../components/Modal.js';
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

const STATUS_LABEL: Record<string, { label: string; color: string; icon: React.ReactNode }> = {
  PENDING:    { label: 'Wartet',      color: 'text-fg-subtle',  icon: <Clock      size={13} /> },
  SCHEDULED:  { label: 'Geplant',     color: 'text-info-fg',icon: <CalendarClock size={13} /> },
  PROCESSING: { label: 'Läuft',       color: 'text-info-fg',  icon: <Loader2    size={13} className="animate-spin" /> },
  RUNNING:    { label: 'Läuft',       color: 'text-info-fg',  icon: <Loader2    size={13} className="animate-spin" /> },
  RETRYING:   { label: 'Retry',       color: 'text-warning-fg', icon: <RefreshCw  size={13} className="animate-spin" /> },
  COMPLETED:  { label: 'Fertig',      color: 'text-success-fg', icon: <CheckCircle2 size={13} /> },
  FAILED:     { label: 'Fehler',      color: 'text-danger-fg',   icon: <AlertCircle size={13} /> },
  ABORTED:    { label: 'Abgebrochen', color: 'text-fg-subtle',  icon: <X          size={13} /> },
  EXPIRED:    { label: 'Abgelaufen',  color: 'text-fg-subtle',  icon: <Clock      size={13} /> },
};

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
      toast.success(`Vollbackup gestartet (${r.jobId.slice(0, 8)})`);
      void qc.invalidateQueries({ queryKey: ['admin-backups-jobs'] });
      setTab('jobs');
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const triggerMailboxBackup = useMutation({
    mutationFn: (vars: { userId: string; format: 'zip' | 'mbox' }) =>
      api.post<{ jobId: string; userEmail: string }>(`/admin/backups/mailbox/${vars.userId}`, { format: vars.format }),
    onSuccess: (r) => {
      toast.success(`Backup für ${r.userEmail} gestartet`);
      void qc.invalidateQueries({ queryKey: ['admin-backups-jobs'] });
      setTab('jobs');
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const deleteJob = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/backups/jobs/${id}`),
    onSuccess: () => {
      toast.success('Backup gelöscht');
      void qc.invalidateQueries({ queryKey: ['admin-backups-jobs'] });
      void qc.invalidateQueries({ queryKey: ['admin-backups-s3'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  // v3.18.29: Delete archive object (DELETE by S3 key)
  const deleteArchive = useMutation({
    mutationFn: (key: string) => api.delete(`/admin/backups/archive?key=${encodeURIComponent(key)}`),
    onSuccess: () => {
      toast.success('Archive-Objekt gelöscht');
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
      toast.error(err instanceof Error ? err.message : 'Download fehlgeschlagen');
    }
  };

  const createSchedule = useMutation({
    mutationFn: (s: Partial<BackupSchedule>) => api.post('/admin/backups/schedules', s),
    onSuccess: () => { toast.success('Zeitplan erstellt'); setScheduleEditor(null); void qc.invalidateQueries({ queryKey: ['admin-backups-schedules'] }); },
    onError: (err: Error) => toast.error(err.message),
  });
  const updateSchedule = useMutation({
    mutationFn: (vars: { id: string; data: Partial<BackupSchedule> }) =>
      api.put(`/admin/backups/schedules/${vars.id}`, vars.data),
    onSuccess: () => { toast.success('Zeitplan aktualisiert'); setScheduleEditor(null); void qc.invalidateQueries({ queryKey: ['admin-backups-schedules'] }); },
    onError: (err: Error) => toast.error(err.message),
  });
  const deleteSchedule = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/backups/schedules/${id}`),
    onSuccess: () => { toast.success('Zeitplan gelöscht'); void qc.invalidateQueries({ queryKey: ['admin-backups-schedules'] }); },
    onError: (err: Error) => toast.error(err.message),
  });
  const runScheduleNow = useMutation({
    mutationFn: (id: string) => api.post(`/admin/backups/schedules/${id}/run-now`, {}),
    onSuccess: () => { toast.success('Zeitplan getriggert'); void qc.invalidateQueries({ queryKey: ['admin-backups-jobs'] }); setTab('jobs'); },
    onError: (err: Error) => toast.error(err.message),
  });
  // 9.3: "Empfohlene Sicherung einrichten" — explicit one click, never silently
  const setupRecommended = useMutation({
    mutationFn: () => api.post<{ created: BackupSchedule[] }>('/admin/backups/schedules/recommended', {}),
    onSuccess: (r) => {
      toast.success(r.created.length ? `${r.created.length} Zeitplan/Zeitpläne angelegt` : 'Automatische Sicherung ist bereits eingerichtet');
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
      toast.error(err instanceof Error ? err.message : 'Download fehlgeschlagen');
    }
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
          {jobScopeLabel(j.scope)}{j.userId ? ` · ${userEmailById(j.userId)}` : ''}
        </span>
      ),
    },
    { key: 'format', header: t('bk_col_format'), sortValue: (j) => j.format, className: 'uppercase text-xs text-fg-muted', cell: (j) => j.format },
    { key: 'trigger', header: t('bk_col_trigger'), sortValue: (j) => j.triggeredBy, className: 'text-xs text-fg-subtle', cell: (j) => j.triggeredBy },
    {
      key: 'status', header: t('bk_col_status'), sortValue: (j) => j.status,
      cell: (j) => {
        const st = STATUS_LABEL[j.status] ?? { label: j.status, color: 'text-fg-subtle', icon: null };
        return (
          <div className={`${st.color} text-xs`}>
            <span className="inline-flex items-center gap-1.5">{st.icon} {st.label}</span>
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
      key: 'mails', header: 'Mails', sortValue: (j) => j.messageCount,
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
                title="Wiederherstellen" aria-label="Backup wiederherstellen"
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
                title="Backup herunterladen" aria-label="Backup herunterladen"
              >
                <HardDriveDownload size={13} />
              </button>
            </Can>
          )}
          <Can area="servers" access="write">
            <button
              onClick={() => {
                if (window.confirm(`Backup-Job vom ${fmtDate(j.createdAt)} wirklich löschen? (S3-Object wird auch entfernt)`)) {
                  deleteJob.mutate(j.id);
                }
              }}
              disabled={deleteJob.isPending}
              className="p-1.5 text-fg-subtle hover:text-danger-fg hover:bg-danger-bg rounded disabled:opacity-50"
              title="Job löschen" aria-label="Job löschen"
            >
              <Trash2 size={13} />
            </button>
          </Can>
        </div>
      ),
    },
  ];

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-fg flex items-center gap-2">
            <HardDriveDownload size={22} className="text-accent-fg" />
            {t('nav_backups')}
          </h1>
          <p className="text-sm text-fg-subtle mt-1">
            Backups verwalten, Zeitpläne konfigurieren, Daten wiederherstellen.
          </p>
        </div>
        <button
          onClick={() => { void refetchJobs(); toast.success('Aktualisiert'); }}
          disabled={jobsLoading}
          className="flex items-center gap-1.5 px-3 py-2 text-sm border border-line-strong rounded hover:bg-surface-2 disabled:opacity-50"
        >
          <RefreshCw size={14} className={jobsLoading ? 'animate-spin' : ''} />
          Aktualisieren
        </button>
      </div>

      {encryption && (
        encryption.encrypted ? (
          <div role="status" className={`flex items-start gap-2 px-3 py-2 rounded border text-xs ${encryption.keySource === 'env' ? 'border-success-line bg-success-bg text-success-fg' : 'border-warning-line bg-warning-bg text-warning-fg'}`}>
            <KeyRound size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              Backups werden verschlüsselt (AES-256-GCM, Schlüssel-ID <code className="font-mono">{encryption.keyId?.slice(0, 8)}</code>).{' '}
              {encryption.keySource === 'env'
                ? 'Schlüssel aus BACKUP_ENCRYPTION_KEY — bewahren Sie ihn getrennt vom Server auf, ohne ihn sind Backups nicht wiederherstellbar.'
                : 'BACKUP_ENCRYPTION_KEY ist nicht gesetzt: der Schlüssel wird aus JWT_SECRET + PEPPER abgeleitet. Setzen Sie einen eigenen Schlüssel (openssl rand -hex 32) und bewahren Sie ihn getrennt auf.'}
            </span>
          </div>
        ) : (
          <div role="alert" className="flex items-start gap-2 px-3 py-2 rounded border border-danger-line bg-danger-bg text-danger-fg text-xs">
            <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
            <span>Backup-Verschlüsselung nicht konfiguriert — Backups schlagen fehl: {encryption.error}</span>
          </div>
        )
      )}

      {/* 9.3: no nightly full backup configured — say so instead of implying one exists */}
      {noAutomation && (
        <div role="status" className="flex items-start gap-2 px-3 py-2 rounded border border-warning-line bg-warning-bg text-warning-fg text-xs">
          <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
          <span className="flex-1">
            Keine automatische Sicherung eingerichtet — es gibt keinen aktiven Zeitplan für ein Vollbackup aller Postfächer.
          </span>
          {caps.manage ? (
            <button onClick={() => setupRecommended.mutate()} disabled={setupRecommended.isPending}
              className="shrink-0 underline hover:no-underline disabled:opacity-50">
              Empfohlene Sicherung einrichten
            </button>
          ) : (
            <button onClick={() => setTab('schedules')} className="shrink-0 underline hover:no-underline">Zeitpläne ansehen</button>
          )}
        </div>
      )}

      {/* TABS */}
      <div className="border-b border-line">
        <nav className="-mb-px flex gap-1 overflow-x-auto">
          <TabBtn active={tab === 'jobs'} onClick={() => setTab('jobs')} icon={<ListChecks size={14} />} label="Jobs" badge={jobsData.length} />
          {(caps.manage || caps.mailboxData) && <TabBtn active={tab === 'actions'} onClick={() => setTab('actions')} icon={<Play size={14} />} label="Schnellaktionen" />}
          {caps.operations && <TabBtn active={tab === 'schedules'} onClick={() => setTab('schedules')} icon={<CalendarClock size={14} />} label="Zeitpläne" badge={schedules.length} />}
          <TabBtn active={tab === 'archive'} onClick={() => setTab('archive')} icon={<Archive size={14} />} label="Backup-Archiv" badge={s3Data.length} />
          {canAction('backupMailboxData') && <TabBtn active={tab === 'restore'} onClick={() => setTab('restore')} icon={<RotateCcw size={14} />} label="Wiederherstellen" />}
        </nav>
      </div>

      {/* TAB: Jobs — client-side list (API returns the newest 50 jobs) */}
      {tab === 'jobs' && (
        <DataTable<BackupJob>
          caption={t('bk_jobs')}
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
              Noch keine Backup-Jobs vorhanden
              <Can area="servers" access="write" mode="hide">
                <button onClick={() => setTab('actions')} className="text-accent-fg hover:underline text-sm">→ Erstes Backup starten</button>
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
                  onClick={() => {
                    if (!window.confirm(`${t('tb_delete_selected_confirm')} (${selectedRows.length}) — S3-Objekte werden auch entfernt`)) return;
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
          onMailboxBackup={(uid, fmt) => triggerMailboxBackup.mutate({ userId: uid, format: fmt })}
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
              <Plus size={12} /> Neuer Zeitplan
            </button>
            </Can>
          </div>
          <div className="bg-surface border border-line rounded overflow-hidden">
            {schedules.length === 0 ? (
              <div className="p-12 text-center text-fg-subtle">
                <CalendarClock size={32} className="mx-auto mb-2 opacity-50" />
                <p className="text-sm">Noch keine Zeitpläne — erstelle einen für tägliches oder wöchentliches automatisches Backup</p>
              </div>
            ) : (
              <table className="w-full text-sm">
                <thead className="bg-surface-2 text-xs uppercase text-fg-subtle">
                  <tr>
                    <th className="px-4 py-2 text-left font-medium">Name</th>
                    <th className="px-4 py-2 text-left font-medium">Cron</th>
                    <th className="px-4 py-2 text-left font-medium">Scope</th>
                    <th className="px-4 py-2 text-left font-medium">Aktiv</th>
                    <th className="px-4 py-2 text-left font-medium">Letzter Lauf</th>
                    <th className="px-4 py-2 text-left font-medium">Status</th>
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
                        {s.scope === 'full' ? 'Alle Mailboxen' : s.scope === 'system' ? 'System (Datenbank)' : `Mailbox ${userEmailById(s.targetUserId)}`}
                        {s.scope !== 'system' ? ` · ${s.format}` : ''} · {s.retentionDays} Tage
                      </td>
                      <td className="px-4 py-2">
                        {s.enabled ? <CheckCircle2 size={14} className="text-success-fg" /> : <PauseCircle size={14} className="text-fg-subtle" />}
                      </td>
                      <td className="px-4 py-2 text-xs text-fg-subtle">{fmtDate(s.lastRunAt)}</td>
                      <td className={`px-4 py-2 text-xs ${TONE_CLASS[scheduleStatusLabel(s.lastStatus).tone]}`}>{scheduleStatusLabel(s.lastStatus).label}</td>
                      <td className="px-4 py-2">
                        <Can area="servers" access="write" mode="hide">
                        <div className="flex items-center justify-end gap-1">
                          <button aria-label="Jetzt ausführen" onClick={() => runScheduleNow.mutate(s.id)} disabled={runScheduleNow.isPending}
                            className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded disabled:opacity-50" title="Jetzt ausführen">
                            <Play size={13} />
                          </button>
                          <button aria-label="Bearbeiten" onClick={() => setScheduleEditor(s)}
                            className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded" title="Bearbeiten">
                            <Pencil size={13} />
                          </button>
                          <button aria-label="Löschen" onClick={() => { if (window.confirm(`Zeitplan „${s.name}" löschen? Bereits erstellte Backups bleiben erhalten.`)) deleteSchedule.mutate(s.id); }}
                            disabled={deleteSchedule.isPending}
                            className="p-1.5 text-fg-subtle hover:text-danger-fg hover:bg-danger-bg rounded disabled:opacity-50" title="Löschen">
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

      {/* TAB: Backup archive (formerly "S3 snapshots") */}
      {tab === 'archive' && (
        <div className="bg-surface border border-line rounded overflow-hidden">
          <div className="px-4 py-2 bg-surface-2 border-b border-line text-xs text-fg-muted">
            {s3Data.length} Objekt{s3Data.length === 1 ? '' : 'e'} im Backup-Speicher. Backups eines Zeitplans werden nach dessen Aufbewahrungsdauer gelöscht, manuelle Backups nie automatisch.
          </div>
          {s3Data.length === 0 ? (
            <div className="p-12 text-center text-fg-subtle">
              <Archive size={32} className="mx-auto mb-2 opacity-50" />
              <p className="text-sm">Keine Snapshots im Archiv</p>
            </div>
          ) : (
            <div className="max-h-[60vh] overflow-y-auto">
              <table className="w-full text-sm">
                <thead className="bg-surface-2 text-xs uppercase text-fg-subtle sticky top-0">
                  <tr>
                    <th className="px-4 py-2 text-left font-medium">Speicherort</th>
                    <th className="px-4 py-2 text-right font-medium">Größe</th>
                    <th className="px-4 py-2 text-left font-medium">Geändert</th>
                    <th className="px-4 py-2 text-right font-medium">Aktionen</th>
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
                              <button aria-label="Backup wiederherstellen"
                                onClick={() => openRestore(b.key)}
                                className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded"
                                title="Wiederherstellen"
                              >
                                <RotateCcw size={13} />
                              </button>
                            </Can>
                          )}
                          {canDownloadJob(role, { scope: '', downloadUrl: b.key }) && (
                          <Can action="backupMailboxData">
                            <button aria-label="Backup herunterladen"
                              onClick={() => void downloadArchive(b.key)}
                              className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded"
                              title="Backup herunterladen"
                            >
                              <HardDriveDownload size={13} />
                            </button>
                          </Can>
                          )}
                          {/* 9.1: deleting archive objects is 'servers' write only (API: DELETE /archive) */}
                          <Can area="servers" access="write">
                          <button aria-label="Backup löschen"
                            onClick={() => {
                              if (window.confirm(`Backup „${b.key}" wirklich endgültig löschen? Diese Aktion kann nicht rückgängig gemacht werden.`)) {
                                deleteArchive.mutate(b.key);
                              }
                            }}
                            disabled={deleteArchive.isPending}
                            className="p-1.5 text-fg-subtle hover:text-danger-fg hover:bg-danger-bg rounded disabled:opacity-50"
                            title="Backup löschen"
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

// ─── Tab-Button ─────────────────────────────────────────────────────────────
function TabBtn(props: { active: boolean; onClick: () => void; icon: React.ReactNode; label: string; badge?: number }) {
  return (
    <button
      onClick={props.onClick}
      className={`flex items-center gap-1.5 px-4 py-2 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
        props.active
          ? 'border-accent-fg text-accent-fg'
          : 'border-transparent text-fg-subtle hover:text-fg hover:border-line-strong'
      }`}
    >
      {props.icon}
      {props.label}
      {props.badge !== undefined && props.badge > 0 && (
        <span className={`ml-1 px-1.5 py-0.5 text-[10px] rounded-full ${props.active ? 'bg-accent/20 text-accent-fg' : 'bg-surface-3 text-fg-muted'}`}>
          {props.badge}
        </span>
      )}
    </button>
  );
}

// ─── Tab: Quick actions ─────────────────────────────────────────────────────
function ActionsTab(props: {
  /** 9.1: false for COMPLIANCE_MANAGEMENT (mailbox data only, no full backup) */
  showFullBackup: boolean;
  users: UserItem[];
  onFullBackup: () => void;
  fullPending: boolean;
  onMailboxBackup: (userId: string, format: 'zip' | 'mbox') => void;
  mailboxPending: boolean;
}) {
  const [mailboxUserId, setMailboxUserId] = useState('');
  const [mailboxFormat, setMailboxFormat] = useState<'zip' | 'mbox'>('zip');

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      {/* Full backup */}
      {props.showFullBackup && (
      <div className="bg-surface border border-line rounded p-5">
        <div className="flex items-start gap-3 mb-3">
          <Database size={20} className="text-accent-fg mt-0.5" />
          <div>
            <h3 className="text-sm font-semibold text-fg">Vollbackup aller Mailboxen</h3>
            <p className="text-xs text-fg-subtle mt-1">
              Erstellt einen Snapshot aller aktiven User-Postfächer als ZIP-Archive im Backup-Bucket.
            </p>
          </div>
        </div>
        <button
          onClick={props.onFullBackup}
          disabled={props.fullPending}
          className="w-full flex items-center justify-center gap-1.5 px-4 py-2 text-sm bg-accent hover:bg-accent/90 text-white rounded disabled:opacity-50"
        >
          <Play size={14} />
          {props.fullPending ? 'Wird gestartet…' : 'Vollbackup jetzt starten'}
        </button>
      </div>
      )}

      {/* Mailbox backup */}
      <div className="bg-surface border border-line rounded p-5">
        <div className="flex items-start gap-3 mb-3">
          <UserIcon size={20} className="text-accent-fg mt-0.5" />
          <div>
            <h3 className="text-sm font-semibold text-fg">Einzelne Mailbox sichern</h3>
            <p className="text-xs text-fg-subtle mt-1">
              Schneller Snapshot einer einzelnen Mailbox als ZIP (.eml-Dateien) oder MBOX (Thunderbird/Apple Mail).
            </p>
          </div>
        </div>
        <div className="space-y-2">
          <div>
            <label className="block text-xs font-medium text-fg-muted mb-1">User</label>
            <select
              value={mailboxUserId}
              onChange={(e) => setMailboxUserId(e.target.value)}
              className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg"
            >
              <option value="">— bitte wählen —</option>
              {props.users.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.displayName ? `${u.displayName} — ${u.email}` : u.email}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-fg-muted mb-1">Format</label>
            <select
              value={mailboxFormat}
              onChange={(e) => setMailboxFormat(e.target.value as 'zip' | 'mbox')}
              className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg"
            >
              <option value="zip">ZIP (.eml-Dateien)</option>
              <option value="mbox">MBOX (Thunderbird/Apple Mail)</option>
            </select>
          </div>
          <Can action="backupMailboxData">
          <button
            onClick={() => props.onMailboxBackup(mailboxUserId, mailboxFormat)}
            disabled={!mailboxUserId || props.mailboxPending}
            className="w-full flex items-center justify-center gap-1.5 px-4 py-2 text-sm bg-accent hover:bg-accent/90 text-white rounded disabled:opacity-50 mt-2"
          >
            <Play size={14} />
            {props.mailboxPending ? 'Wird gestartet…' : 'Mailbox sichern'}
          </button>
          </Can>
        </div>
      </div>
    </div>
  );
}

// ─── Tab: Restore (9.3: stored archives + uploaded files) ────────────────────
const MODE_OPTIONS: Array<{ value: RestoreMode; label: string }> = [
  { value: 'subfolder', label: 'In einen neuen Ordner „Wiederhergestellt <Datum>“ (empfohlen — nichts wird vermischt, Ordnerstruktur bleibt erhalten)' },
  { value: 'original', label: 'In die ursprünglichen Ordner (bereits vorhandene Nachrichten werden übersprungen)' },
  { value: 'folder', label: 'Alles in einen bestimmten Ordner' },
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
  return (
    <fieldset className="space-y-1.5">
      <legend className="block text-xs font-medium text-fg-muted mb-1">Wohin?</legend>
      {MODE_OPTIONS.map((o) => (
        <label key={o.value} className="flex items-start gap-2 text-sm text-fg-muted">
          <input type="radio" name={props.name} value={o.value} checked={props.mode === o.value}
            onChange={() => props.onMode(o.value)} className="mt-1" />
          <span>
            {o.value === 'subfolder' && props.folderPreview ? o.label.replace('„Wiederhergestellt <Datum>“', `„${props.folderPreview}“`) : o.label}
          </span>
        </label>
      ))}
      {props.mode === 'folder' && (
        <select value={props.folderId} onChange={(e) => props.onFolder(e.target.value)} disabled={props.disabled}
          aria-label="Zielordner"
          className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg disabled:opacity-50">
          <option value="">— Zielordner wählen —</option>
          {props.folders.map((f) => <option key={f.id} value={f.id}>{f.displayName || f.name}</option>)}
        </select>
      )}
    </fieldset>
  );
}

function RestoreTab(props: { users: UserItem[]; sources: RestoreSource[]; initialKey: string | null; onStarted: () => void }) {
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-2 px-3 py-2 rounded border border-info-line bg-info-bg text-info-fg text-xs">
        <Info size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
        <span>
          Die Wiederherstellung läuft als Job (Fortschritt unter „Jobs“). Bereits vorhandene Nachrichten werden erkannt und
          übersprungen — eine Wiederherstellung kann gefahrlos wiederholt werden. Ordner und Markierungen werden aus
          ZIP-Backups übernommen; MBOX-Dateien enthalten keine Ordner. Kontakte und Kalender werden nicht wiederhergestellt.
        </span>
      </div>
      <ArchiveRestoreCard {...props} />
      <UploadRestoreCard users={props.users} onStarted={props.onStarted} />
    </div>
  );
}

function ArchiveRestoreCard(props: { users: UserItem[]; sources: RestoreSource[]; initialKey: string | null; onStarted: () => void }) {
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
        (message) => window.confirm(message),
      );
      if (!r) return;
      toast.success(`Wiederherstellung gestartet${r.targetEmail ? ` nach ${r.targetEmail}` : ''}${r.targetFolder ? ` („${r.targetFolder}“)` : ''}`);
      props.onStarted();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Wiederherstellung fehlgeschlagen');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-surface border border-line rounded p-5">
      <div className="flex items-start gap-3 mb-4">
        <Archive size={20} className="text-accent-fg mt-0.5" />
        <div>
          <h3 className="text-sm font-semibold text-fg">Aus dem Backup-Archiv wiederherstellen</h3>
          <p className="text-xs text-fg-subtle mt-1">
            Gespeicherte Postfach-Backups (einzelne Postfächer und die Postfach-Teile von Vollbackups) direkt aus dem
            Backup-Speicher zurückspielen. Verschlüsselte Archive werden mit dem konfigurierten Schlüssel entschlüsselt.
          </p>
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-3">
        <div className="md:col-span-2">
          <label className="block text-xs font-medium text-fg-muted mb-1" htmlFor="restore-archive">Backup-Archiv</label>
          <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Nach Postfach filtern…"
            aria-label="Archive filtern"
            className="w-full border border-line-strong rounded px-3 py-1.5 text-sm mb-1.5 focus:outline-none focus:ring-1 focus:ring-accent-fg" />
          <select id="restore-archive" value={key} onChange={(e) => { setKey(e.target.value); setFolderId(''); }}
            className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg">
            <option value="">— bitte wählen ({props.sources.length} Archive) —</option>
            {visible.map((s) => <option key={s.key} value={s.key}>{sourceLabel(s, fmtDate)}</option>)}
          </select>
          {source && (
            <p className="text-[11px] text-fg-subtle mt-1 font-mono truncate" title={source.key}>{source.key} · {fmtBytes(source.size)}</p>
          )}
        </div>
        <div>
          <label className="block text-xs font-medium text-fg-muted mb-1" htmlFor="restore-target">Zielpostfach</label>
          <select id="restore-target" value={targetUserId} onChange={(e) => { setTargetUserId(e.target.value); setFolderId(''); }}
            className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg">
            <option value="">{source?.ownerEmail ? `Ursprüngliches Postfach (${source.ownerEmail})` : 'Ursprüngliches Postfach'}</option>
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
          {busy ? 'Wird gestartet…' : 'Wiederherstellung starten'}
        </button>
      </div>
    </div>
  );
}

function UploadRestoreCard(props: { users: UserItem[]; onStarted: () => void }) {
  const [importUserId, setImportUserId] = useState('');
  const [mode, setMode] = useState<RestoreMode>('subfolder');
  const [importFolderId, setImportFolderId] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const { data: folders = [] } = useUserFolders(importUserId, mode === 'folder');

  const handleImport = async () => {
    if (!importUserId.trim()) { toast.error('Zielpostfach erforderlich'); return; }
    if (mode === 'folder' && !importFolderId) { toast.error('Zielordner erforderlich'); return; }
    const file = fileRef.current?.files?.[0];
    if (!file) { toast.error('Bitte eine Datei auswählen'); return; }
    if (file.size > 500 * 1024 * 1024) { toast.error('Datei zu groß (max 500 MB)'); return; }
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
        (message) => window.confirm(message),
      );
      if (!result) return;
      toast.success(`Wiederherstellung gestartet (${(result.format ?? 'Datei').toUpperCase()}${result.encrypted ? ', verschlüsselt' : ''})${result.targetFolder ? ` → „${result.targetFolder}“` : ''}`);
      setImportUserId('');
      setImportFolderId('');
      if (fileRef.current) fileRef.current.value = '';
      props.onStarted();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Import fehlgeschlagen');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="bg-surface border border-line rounded p-5">
      <div className="flex items-start gap-3 mb-4">
        <Upload size={20} className="text-accent-fg mt-0.5" />
        <div>
          <h3 className="text-sm font-semibold text-fg">Datei hochladen und wiederherstellen</h3>
          <p className="text-xs text-fg-subtle mt-1">
            Ein heruntergeladenes CoreMail-Backup (ZIP oder MBOX, auch verschlüsselt als .enc) oder eine MBOX-Datei
            (z. B. Thunderbird-Export, alter Mailserver) in ein Postfach einspielen. Max. 500 MB pro Datei.
          </p>
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-3">
        <div>
          <label className="block text-xs font-medium text-fg-muted mb-1" htmlFor="upload-target">Zielpostfach</label>
          <select id="upload-target" value={importUserId}
            onChange={(e) => { setImportUserId(e.target.value); setImportFolderId(''); }}
            className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg">
            <option value="">— bitte wählen —</option>
            {props.users.map((u) => <option key={u.id} value={u.id}>{u.email}</option>)}
          </select>
          <label className="block text-xs font-medium text-fg-muted mb-1 mt-3" htmlFor="upload-file">Datei (.zip, .mbox, .enc)</label>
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
          {importing ? 'Wird hochgeladen…' : 'Hochladen und wiederherstellen'}
        </button>
      </div>
    </div>
  );
}

// ─── Automation overview (9.3) ──────────────────────────────────────────────
const TONE_CLASS: Record<'ok' | 'warn' | 'error' | 'muted', string> = {
  ok: 'text-success-fg', warn: 'text-warning-fg', error: 'text-danger-fg', muted: 'text-fg-subtle',
};

const COVERAGE_UI: Record<CoverageState, { label: string; className: string; icon: React.ReactNode }> = {
  covered: { label: 'gesichert', className: 'text-success-fg', icon: <CheckCircle2 size={14} aria-hidden="true" /> },
  partial: { label: 'teilweise', className: 'text-warning-fg', icon: <AlertCircle size={14} aria-hidden="true" /> },
  missing: { label: 'nicht gesichert', className: 'text-danger-fg', icon: <X size={14} aria-hidden="true" /> },
  manual: { label: 'separat sichern', className: 'text-fg-subtle', icon: <MinusCircle size={14} aria-hidden="true" /> },
};

function AutomationPanel(props: { schedules: BackupSchedule[]; onSetup: () => void; setupPending: boolean }) {
  const coverage = backupCoverage(props.schedules);
  return (
    <div className="bg-surface border border-line rounded p-4">
      <div className="flex items-start justify-between gap-3 flex-wrap mb-3">
        <div className="flex items-start gap-2">
          <ShieldCheck size={18} className="text-accent-fg mt-0.5" aria-hidden="true" />
          <div>
            <h3 className="text-sm font-semibold text-fg">Was wird automatisch gesichert?</h3>
            <p className="text-xs text-fg-subtle mt-0.5">
              Empfohlen: nachts eine System-Sicherung (Datenbank) und ein Vollbackup aller Postfächer, verschlüsselt im Backup-Speicher.
              Bei einem Fehlschlag erhalten die Administratoren eine Benachrichtigung in ihr Postfach.
            </p>
          </div>
        </div>
        {needsRecommendedSetup(props.schedules) && (
          <Can area="servers" access="write" mode="hide">
            <button onClick={props.onSetup} disabled={props.setupPending}
              className="text-xs px-3 py-1.5 bg-accent text-white rounded hover:bg-accent/90 flex items-center gap-1.5 disabled:opacity-50">
              {props.setupPending ? <Loader2 size={12} className="animate-spin" /> : <CalendarClock size={12} />}
              Empfohlene Sicherung einrichten
            </button>
          </Can>
        )}
      </div>
      <ul className="divide-y divide-line text-xs">
        {coverage.map((c) => (
          <li key={c.what} className="py-1.5 flex items-start gap-2">
            <span className={`inline-flex items-center gap-1 shrink-0 w-32 ${COVERAGE_UI[c.state].className}`}>
              {COVERAGE_UI[c.state].icon}{COVERAGE_UI[c.state].label}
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

const WEEKDAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];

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
            {props.initial.id ? 'Zeitplan bearbeiten' : 'Neuer Zeitplan'}
          </h2>
          <button type="button" onClick={props.onClose} aria-label="Schließen" className="text-fg-subtle hover:text-fg-muted text-xl leading-none">×</button>
        </div>

        <div className="px-5 py-4 space-y-3 overflow-y-auto">
          <div>
            <label className="block text-xs font-medium text-fg-muted mb-1">Name</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="z. B. Tägliches Vollbackup"
              className="w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg"
            />
          </div>

          {/* Frequency */}
          <div>
            <label className="block text-xs font-medium text-fg-muted mb-1">Wie oft?</label>
            <select
              value={freq}
              onChange={(e) => setFreq(e.target.value as ScheduleFreq)}
              className="w-full border border-line-strong rounded px-3 py-1.5 text-sm"
            >
              <option value="hourly">Stündlich</option>
              <option value="daily">Täglich</option>
              <option value="weekly">Wöchentlich</option>
              <option value="monthly">Monatlich</option>
              <option value="custom">Benutzerdefiniert (Cron-Expression)</option>
            </select>
          </div>

          {/* Time dropdowns depending on frequency */}
          {freq !== 'custom' && (
            <div className="grid grid-cols-2 gap-3">
              {freq === 'weekly' && (
                <div>
                  <label className="block text-xs font-medium text-fg-muted mb-1">Wochentag</label>
                  <select value={weekday} onChange={(e) => setWeekday(parseInt(e.target.value, 10))}
                    className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
                    {WEEKDAYS.map((d, i) => <option key={i} value={i}>{d}</option>)}
                  </select>
                </div>
              )}
              {freq === 'monthly' && (
                <div>
                  <label className="block text-xs font-medium text-fg-muted mb-1">Tag des Monats</label>
                  <select value={day} onChange={(e) => setDay(parseInt(e.target.value, 10))}
                    className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
                    {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{d}.</option>)}
                  </select>
                </div>
              )}
              {(freq === 'daily' || freq === 'weekly' || freq === 'monthly') && (
                <div>
                  <label className="block text-xs font-medium text-fg-muted mb-1">Stunde (UTC)</label>
                  <select value={hour} onChange={(e) => setHour(parseInt(e.target.value, 10))}
                    className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
                    {Array.from({ length: 24 }, (_, i) => i).map((h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
                  </select>
                </div>
              )}
              <div>
                <label className="block text-xs font-medium text-fg-muted mb-1">Minute</label>
                <select value={minute} onChange={(e) => setMinute(parseInt(e.target.value, 10))}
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
              <label className="block text-xs font-medium text-fg-muted mb-1">Cron-Expression (5-Felder, UTC)</label>
              <input
                type="text"
                value={customCron}
                onChange={(e) => setCustomCron(e.target.value)}
                placeholder="0 2 * * *"
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm font-mono focus:outline-none focus:ring-1 focus:ring-accent-fg"
              />
            </div>
          )}

          <div className="text-[10px] text-fg-subtle bg-surface-2 px-3 py-2 rounded border border-line">
            Aktiver Cron: <code className="font-mono">{effectiveCron}</code>
          </div>

          {/* Scope + Format */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-fg-muted mb-1">Was sichern?</label>
              <select value={scope} onChange={(e) => setScope(e.target.value)}
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
                <option value="full">Alle Mailboxen</option>
                <option value="user">Einzelne Mailbox</option>
                <option value="system">System (Datenbank)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-fg-muted mb-1">Format</label>
              <select value={scope === 'full' ? 'zip' : scope === 'system' ? 'pgdump' : format} onChange={(e) => setFormat(e.target.value)}
                disabled={scope === 'full' || scope === 'system'}
                title={scope === 'full' ? 'Vollbackups sind immer ZIP-Archive' : scope === 'system' ? 'System-Sicherungen sind Datenbank-Dumps' : undefined}
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm disabled:opacity-60">
                <option value="zip">ZIP</option>
                <option value="mbox">MBOX</option>
                {scope === 'system' && <option value="pgdump">Datenbank-Dump</option>}
              </select>
            </div>
          </div>

          {scope === 'user' && (
            <div>
              <label className="block text-xs font-medium text-fg-muted mb-1">Ziel-User</label>
              <select value={targetUserId ?? ''} onChange={(e) => setTargetUserId(e.target.value || null)}
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
                <option value="">— bitte wählen —</option>
                {props.users.map((u) => <option key={u.id} value={u.id}>{u.email}</option>)}
              </select>
            </div>
          )}

          {/* Retention + Active */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-fg-muted mb-1" title="Ältere Backups dieses Zeitplans werden nach jedem Lauf gelöscht">Aufbewahrung (Tage)</label>
              <select value={retentionDays} onChange={(e) => setRetentionDays(parseInt(e.target.value, 10))}
                className="w-full border border-line-strong rounded px-3 py-1.5 text-sm">
                {[7, 14, 30, 60, 90, 180, 365, 730, 1825, 3650].map((d) => <option key={d} value={d}>{d} Tage</option>)}
              </select>
            </div>
            <div className="flex items-end">
              <label className="flex items-center gap-2 text-sm text-fg-muted">
                <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="rounded border-line-strong" />
                Aktiviert
              </label>
            </div>
          </div>
        </div>

        <div className="px-5 py-3 border-t border-line bg-surface-2 flex justify-end gap-2">
          <button onClick={props.onClose}
            className="px-4 py-1.5 text-sm border border-line-strong text-fg-muted rounded hover:bg-surface-2">
            Abbrechen
          </button>
          <button onClick={() => props.onSave({
              name: name.trim(), cron: effectiveCron.trim(), scope,
              format: scope === 'full' ? 'zip' : scope === 'system' ? 'pgdump' : format === 'pgdump' ? 'zip' : format,
              ...(scope === 'user' && targetUserId ? { targetUserId } : { targetUserId: null }),
              retentionDays, enabled,
            })}
            disabled={!name.trim() || !effectiveCron.trim() || (scope === 'user' && !targetUserId) || props.saving}
            className="px-4 py-1.5 text-sm bg-accent text-white rounded hover:bg-accent/90 disabled:opacity-50">
            {props.saving ? 'Speichern…' : 'Speichern'}
          </button>
        </div>
    </Modal>
  );
}
