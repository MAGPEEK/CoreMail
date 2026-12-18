import { useState, useEffect, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Plus, Trash2, RefreshCw, CheckCircle2, XCircle,
  TestTube2, ChevronRight, Network, Settings, RotateCcw, AlertCircle,
  Database,
} from 'lucide-react';
import { api } from '../api/client.js';
import toast from 'react-hot-toast';
import { Toggle as ToggleSwitch } from '../components/Toggle.js';
import { Can, WriteGuard } from '../components/Can.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SaveBar } from '../components/SaveBar.js';
import { SubNav } from '../components/SubNav.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { useT } from '../i18n/useT.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { changeCount, hasUnsaved } from '../lib/unsaved.js';

type T = ReturnType<typeof useT>;

// ─── Types ────────────────────────────────────────────────────────────────────

interface LdapSummary {
  domainId:    string;
  domainName:  string;
  host:        string;
  port:        number;
  ssl:         boolean;
  baseDN:      string;
  bindDN:      string;
  syncEnabled: boolean;
  lastSyncAt:  string | null;
  enabled?:    boolean;
  startTls?:   boolean;
  tlsVerify?:  boolean;
  syncIntervalMinutes?: number;
  lastSyncResult?: SyncResult | null;
}

interface SyncResult {
  ok: boolean;
  error?: string;
  found?: number; created?: number; updated?: number; deactivated?: number; reactivated?: number; skipped?: number;
  conflicts?: string[];
  /** 10.12.1: the run would have deactivated more than 25 % of the active LDAP accounts — nobody was deactivated. */
  blocked?: { wouldDeactivate: number; activeLdapUsers: number };
  forced?: boolean;
  finishedAt?: string;
}

interface LdapConfig extends LdapSummary {
  userDN:      string;
  userFilter:  string;
  groupFilter: string | null;
  attributeMap: Record<string, string>;
  tlsCaCert?:  string | null;
  allowLocalTakeover?: boolean;
  hasBindPassword?: boolean;
}

interface LdapTestResult {
  success: boolean;
  message: string;
  steps?: { step: string; ok: boolean; detail?: string }[];
  usersFound?: number | string;
  lookup?: { email: string; found: boolean; dn?: string; mailMatches?: boolean; ambiguous?: boolean };
}

const fill = (text: string, vars: Record<string, string | number>): string =>
  text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));

function syncSummary(t: T, r: SyncResult | null | undefined): string {
  if (!r) return '—';
  if (!r.ok) return fill(t('aux_ldap_sync_error'), { error: r.error ?? t('aux_ldap_unknown') });
  if (r.blocked) return fill(t('aux_ldap_sync_blocked'), { n: r.blocked.wouldDeactivate, total: r.blocked.activeLdapUsers });
  return fill(t('aux_ldap_sync_counts'), { found: r.found ?? 0, created: r.created ?? 0, updated: r.updated ?? 0, deactivated: r.deactivated ?? 0 })
    + (r.reactivated ? fill(t('aux_ldap_sync_reactivated'), { n: r.reactivated }) : '')
    + (r.conflicts?.length ? fill(t('aux_ldap_sync_conflicts'), { n: r.conflicts.length }) : '');
}

interface Domain { id: string; name: string }

type Section = 'list' | 'detail' | 'sync' | 'attributemap';

// Keys = what @coremail/auth-ldap reads (email, displayName, uid = stable directory id).
const DEFAULT_ATTR_MAP: Record<string, string> = {
  email:       'mail',
  displayName: 'displayName',
  uid:         'objectGUID',
};

/** Form defaults of a new connection (server defaults: LDAPS 636, sync daily). */
const DEFAULT_FORM = {
  domainId:    '',
  host:        '',
  port:        636,
  ssl:         true,
  baseDN:      '',
  bindDN:      '',
  bindPassword: '',
  userDN:      '',
  userFilter:  '(sAMAccountName={{username}})',
  groupFilter: '',
  syncEnabled: true,
  enabled:     true,
  startTls:    false,
  tlsVerify:   true,
  tlsCaCert:   '',
  allowLocalTakeover: false,
  syncIntervalMinutes: 1440,
};

const inputCls = 'w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent-fg';
const labelCls = 'text-xs font-medium text-fg-muted block mb-1';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fmtDt(iso: string | null) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function Toggle({ value, onChange, label }: { value: boolean; onChange: (v: boolean) => void; label: string }) {
  return <ToggleSwitch active={value} label={label} onToggle={() => onChange(!value)} />;
}

