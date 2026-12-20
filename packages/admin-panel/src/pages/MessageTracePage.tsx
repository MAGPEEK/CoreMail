import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Search, Download, Loader2, ArrowRight, RefreshCw } from 'lucide-react';
import toast from 'react-hot-toast';
import { api, downloadFile } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { useLanguageStore } from '../store/language.js';
import { MessageTraceDetail } from '../components/MessageTraceDetail.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { DataTable, type Column } from '../components/DataTable.js';

interface TraceItem {
  id: string; timestamp: string; level: string; message: string;
  // 10.13: the normalised view of the API (size / spamScore are numbers); `metadata` keeps the 10.12 shape
  flow: Record<string, unknown> | null;
}

/** A metadata value as display text ('' when not recorded). */
function text(m: Record<string, unknown>, key: string): string {
  const v = m[key];
  return typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
}

// Status labels with translation
const STATUS_LABELS: Record<string, { key: TranslationKey; color: string }> = {
  ACCEPTED:   { key: 'mox_mt_status_accepted',   color: 'blue'   },
  DELIVERED:  { key: 'mox_mt_status_delivered',  color: 'green'  },
  JUNK:       { key: 'mox_mt_status_junk',       color: 'purple' },
  REJECTED:   { key: 'mox_mt_status_rejected',   color: 'red'    },
  DEFERRED:   { key: 'mox_mt_status_deferred',   color: 'amber'  },
  QUARANTINE: { key: 'mox_mt_status_quarantine', color: 'orange' },
};

const COLOR_CLASS: Record<string, string> = {
  blue:   'bg-info-bg text-info-fg',
  green:  'bg-success-bg text-success-fg',
  purple: 'bg-info-bg text-info-fg',
  red:    'bg-danger-bg text-danger-fg',
  amber:  'bg-warning-bg text-warning-fg',
  orange: 'bg-warning-bg text-warning-fg',
  gray:   'bg-surface-2 text-fg-muted',
};

function StatusBadge({ status }: { status: string }) {
  const t = useT();
  const base = 'px-2 py-0.5 rounded text-xs font-medium';
  const info = STATUS_LABELS[status];
  if (!info) return <span className={`${base} ${COLOR_CLASS['gray']}`}>{status || '–'}</span>;
  return <span className={`${base} ${COLOR_CLASS[info.color]}`}>{t(info.key)}</span>;
}

const LIMIT = 100;

