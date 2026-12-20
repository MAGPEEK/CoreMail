/**
 * 10.13: BCP → Organisation & Compliance → Log-Weiterleitung. Forwarding of
 * audit / security / sign-in / mail-flow events to a SIEM: the syslog target
 * (RFC 5424, TLS unless explicitly allowed otherwise), the HTTPS webhook (secret
 * write-only), the redaction of addresses and subjects, the counters every
 * service process reports, and a test event over the saved settings.
 * Server: api-gateway routes/admin/log-forwarding.ts (area compliance,
 * organisation-wide admins only), docs/log-forwarding.md.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { AlertTriangle, RefreshCw, Send } from 'lucide-react';
import { api } from '../api/client.js';
import { Toggle } from '../components/Toggle.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SaveBar } from '../components/SaveBar.js';
import { WriteGuard } from '../components/Can.js';
import { useT } from '../i18n/useT.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { changeCount } from '../lib/unsaved.js';
import {
  LOG_CATEGORIES, draftOf, patchOf, statusRows, toggleCategory,
  type LogCategory, type LogForwardingDraft, type LogForwardingResponse,
} from '../lib/logForwarding.js';
import { NumberInput } from '../components/NumberInput.js';

type T = ReturnType<typeof useT>;
type TestResult = { ok: true } | { ok: false; error: string };
interface TestResponse { results: { syslog?: TestResult; webhook?: TestResult } }

const QUERY_KEY = ['admin-log-forwarding'];
const fmt = (iso: string | null): string => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }) : '—');

function Field({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor: string; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={htmlFor} className="block text-xs font-medium text-fg-muted mb-1">{label}</label>
      {children}
      {hint && <p className="text-xs text-fg-subtle mt-1">{hint}</p>}
    </div>
  );
}

function Categories({ id, value, onChange, t }: { id: string; value: LogCategory[]; onChange: (v: LogCategory[]) => void; t: T }) {
  return (
    <fieldset>
      <legend className="block text-xs font-medium text-fg-muted mb-1">{t('lf_categories')}</legend>
      <div className="flex flex-wrap gap-4">
        {LOG_CATEGORIES.map((c) => (
          <label key={c} htmlFor={`${id}-${c}`} className="flex items-center gap-2 text-sm text-fg">
            <input id={`${id}-${c}`} type="checkbox" checked={value.includes(c)} onChange={() => onChange(toggleCategory(value, c))} />
            {t(`lf_cat_${c}`)}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function SectionHead({ id, title, hint, active, onToggle, t }: {
  id: string; title: string; hint: string; active: boolean; onToggle: () => void; t: T;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div>
        <h2 id={id} className="text-sm font-semibold text-fg">{title}</h2>
        <p className="text-xs text-fg-subtle mt-0.5">{hint}</p>
      </div>
      <Toggle active={active} label={`${title}: ${t('lf_enabled')}`} onToggle={onToggle} />
    </div>
  );
}

const Warning = ({ children }: { children: ReactNode }) => (
  <div role="status" className="flex items-center gap-2 text-xs text-warning-fg bg-warning-bg border border-warning-line rounded px-3 py-2">
    <AlertTriangle size={12} className="shrink-0" aria-hidden="true" />
    {children}
  </div>
);

export function LogForwardingPage() {
  const t = useT();
  const qc = useQueryClient();
  const { can } = usePermissions();
  const canWrite = can('compliance', 'write');

  const { data, refetch, isError } = useQuery<LogForwardingResponse>({
    queryKey: QUERY_KEY,
    queryFn: () => api.get('/admin/compliance/log-forwarding'),
    refetchInterval: 30_000,
  });

  const settingsJson = data ? JSON.stringify(data.settings) : '';
  const saved = useMemo<LogForwardingDraft | null>(() => (data ? draftOf(data.settings) : null), [settingsJson]); // eslint-disable-line react-hooks/exhaustive-deps
  const [draft, setDraft] = useState<LogForwardingDraft | null>(saved);
  useEffect(() => { setDraft(saved); }, [saved]);
  const count = changeCount(saved, draft);
  const [testResult, setTestResult] = useState<TestResponse['results'] | null>(null);

  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.put<LogForwardingResponse>('/admin/compliance/log-forwarding', body),
    onSuccess: (r) => { qc.setQueryData(QUERY_KEY, r); setTestResult(null); toast.success(t('lf_saved')); },
    onError: (e: Error) => toast.error(e.message),
  });
  const test = useMutation({
    mutationFn: () => api.post<TestResponse>('/admin/compliance/log-forwarding/test'),
    onSuccess: (r) => { setTestResult(r.results); void refetch(); },
    onError: (e: Error) => toast.error(e.message),
  });

  if (isError) return <div className="p-6 text-sm text-danger-fg">{t('lf_load_failed')}</div>;
  if (!data || !draft || !saved) return <div className="p-6 text-sm text-fg-subtle">…</div>;

  const s = data.settings;
  const set = <K extends keyof LogForwardingDraft>(k: K, v: LogForwardingDraft[K]) => setDraft((d) => (d ? { ...d, [k]: v } : d));
  const onSave = () => { const body = patchOf(saved, draft); if (body) save.mutate(body); };
  const rows = statusRows(data.processes);
  const anyTarget = s.syslog.enabled || s.webhook.enabled;

  return (
    <div className={`${PAGE_CLASS} space-y-4`}>
      <PageHeader titleKey="nav_log_forwarding" description={t('lf_desc')}
        action={(
          <button
            type="button" aria-label={t('action_refresh')} title={t('action_refresh')}
            onClick={() => { void refetch(); }}
            className="p-2 text-fg-subtle border border-line-strong rounded hover:bg-surface-2"
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
        )} />

      <WriteGuard area="compliance" className="space-y-4">
        {/* Syslog */}
        <section className="bg-surface border border-line rounded p-5 space-y-4" aria-labelledby="lf-syslog">
          <SectionHead id="lf-syslog" title={t('lf_syslog_title')} hint={t('lf_syslog_hint')} t={t}
            active={draft.syslogEnabled} onToggle={() => set('syslogEnabled', !draft.syslogEnabled)} />
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_8rem] gap-3">
            <Field label={t('lf_syslog_host')} htmlFor="lf-syslog-host">
              <input id="lf-syslog-host" className="input" value={draft.syslogHost} maxLength={253} autoComplete="off"
                onChange={(e) => set('syslogHost', e.target.value)} />
            </Field>
            <Field label={t('lf_syslog_port')} htmlFor="lf-syslog-port">
              <NumberInput id="lf-syslog-port" className="input" min={1} max={65535} value={draft.syslogPort}
                onValueChange={(n) => set('syslogPort', n)} />
            </Field>
          </div>
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="text-sm font-medium text-fg">{t('lf_syslog_tls')}</p>
              <p className="text-xs text-fg-subtle mt-0.5">{t('lf_syslog_tls_hint')}</p>
            </div>
            <Toggle active={draft.syslogTls} label={t('lf_syslog_tls')}
              onToggle={() => setDraft((d) => (d ? { ...d, syslogTls: !d.syslogTls, syslogAllowInsecure: false } : d))} />
          </div>
          {!draft.syslogTls && (
            <div className="space-y-2">
              <Warning>{t('lf_syslog_insecure_warn')}</Warning>
              <label htmlFor="lf-syslog-insecure" className="flex items-center gap-2 text-sm text-fg">
                <input id="lf-syslog-insecure" type="checkbox" checked={draft.syslogAllowInsecure}
                  onChange={(e) => set('syslogAllowInsecure', e.target.checked)} />
                {t('lf_syslog_insecure')}
              </label>
            </div>
          )}
          {draft.syslogTls && (
            <Field label={t('lf_syslog_ca')} hint={t('lf_syslog_ca_hint')} htmlFor="lf-syslog-ca">
              <textarea id="lf-syslog-ca" className="input font-mono text-xs h-28" value={draft.syslogCaPem} spellCheck={false}
                placeholder="-----BEGIN CERTIFICATE-----" onChange={(e) => set('syslogCaPem', e.target.value)} />
            </Field>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label={t('lf_syslog_facility')} htmlFor="lf-syslog-facility">
              <NumberInput id="lf-syslog-facility" className="input" min={0} max={23} value={draft.syslogFacility}
                onValueChange={(n) => set('syslogFacility', n)} />
            </Field>
            <Field label={t('lf_syslog_appname')} htmlFor="lf-syslog-app">
              <input id="lf-syslog-app" className="input" value={draft.syslogAppName} maxLength={48} autoComplete="off"
                onChange={(e) => set('syslogAppName', e.target.value)} />
            </Field>
          </div>
          <Categories id="lf-syslog-cat" value={draft.syslogCategories} onChange={(v) => set('syslogCategories', v)} t={t} />
        </section>

        {/* Webhook */}
        <section className="bg-surface border border-line rounded p-5 space-y-4" aria-labelledby="lf-webhook">
          <SectionHead id="lf-webhook" title={t('lf_webhook_title')} hint={t('lf_webhook_hint')} t={t}
            active={draft.webhookEnabled} onToggle={() => set('webhookEnabled', !draft.webhookEnabled)} />
          <Field label={t('lf_webhook_url')} hint={t('lf_webhook_url_hint')} htmlFor="lf-webhook-url">
            <input id="lf-webhook-url" className="input" type="url" value={draft.webhookUrl} maxLength={2048} autoComplete="off"
              placeholder="https://" onChange={(e) => set('webhookUrl', e.target.value)} />
          </Field>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label={t('lf_webhook_header')} hint={t('lf_webhook_header_hint')} htmlFor="lf-webhook-header">
              <input id="lf-webhook-header" className="input" value={draft.webhookAuthHeader} maxLength={64} autoComplete="off"
                placeholder="Authorization" onChange={(e) => set('webhookAuthHeader', e.target.value)} />
            </Field>
            <Field label={t('lf_webhook_secret')} hint={t('lf_webhook_secret_hint')} htmlFor="lf-webhook-secret">
              <input id="lf-webhook-secret" className="input" type="password" value={draft.secret} maxLength={4096}
                autoComplete="new-password" disabled={draft.clearSecret}
                placeholder={s.webhook.hasSecret ? t('lf_webhook_secret_set') : t('lf_webhook_secret_none')}
                onChange={(e) => set('secret', e.target.value)} />
            </Field>
          </div>
          {s.webhook.secretUnreadable && <Warning>{t('lf_webhook_secret_bad')}</Warning>}
          {s.webhook.hasSecret && (
            <label htmlFor="lf-webhook-clear" className="flex items-center gap-2 text-sm text-fg">
              <input id="lf-webhook-clear" type="checkbox" checked={draft.clearSecret}
                onChange={(e) => setDraft((d) => (d ? { ...d, clearSecret: e.target.checked, secret: '' } : d))} />
              {t('lf_webhook_secret_clear')}
            </label>
          )}
          <Categories id="lf-webhook-cat" value={draft.webhookCategories} onChange={(v) => set('webhookCategories', v)} t={t} />
        </section>

        {/* Redaction */}
        <section className="bg-surface border border-line rounded p-5 space-y-4" aria-labelledby="lf-redaction">
          <div>
            <h2 id="lf-redaction" className="text-sm font-semibold text-fg">{t('lf_redaction_title')}</h2>
            <p className="text-xs text-fg-subtle mt-0.5">{t('lf_redaction_hint')}</p>
          </div>
          <div className="space-y-2" role="radiogroup" aria-labelledby="lf-redaction">
            {(['clear', 'hmac'] as const).map((m) => (
              <label key={m} className="flex items-start gap-2 text-sm text-fg">
                <input type="radio" name="lf-addresses" className="mt-1" checked={draft.addresses === m} onChange={() => set('addresses', m)} />
                <span>
                  <span className="font-medium">{t(`lf_addr_${m}`)}</span>
                  <span className="block text-xs text-fg-subtle">{t(`lf_addr_${m}_hint`)}</span>
                </span>
              </label>
            ))}
          </div>
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="text-sm font-medium text-fg">{t('lf_subject')}</p>
              <p className="text-xs text-fg-subtle mt-0.5">{t('lf_subject_hint')}</p>
            </div>
            <Toggle active={draft.subject} label={t('lf_subject')} onToggle={() => set('subject', !draft.subject)} />
          </div>
        </section>
      </WriteGuard>

      {/* Status + test */}
      <section className="bg-surface border border-line rounded p-5 space-y-3" aria-labelledby="lf-status">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="lf-status" className="text-sm font-semibold text-fg">{t('lf_status_title')}</h2>
            <p className="text-xs text-fg-subtle mt-0.5">{t('lf_status_hint')}</p>
          </div>
          <button
            type="button" onClick={() => test.mutate()}
            disabled={!canWrite || !anyTarget || count > 0 || test.isPending}
            title={count > 0 ? t('lf_test_unsaved') : anyTarget ? t('lf_test_hint') : t('lf_test_none')}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs border border-line-strong rounded text-fg hover:bg-surface-2 disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
          >
            <Send size={12} aria-hidden="true" /> {t('lf_test')}
          </button>
        </div>
        {count > 0 && anyTarget && <p className="text-xs text-fg-subtle">{t('lf_test_unsaved')}</p>}
        {!anyTarget && <p className="text-xs text-fg-subtle">{t('lf_test_none')}</p>}
        {testResult && (
          <ul role="status" className="text-xs space-y-1">
            {(['syslog', 'webhook'] as const).filter((k) => testResult[k]).map((k) => {
              const r = testResult[k]!;
              return (
                <li key={k} className={r.ok ? 'text-success-fg' : 'text-danger-fg'}>
                  {t(`lf_${k}_title`)}: {r.ok ? t('lf_test_ok') : t('lf_test_failed').replace('{error}', r.error)}
                </li>
              );
            })}
          </ul>
        )}
        {data.statusUnavailable && <Warning>{t('lf_status_unavailable')}</Warning>}
        {rows.length === 0 ? (
          <p className="text-sm text-fg-subtle">{t('lf_status_empty')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-fg-subtle border-b border-line">
                  <th className="py-2 pr-3 font-medium">{t('lf_col_service')}</th>
                  <th className="py-2 pr-3 font-medium">{t('lf_col_host')}</th>
                  <th className="py-2 pr-3 font-medium">{t('lf_col_target')}</th>
                  <th className="py-2 pr-3 font-medium text-right">{t('lf_col_queued')}</th>
                  <th className="py-2 pr-3 font-medium text-right">{t('lf_col_sent')}</th>
                  <th className="py-2 pr-3 font-medium text-right">{t('lf_col_dropped')}</th>
                  <th className="py-2 pr-3 font-medium text-right">{t('lf_col_failed')}</th>
                  <th className="py-2 pr-3 font-medium">{t('lf_col_last_success')}</th>
                  <th className="py-2 font-medium">{t('lf_col_last_error')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.key} className="border-b border-line last:border-0">
                    <td className="py-2 pr-3 text-fg">{r.service}</td>
                    <td className="py-2 pr-3 text-fg-muted">{r.host}</td>
                    <td className="py-2 pr-3 text-fg-muted">{r.target === 'syslog' ? 'Syslog' : 'Webhook'}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{r.stats.queued}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{r.stats.sent}</td>
                    <td className={`py-2 pr-3 text-right tabular-nums ${r.stats.dropped > 0 ? 'text-danger-fg' : ''}`}>{r.stats.dropped}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{r.stats.failed}</td>
                    <td className="py-2 pr-3 text-fg-muted">{fmt(r.stats.lastSuccessAt)}</td>
                    <td className="py-2 text-fg-muted">{r.stats.lastError ? `${r.stats.lastError} (${fmt(r.stats.lastErrorAt)})` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <SaveBar count={count} saving={save.isPending} canWrite={canWrite}
        onSave={onSave} onDiscard={() => setDraft(saved)} />
    </div>
  );
}