function SwitchRow({ title, hint, children }: { title: string; hint: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between py-2 border-t border-line gap-4">
      <div>
        <p className="text-sm font-medium text-fg">{title}</p>
        <p className="text-xs text-fg-subtle">{hint}</p>
      </div>
      {children}
    </div>
  );
}

// ─── Connection List ──────────────────────────────────────────────────────────

function ConnectionsList({
  configs, onSelect, onDelete, onSync, syncing,
}: {
  configs: LdapSummary[];
  onSelect: (domainId: string) => void;
  onDelete: (domainId: string) => void;
  onSync: (domainId: string) => void;
  syncing: boolean;
}) {
  const t = useT();
  const confirm = useConfirm();
  return (
    <div className="space-y-3">
      {configs.length === 0 ? (
        <div className="bg-surface rounded-lg border border-line py-16 text-center">
          <Network size={28} className="mx-auto text-fg-subtle mb-3" aria-hidden="true" />
          <p className="text-sm font-medium text-fg-subtle">{t('aux_ldap_empty')}</p>
          <p className="text-xs text-fg-subtle mt-1">{t('aux_ldap_empty_hint')}</p>
        </div>
      ) : (
        <div className="bg-surface rounded-lg border border-line overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-surface-2 border-b border-line text-xs font-semibold text-fg-subtle uppercase tracking-wide">
                <th className="text-left px-4 py-2.5">{t('aux_ldap_col_domain')}</th>
                <th className="text-left px-4 py-2.5">Host</th>
                <th className="text-left px-4 py-2.5">Base DN</th>
                <th className="text-center px-4 py-2.5">{t('aux_ldap_col_sync')}</th>
                <th className="text-left px-4 py-2.5">{t('aux_ldap_col_last_sync')}</th>
                <th className="px-4 py-2.5"><span className="sr-only">{t('aux_ldap_col_actions')}</span></th>
              </tr>
            </thead>
            <tbody>
              {configs.map(c => (
                <tr key={c.domainId} className="border-b border-line hover:bg-surface-2">
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <div className={`w-2 h-2 rounded-full ${c.enabled === false ? 'bg-surface-3' : 'bg-success'}`}
                        title={c.enabled === false ? t('aux_ldap_login_disabled') : t('aux_active_lc')} />
                      <span className="font-medium text-fg">{c.domainName}</span>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-xs font-mono text-fg-muted">
                    {c.ssl ? 'ldaps://' : 'ldap://'}{c.host}:{c.port}
                  </td>
                  <td className="px-4 py-3 text-xs font-mono text-fg-muted truncate max-w-[180px]" title={c.baseDN}>{c.baseDN}</td>
                  <td className="px-4 py-3 text-center">
                    {c.syncEnabled
                      ? <span className="text-xs px-1.5 py-0.5 bg-success-bg text-success-fg rounded-full">{t('aux_active_lc')}</span>
                      : <span className="text-xs px-1.5 py-0.5 bg-surface-2 text-fg-subtle rounded-full">{t('aux_inactive_lc')}</span>}
                  </td>
                  <td className="px-4 py-3 text-xs text-fg-subtle">{fmtDt(c.lastSyncAt)}</td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-1.5">
                      <Can area="identity" access="write" mode="hide">
                      <button type="button" aria-label={t('aux_ldap_sync_now')} onClick={() => onSync(c.domainId)} title={t('aux_ldap_sync_now')}
                        disabled={syncing || c.enabled === false}
                        className="p-1 text-fg-subtle hover:text-accent-fg transition-colors disabled:opacity-40"><RotateCcw size={13} className={syncing ? 'animate-spin' : ''} aria-hidden="true" /></button>
                      </Can>
                      <button type="button" aria-label={t('aux_ldap_configure')} onClick={() => onSelect(c.domainId)} title={t('aux_ldap_configure')}
                        className="p-1 text-fg-subtle hover:text-accent-fg transition-colors"><Settings size={13} aria-hidden="true" /></button>
                      <Can area="identity" access="write" mode="hide">
                      <button type="button" aria-label={t('action_delete')} title={t('action_delete')}
                        onClick={() => { void (async () => {
                          if (await confirm({ title: fill(t('aux_ldap_delete_title'), { domain: c.domainName }), message: t('aux_ldap_delete_message'), confirmLabel: t('action_delete') })) onDelete(c.domainId);
                        })(); }}
                        className="p-1 text-fg-subtle hover:text-danger-fg transition-colors"><Trash2 size={13} aria-hidden="true" /></button>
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
  );
}

// ─── Config Form ──────────────────────────────────────────────────────────────

function ConfigForm({ domainId, domains, onSaved }: {
  domainId: string | null; domains: Domain[]; onSaved: () => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const { can } = usePermissions();

  const { data: existing } = useQuery<LdapConfig>({
    queryKey: ['admin-ldap', domainId],
    queryFn:  () => api.get(`/admin/ldap/${domainId}`),
    enabled:  !!domainId,
  });

  // 10.12: draft next to the saved values; bindPassword is never returned — empty = keep the stored one.
  // Keyed on the editable values only: a refetch after a scheduled sync (lastSync*) keeps the draft.
  const existingKey = existing ? JSON.stringify({ ...existing, lastSyncAt: null, lastSyncResult: null }) : '';
  const saved = useMemo(() => (existing
    ? { ...DEFAULT_FORM, ...existing, groupFilter: existing.groupFilter ?? '', tlsCaCert: existing.tlsCaCert ?? '', bindPassword: '' }
    : { ...DEFAULT_FORM, domainId: domainId ?? '' }), [existingKey, domainId]); // eslint-disable-line react-hooks/exhaustive-deps
  const [form, setForm] = useState(saved);
  useEffect(() => { setForm(saved); }, [saved]);
  const count = changeCount(saved, form);
  const [attempted, setAttempted] = useState(false);

  const [testResult, setTestResult] = useState<LdapTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [testEmail, setTestEmail] = useState('');

  const save = useMutation({
    mutationFn: (data: typeof form) => api.put<LdapConfig>(`/admin/ldap/${data.domainId}`, data),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-ldap'] });
      toast.success(t('aux_ldap_saved'));
      // the refetched config carries no password: clear it, or a password-only change stays "unsaved"
      setForm(f => ({ ...f, bindPassword: '' }));
      setAttempted(false);
      onSaved();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  async function handleTest() {
    if (!form.domainId) return;
    setTesting(true); setTestResult(null);
    try {
      const r = await api.post<LdapTestResult>(`/admin/ldap/${form.domainId}/test`, testEmail ? { email: testEmail } : {});
      setTestResult(r);
    } catch (e) {
      setTestResult({ success: false, message: (e as Error).message });
    } finally {
      setTesting(false);
    }
  }

  const set = (k: keyof typeof form, v: unknown) => setForm(f => ({ ...f, [k]: v }));

  const portOk = Number.isInteger(form.port) && form.port >= 1 && form.port <= 65535;
  const canSave = !!form.domainId && !!form.host.trim() && portOk && !!form.baseDN.trim() && !!form.bindDN.trim()
    && !!form.userDN.trim() && form.userFilter.includes('{{') && (!!existing || !!form.bindPassword);

  return (
    <>
    <WriteGuard area="identity" className="space-y-5 max-w-2xl">
      <div className="card p-5 space-y-4">
        <p className="text-sm font-semibold text-fg-muted">{t('aux_ldap_connection')}</p>

        {!domainId && (
          <div>
            <label className={labelCls} htmlFor="ldap-domain">{t('aux_ldap_col_domain')} *</label>
            <select id="ldap-domain" value={form.domainId} onChange={e => set('domainId', e.target.value)} className={inputCls}>
              <option value="">{t('aux_sso_choose_domain')}</option>
              {domains.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="sm:col-span-2">
            <label className={labelCls} htmlFor="ldap-host">{t('aux_ldap_host')} *</label>
            <input id="ldap-host" value={form.host} onChange={e => set('host', e.target.value)}
              placeholder="dc.example.com" className={inputCls} />
          </div>
          <div>
            <label className={labelCls} htmlFor="ldap-port">Port *</label>
            <input id="ldap-port" type="number" value={form.port} onChange={e => set('port', e.target.value === '' ? 0 : Number(e.target.value))}
              className={inputCls} />
            <p className="text-xs text-fg-subtle mt-1">{t('hint_default')}: 636 (LDAPS) / 389</p>
          </div>
        </div>

        <SwitchRow title={t('aux_ldap_ldaps')} hint={t('aux_ldap_ldaps_hint')}>
          <Toggle label={t('aux_ldap_ldaps')} value={form.ssl} onChange={v => { set('ssl', v); set('port', v ? 636 : 389); }} />
        </SwitchRow>

        {!form.ssl && (
          <SwitchRow title="StartTLS" hint={t('aux_ldap_starttls_hint')}>
            <Toggle label="StartTLS" value={form.startTls} onChange={v => set('startTls', v)} />
          </SwitchRow>
        )}

        <div>
          <label className={labelCls} htmlFor="ldap-basedn">Base DN *</label>
          <input id="ldap-basedn" value={form.baseDN} onChange={e => set('baseDN', e.target.value)}
            placeholder="DC=example,DC=com" className={`${inputCls} font-mono`} />
        </div>

        <div>
          <label className={labelCls} htmlFor="ldap-binddn">{t('aux_ldap_bind_dn')} *</label>
          <input id="ldap-binddn" value={form.bindDN} onChange={e => set('bindDN', e.target.value)}
            placeholder="CN=coremail-svc,OU=ServiceAccounts,DC=example,DC=com" className={`${inputCls} font-mono`} />
        </div>

        <div>
          <label className={labelCls} htmlFor="ldap-bindpw">
            {t('aux_ldap_bind_password')} {existing ? <span className="text-fg-subtle">({t('aux_empty_unchanged')})</span> : '*'}
          </label>
          <input id="ldap-bindpw" type="password" value={form.bindPassword} onChange={e => set('bindPassword', e.target.value)}
            placeholder={existing?.hasBindPassword ? '••••••••' : ''} autoComplete="new-password" className={inputCls} />
        </div>
      </div>

      <div className="card p-5 space-y-4">
        <p className="text-sm font-semibold text-fg-muted">{t('aux_ldap_user_search')}</p>

        <div>
          <label className={labelCls} htmlFor="ldap-userdn">User DN *</label>
          <input id="ldap-userdn" value={form.userDN} onChange={e => set('userDN', e.target.value)}
            placeholder="OU=Users,DC=example,DC=com" className={`${inputCls} font-mono`} />
        </div>

        <div>
          <label className={labelCls} htmlFor="ldap-userfilter">{t('aux_ldap_user_filter')}</label>
          <input id="ldap-userfilter" value={form.userFilter} onChange={e => set('userFilter', e.target.value)} className={`${inputCls} font-mono`} />
          <p className="text-xs text-fg-subtle mt-1">
            <code className="bg-surface-2 px-1 rounded">{'{{username}}'}</code> {t('aux_ldap_filter_username')}{' '}
            <code className="bg-surface-2 px-1 rounded">{'{{email}}'}</code> {t('aux_ldap_filter_email')}{' '}
            {t('hint_default')}: <code className="bg-surface-2 px-1 rounded">(sAMAccountName={'{{username}}'})</code>.{' '}
            {t('aux_ldap_filter_mail')}
          </p>
        </div>

        <SwitchRow title={t('aux_ldap_login_enabled')} hint={t('aux_ldap_login_enabled_hint')}>
          <Toggle label={t('aux_ldap_login_enabled')} value={form.enabled} onChange={v => set('enabled', v)} />
        </SwitchRow>

        <SwitchRow title={t('aux_ldap_scheduled_sync')} hint={t('aux_ldap_scheduled_sync_hint')}>
          <div className="flex items-center gap-2">
            <select value={form.syncIntervalMinutes} onChange={e => set('syncIntervalMinutes', parseInt(e.target.value))}
              disabled={!form.syncEnabled} aria-label={t('aux_ldap_interval')}
              className="border border-line-strong rounded px-2 py-1 text-xs disabled:opacity-50">
              <option value={60}>{t('aux_ldap_hourly')}</option>
              <option value={360}>{t('aux_ldap_every_6h')}</option>
              <option value={720}>{t('aux_ldap_every_12h')}</option>
              <option value={1440}>{t('aux_ldap_daily')} ({t('hint_default')})</option>
              <option value={10080}>{t('aux_ldap_weekly')}</option>
            </select>
            <Toggle label={t('aux_ldap_scheduled_sync')} value={form.syncEnabled} onChange={v => set('syncEnabled', v)} />
          </div>
        </SwitchRow>

        {/* 10.12: rarely changed fields */}
        <details className="border-t border-line pt-3">
          <summary className="cursor-pointer select-none text-sm font-medium text-fg-muted hover:text-fg">{t('advanced_section')}</summary>
          <div className="space-y-4 mt-3">
            <div>
              <label className={labelCls} htmlFor="ldap-groupfilter">{t('aux_ldap_sync_filter')}</label>
              <input id="ldap-groupfilter" value={form.groupFilter ?? ''} onChange={e => set('groupFilter', e.target.value)}
                placeholder="(memberOf=CN=Mail-Users,OU=Groups,DC=example,DC=com)" className={`${inputCls} font-mono`} />
              <p className="text-xs text-fg-subtle mt-1">{t('aux_ldap_sync_filter_hint')}</p>
            </div>
            <SwitchRow title={t('aux_ldap_tls_verify')} hint={t('aux_ldap_tls_verify_hint')}>
              <Toggle label={t('aux_ldap_tls_verify')} value={form.tlsVerify} onChange={v => set('tlsVerify', v)} />
            </SwitchRow>
            <div>
              <label className={labelCls} htmlFor="ldap-ca">{t('aux_ldap_own_ca')}</label>
              <textarea id="ldap-ca" value={form.tlsCaCert} onChange={e => set('tlsCaCert', e.target.value)} rows={3}
                placeholder="-----BEGIN CERTIFICATE-----"
                className="w-full border border-line-strong rounded px-3 py-1.5 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-accent-fg" />
            </div>
            <SwitchRow title={t('aux_ldap_takeover')} hint={t('aux_ldap_takeover_hint')}>
              <Toggle label={t('aux_ldap_takeover')} value={form.allowLocalTakeover} onChange={v => set('allowLocalTakeover', v)} />
            </SwitchRow>
          </div>
        </details>
      </div>

      {/* Test result */}
      {testResult && (
        <div className={`flex items-start gap-2 p-3 rounded-lg border text-sm ${
          testResult.success
            ? 'bg-success-bg border-success-line text-success-fg'
            : 'bg-danger-bg border-danger-line text-danger-fg'
        }`}>
          {testResult.success ? <CheckCircle2 size={15} className="shrink-0 mt-0.5" aria-hidden="true" /> : <XCircle size={15} className="shrink-0 mt-0.5" aria-hidden="true" />}
          <div className="space-y-0.5 min-w-0">
            <p>{testResult.message}</p>
            {testResult.steps?.map(s => (
              <p key={s.step} className="text-xs font-mono break-all">{s.ok ? '✓' : '✗'} {s.step}: {s.detail}</p>
            ))}
            {testResult.lookup && (
              <p className="text-xs">
                {testResult.lookup.email}: {testResult.lookup.found
                  ? `${testResult.lookup.ambiguous ? t('aux_ldap_ambiguous') : testResult.lookup.dn}${testResult.lookup.mailMatches === false ? ` — ${t('aux_ldap_mail_mismatch')}` : ''}`
                  : t('aux_ldap_not_found')}
              </p>
            )}
          </div>
        </div>
      )}

      <div className="flex flex-wrap gap-3">
        <input value={testEmail} onChange={e => setTestEmail(e.target.value)} placeholder={t('aux_ldap_test_address')}
          aria-label={t('aux_ldap_test_address')}
          className="border border-line-strong rounded px-3 py-1.5 text-sm w-56 focus:outline-none focus:ring-2 focus:ring-accent-fg" />
        <button
          type="button"
          onClick={() => void handleTest()}
          disabled={testing || !form.host || !existing}
          title={existing ? t('aux_ldap_test_saved_title') : t('aux_ldap_save_first')}
          className="flex items-center gap-2 px-4 py-2 text-sm border border-line-strong rounded-lg hover:bg-surface-2 disabled:opacity-50"
        >
          <TestTube2 size={14} aria-hidden="true" />
          {testing ? t('aux_testing') : t('aux_ldap_test')}
        </button>
      </div>
      <p className="text-xs text-fg-subtle">{t('aux_ldap_test_hint')}</p>
    </WriteGuard>
    <SaveBar count={count} saving={save.isPending} canWrite={can('identity', 'write')}
      error={attempted && count > 0 && !canSave ? t('aux_required_missing') : null}
      onSave={() => { if (canSave) save.mutate(form); else setAttempted(true); }}
      onDiscard={() => { setForm(saved); setAttempted(false); }} />
    </>
  );
}

// ─── Sync Section ─────────────────────────────────────────────────────────────

function SyncSection({ configs }: { configs: LdapSummary[] }) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();

  // 10.12.1: `force` overrides the deactivation limit for this one run (audited server-side)
  const syncMut = useMutation({
    mutationFn: ({ domainId, force }: { domainId: string; force: boolean }) =>
      api.post<{ ok: boolean; syncedAt: string; result: SyncResult }>(`/admin/ldap/${domainId}/sync`, force ? { force: true } : {}),
    onSuccess: (r, { domainId }) => {
      void qc.invalidateQueries({ queryKey: ['admin-ldap'] });
      const text = `${configs.find(c => c.domainId === domainId)?.domainName}: ${syncSummary(t, { ...r.result, ok: true })}`;
      if (r.result.blocked) toast.error(text); else toast.success(text);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  async function forceSync(c: LdapSummary) {
    const blocked = c.lastSyncResult?.blocked;
    if (!blocked) return;
    if (await confirm({
      title: fill(t('aux_ldap_sync_force_title'), { domain: c.domainName }),
      message: fill(t('aux_ldap_sync_force_message'), { n: blocked.wouldDeactivate, total: blocked.activeLdapUsers }),
      confirmLabel: t('aux_ldap_sync_force'),
    })) syncMut.mutate({ domainId: c.domainId, force: true });
  }

  return (
    <div className="space-y-4">
      <div className="flex gap-2 bg-info-bg border border-info-line rounded-lg p-3 text-xs text-info-fg">
        <AlertCircle size={13} className="shrink-0 mt-0.5" aria-hidden="true" />
        <p>{t('aux_ldap_sync_info')}</p>
      </div>

      <div className="bg-surface rounded-lg border border-line overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-surface-2 border-b border-line text-xs font-semibold text-fg-subtle uppercase tracking-wide">
              <th className="text-left px-4 py-2.5">{t('aux_ldap_col_domain')}</th>
              <th className="text-left px-4 py-2.5">{t('aux_ldap_connection')}</th>
              <th className="text-center px-4 py-2.5">Status</th>
              <th className="text-left px-4 py-2.5">{t('aux_ldap_col_last_sync')}</th>
              <th className="px-4 py-2.5"><span className="sr-only">{t('aux_ldap_col_actions')}</span></th>
            </tr>
          </thead>
          <tbody>
            {configs.length === 0 ? (
              <tr><td colSpan={5} className="text-center py-10 text-fg-subtle text-xs">{t('aux_ldap_empty')}</td></tr>
            ) : configs.map(c => (
              <tr key={c.domainId} className="border-b border-line hover:bg-surface-2">
                <td className="px-4 py-3 font-medium text-fg">{c.domainName}</td>
                <td className="px-4 py-3 text-xs font-mono text-fg-muted">{c.ssl ? 'ldaps://' : 'ldap://'}{c.host}:{c.port}</td>
                <td className="px-4 py-3 text-center">
                  {c.syncEnabled
                    ? <span className="text-xs px-1.5 py-0.5 bg-success-bg text-success-fg rounded-full">{t('aux_active_lc')}</span>
                    : <span className="text-xs px-1.5 py-0.5 bg-surface-2 text-fg-subtle rounded-full">{t('aux_disabled_lc')}</span>}
                </td>
                <td className="px-4 py-3 text-xs text-fg-subtle">
                  {fmtDt(c.lastSyncAt)}
                  <div className="text-[11px] text-fg-subtle">{syncSummary(t, c.lastSyncResult)}</div>
                </td>
                <td className="px-4 py-3">
                  <Can area="identity" access="write">
                  <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => syncMut.mutate({ domainId: c.domainId, force: false })}
                    disabled={c.enabled === false || syncMut.isPending}
                    className="flex items-center gap-1 text-xs px-2.5 py-1 border border-line rounded hover:bg-surface-2 disabled:opacity-40"
                  >
                    <RotateCcw size={11} className={syncMut.isPending && syncMut.variables?.domainId === c.domainId ? 'animate-spin' : ''} aria-hidden="true" /> {t('aux_ldap_sync_now')}
                  </button>
                  {c.lastSyncResult?.blocked && (
                    <button
                      type="button"
                      onClick={() => { void forceSync(c); }}
                      disabled={c.enabled === false || syncMut.isPending}
                      className="text-xs px-2.5 py-1 border border-danger-line text-danger-fg rounded hover:bg-danger-bg disabled:opacity-40"
                    >
                      {t('aux_ldap_sync_force')}
                    </button>
                  )}
                  </div>
                  </Can>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── Attribute Map Section ────────────────────────────────────────────────────

function AttributeMapSection({ configs }: { configs: LdapSummary[] }) {
  const t = useT();
  const confirm = useConfirm();
  const { can } = usePermissions();
  const [selectedDomainId, setSelectedDomainId] = useState(configs[0]?.domainId ?? '');
  const qc = useQueryClient();

  const { data: cfg } = useQuery<LdapConfig>({
    queryKey: ['admin-ldap', selectedDomainId],
    queryFn:  () => api.get(`/admin/ldap/${selectedDomainId}`),
    enabled:  !!selectedDomainId,
  });

  const mapKey = JSON.stringify(cfg?.attributeMap ?? null);
  const saved = useMemo(() => ({ ...DEFAULT_ATTR_MAP, ...(cfg?.attributeMap ?? {}) }), [mapKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const [attrMap, setAttrMap] = useState<Record<string, string>>(saved);
  useEffect(() => { setAttrMap(saved); }, [saved]);
  const count = cfg ? changeCount(saved, attrMap) : 0;

  const save = useMutation({
    // bindPassword '' = keep the stored password
    mutationFn: () => cfg ? api.put<LdapConfig>(`/admin/ldap/${selectedDomainId}`, { ...cfg, attributeMap: attrMap, bindPassword: '' }) : Promise.reject(new Error(t('aux_ldap_no_config'))),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['admin-ldap'] }); toast.success(t('aux_ldap_map_saved')); },
    onError:   (e: Error) => toast.error(e.message),
  });

  async function pickDomain(id: string) {
    if (hasUnsaved() && !(await confirm({
      title: t('unsaved_switch_title'), message: t('unsaved_leave_message'), confirmLabel: t('unsaved_switch_confirm'),
    }))) return;
    setSelectedDomainId(id);
  }

  const COREMAIL_ATTRS = [
    { key: 'email',       label: t('aux_ldap_attr_email'),   hint: t('aux_ldap_attr_email_hint') },
    { key: 'displayName', label: t('aux_ldap_attr_display'), hint: 'displayName' },
    { key: 'uid',         label: t('aux_ldap_attr_uid'),     hint: t('aux_ldap_attr_uid_hint') },
  ];

  return (
    <>
    <WriteGuard area="identity" className="space-y-4 max-w-2xl">
      {configs.length > 1 && (
        <div>
          <label className={labelCls} htmlFor="ldap-map-domain">{t('aux_ldap_col_domain')}</label>
          <select id="ldap-map-domain" value={selectedDomainId} onChange={e => void pickDomain(e.target.value)}
            className="border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent-fg">
            {configs.map(c => <option key={c.domainId} value={c.domainId}>{c.domainName}</option>)}
          </select>
        </div>
      )}

      <div className="card p-5">
        <p className="text-sm font-semibold text-fg-muted mb-1">{t('aux_ldap_map_title')}</p>
        <p className="text-xs text-fg-subtle mb-4">{t('aux_ldap_map_hint')}</p>
        <div className="divide-y divide-line">
          {COREMAIL_ATTRS.map(attr => (
            <div key={attr.key} className="flex items-center gap-4 py-3">
              <div className="w-40">
                <label className="text-sm font-medium text-fg" htmlFor={`ldap-attr-${attr.key}`}>{attr.label}</label>
                <p className="text-xs text-fg-subtle font-mono">{attr.key}</p>
              </div>
              <ChevronRight size={14} className="text-fg-subtle shrink-0" aria-hidden="true" />
              <div className="flex-1">
                <input
                  id={`ldap-attr-${attr.key}`}
                  value={attrMap[attr.key] ?? ''}
                  onChange={e => setAttrMap(m => ({ ...m, [attr.key]: e.target.value }))}
                  placeholder={attr.hint}
                  className={`${inputCls} font-mono`}
                />
                <p className="text-xs text-fg-subtle mt-0.5">{t('hint_default')}: {DEFAULT_ATTR_MAP[attr.key]} · {attr.hint}</p>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="flex gap-2 bg-warning-bg border border-warning-line rounded-lg p-3 text-xs text-warning-fg">
        <AlertCircle size={13} className="shrink-0 mt-0.5" aria-hidden="true" />
        <p>
          {t('aux_ldap_attr_typical')}{' '}
          <code className="bg-warning-bg px-1 rounded">sAMAccountName</code>,{' '}
          <code className="bg-warning-bg px-1 rounded">uid</code>,{' '}
          <code className="bg-warning-bg px-1 rounded">displayName</code>,{' '}
          <code className="bg-warning-bg px-1 rounded">mail</code>,{' '}
          <code className="bg-warning-bg px-1 rounded">givenName</code>,{' '}
          <code className="bg-warning-bg px-1 rounded">sn</code>.{' '}
          {t('aux_ldap_attr_typical_2')}
        </p>
      </div>
    </WriteGuard>
    <SaveBar count={count} saving={save.isPending} canWrite={can('identity', 'write')}
      onSave={() => save.mutate()} onDiscard={() => setAttrMap(saved)} />
    </>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────

export function LdapPage() {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [section, setSection] = useState<Section>('list');
  const [editingDomainId, setEditingDomainId] = useState<string | null>(null);
  const [showNewForm, setShowNewForm] = useState(false);

  const { data: configs = [], refetch } = useQuery<LdapSummary[]>({
    queryKey: ['admin-ldap'],
    queryFn:  () => api.get('/admin/ldap'),
  });

  const { data: domains = [] } = useQuery<Domain[]>({
    queryKey: ['admin-sso-domains'],
    queryFn:  () => api.get('/admin/sso/domains'),
  });

  const deleteMut = useMutation({
    mutationFn: (domainId: string) => api.delete(`/admin/ldap/${domainId}`),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['admin-ldap'] }); toast.success(t('aux_ldap_deleted')); },
    onError:   (e: Error) => toast.error(e.message),
  });

  const syncMut = useMutation({
    mutationFn: (domainId: string) => api.post<{ ok: boolean; result: SyncResult }>(`/admin/ldap/${domainId}/sync`, {}),
    onSuccess: (r, domainId) => {
      void qc.invalidateQueries({ queryKey: ['admin-ldap'] });
      const domain = configs.find(c => c.domainId === domainId)?.domainName ?? '';
      // 10.12.1: a run stopped by the deactivation limit is no success
      if (r.result?.blocked) toast.error(`${domain}: ${syncSummary(t, { ...r.result, ok: true })}`);
      else toast.success(fill(t('aux_ldap_sync_done'), { domain }));
    },
    onError: (e: Error) => toast.error(e.message),
  });

  /** Leaves the current form/section; asks first when it holds unsaved changes. */
  async function leave(then: () => void, switching: boolean) {
    if (hasUnsaved() && !(await confirm({
      title: t(switching ? 'unsaved_switch_title' : 'unsaved_leave_title'),
      message: t('unsaved_leave_message'),
      confirmLabel: t(switching ? 'unsaved_switch_confirm' : 'unsaved_leave_confirm'),
    }))) return;
    then();
  }

  function select(id: Section) {
    if (id === section && !showNewForm && !editingDomainId) return;
    void leave(() => { setSection(id); setShowNewForm(false); setEditingDomainId(null); }, true);
  }

  const inForm = showNewForm || !!editingDomainId;

  return (
    <div className="h-full flex">
      <SubNav
        label={t('nav_ldap')}
        groups={[{ items: [
          { id: 'list',         label: t('aux_ldap_sec_list'),    icon: Network },
          { id: 'sync',         label: t('aux_ldap_sec_sync'),    icon: RotateCcw },
          { id: 'attributemap', label: t('aux_ldap_sec_map'),     icon: Database },
          { id: 'detail',       label: t('aux_ldap_sec_detail'),  icon: Settings },
        ] }]}
        active={section}
        onSelect={select}
      />

      <div className="flex-1 overflow-y-auto">
        <div className={PAGE_CLASS}>
          <PageHeader titleKey="nav_ldap" description={t('aux_ldap_desc')}
            action={(
              <>
                <button type="button" aria-label={t('action_refresh')} title={t('action_refresh')} onClick={() => void refetch()}
                  className="flex items-center gap-1.5 px-3 py-2 text-sm text-fg-muted border border-line-strong rounded hover:bg-surface-2">
                  <RefreshCw size={13} aria-hidden="true" />
                </button>
                {section === 'list' && !inForm && (
                  <Can area="identity" access="write" mode="hide">
                  <button type="button" onClick={() => setShowNewForm(true)} className="btn-primary">
                    <Plus size={14} aria-hidden="true" /> {t('aux_ldap_new')}
                  </button>
                  </Can>
                )}
              </>
            )} />

          {section === 'list' && !inForm && (
            <ConnectionsList
              configs={configs}
              onSelect={id => setEditingDomainId(id)}
              onDelete={id => deleteMut.mutate(id)}
              onSync={id => syncMut.mutate(id)}
              syncing={syncMut.isPending}
            />
          )}
          {inForm && (
            <div>
              <button type="button" onClick={() => void leave(() => { setShowNewForm(false); setEditingDomainId(null); }, false)}
                className="text-xs text-fg-subtle hover:text-fg mb-4 flex items-center gap-1">
                ← {t('aux_back_to_list')}
              </button>
              <ConfigForm
                key={editingDomainId ?? 'new'}
                domainId={editingDomainId}
                domains={domains.filter(d => !configs.some(c => c.domainId === d.id) || d.id === editingDomainId)}
                onSaved={() => { setShowNewForm(false); setEditingDomainId(null); setSection('list'); }}
              />
            </div>
          )}
          {!inForm && section === 'sync'         && <SyncSection configs={configs} />}
          {!inForm && section === 'attributemap' && <AttributeMapSection configs={configs} />}
          {!inForm && section === 'detail' && (
            <ConfigForm
              key={configs[0]?.domainId ?? 'new'}
              domainId={configs[0]?.domainId ?? null}
              domains={domains}
              onSaved={() => void qc.invalidateQueries({ queryKey: ['admin-ldap'] })}
            />
          )}
        </div>
      </div>
    </div>
  );
}
