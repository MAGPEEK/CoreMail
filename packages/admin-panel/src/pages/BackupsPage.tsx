import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { Play, RefreshCw, Settings } from 'lucide-react';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { Tabs, type TabItem } from '../components/Tabs.js';
import { useT } from '../i18n/useT.js';
import { useAccessStore } from '../store/access.js';
import { backupCapabilities } from '../lib/permissions.js';
import { utcToday } from '../lib/backupOverview.js';
import { ACTION_BTN, BACKUPS_KEY, useBackupUsers } from './backups/shared.js';
import { MailboxesTab, useRestoreSources, type MailboxFilter } from './backups/MailboxesTab.js';
import { OverviewTab } from './backups/OverviewTab.js';
import { RestoreTab } from './backups/RestoreTab.js';
import { RunsPanel, useRuns } from './backups/RunsPanel.js';
import { SettingsPanel } from './backups/SettingsPanel.js';
import { StartPanel } from './backups/StartPanel.js';

type Tab = 'overview' | 'mailboxes' | 'restore';

/**
 * Backup & Restore: overview (state, cards, calendar), mailboxes and restore. The tab,
 * the opened day (`day=2026-12-26`, `day=all`) and the mailbox filter are in the address.
 *
 * Roles: ORGANIZATION / SERVER_MANAGEMENT operate the backups, VIEW_ONLY_ORG reads,
 * COMPLIANCE_MANAGEMENT (action backupMailboxData) works with mailbox backups only — no
 * schedules, settings, full backup or delete (lib/permissions.ts backupCapabilities).
 */
export function BackupsPage() {
  const t = useT();
  const qc = useQueryClient();
  const caps = backupCapabilities(useAccessStore((s) => s.areas), useAccessStore((s) => s.actions));
  const [params, setParams] = useSearchParams();
  const [panel, setPanel] = useState<'start' | 'settings' | null>(null);
  // the archive key holds an address, so it stays out of the URL
  const [restoreKey, setRestoreKey] = useState<string | null>(null);
  const fetching = useIsFetching({ queryKey: [BACKUPS_KEY] }) > 0;
  const runsQuery = useRuns(null);
  const runs = runsQuery.data?.pages[0]?.items ?? [];

  const tabs: TabItem<Tab>[] = [
    { id: 'overview', label: t('bkp_tab_overview') },
    { id: 'mailboxes', label: t('bkp_tab_mailboxes') },
    ...(caps.mailboxData ? [{ id: 'restore' as const, label: t('arx_bk_restore') }] : []),
  ];
  const tab = tabs.find((x) => x.id === params.get('tab'))?.id ?? 'overview';
  const day = params.get('day');
  const runsDay = day === 'all' || /^\d{4}-\d{2}-\d{2}$/.test(day ?? '') ? day : null;
  const showParam = params.get('show');
  const show: MailboxFilter = showParam === 'none' || showParam === 'failed' ? showParam : null;

  const go = (to: { tab: Tab; day?: string; show?: MailboxFilter }) => setParams({
    ...(to.tab !== 'overview' ? { tab: to.tab } : {}), ...(to.day ? { day: to.day } : {}), ...(to.show ? { show: to.show } : {}),
  });
  const openRestore = (key: string) => { setRestoreKey(key); go({ tab: 'restore' }); };
  /** After every start: today's runs show the progress. */
  const showProgress = () => {
    setPanel(null);
    setRestoreKey(null);
    void qc.invalidateQueries({ queryKey: [BACKUPS_KEY] });
    go({ tab: 'overview', day: utcToday() });
  };

  return (
    <div className={PAGE_CLASS}>
      <PageHeader titleKey="nav_backups" description={t('bkp_desc')} action={
        <>
          <button type="button" className="btn-ghost" onClick={() => void qc.invalidateQueries({ queryKey: [BACKUPS_KEY] })}>
            <RefreshCw size={14} className={fetching ? 'animate-spin' : ''} aria-hidden="true" />{t('action_refresh')}
          </button>
          {caps.operations && (
            <button type="button" className="btn-ghost" onClick={() => setPanel('settings')}><Settings size={14} aria-hidden="true" />{t('bkp_settings')}</button>
          )}
          {(caps.manage || caps.mailboxData) && (
            <button type="button" className={ACTION_BTN} onClick={() => setPanel('start')}><Play size={14} aria-hidden="true" />{t('bkp_start')}</button>
          )}
        </>
      } />
      <Tabs<Tab> label={t('nav_backups')} tabs={tabs} active={tab} onSelect={(id) => { setRestoreKey(null); go({ tab: id }); }}>
        {tab === 'overview' && (
          <OverviewTab runs={runs} canManage={caps.manage}
            onDay={(d) => go({ tab, day: d })} onAllRuns={() => go({ tab, day: 'all' })}
            onMailboxes={(f) => go({ tab: 'mailboxes', show: f })} onSettings={caps.operations ? () => setPanel('settings') : null} />
        )}
        {tab === 'mailboxes' && <MailboxesTab runs={runs} show={show} onShow={(f) => go({ tab, show: f })} onRestore={openRestore} />}
        {tab === 'restore' && <Restore key={restoreKey ?? ''} initialKey={restoreKey} onStarted={showProgress} />}
      </Tabs>
      {runsDay && <RunsPanel day={runsDay === 'all' ? null : runsDay} onClose={() => go({ tab, show })} onRestore={openRestore} />}
      {panel === 'start' && <StartPanel onClose={() => setPanel(null)} onStarted={showProgress} />}
      {panel === 'settings' && <SettingsPanel onClose={() => setPanel(null)} onStarted={showProgress} />}
    </div>
  );
}

function Restore({ initialKey, onStarted }: { initialKey: string | null; onStarted: () => void }) {
  const { data: users = [] } = useBackupUsers();
  return <RestoreTab users={users} sources={useRestoreSources()} initialKey={initialKey} onStarted={onStarted} />;
}
