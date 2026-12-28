import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { ChevronDown, ChevronLeft, ChevronRight, Loader2, RotateCcw, Search, X } from 'lucide-react';
import { api } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { useLanguageStore } from '../store/language.js';
import { errorMessage, toastError } from '../lib/errors.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { Drawer } from './backups/Drawer.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { LOG_LEVEL_SERVICES, LOG_LEVELS, effectiveLogLevel, type LogLevel } from '../lib/logLevels.js';
import {
  dayBounds, describeEntry, localDay, logDays, LOG_RANGES, LOG_VIEWS, reasonKey,
  type LogEntry, type LogRange, type LogView, type RejectionGroup,
} from '../lib/logEntries.js';

interface LogsResponse { logs: LogEntry[]; total: number; rejections?: RejectionGroup[] }

/** Per-service runtime log level (GET/PUT/DELETE /admin/logs/levels). */
function LogLevels() {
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
    onSuccess: done, onError: toastError,
  });
  const reset = useMutation({
    mutationFn: (key: string) => api.delete(`/admin/logs/levels/${encodeURIComponent(key)}`),
    onSuccess: done, onError: toastError,
  });
  const busy = setLevel.isPending || reset.isPending;

  return (
    <ul className="divide-y divide-line">
      {[{ key: '*', aliases: [] as readonly string[] }, ...LOG_LEVEL_SERVICES].map(({ key, aliases }) => {
        const own = levels[key];
        const eff = effectiveLogLevel(levels, key, aliases);
        const name = key === '*' ? t('slg_service_all') : key;
        return (
          <li key={key} className="flex h-12 items-center gap-2 text-sm">
            <span className="min-w-0 flex-1 truncate text-fg">{name}</span>
            <button
              type="button"
              onClick={() => reset.mutate(key)}
              disabled={!writable || busy || !own}
              title={t('log_levels_reset')}
              aria-label={`${t('log_levels_reset')}: ${name}`}
              className="btn-icon disabled:invisible"
            >
              <RotateCcw size={16} aria-hidden="true" />
            </button>
            <select
              className="input w-44"
              aria-label={`${t('slg_levels')}: ${name}`}
              value={own ?? ''}
              disabled={!writable || busy}
              onChange={(e) => { if (e.target.value) setLevel.mutate({ key, level: e.target.value as LogLevel }); }}
            >
              <option value="">{eff && key !== '*' ? `${t('log_levels_default')} (${eff})` : t('log_levels_default')}</option>
              {LOG_LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
          </li>
        );
      })}
    </ul>
  );
}

/** Entries per page (the API allows up to 500 per request, paged by offset). */
const PAGE_SIZE = 100;
const TONE = { danger: 'font-medium text-danger-fg', warning: 'font-medium text-warning-fg', plain: 'text-fg-subtle' } as const;
const VIEW_KEYS: Record<LogView, TranslationKey> = {
  '': 'slg_v_all', problems: 'slg_v_problems', rejected: 'slg_v_rejected', mail: 'slg_v_mail', security: 'slg_v_security',
};
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

interface Fact { label: string; value: string; mono?: boolean | undefined }

/** One line of the list; a click opens what is known about it. */
function LogLine({ time, type, tone = 'plain', children, status, facts, open, onToggle, action }: {
  time: string; type: string; tone?: keyof typeof TONE; children: ReactNode; status: ReactNode;
  facts: Fact[]; open: boolean; onToggle: () => void; action: ReactNode;
}) {
  return (
    <Fragment>
      <tr className={`h-10 cursor-pointer border-t border-line transition-colors duration-150 ${open ? 'bg-surface-2' : 'hover:bg-surface-2'}`}
        onClick={(e) => { if (!(e.target as HTMLElement).closest('button')) onToggle(); }}>
        <td className="whitespace-nowrap pl-4 pr-3 tabular-nums text-fg-subtle">{time}</td>
        <td className={`whitespace-nowrap px-3 ${TONE[tone]}`}>{type}</td>
        <td className="px-3">
          <button type="button" onClick={onToggle} aria-expanded={open}
            className="block w-full truncate rounded text-left text-fg outline-none focus-visible:ring-2 focus-visible:ring-accent-fg">{children}</button>
        </td>
        <td className="truncate px-3 text-right text-fg-subtle">{status}</td>
        <td className="pr-4"><ChevronDown size={16} aria-hidden="true" className={`text-fg-subtle transition-transform duration-150 ${open ? 'rotate-180' : ''}`} /></td>
      </tr>
      {open && (
        <tr className="bg-surface-2">
          <td className="pb-4 pl-[12.25rem] pr-4 pt-1" colSpan={5}>
            <dl className="grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)] gap-x-4 gap-y-1">
              {facts.map((f) => (
                <Fragment key={f.label}>
                  <dt className="text-fg-subtle">{f.label}</dt>
                  <dd className={`break-words text-fg ${f.mono ? 'font-mono text-xs leading-5' : ''}`}>{f.value}</dd>
                </Fragment>
              ))}
            </dl>
            <div className="mt-3 flex flex-wrap gap-2">{action}</div>
          </td>
        </tr>
      )}
    </Fragment>
  );
}

