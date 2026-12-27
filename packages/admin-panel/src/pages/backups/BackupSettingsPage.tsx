import { useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Archive, CalendarDays, CheckCircle2, ChevronRight, Database, MinusCircle, Plus, Shield, XCircle, type LucideIcon } from 'lucide-react';
import { api } from '../../api/client.js';
import { Can } from '../../components/Can.js';
import { useConfirm } from '../../components/ConfirmDialog.js';
import { PAGE_CLASS } from '../../components/PageHeader.js';
import { Tabs } from '../../components/Tabs.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { useAccessStore } from '../../store/access.js';
import { backupCoverage, type CoverageState } from '../../lib/backupRestore.js';
import { backupCapabilities } from '../../lib/permissions.js';
import { clearUnsaved, hasUnsaved } from '../../lib/unsaved.js';
import { fill, settingsPath, settingsTabOf, utcToday, SETTINGS_TABS, type SettingsTab, type SuggestionKind } from '../../lib/backupOverview.js';
import { ImportSection, IMPORT_SECTION_ID } from './ImportSection.js';
import { ProtectionTab } from './ProtectionTab.js';
import { RetentionTab } from './RetentionTab.js';
import { ScheduleCard } from './ScheduleCard.js';
import { ScheduleEditor } from './ScheduleEditor.js';
import { StorageBudget } from './StorageSettings.js';
import {
  scheduleCardId, ACTION_BTN, BACKUPS_KEY, LoadError, Notice, useBackupUsers, useBackupWrite, useSchedules, type BackupSchedule,
} from './shared.js';

const TAB_UI: Record<SettingsTab, { label: TranslationKey; title: TranslationKey; desc: TranslationKey; icon: LucideIcon }> = {
  schedules: { label: 'bkp_set_schedules', title: 'bkp_set_schedules', desc: 'bsc_page_schedules', icon: CalendarDays },
  retention: { label: 'bsc_ret_title', title: 'bsc_ret_title', desc: 'bsc_ret_desc', icon: Archive },
  storage: { label: 'bkp_set_storage', title: 'bkst_title', desc: 'bkst_intro', icon: Database },
  protection: { label: 'bkp_set_protection', title: 'bpr_title', desc: 'bpr_subtitle', icon: Shield },
};

/** The editor that is open on the schedules tab: an existing schedule, a new one, or a new one of a kind. */
type Editing = BackupSchedule | 'new' | SuggestionKind;

/**
 * "Einstellungen" of the backups (`/backups/settings/<tab>`; area servers read, changes as noted per section).
 * Only the active tab is mounted, so leaving it with unsaved edits asks.
 */
export function BackupSettingsPage() {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const location = useLocation();
  const caps = backupCapabilities(useAccessStore((s) => s.areas), useAccessStore((s) => s.actions));
  // these settings are changed by the organisation management only (API: 403 for everyone else)
  const orgAdmin = useAccessStore((s) => s.role) === 'ORGANIZATION_MANAGEMENT';
  const tab = settingsTabOf(useParams()['tab']);
  // the overview opens the editor with a suggestion
  const [editing, setEditing] = useState<Editing | null>(() => (location.state as { create?: SuggestionKind } | null)?.create ?? null);

  if (!caps.operations) return <Navigate to="/backups" replace />;
  if (!tab) return <Navigate to={settingsPath('schedules')} replace />;

  const leave = async (to: string) => {
    if (hasUnsaved() && !(await confirm({ title: t('unsaved_leave_title'), message: t('unsaved_leave_message'), confirmLabel: t('unsaved_leave_confirm') }))) return;
    clearUnsaved();
    navigate(to);
  };
  const back = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!hasUnsaved() || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    void leave('/backups');
  };
  /** After "run now": the backup page shows today's runs. */
  const showProgress = () => {
    void qc.invalidateQueries({ queryKey: [BACKUPS_KEY] });
    navigate(`/backups?day=${utcToday()}`);
  };
  const { title, desc, icon: TitleIcon } = TAB_UI[tab];

  return (
    <div className={PAGE_CLASS}>
      <nav aria-label={t('bsc_breadcrumb')} className="mb-3 flex items-center gap-1 text-xs text-fg-muted">
        <span>{t('bkp_settings')}</span>
        <ChevronRight size={14} aria-hidden="true" />
        <Link to="/backups" onClick={back} className="underline hover:no-underline">{t('nav_backups')}</Link>
      </nav>
      <header className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-xl font-semibold leading-tight tracking-tight text-fg">
            <TitleIcon size={20} className="shrink-0" aria-hidden="true" />{t(title)}
          </h1>
          <p className="mt-1 text-sm text-fg-muted">{t(desc)}</p>
        </div>
        {tab === 'schedules' && (
          <Can area="servers" access="write" mode="hide">
            <button type="button" className={ACTION_BTN} onClick={() => setEditing('new')}><Plus size={14} aria-hidden="true" />{t('bsc_create')}</button>
          </Can>
        )}
      </header>
      <Tabs<SettingsTab> label={t('bkp_settings')} active={tab} onSelect={(id) => void leave(settingsPath(id))} panelClassName="space-y-4 pt-5"
        tabs={SETTINGS_TABS.map((id) => {
          const Icon = TAB_UI[id].icon;
          return { id, label: <span className="inline-flex items-center gap-1.5"><Icon size={14} aria-hidden="true" />{t(TAB_UI[id].label)}</span> };
        })}>
        {tab === 'schedules' && <Schedules editing={editing} setEditing={setEditing} onStarted={showProgress} />}
        {tab === 'retention' && <RetentionTab canWriteManual={orgAdmin} />}
        {tab === 'storage' && <StorageBudget canWrite={orgAdmin} />}
        {tab === 'protection' && <ProtectionTab canWrite={orgAdmin} />}
      </Tabs>
    </div>
  );
}

