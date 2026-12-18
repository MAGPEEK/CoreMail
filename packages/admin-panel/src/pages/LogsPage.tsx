import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns';
import toast from 'react-hot-toast';
import { RotateCcw } from 'lucide-react';
import { api } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import { errorMessage } from '../lib/errors.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { DataTable, type Column } from '../components/DataTable.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { LOG_LEVEL_SERVICES, LOG_LEVELS, effectiveLogLevel, type LogLevel } from '../lib/logLevels.js';

interface Log {
  id: string; timestamp: string; level: string; service: string; category: string; message: string;
  acknowledgedAt: string | null; acknowledgedBy: string | null;
}
interface LogsResponse { logs: Log[]; total: number }

const LEVEL_BADGE: Record<string, string> = {
  ERROR: 'badge-red',
  WARN: 'badge-yellow',
  INFO: 'badge-blue',
  DEBUG: 'badge-gray',
};

/** Per-service runtime log level (GET/PUT/DELETE /admin/logs/levels). */
function LogLevelPanel() {
  const t = useT();
  const qc = useQueryClient();
  const { can } = usePermissions();
  const writable = can('servers', 'write');
  const { data: levels = {} } = useQuery({
    queryKey: ['admin-log-levels'],
    queryFn: () => api.get<Record<string, string>>('/admin/logs/levels'),
  });
  const done = () => { toast.success(t('log_levels_saved')); void qc.invalidateQueries({ queryKey: ['admin-log-levels'] }); };
  const setLevel = useMutation({
    mutationFn: ({ key, level }: { key: string; level: LogLevel }) => api.put('/admin/logs/levels', { [key]: level }),
    onSuccess: done,
  });
  const reset = useMutation({
    mutationFn: (key: string) => api.delete(`/admin/logs/levels/${encodeURIComponent(key)}`),
    onSuccess: done,
  });
  const busy = setLevel.isPending || reset.isPending;

  const rows = [{ key: '*', aliases: [] as readonly string[] }, ...LOG_LEVEL_SERVICES];
  return (
    <div className="card space-y-3">
      <div>
        <h2 className="text-sm font-semibold text-fg">{t('log_levels_title')}</h2>
        <p className="text-xs text-fg-subtle mt-0.5">{t('log_levels_hint')}</p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-1.5">
        {rows.map(({ key, aliases }) => {
          const own = levels[key];
          const eff = effectiveLogLevel(levels, key, aliases);
          return (
            <div key={key} className="flex items-center gap-2 text-xs">
              <span className="flex-1 font-mono text-fg-muted truncate">{key === '*' ? t('log_levels_all_services') : key}</span>
              <select
                className="input w-28 py-1 text-xs"
                aria-label={`${t('log_levels_title')}: ${key}`}
                value={own ?? ''}
                disabled={!writable || busy}
                onChange={(e) => { if (e.target.value) setLevel.mutate({ key, level: e.target.value as LogLevel }); }}
              >
                <option value="">{eff && key !== '*' ? `${t('log_levels_default')} (${eff})` : t('log_levels_default')}</option>
                {LOG_LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
              </select>
              <button
                type="button"
                onClick={() => reset.mutate(key)}
                disabled={!writable || busy || !own}
                title={t('log_levels_reset')}
                aria-label={`${t('log_levels_reset')}: ${key}`}
                className="p-1 rounded text-fg-subtle hover:text-fg hover:bg-surface-2 disabled:invisible"
              >
                <RotateCcw size={12} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Entries per page (the API allows up to 500 per request, paged by offset). */
const PAGE_SIZE = 100;

export function LogsPage() {
  const t = useT();
  const [level, setLevel] = useState('');
  const [service, setService] = useState('');
  const [q, setQ] = useState('');
  const [ack, setAck] = useState<'all' | 'open' | 'acknowledged'>('all');
  // 10.13: mail-data categories (rejections, mail flow) are compliance data — only offered with that access
  const [category, setCategory] = useState('');
  const { can } = usePermissions();
  const canSeeMailData = can('compliance');
  const [offset, setOffset] = useState(0);
  // Any filter change starts again at the first page.
  const filter = <T,>(setter: (v: T) => void) => (v: T) => { setter(v); setOffset(0); };

  const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
  if (level) params.set('level', level);
  if (service.trim()) params.set('service', service.trim());
  if (q.trim()) params.set('q', q.trim());
  if (ack !== 'all') params.set('ack', ack);
  if (category) params.set('category', category);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['admin-logs', level, service.trim(), q.trim(), ack, category, offset],
    queryFn: () => api.get<LogsResponse>(`/admin/logs?${params}`),
    refetchInterval: 15_000,
    placeholderData: (prev) => prev,
  });
  const logs = data?.logs ?? [];

  const columns: Column<Log>[] = [
    {
      key: 'time', header: t('log_col_time'), className: 'font-mono text-xs text-fg-subtle whitespace-nowrap',
      cell: (log) => format(new Date(log.timestamp), 'dd.MM.yyyy HH:mm:ss.SSS'),
    },
    {
      key: 'level', header: t('log_col_level'),
      cell: (log) => <span className={`badge ${LEVEL_BADGE[log.level] ?? 'badge-gray'}`}>{log.level}</span>,
    },
    { key: 'service', header: t('log_col_service'), className: 'font-mono text-xs text-fg-subtle whitespace-nowrap', cell: (log) => log.service },
    {
      key: 'message', header: t('log_col_message'), className: 'font-mono text-xs text-fg-muted',
      cell: (log) => (
        <span className="block max-w-lg truncate" title={log.message}>
          {log.acknowledgedAt && (
            <span
              className="badge badge-gray mr-2 font-sans"
              title={`${t('log_ack_by')} ${log.acknowledgedBy ?? '—'} · ${format(new Date(log.acknowledgedAt), 'dd.MM.yyyy HH:mm')}`}
            >
              {t('log_ack_badge')}
            </span>
          )}
          {log.message}
        </span>
      ),
    },
  ];

  return (
    <div className={`${PAGE_CLASS} space-y-4`}>
      <PageHeader titleKey="nav_logs" description={t('mox_logs_desc')} />

      <LogLevelPanel />

      {isError && (
        <p role="alert" className="text-sm text-danger-fg">{t('mox_logs_load_error')}: {errorMessage(error)}</p>
      )}

      <DataTable<Log>
        rows={logs}
        columns={columns}
        rowKey={(log) => log.id}
        caption={t('nav_logs')}
        loading={isLoading}
        emptyText={t('log_empty')}
        server={{
          page: Math.floor(offset / PAGE_SIZE) + 1, pageSize: PAGE_SIZE, total: data?.total ?? 0,
          onPageChange: (p) => setOffset((p - 1) * PAGE_SIZE),
        }}
        search={{ placeholder: t('log_filter_message'), value: q, onChange: filter(setQ) }}
        filters={(
          <>
            <select className="input w-40" value={level} onChange={(e) => filter(setLevel)(e.target.value)} aria-label={t('log_col_level')}>
              <option value="">{t('log_filter_all_levels')}</option>
              {LOG_LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
            <select className="input w-40" value={ack} onChange={(e) => filter(setAck)(e.target.value as typeof ack)} aria-label={t('log_filter_ack')}>
              <option value="all">{t('log_filter_ack_all')}</option>
              <option value="open">{t('log_filter_ack_open')}</option>
              <option value="acknowledged">{t('log_filter_ack_done')}</option>
            </select>
            {canSeeMailData && (
              <select className="input w-56" value={category} onChange={(e) => filter(setCategory)(e.target.value)} aria-label={t('mfl_category')}>
                <option value="">{t('mfl_category_all')}</option>
                <option value="SMTP_REJECT">{t('mfl_category_reject')}</option>
                <option value="MAIL_FLOW">{t('mfl_category_mailflow')}</option>
              </select>
            )}
            <input className="input w-44" placeholder={t('log_filter_service')} aria-label={t('log_filter_service')} value={service} onChange={(e) => filter(setService)(e.target.value)} />
          </>
        )}
      />
    </div>
  );
}
