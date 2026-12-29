/**
 * Server → service status (12.6.0): one headline, then one row per service.
 * Logic: lib/serverStatus.ts.
 */
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, Check, CheckCircle2, HelpCircle, Loader2, Minus, RefreshCw, X, XCircle } from 'lucide-react';
import { api } from '../api/client.js';
import { errorMessage } from '../lib/errors.js';
import { rowNote, statusGroups, statusSummary, type HealthReport, type RowState, type StatusRow } from '../lib/serverStatus.js';
import { useT } from '../i18n/useT.js';
import { useLanguageStore } from '../store/language.js';

const ICONS: Record<RowState, { Icon: typeof Check; className: string }> = {
  up:      { Icon: Check,      className: 'text-success-fg' },
  down:    { Icon: X,          className: 'text-danger-fg' },
  unknown: { Icon: HelpCircle, className: 'text-fg-subtle' },
  off:     { Icon: Minus,      className: 'text-fg-subtle' },
  absent:  { Icon: Minus,      className: 'text-fg-subtle' },
};

function Row({ row }: { row: StatusRow }) {
  const t = useT();
  const { Icon, className } = ICONS[row.state];
  const note = rowNote(row);
  const bad = row.state === 'down';
  const muted = row.state === 'off' || row.state === 'absent';
  return (
    <li className="flex items-start gap-2.5 py-1.5 text-sm">
      <Icon size={16} className={`mt-0.5 shrink-0 ${className}`} aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5">
      <span className={`min-w-0 flex-1 basis-32 break-words ${bad ? 'text-danger-fg' : muted ? 'text-fg-muted' : 'text-fg'}`}>
        {row.labelKey ? t(row.labelKey) : row.id}
        {(row.state === 'up' || bad) && <span className="sr-only">: {t(bad ? 'sst_state_down' : 'sst_state_up')}</span>}
      </span>
      {note && (
        <span className={`text-xs tabular-nums ${bad ? 'text-danger-fg' : 'text-fg-subtle'}`}>
          {'text' in note ? note.text : t(note.key).replace('{ports}', note.ports ?? '')}
        </span>
      )}
      </div>
    </li>
  );
}

export function ServiceStatus() {
  const t = useT();
  const lang = useLanguageStore((s) => s.lang);
  const health = useQuery<HealthReport>({
    queryKey: ['server-health'],
    queryFn: () => api.get<HealthReport>('/admin/servers/health'),
    refetchInterval: 30_000,
  });

  if (health.isLoading) {
    return <p className="flex items-center gap-2 text-fg-subtle"><Loader2 size={16} className="animate-spin" aria-hidden="true" /> {t('mox_srv_checking')}</p>;
  }
  // an old "all running" must not stay up after a failed check
  if (health.isError || !health.data) {
    return (
      <div role="alert" className="card flex flex-wrap items-center gap-3 text-danger-fg bg-danger-bg border border-danger-line">
        <AlertCircle size={18} className="shrink-0" aria-hidden="true" />
        <p className="min-w-0 flex-1 text-sm">{t('mox_srv_health_error')}: {errorMessage(health.error)}</p>
        <button type="button" onClick={() => void health.refetch()} disabled={health.isFetching} className="btn-secondary flex items-center gap-1.5 text-sm">
          <RefreshCw size={14} aria-hidden="true" /> {t('mox_srv_retry')}
        </button>
      </div>
    );
  }

  const groups = statusGroups(health.data);
  const sum = statusSummary(groups);
  const names = sum.down.map((r) => (r.headlineKey ? t(r.headlineKey) : r.id));
  const headline = names.length === 1 ? t('sst_one_down').replace('{name}', () => names[0]!)
    : names.length > 1 ? t('sst_many_down').replace('{n}', String(names.length))
    : sum.doubtful ? t('sst_some_unknown') : t('sst_all_up');
  const [Icon, tone] = names.length ? [XCircle, 'text-danger-fg'] as const
    : sum.doubtful ? [HelpCircle, 'text-fg-subtle'] as const : [CheckCircle2, 'text-success-fg'] as const;
  const counts = [
    t('sst_summary').replace('{up}', String(sum.up)).replace('{total}', String(sum.total)),
    sum.off ? t('sst_summary_off').replace('{n}', String(sum.off)) : null,
    sum.unknown ? t('sst_summary_unknown').replace('{n}', String(sum.unknown)) : null,
  ].filter(Boolean).join(', ');
  const time = new Date(health.data.checkedAt).toLocaleTimeString(lang === 'de' ? 'de-DE' : 'en-GB');

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Icon size={24} className={`shrink-0 ${tone}`} aria-hidden="true" />
        <div className="min-w-0 flex-1 basis-52">
          <div role="status">
            <h2 className="text-lg font-medium text-fg">{headline}</h2>
            {names.length > 1 && <p className="text-sm text-danger-fg">{names.join(', ')}</p>}
          </div>
          <p className="text-xs text-fg-subtle">{counts}. {t('sst_checked').replace('{time}', time)}</p>
        </div>
        <button type="button" onClick={() => void health.refetch()} disabled={health.isFetching}
          className="btn-secondary flex items-center gap-1.5 text-sm disabled:opacity-50">
          <RefreshCw size={14} className={health.isFetching ? 'animate-spin' : ''} aria-hidden="true" /> {t('mox_srv_recheck')}
        </button>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(290px,100%),1fr))] gap-3">
        {groups.map((g) => (
          <section key={g.titleKey} className="rounded-xl border border-line bg-surface px-4 py-3">
            <h3 className="mb-1 text-base font-semibold text-fg">{t(g.titleKey)}</h3>
            <ul>{g.rows.map((row) => <Row key={row.id} row={row} />)}</ul>
          </section>
        ))}
      </div>
    </div>
  );
}