export function LogsPage() {
  const t = useT();
  const locale = useLanguageStore((s) => s.lang) === 'de' ? 'de-DE' : 'en-GB';
  const qc = useQueryClient();
  const { can } = usePermissions();
  const canSeeMailData = can('compliance'); // rejections and mail flow name senders and recipients
  const canAcknowledge = can('servers', 'write');
  const [view, setView] = useState<LogView>('');
  const [range, setRange] = useState<LogRange>('7d');
  const [service, setService] = useState('');
  const [q, setQ] = useState('');
  const [ack, setAck] = useState<'all' | 'open' | 'acknowledged'>('all');
  /** "Show one by one": the rejections of one group. */
  const [only, setOnly] = useState<{ day: string; reason: string } | null>(null);
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [showLevels, setShowLevels] = useState(false);
  // Any filter change starts again at the first page.
  const filter = <T,>(setter: (v: T) => void) => (v: T) => { setter(v); setOffset(0); setOpen(null); };
  const pickView = filter((v: LogView) => { setView(v); setOnly(null); setAck('all'); });

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['admin-logs', view, range, service, q.trim(), ack, only, offset],
    queryFn: () => {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset), groupTz: TIME_ZONE });
      if (view) params.set('view', view);
      if (service) params.set('service', service);
      if (q.trim()) params.set('q', q.trim());
      if (ack !== 'all') params.set('ack', ack);
      if (only) {
        const { from, to } = dayBounds(only.day);
        params.set('from', from); params.set('to', to); params.set('reason', only.reason);
      } else if (range === '24h') params.set('from', new Date(Date.now() - 86_400_000).toISOString());
      else if (LOG_RANGES[range]) {
        // whole days, so the count of a grouped line is the count of its day
        const start = new Date();
        start.setDate(start.getDate() - LOG_RANGES[range]);
        params.set('from', dayBounds(localDay(start)).from);
      }
      return api.get<LogsResponse>(`/admin/logs?${params}`);
    },
    refetchInterval: 15_000,
    placeholderData: (prev) => prev,
  });
  const { data: services } = useQuery({
    queryKey: ['admin-log-services'],
    queryFn: () => api.get<{ services: string[] }>('/admin/logs/services'),
    staleTime: 300_000,
  });
  const acknowledge = useMutation({
    mutationFn: (id: string) => api.post(`/admin/logs/${encodeURIComponent(id)}/acknowledge`, {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-logs'] });
      void qc.invalidateQueries({ queryKey: ['admin-dashboard'] });
    },
    onError: toastError,
  });

  const total = data?.total ?? 0;
  // the list got shorter than the page in view (entries acknowledged or expired): back to its last page
  useEffect(() => {
    if (data && offset > 0 && offset >= data.total) setOffset(Math.max(0, Math.ceil(data.total / PAGE_SIZE) - 1) * PAGE_SIZE);
  }, [data, offset]);
  const days = logDays(data?.logs ?? [], data?.rejections ?? []);
  const toggle = (key: string) => setOpen((o) => (o === key ? null : key));
  const time = (iso: string) => new Date(iso).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  const today = localDay(new Date());
  const yesterday = localDay(new Date(new Date().setDate(new Date().getDate() - 1)));
  const longDay = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const dayName = (day: string) => (day === today ? t('slg_today') : day === yesterday ? t('slg_yesterday') : longDay(day));
  const go = (next: number) => { setOffset(next); setOpen(null); };

  const entryLine = (e: LogEntry) => {
    const d = describeEntry(e);
    const when = new Date(e.timestamp).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'medium' });
    const facts: Fact[] = [{ label: t('slg_f_time'), value: when }, ...d.facts.map((f) => ({ ...f, label: t(f.label) }))];
    if (e.acknowledgedAt) facts.push({ label: t('log_ack_badge'), value: `${e.acknowledgedBy ?? '—'}, ${new Date(e.acknowledgedAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })}` });
    const canAck = d.tone !== 'plain' && !e.acknowledgedAt && canAcknowledge;
    const ackButton = (
      <button type="button" className="btn-secondary px-2 py-1 text-xs" disabled={acknowledge.isPending} onClick={() => acknowledge.mutate(e.id)}>{t('slg_ack')}</button>
    );
    return (
      <LogLine key={e.id} time={time(e.timestamp)} type={t(d.type)} tone={e.acknowledgedAt ? 'plain' : d.tone} open={open === e.id} onToggle={() => toggle(e.id)} facts={facts}
        status={canAck ? ackButton : e.acknowledgedAt ? t('log_ack_badge') : d.status ? t(d.status) : null}
        action={(
          <button type="button" className="btn-secondary px-2 py-1 text-xs"
            onClick={() => { copyToClipboard(facts.map((f) => `${f.label}: ${f.value}`).join('\n')).then(() => toast.success(t('slg_copied')), () => toast.error(t('slg_copy_failed'))); }}>
            {t('slg_copy')}
          </button>
        )}>
        {d.lead && `${t(d.lead)}: `}{d.text}
      </LogLine>
    );
  };

  const groupLine = (g: RejectionGroup) => {
    const key = `${g.day}/${g.reason}`;
    const facts: Fact[] = [
      { label: t('slg_f_period'), value: g.first === g.last ? time(g.last) : `${time(g.first)} ${t('slg_to')} ${time(g.last)}` },
      ...(g.reply ? [{ label: t('slg_f_reply_top'), value: g.reply, mono: true }] : []),
      ...(g.ips ? [{ label: t('slg_f_ips'), value: g.ips.toLocaleString(locale) }] : []),
      ...(g.ip ? [{ label: t('slg_f_ip_top'), value: g.ip, mono: true }] : []),
    ];
    return (
      <LogLine key={key} time={time(g.last)} type={t('slg_rejected')} open={open === key} onToggle={() => toggle(key)} facts={facts} status={null}
        action={(
          <button type="button" className="btn-secondary px-2 py-1 text-xs" onClick={() => { pickView('rejected'); setOnly({ day: g.day, reason: g.reason }); }}>{t('slg_single')}</button>
        )}>
        <span className="tabular-nums">{g.count.toLocaleString(locale)} ×</span> {t(reasonKey(g.reason))}
      </LogLine>
    );
  };

  return (
    <div className={`${PAGE_CLASS} space-y-4`}>
      <PageHeader titleKey="nav_logs" description={t('slg_desc')}
        action={<button type="button" className="btn-secondary" onClick={() => setShowLevels(true)}>{t('slg_levels')}</button>} />

      <div role="group" aria-label={t('slg_views')} className="flex flex-wrap gap-1">
        {LOG_VIEWS.filter((v) => canSeeMailData || (v !== 'rejected' && v !== 'mail')).map((v) => (
          <button key={v} type="button" aria-pressed={view === v} onClick={() => pickView(v)}
            className={`h-8 whitespace-nowrap rounded px-3 text-sm outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-accent-fg ${
              view === v ? 'bg-surface-3 font-medium text-fg' : 'text-fg-muted hover:bg-surface-2 hover:text-fg'}`}>
            {t(VIEW_KEYS[v])}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap gap-2">
        <div className="relative min-w-[14rem] flex-1">
          <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-subtle" aria-hidden="true" />
          <input type="search" className="input pl-9" value={q} onChange={(e) => filter(setQ)(e.target.value)} placeholder={t('slg_search')} aria-label={t('slg_search')} />
        </div>
        {only ? (
          <button type="button" className="btn-secondary" aria-label={`${t('slg_filter_clear')}: ${longDay(only.day)}, ${t(reasonKey(only.reason))}`} onClick={() => filter(setOnly)(null)}>
            {dayName(only.day)}, {t(reasonKey(only.reason))} <X size={16} aria-hidden="true" />
          </button>
        ) : (
          <select className="input w-48" value={range} onChange={(e) => filter(setRange)(e.target.value as LogRange)} aria-label={t('slg_range')}>
            {(Object.keys(LOG_RANGES) as LogRange[]).map((r) => <option key={r} value={r}>{t(`slg_range_${r}`)}</option>)}
          </select>
        )}
        <select className="input w-48" value={service} onChange={(e) => filter(setService)(e.target.value)} aria-label={t('slg_f_service')}>
          <option value="">{t('slg_service_all')}</option>
          {(services?.services ?? []).map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        {view === 'problems' && (
          <select className="input w-48" value={ack} onChange={(e) => filter(setAck)(e.target.value as typeof ack)} aria-label={t('log_filter_ack')}>
            <option value="all">{t('slg_ack_all')}</option>
            <option value="open">{t('log_filter_ack_open')}</option>
            <option value="acknowledged">{t('log_filter_ack_done')}</option>
          </select>
        )}
      </div>

      {isError && (
        <p role="alert" className="text-sm text-danger-fg">{t('mox_logs_load_error')}: {errorMessage(error)}</p>
      )}

      <div className="card overflow-x-auto p-0">
        <table className="w-full min-w-[40rem] table-fixed text-sm" aria-busy={isLoading ? 'true' : undefined}>
          <caption className="sr-only">{t('nav_logs')}</caption>
          <colgroup><col className="w-[4.5rem]" /><col className="w-28" /><col /><col className="w-32" /><col className="w-12" /></colgroup>
          <thead className="sr-only">
            <tr>
              <th scope="col">{t('slg_f_time')}</th><th scope="col">{t('slg_col_type')}</th><th scope="col">{t('slg_col_event')}</th>
              <th scope="col">{t('slg_col_status')}</th><th />
            </tr>
          </thead>
          {days.length === 0 ? (
            <tbody><tr><td colSpan={5} className="h-24 text-center text-fg-subtle">
              {isLoading ? <><Loader2 size={20} className="mx-auto animate-spin" aria-hidden="true" /><span className="sr-only">{t('dt_loading')}</span></> : t('log_empty')}
            </td></tr></tbody>
          ) : days.map((d, i) => (
            <tbody key={d.day}>
              <tr className={i ? 'border-t border-line' : ''}>
                <th scope="rowgroup" colSpan={5} className="h-9 bg-surface-2 px-4 text-left text-xs font-medium text-fg-muted">{dayName(d.day)}</th>
              </tr>
              {d.rows.map((r) => (r.kind === 'entry' ? entryLine(r.entry) : groupLine(r.group)))}
            </tbody>
          ))}
        </table>
      </div>

      {total > PAGE_SIZE && (
        <nav className="flex items-center justify-end gap-2 text-xs text-fg-subtle" aria-label={t('dt_pagination')}>
          <button type="button" className="btn-secondary px-2 py-1" disabled={offset === 0} onClick={() => go(offset - PAGE_SIZE)} aria-label={t('dt_prev_page')}><ChevronLeft size={16} aria-hidden="true" /></button>
          <span className="tabular-nums" aria-live="polite">{t('dt_page')} {offset / PAGE_SIZE + 1} / {Math.ceil(total / PAGE_SIZE)}</span>
          <button type="button" className="btn-secondary px-2 py-1" disabled={offset + PAGE_SIZE >= total} onClick={() => go(offset + PAGE_SIZE)} aria-label={t('dt_next_page')}><ChevronRight size={16} aria-hidden="true" /></button>
        </nav>
      )}

      {showLevels && (
        <Drawer title={t('slg_levels')} subtitle={t('slg_levels_hint')} width="md:w-[32rem]" onClose={() => setShowLevels(false)}><LogLevels /></Drawer>
      )}
    </div>
  );
}