export function MessageTracePage() {
  const t = useT();
  const lang = useLanguageStore((s) => s.lang);

  const [sender, setSender]       = useState('');
  const [recipient, setRecipient] = useState('');
  const [subject, setSubject]     = useState('');
  const [status, setStatus]       = useState('');
  const [traceId, setTraceId]     = useState('');
  const [fromDate, setFromDate]   = useState('');
  const [toDate, setToDate]       = useState('');
  const [page, setPage]           = useState(1);
  // 10.2: entry shown in the detail side panel
  const [detailId, setDetailId]   = useState<string | null>(null);
  // The table follows the APPLIED filters (Search / Enter), not every keystroke.
  // datetime-local values are local time → sent as ISO instants.
  const currentFilters = () => {
    const iso = (v: string) => { const d = v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d.toISOString() : ''; };
    return { sender: sender.trim(), recipient: recipient.trim(), subject: subject.trim(), status, traceId: traceId.trim(), from: iso(fromDate), to: iso(toDate) };
  };
  const [applied, setApplied] = useState(currentFilters);

  const { data, isLoading, isFetching, isError, refetch } = useQuery<{ items: TraceItem[]; total: number; truncated?: boolean }>({
    queryKey: ['message-trace', applied, page],
    // API client adds /api/v1 automatically → path without /api/v1
    queryFn: () => api.get(`/admin/message-trace?${new URLSearchParams({ ...applied, page: String(page), limit: String(LIMIT) }).toString()}`),
    placeholderData: (prev) => prev,
  });

  function handleSearch() {
    const next = currentFilters();
    setPage(1);
    if (JSON.stringify(next) === JSON.stringify(applied)) void refetch(); else setApplied(next);
  }
  function handleReset() {
    setSender(''); setRecipient(''); setSubject('');
    setStatus(''); setTraceId(''); setFromDate(''); setToDate('');
    setPage(1);
    setApplied({ sender: '', recipient: '', subject: '', status: '', traceId: '', from: '', to: '' });
  }

  const items = data?.items ?? [];
  const total = data?.total ?? 0;

  const [exporting, setExporting] = useState(false);
  // Authenticated download (Authorization header) with the same filters as the
  // table — window.open() could not send the token and dropped subject/status.
  function exportCsv() {
    const qs = new URLSearchParams(applied);
    setExporting(true);
    downloadFile(`/admin/message-trace/export?${qs.toString()}`, 'message-trace.csv')
      .catch((err: unknown) => { toast.error(err instanceof Error ? err.message : String(err)); })
      .finally(() => setExporting(false));
  }

  const statusOptions: Array<{ value: string; label: string }> = [
    { value: '', label: t('mox_mt_status_all') },
    ...Object.entries(STATUS_LABELS).map(([value, s]) => ({ value, label: t(s.key) })),
  ];
  const onEnter = (e: React.KeyboardEvent) => { if (e.key === 'Enter') handleSearch(); };

  const columns: Column<TraceItem>[] = [
    {
      key: 'time', header: t('mox_mt_col_time'), className: 'text-xs text-fg-subtle whitespace-nowrap',
      cell: (item) => new Date(item.timestamp).toLocaleString(lang === 'en' ? 'en-GB' : 'de-DE'),
    },
    {
      key: 'route', header: t('mox_mt_col_route'),
      cell: (item) => {
        const m = item.flow ?? {};
        return (
          <div className="flex items-center gap-1 text-sm">
            <span className="text-fg-muted">{text(m, 'sender') || '–'}</span>
            <ArrowRight size={12} className="text-fg-subtle shrink-0" aria-hidden="true" />
            <span className="text-fg-muted">{text(m, 'recipient') || '–'}</span>
          </div>
        );
      },
    },
    {
      key: 'subject', header: t('mt_subject'),
      cell: (item) => {
        const m = item.flow ?? {};
        const subj = text(m, 'subject') || t('mt_no_subject');
        const messageId = text(m, 'messageId');
        return (
          <>
            <p className="text-sm text-fg-muted truncate max-w-[14.25rem]" title={subj}>{subj}</p>
            {messageId && (
              <p className="text-xs text-fg-subtle font-mono truncate max-w-[14.25rem]" title={messageId}>{messageId}</p>
            )}
          </>
        );
      },
    },
    { key: 'status', header: t('mt_status'), cell: (item) => <StatusBadge status={text(item.flow ?? {}, 'status')} /> },
    {
      key: 'details', header: t('mox_mt_col_details'), className: 'text-xs text-fg-subtle',
      cell: (item) => {
        const m = item.flow ?? {};
        const reason = text(m, 'reason'), spamScore = text(m, 'spamScore'), size = Number.parseInt(text(m, 'size'), 10);
        return (
          <>
            {reason && <span className="text-danger-fg">{reason}</span>}
            {spamScore && <span> {t('mox_mt_spam')} {spamScore}</span>}
            {Number.isFinite(size) && <span> {Math.round(size / 1024)} KB</span>}
          </>
        );
      },
    },
  ];

  return (
    <div className={PAGE_CLASS}>
      <PageHeader
        titleKey="nav_message_trace"
        description={t('mox_mt_desc')}
        action={(
          <button
            type="button"
            onClick={() => void refetch()}
            disabled={isLoading || isFetching}
            className="btn-secondary flex items-center gap-1.5 text-sm disabled:opacity-50"
          >
            <RefreshCw size={13} className={(isLoading || isFetching) ? 'animate-spin' : ''} aria-hidden="true" />
            {t('action_refresh')}
          </button>
        )}
      />

      {/* Search form */}
      <div className="bg-surface rounded-xl border border-line p-4 mb-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 mb-3">
          <div>
            <label htmlFor="mt-sender" className="field-label">{t('mt_sender')}</label>
            <input id="mt-sender" value={sender} onChange={e => setSender(e.target.value)}
              onKeyDown={onEnter} className="input" placeholder="user@domain.com" />
          </div>
          <div>
            <label htmlFor="mt-recipient" className="field-label">{t('mox_mt_recipient')}</label>
            <input id="mt-recipient" value={recipient} onChange={e => setRecipient(e.target.value)}
              onKeyDown={onEnter} className="input" placeholder="user@domain.com" />
          </div>
          <div>
            <label htmlFor="mt-subject" className="field-label">{t('mox_mt_subject_contains')}</label>
            <input id="mt-subject" value={subject} onChange={e => setSubject(e.target.value)}
              onKeyDown={onEnter} className="input" placeholder="Re: Meeting" />
          </div>
          <div>
            <label htmlFor="mt-status" className="field-label">{t('mt_status')}</label>
            <select id="mt-status" value={status} onChange={e => setStatus(e.target.value)} className="input">
              {statusOptions.map(o => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="mt-trace-id" className="field-label">{t('mfl_trace_id')}</label>
            <input id="mt-trace-id" value={traceId} onChange={e => setTraceId(e.target.value)}
              onKeyDown={onEnter} className="input font-mono" spellCheck={false} autoComplete="off" />
          </div>
          <div>
            <label htmlFor="mt-from" className="field-label">{t('mox_mt_from_date')}</label>
            <input id="mt-from" type="datetime-local" value={fromDate}
              onChange={e => setFromDate(e.target.value)} className="input" />
          </div>
          <div>
            <label htmlFor="mt-to" className="field-label">{t('mox_mt_to_date')}</label>
            <input id="mt-to" type="datetime-local" value={toDate}
              onChange={e => setToDate(e.target.value)} className="input" />
          </div>
        </div>
        <div className="flex justify-between items-center gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <button type="button" onClick={exportCsv} disabled={exporting}
              className="btn-secondary flex items-center gap-1.5 text-xs disabled:opacity-50">
              {exporting ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Download size={13} aria-hidden="true" />} {t('mox_mt_export')}
            </button>
            <button type="button" onClick={handleReset}
              className="btn-secondary flex items-center gap-1.5 text-xs text-fg-subtle">
              {t('mox_mt_reset')}
            </button>
          </div>
          <button type="button" onClick={handleSearch} disabled={isLoading || isFetching}
            className="btn-secondary flex items-center gap-1.5">
            {(isLoading || isFetching)
              ? <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              : <Search size={14} aria-hidden="true" />}
            {t('action_search')}
          </button>
        </div>
      </div>

      {isError && <p role="alert" className="mb-3 text-sm text-danger-fg">{t('mox_mt_load_error')}</p>}

      <DataTable<TraceItem>
        rows={items}
        columns={columns}
        rowKey={(item) => item.id}
        caption={t('nav_message_trace')}
        loading={isLoading}
        emptyText={t('mox_mt_no_results')}
        server={{ page, pageSize: LIMIT, total, onPageChange: setPage }}
        onActivate={(item) => setDetailId(item.id)}
        activeKey={detailId}
      />
      {data?.truncated && <p className="mt-2 text-xs text-fg-subtle">{t('mox_mt_truncated')}</p>}

      {detailId && (
        <MessageTraceDetail id={detailId} onClose={() => setDetailId(null)} onOpen={setDetailId}
          renderStatus={(s) => <StatusBadge status={s} />} />
      )}
    </div>
  );
}