// ─── Schedules ──────────────────────────────────────────────────────────────

/** The time, again every minute: the cards count down to the next run. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function Schedules({ editing, setEditing, onStarted }: { editing: Editing | null; setEditing: (e: Editing | null) => void; onStarted: () => void }) {
  const t = useT();
  const confirm = useConfirm();
  const now = useNow();
  const { data: schedules, isError, refetch } = useSchedules(true);
  const { data: users = [] } = useBackupUsers();
  const navigate = useNavigate();
  const toRetention = (id: string) => navigate(settingsPath('retention', scheduleCardId(id)));
  const [created, setCreated] = useState<string | null>(null);
  const runNow = useBackupWrite((id: string) => api.post(`/admin/backups/schedules/${id}/run-now`, {}), () => { onStarted(); return t('arx_bk_sched_triggered'); });
  const remove = useBackupWrite((id: string) => api.delete(`/admin/backups/schedules/${id}`), () => t('arx_bk_sched_deleted'));
  // future runs only; what the old ZIP backups would free is counted right away and shown below
  const toIncremental = useBackupWrite(async (s: BackupSchedule) => {
    await api.put(`/admin/backups/schedules/${s.id}`, { format: 'snapshot' });
    await api.post('/admin/backups/store/import?dryRun=1', {}).catch(() => undefined); // the section offers it again
  }, (_, s) => {
    document.getElementById(IMPORT_SECTION_ID)?.scrollIntoView({ block: 'nearest' });
    return fill(t('bkp_switched'), { name: s.name });
  });

  if (!schedules) return isError ? <LoadError onRetry={() => void refetch()} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>;
  const askDelete = async (s: BackupSchedule) => {
    if (await confirm({ title: t('arx_bk_sched_delete_title').replace('{name}', s.name), message: t('arx_bk_sched_delete_msg'), confirmLabel: t('action_delete') })) remove.mutate(s.id);
  };
  return (
    <>
      {created && (
        <Notice tone="info" action={<button type="button" className="underline hover:no-underline" onClick={() => toRetention(created)}>{t('bsc_ret_set')}</button>}>
          {t('bsc_ret_created')}
        </Notice>
      )}
      {schedules.length === 0 ? (
        <div className="card flex flex-col items-center gap-3 py-8 text-center">
          <p className="text-sm text-fg-muted">{t('bsc_empty')}</p>
          <Can area="servers" access="write" mode="hide">
            <button type="button" className="btn-primary" onClick={() => setEditing('new')}><Plus size={14} aria-hidden="true" />{t('bsc_create')}</button>
          </Can>
        </div>
      ) : (
          <ul className="space-y-3">
            {schedules.map((s) => (
              <ScheduleCard key={s.id} schedule={s} users={users} now={now}
                runBusy={runNow.isPending} removeBusy={remove.isPending} switchBusy={toIncremental.isPending}
                onRun={() => runNow.mutate(s.id)} onEdit={() => setEditing(s)} onDelete={() => void askDelete(s)} onRetention={() => toRetention(s.id)} onSwitch={() => toIncremental.mutate(s)} />
            ))}
          </ul>
      )}
      <ImportSection />
      <Coverage schedules={schedules} />
      {editing && (
        <ScheduleEditor initial={typeof editing === 'string' ? null : editing} {...(editing === 'full' || editing === 'system' ? { prefill: editing } : {})}
          onClose={() => { setEditing(null); navigate(settingsPath('schedules'), { replace: true, state: null }); }} onCreated={setCreated} />
      )}
    </>
  );
}

const COVERAGE_UI: Record<CoverageState, { label: TranslationKey; className: string; icon: ReactNode }> = {
  covered: { label: 'arx_bk_cov_covered', className: 'text-success-fg', icon: <CheckCircle2 size={14} aria-hidden="true" /> },
  partial: { label: 'arx_bk_cov_partial', className: 'text-warning-fg', icon: <AlertCircle size={14} aria-hidden="true" /> },
  missing: { label: 'arx_bk_cov_missing', className: 'text-danger-fg', icon: <XCircle size={14} aria-hidden="true" /> },
  manual: { label: 'arx_bk_cov_manual', className: 'text-fg-muted', icon: <MinusCircle size={14} aria-hidden="true" /> },
};

function Coverage({ schedules }: { schedules: BackupSchedule[] }) {
  const t = useT();
  return (
    <section aria-labelledby="bk-coverage">
      <h3 id="bk-coverage" className="text-sm font-semibold text-fg">{t('arx_bk_auto_title')}</h3>
      <p className="mt-0.5 text-sm text-fg-muted">{t('arx_bk_auto_desc')}</p>
      <ul className="mt-2 divide-y divide-line text-sm">
        {backupCoverage(schedules).map((c) => (
          <li key={c.what} className="flex items-start gap-2 py-1.5">
            <span className={`inline-flex w-36 shrink-0 items-center gap-1 ${COVERAGE_UI[c.state].className}`}>{COVERAGE_UI[c.state].icon}{t(COVERAGE_UI[c.state].label)}</span>
            <span className="text-fg">{c.what}<span className="block text-fg-muted">{c.detail}</span></span>
          </li>
        ))}
      </ul>
    </section>
  );
}
