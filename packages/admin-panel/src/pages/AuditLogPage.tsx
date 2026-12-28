/**
 * Admin panel: audit log (12.3). The list first, by day, every action in plain words; a click opens what is known.
 * The entries are read-only (no delete route). Exports are signed (docs/audit-log.md).
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { ChevronDown, Loader2, Search } from 'lucide-react';
import { api, apiFetch, saveBlob } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { useLanguageStore } from '../store/language.js';
import { apiErrorFromBody, errorMessage, toastError } from '../lib/errors.js';
import { actionsMatching, auditActionLabel, changeLines } from '../lib/auditActions.js';
import { dayEndIso, dayStartIso, signatureFromHeader } from '../lib/auditFilters.js';
import { localDay, LOG_RANGES, rangeFrom, type LogRange } from '../lib/logEntries.js';
import { CopyFacts, dayName, LogLine, LogPager, ViewButtons, type Fact } from '../components/LogList.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { usePopoverDismiss } from '../components/usePopoverDismiss.js';
import { Drawer } from './backups/Drawer.js';

interface AuditEntry {
  id: string; timestamp: string; actorId: string | null; actorEmail: string | null; action: string;
  targetType: string; targetId: string | null; targetName: string | null; ipAddress: string | null; userAgent: string | null;
  changes: Record<string, unknown> | null; success: boolean; errorMsg: string | null;
}

const PAGE_SIZE = 100;
type View = '' | 'failed' | 'mailbox-access' | 'ai';
const VIEWS: ReadonlyArray<{ id: View; label: TranslationKey }> = [
  { id: '', label: 'slg_v_all' }, { id: 'failed', label: 'aud_v_failed' }, { id: 'mailbox-access', label: 'aud_v_mailboxes' }, { id: 'ai', label: 'aud_v_ai' },
];
const FORMATS = ['csv', 'pdf', 'json'] as const;
type Format = typeof FORMATS[number];

/** Check an export file against its signature (POST /admin/audit-log/verify-export, raw bytes). */
function VerifyExport({ lastSignature }: { lastSignature: string | null }) {
  const t = useT();
  const [file, setFile] = useState<File | null>(null);
  const [signature, setSignature] = useState('');
  const [result, setResult] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  async function verify() {
    if (!file || !signature.trim() || busy) return;
    setBusy(true); setResult(null);
    try {
      const res = await apiFetch('/admin/audit-log/verify-export', {
        method: 'POST', body: file, headers: { 'X-CoreMail-Signature': signature.trim() },
      }, 'application/octet-stream');
      const body = await res.json().catch(() => ({})) as { valid?: boolean };
      if (!res.ok) throw apiErrorFromBody(body, res.status);
      setResult(body.valid === true);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="space-y-4 text-sm" onSubmit={(e) => { e.preventDefault(); void verify(); }}>
      <div>
        <span className="mb-1 block font-medium text-fg" id="aud-file">{t('aud_file')}</span>
        <label className="flex cursor-pointer items-center gap-3 rounded focus-within:ring-2 focus-within:ring-accent-fg">
          <input type="file" accept=".csv,.json,.jsonl,.pdf" aria-labelledby="aud-file" className="sr-only"
            onChange={(e) => { setFile(e.target.files?.[0] ?? null); setResult(null); }} />
          <span className="btn-secondary shrink-0" aria-hidden="true">{t('aud_file_pick')}</span>
          <span className="min-w-0 truncate text-fg-muted">{file?.name ?? t('aud_file_none')}</span>
        </label>
      </div>
      <div>
        <label htmlFor="aud-sig" className="mb-1 block font-medium text-fg">{t('aud_sig')}</label>
        <input id="aud-sig" value={signature} onChange={(e) => { setSignature(e.target.value); setResult(null); }}
          className="input font-mono text-xs" placeholder="hmac-sha256=…" autoComplete="off" spellCheck={false} />
        {lastSignature && lastSignature !== signature && (
          <button type="button" className="mt-2 rounded text-accent-fg hover:underline" onClick={() => { setSignature(lastSignature); setResult(null); }}>{t('aud_sig_last')}</button>
        )}
      </div>
      <button type="submit" className="btn-primary" disabled={!file || !signature.trim() || busy}>
        {busy && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}{t('aud_check')}
      </button>
      <p role="status" className={`font-medium ${result ? 'text-success-fg' : 'text-danger-fg'}`}>
        {result === null ? '' : t(result ? 'aud_valid' : 'aud_invalid')}
      </p>
    </form>
  );
}

function ExportMenu({ busy, onExport, onVerify }: { busy: boolean; onExport: (f: Format) => void; onVerify: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  usePopoverDismiss(open, () => setOpen(false), triggerRef, menuRef);
  const item = 'block h-9 w-full whitespace-nowrap px-4 text-left text-sm text-fg outline-none hover:bg-surface-2 focus-visible:bg-surface-2';
  const run = (fn: () => void) => () => { setOpen(false); triggerRef.current?.focus(); fn(); };
  return (
    <div className="relative">
      <button ref={triggerRef} type="button" className="btn-secondary" disabled={busy} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {t('aud_export')}
        {busy ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
      </button>
      {open && <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} aria-hidden="true" />}
      {open && (
        <div ref={menuRef} role="menu" aria-label={t('aud_export')} className="absolute right-0 top-full z-20 mt-1 min-w-[12rem] overflow-hidden rounded-lg border border-line bg-surface py-1 shadow-lg">
          {FORMATS.map((f) => <button key={f} type="button" role="menuitem" className={item} onClick={run(() => onExport(f))}>{f.toUpperCase()}</button>)}
          <div role="separator" className="my-1 border-t border-line" />
          <button type="button" role="menuitem" className={item} onClick={run(onVerify)}>{t('aud_verify')}</button>
        </div>
      )}
    </div>
  );
}

export function AuditLogPage() {
  const t = useT();
  const lang = useLanguageStore((s) => s.lang) === 'de' ? 'de' : 'en';
  const locale = lang === 'de' ? 'de-DE' : 'en-GB';
  const [view, setView] = useState<View>('');
  const [range, setRange] = useState<LogRange | 'custom'>('30d');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [actor, setActor] = useState('');
  const [q, setQ] = useState('');
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [lastSignature, setLastSignature] = useState<string | null>(null);
  // Any filter change starts again at the first page.
  const filter = <T,>(setter: (v: T) => void) => (v: T) => { setter(v); setOffset(0); setOpen(null); };

  const { data: choices } = useQuery({
    queryKey: ['admin-audit-filters'],
    queryFn: () => api.get<{ actions: string[]; actors: string[] }>('/admin/audit-log/filters'),
    staleTime: 60_000,
  });
  // the search also finds the words shown here ("Zertifikat"), which the server does not know
  const searchActions = actionsMatching(choices?.actions ?? [], q, lang);

  /** The filters in view, for the list and for the exports. */
  const buildParams = (): URLSearchParams => {
    const p = new URLSearchParams();
    if (view === 'failed') p.set('success', 'false');
    else if (view) p.set('category', view);
    if (actor) p.set('actor', actor);
    if (q.trim()) {
      p.set('searchText', q.trim());
      // shortcut: at most 200 action codes per search (URL length, limit of the API), more only with a far longer list of actions
      if (searchActions.length) p.set('searchActions', searchActions.slice(0, 200).join(','));
    }
    const start = range === 'custom' ? dayStartIso(from) : rangeFrom(range);
    const end = range === 'custom' ? dayEndIso(to) : null;
    if (start) p.set('from', start);
    if (end) p.set('to', end);
    return p;
  };

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['admin-audit-log', view, range, from, to, actor, q.trim(), searchActions, offset],
    queryFn: () => {
      const params = buildParams();
      params.set('limit', String(PAGE_SIZE)); params.set('offset', String(offset));
      return api.get<{ total: number; entries: AuditEntry[] }>(`/admin/audit-log?${params}`);
    },
    refetchInterval: 30_000,
    placeholderData: (prev) => prev,
  });
  const total = data?.total ?? 0;
  // the list got shorter than the page in view: back to its last page
  useEffect(() => {
    if (data && offset > 0 && offset >= data.total) setOffset(Math.max(0, Math.ceil(data.total / PAGE_SIZE) - 1) * PAGE_SIZE);
  }, [data, offset]);

  // Fetch-to-blob with the Authorization header: no token in URLs (logs/history).
  const exportAs = async (format: Format) => {
    setExporting(true);
    try {
      const res = await apiFetch(`/admin/audit-log/export.${format}?${buildParams()}`, {}, null);
      if (!res.ok) throw apiErrorFromBody(await res.json().catch(() => ({ error: res.statusText })), res.status);
      saveBlob(await res.blob(), `audit-log-${localDay(new Date())}.${format}`);
      setLastSignature(signatureFromHeader(res.headers.get('x-coremail-signature')));
      toast.success(t('aud_exported'));
    } catch (err) {
      toastError(err);
    } finally {
      setExporting(false);
    }
  };

  const days: Array<{ day: string; entries: AuditEntry[] }> = [];
  for (const e of data?.entries ?? []) {
    const day = localDay(new Date(e.timestamp));
    if (days.at(-1)?.day !== day) days.push({ day, entries: [] });
    days.at(-1)!.entries.push(e);
  }

  const line = (e: AuditEntry) => {
    const who = e.actorEmail || e.actorId || t('aud_system');
    const when = new Date(e.timestamp);
    const fact = (key: TranslationKey, value: string | null, mono?: boolean): Fact[] => (value ? [{ label: t(key), value, mono }] : []);
    const facts: Fact[] = [
      ...fact('slg_f_time', when.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'medium' })),
      ...fact('aud_col_actor', who),
      ...fact('aud_col_target', e.targetName),
      ...fact('aud_f_error', e.success ? null : e.errorMsg),
      ...changeLines(e.changes, lang),
      ...fact('slg_f_ip', e.ipAddress, true),
      ...fact('aud_f_agent', e.userAgent, true),
      ...fact('aud_f_target_type', e.targetType, true),
      ...fact('aud_f_target_id', e.targetId, true),
      ...fact('aud_f_actor_id', e.actorId, true),
      ...fact('aud_f_code', e.action, true),
    ];
    return (
      <LogLine key={e.id} time={when.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })} facts={facts}
        open={open === e.id} onToggle={() => setOpen((o) => (o === e.id ? null : e.id))}
        colSpan={6} detailClass="pl-[5.25rem]" action={<CopyFacts facts={facts} />}
        after={<>
          <td className="truncate px-3 text-fg-muted" title={e.targetName ?? undefined}>{e.targetName}</td>
          <td className="truncate px-3 text-fg-muted" title={who}>{who}</td>
          <td className="truncate px-3 text-right font-medium text-danger-fg">{e.success ? null : t('aud_v_failed')}</td>
        </>}>
        {auditActionLabel(e.action, lang)}
      </LogLine>
    );
  };

  return (
    <div className={`${PAGE_CLASS} space-y-4`}>
      <PageHeader titleKey="nav_audit_log" description={t('aud_desc')}
        action={<ExportMenu busy={exporting} onExport={(f) => void exportAs(f)} onVerify={() => setVerifying(true)} />} />

      <ViewButtons views={VIEWS} view={view} onPick={filter(setView)} />

      <div className="flex flex-wrap gap-2">
        <div className="relative min-w-[14rem] flex-1">
          <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-subtle" aria-hidden="true" />
          <input type="search" className="input pl-9" value={q} onChange={(e) => filter(setQ)(e.target.value)} placeholder={t('aud_search')} aria-label={t('aud_search')} />
        </div>
        <select className="input w-48" value={range} onChange={(e) => filter(setRange)(e.target.value as typeof range)} aria-label={t('slg_range')}>
          {(Object.keys(LOG_RANGES) as LogRange[]).map((r) => <option key={r} value={r}>{t(`slg_range_${r}`)}</option>)}
          <option value="custom">{t('aud_range_custom')}</option>
        </select>
        {range === 'custom' && (
          <>
            <input type="date" className="input w-40" value={from} max={to || undefined} onChange={(e) => filter(setFrom)(e.target.value)} aria-label={t('aud_from')} title={t('aud_from')} />
            <input type="date" className="input w-40" value={to} min={from || undefined} onChange={(e) => filter(setTo)(e.target.value)} aria-label={t('aud_to')} title={t('aud_to')} />
          </>
        )}
        <select className="input w-56" value={actor} onChange={(e) => filter(setActor)(e.target.value)} aria-label={t('aud_col_actor')}>
          <option value="">{t('aud_actors_all')}</option>
          {(choices?.actors ?? []).map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
      </div>

      {isError && <p role="alert" className="text-sm text-danger-fg">{t('aud_load_error')}: {errorMessage(error)}</p>}

      <div className="card overflow-x-auto p-0">
        <table className="w-full min-w-[48rem] table-fixed text-sm" aria-busy={isLoading ? 'true' : undefined}>
          <caption className="sr-only">{t('nav_audit_log')}</caption>
          <colgroup><col className="w-[4.5rem]" /><col className="w-[40%]" /><col /><col /><col className="w-32" /><col className="w-12" /></colgroup>
          <thead className="sr-only">
            <tr>
              <th scope="col">{t('slg_f_time')}</th><th scope="col">{t('aud_col_action')}</th><th scope="col">{t('aud_col_target')}</th>
              <th scope="col">{t('aud_col_actor')}</th><th scope="col">{t('slg_col_status')}</th><th />
            </tr>
          </thead>
          {days.length === 0 ? (
            <tbody><tr><td colSpan={6} className="h-24 text-center text-fg-subtle">
              {isLoading ? <><Loader2 size={20} className="mx-auto animate-spin" aria-hidden="true" /><span className="sr-only">{t('dt_loading')}</span></> : t('log_empty')}
            </td></tr></tbody>
          ) : days.map((d, i) => (
            <tbody key={d.day}>
              <tr className={i ? 'border-t border-line' : ''}>
                <th scope="rowgroup" colSpan={6} className="h-9 bg-surface-2 px-4 text-left text-xs font-medium text-fg-muted">{dayName(d.day, locale, t)}</th>
              </tr>
              {d.entries.map(line)}
            </tbody>
          ))}
        </table>
      </div>

      <LogPager offset={offset} pageSize={PAGE_SIZE} total={total} onGo={(next) => { setOffset(next); setOpen(null); }} />

      {verifying && (
        <Drawer title={t('aud_verify')} subtitle={t('aud_verify_hint')} width="md:w-[32rem]" onClose={() => setVerifying(false)}><VerifyExport lastSignature={lastSignature} /></Drawer>
      )}
    </div>
  );
}
