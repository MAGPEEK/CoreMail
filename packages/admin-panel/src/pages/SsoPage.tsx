import { useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Fingerprint, Plus, Trash2, RefreshCw, CheckCircle2, XCircle,
  TestTube2, ExternalLink, Edit2, AlertTriangle, Copy, Check, X,
} from 'lucide-react';
import { api } from '../api/client.js';
import toast from 'react-hot-toast';
import { Toggle } from '../components/Toggle.js';
import { Can, WriteGuard } from '../components/Can.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SaveBar } from '../components/SaveBar.js';
import { Tabs } from '../components/Tabs.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { changeCount, hasUnsaved } from '../lib/unsaved.js';
import { ssoClaimMap } from '../lib/ssoForm.js';

// v6.1: OIDC / OAuth2 single sign-on (authorization code + PKCE). SAML is not supported.

// ─── Types ────────────────────────────────────────────────────────────────────

interface OidcProvider {
  id:            string;
  domainId:      string;
  domainName:    string;
  name:          string;
  discoveryUrl:  string;
  clientId:      string;
  hasClientSecret: boolean;
  claimMap:      Record<string, string>;
  autoProvision: boolean;
  forcedDomains: string[];
  scopes:        string;
  requireEmailVerified: boolean;
  allowLinking:  boolean;
  requireMfa:    boolean;
  active:        boolean;
  createdAt:     string;
  redirectUri:   string;
}

interface Domain { id: string; name: string }

interface DiscoveryResult {
  success: boolean;
  message: string;
  issuer?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  jwksUri?: string;
  pkceS256?: boolean;
  scopesSupported?: string[];
  idTokenAlgs?: string[];
  warnings?: string[];
  redirectUri?: string;
}

type Section = 'providers' | 'info';

// Template buttons: the labels name the provider whose URL pattern they fill in (functional, not marketing).
const PRESET_PROVIDERS: { name: string; url: string; hintKey?: TranslationKey; requireEmailVerified?: boolean }[] = [
  { name: 'Microsoft Entra ID', url: 'https://login.microsoftonline.com/{tenant-id}/v2.0/.well-known/openid-configuration',
    hintKey: 'aux_sso_preset_entra_hint', requireEmailVerified: false },
  { name: 'Keycloak',  url: 'https://keycloak.example.com/realms/{realm}/.well-known/openid-configuration' },
  { name: 'Authentik', url: 'https://authentik.example.com/application/o/{slug}/.well-known/openid-configuration' },
  { name: 'Google Workspace', url: 'https://accounts.google.com/.well-known/openid-configuration' },
  { name: 'Okta',      url: 'https://{domain}.okta.com/.well-known/openid-configuration' },
];

const input = 'w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent-fg';
const labelCls = 'text-xs font-medium text-fg-muted block mb-1';

/** Status mark in the provider summary: icon in the matching text colour + text. */
function Mark({ kind, children }: { kind: 'ok' | 'no' | 'warn'; children: React.ReactNode }) {
  const Icon = kind === 'ok' ? Check : kind === 'no' ? X : AlertTriangle;
  const tone = kind === 'ok' ? 'text-success-fg' : kind === 'no' ? 'text-danger-fg' : 'text-warning-fg';
  return (
    <span className="inline-flex items-center gap-1">
      <Icon size={14} className={tone} aria-hidden="true" />{children}
    </span>
  );
}

function DiscoveryBox({ r }: { r: DiscoveryResult }) {
  const t = useT();
  return (
    <div className={`flex items-start gap-2 p-3 rounded-lg border text-sm ${
      r.success ? 'bg-success-bg border-success-line text-success-fg' : 'bg-danger-bg border-danger-line text-danger-fg'
    }`}>
      {r.success ? <CheckCircle2 size={15} className="shrink-0 mt-0.5" aria-hidden="true" /> : <XCircle size={15} className="shrink-0 mt-0.5" aria-hidden="true" />}
      <div className="space-y-0.5 min-w-0">
        <p>{r.message}</p>
        {r.success && (
          <dl className="text-xs font-mono grid grid-cols-[9rem_1fr] gap-x-2">
            <dt>Issuer</dt><dd className="break-all">{r.issuer}</dd>
            <dt>Authorization</dt><dd className="break-all">{r.authorizationEndpoint}</dd>
            <dt>Token</dt><dd className="break-all">{r.tokenEndpoint}</dd>
            <dt>JWKS</dt><dd className="break-all">{r.jwksUri}</dd>
            <dt>PKCE S256</dt><dd>{r.pkceS256 ? t('aux_sso_yes') : t('aux_sso_not_stated')}</dd>
            <dt>{t('aux_sso_id_token_alg')}</dt><dd>{r.idTokenAlgs?.join(', ') || '—'}</dd>
            {r.redirectUri && (<><dt>{t('aux_sso_redirect_uri')}</dt><dd className="break-all">{r.redirectUri}</dd></>)}
          </dl>
        )}
        {r.warnings?.map(w => (
          <p key={w} className="text-xs text-warning-fg flex items-center gap-1"><AlertTriangle size={12} aria-hidden="true" />{w}</p>
        ))}
      </div>
    </div>
  );
}

// ─── Provider Form ────────────────────────────────────────────────────────────

function ProviderForm({
  provider, domains, onSaved,
}: {
  provider?: OidcProvider | undefined;
  domains: Domain[];
  onSaved: () => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const { can } = usePermissions();
  const isEdit = !!provider;

  // 10.12: the form is a draft next to the provider's saved values; saved via the SaveBar
  const initial = useMemo(() => ({
    domainId:      provider?.domainId      ?? '',
    name:          provider?.name          ?? '',
    discoveryUrl:  provider?.discoveryUrl  ?? '',
    clientId:      provider?.clientId      ?? '',
    clientSecret:  '',
    scopes:        provider?.scopes        ?? 'openid email profile',
    emailClaim:    provider?.claimMap?.['email'] ?? '',
    autoProvision: provider?.autoProvision ?? true,
    requireEmailVerified: provider?.requireEmailVerified ?? true,
    allowLinking:  provider?.allowLinking  ?? false,
    requireMfa:    provider?.requireMfa    ?? false,
    active:        provider?.active        ?? true,
    forcedDomains: (provider?.forcedDomains ?? []).join(', '),
  }), [provider]);
  const [form, setForm] = useState(initial);
  const [hintKey, setHintKey] = useState<TranslationKey | undefined>();
  const [testResult, setTestResult] = useState<DiscoveryResult | null>(null);
  const [testing, setTesting] = useState(false);

  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm(f => ({ ...f, [k]: v }));
  const count = changeCount(initial, form);
  const [attempted, setAttempted] = useState(false);
  const canSave = !!form.name && !!form.discoveryUrl && !!form.clientId && (isEdit || (!!form.domainId && !!form.clientSecret));

  const payload = () => {
    const { emailClaim, forcedDomains, domainId, clientSecret, ...rest } = form;
    return {
      ...rest,
      ...(isEdit ? {} : { domainId }),
      ...(clientSecret ? { clientSecret } : {}),
      // an emptied field removes the custom email claim (it used to stick forever)
      claimMap: ssoClaimMap(provider?.claimMap, emailClaim),
      forcedDomains: forcedDomains.split(/[\s,;]+/).map(d => d.trim().toLowerCase()).filter(Boolean),
    };
  };

  const save = useMutation({
    mutationFn: (): Promise<unknown> => isEdit
      ? api.put(`/admin/sso/providers/${provider!.id}`, payload())
      : api.post('/admin/sso/providers', payload()),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-sso-providers'] });
      toast.success(isEdit ? t('aux_sso_updated') : t('aux_sso_created'));
      onSaved();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  async function handleTest() {
    setTesting(true); setTestResult(null);
    try {
      const r = isEdit && form.discoveryUrl === provider!.discoveryUrl
        ? await api.post<DiscoveryResult>(`/admin/sso/providers/${provider!.id}/test`, {})
        : await api.post<DiscoveryResult>('/admin/sso/test-discovery', { discoveryUrl: form.discoveryUrl });
      setTestResult(r);
    } catch (e) {
      setTestResult({ success: false, message: (e as Error).message });
    } finally {
      setTesting(false);
    }
  }

  const row = (label: string, desc: string, k: 'autoProvision' | 'requireEmailVerified' | 'allowLinking' | 'requireMfa' | 'active') => (
    <div className="flex items-center justify-between gap-4">
      <div>
        <p className="text-sm font-medium text-fg">{label}</p>
        <p className="text-xs text-fg-subtle">{desc}</p>
      </div>
      <Toggle active={form[k]} label={label} onToggle={() => set(k, !form[k])} />
    </div>
  );

  return (
    <>
    <WriteGuard area="identity" className="space-y-5 max-w-2xl">
      <div className="card p-5 space-y-4">
        <p className="text-sm font-semibold text-fg-muted">{isEdit ? `${t('aux_sso_edit_title')}: ${provider!.name}` : t('aux_sso_new_title')}</p>

        {!isEdit && (
          <div>
            <p className="text-xs font-medium text-fg-muted mb-2">{t('aux_sso_load_template')}</p>
            <div className="flex flex-wrap gap-2">
              {PRESET_PROVIDERS.map(p => (
                <button key={p.name} type="button" onClick={() => {
                  setForm(f => ({ ...f, name: p.name, discoveryUrl: p.url, requireEmailVerified: p.requireEmailVerified ?? true }));
                  setHintKey(p.hintKey);
                }}
                  className="text-xs px-2.5 py-1.5 border border-line rounded-lg hover:bg-surface-2 hover:border-accent-fg transition-colors">
                  {p.name}
                </button>
              ))}
            </div>
            {hintKey && <p className="text-xs text-warning-fg mt-2">{t(hintKey)}</p>}
          </div>
        )}

        {!isEdit && (
          <div>
            <label className={labelCls} htmlFor="sso-domain">{t('aux_sso_domain')} *</label>
            <select id="sso-domain" value={form.domainId} onChange={e => set('domainId', e.target.value)} className={input}>
              <option value="">{t('aux_sso_choose_domain')}</option>
              {domains.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </div>
        )}

        <div>
          <label className={labelCls} htmlFor="sso-name">{t('aux_sso_display_name')} *</label>
          <input id="sso-name" value={form.name} onChange={e => set('name', e.target.value)} placeholder={t('aux_sso_display_name_ph')} className={input} />
        </div>

        <div>
          <label className={labelCls} htmlFor="sso-discovery">{t('aux_sso_discovery_url')} *</label>
          <input id="sso-discovery" value={form.discoveryUrl} onChange={e => set('discoveryUrl', e.target.value)} className={`${input} font-mono`} />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="sso-client-id">Client ID *</label>
            <input id="sso-client-id" value={form.clientId} onChange={e => set('clientId', e.target.value)} className={`${input} font-mono`} />
          </div>
          <div>
            <label className={labelCls} htmlFor="sso-client-secret">
              Client Secret {isEdit ? <span className="text-fg-subtle">({t('aux_empty_unchanged')})</span> : '*'}
            </label>
            <input id="sso-client-secret" type="password" value={form.clientSecret} onChange={e => set('clientSecret', e.target.value)}
              placeholder={isEdit && provider!.hasClientSecret ? '••••••••' : ''} autoComplete="new-password" className={input} />
          </div>
        </div>

        <div>
          <label className={labelCls} htmlFor="sso-forced">{t('aux_sso_allowed_domains')}</label>
          <input id="sso-forced" value={form.forcedDomains} onChange={e => set('forcedDomains', e.target.value)}
            placeholder={t('aux_sso_allowed_domains_ph')} className={input} />
          <p className="text-xs text-fg-subtle mt-1">{t('aux_sso_allowed_domains_hint')}</p>
        </div>

        <div className="space-y-3 pt-3 border-t border-line">
          {row(t('aux_sso_active'), t('aux_sso_active_hint'), 'active')}
          {row(t('aux_sso_autoprov'), t('aux_sso_autoprov_hint'), 'autoProvision')}
          {row(t('aux_sso_linking'), t('aux_sso_linking_hint'), 'allowLinking')}
          {row(t('aux_sso_require_mfa'), `${t('aux_sso_require_mfa_hint')} ${t('aux_sso_admin_mfa_hint')}`, 'requireMfa')}
        </div>

        {/* 10.12: rarely changed fields */}
        <details className="pt-3 border-t border-line">
          <summary className="cursor-pointer select-none text-sm font-medium text-fg-muted hover:text-fg">{t('advanced_section')}</summary>
          <div className="space-y-4 mt-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className={labelCls} htmlFor="sso-scopes">Scopes</label>
                <input id="sso-scopes" value={form.scopes} onChange={e => set('scopes', e.target.value)} className={`${input} font-mono`} />
                <p className="text-xs text-fg-subtle mt-1">{t('hint_default')}: openid email profile</p>
              </div>
              <div>
                <label className={labelCls} htmlFor="sso-email-claim">{t('aux_sso_email_claim')}</label>
                <input id="sso-email-claim" value={form.emailClaim} onChange={e => set('emailClaim', e.target.value)} placeholder="email" className={`${input} font-mono`} />
                <p className="text-xs text-fg-subtle mt-1">{t('hint_default')}: email</p>
              </div>
            </div>
            {row(t('aux_sso_require_verified'), t('aux_sso_require_verified_hint'), 'requireEmailVerified')}
          </div>
        </details>
      </div>

      {testResult && <DiscoveryBox r={testResult} />}

      <div className="flex gap-3">
        <button type="button" onClick={() => void handleTest()} disabled={testing || !form.discoveryUrl}
          className="flex items-center gap-2 px-4 py-2 text-sm border border-line-strong rounded-lg hover:bg-surface-2 disabled:opacity-50">
          <TestTube2 size={14} aria-hidden="true" />
          {testing ? t('aux_testing') : t('aux_sso_test_discovery')}
        </button>
      </div>
    </WriteGuard>
    <SaveBar count={count} saving={save.isPending} canWrite={can('identity', 'write')}
      error={attempted && count > 0 && !canSave ? t('aux_required_missing') : null}
      onSave={() => { if (canSave) save.mutate(); else setAttempted(true); }}
      onDiscard={() => { setForm(initial); setAttempted(false); }} />
    </>
  );
}

// ─── Providers List ───────────────────────────────────────────────────────────

function ProvidersSection() {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [showForm, setShowForm] = useState(false);
  const [editingProvider, setEditingProvider] = useState<OidcProvider | undefined>();
  const [results, setResults] = useState<Record<string, DiscoveryResult>>({});

  const { data: providers = [], refetch } = useQuery<OidcProvider[]>({
    queryKey: ['admin-sso-providers'],
    queryFn:  () => api.get('/admin/sso/providers'),
  });

  const { data: domains = [] } = useQuery<Domain[]>({
    queryKey: ['admin-sso-domains'],
    queryFn:  () => api.get('/admin/sso/domains'),
  });

  const deleteMut = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/sso/providers/${id}`),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['admin-sso-providers'] }); toast.success(t('aux_sso_deleted')); },
    onError: (e: Error) => toast.error(e.message),
  });

  const [testing, setTesting] = useState<string | null>(null);
  const test = async (id: string) => {
    setTesting(id);
    try {
      const r = await api.post<DiscoveryResult>(`/admin/sso/providers/${id}/test`, {});
      setResults(x => ({ ...x, [id]: r }));
    } catch (e) {
      setResults(x => ({ ...x, [id]: { success: false, message: (e as Error).message } }));
    } finally {
      setTesting(null);
    }
  };

  const close = () => { setShowForm(false); setEditingProvider(undefined); };
  async function backToList() {
    if (hasUnsaved() && !(await confirm({
      title: t('unsaved_leave_title'), message: t('unsaved_leave_message'), confirmLabel: t('unsaved_leave_confirm'),
    }))) return;
    close();
  }

  if (showForm || editingProvider) {
    return (
      <>
      <button type="button" onClick={() => void backToList()}
        className="text-xs text-fg-subtle hover:text-fg mb-4 flex items-center gap-1">← {t('aux_back_to_list')}</button>
      <ProviderForm
        provider={editingProvider}
        domains={domains}
        onSaved={close}
      />
      </>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex justify-end gap-2">
        <button type="button" aria-label={t('action_refresh')} title={t('action_refresh')} onClick={() => void refetch()}
          className="p-2 text-fg-subtle border border-line-strong rounded hover:bg-surface-2"><RefreshCw size={13} aria-hidden="true" /></button>
        <Can area="identity" access="write" mode="hide">
        <button type="button" onClick={() => setShowForm(true)} className="btn-primary">
          <Plus size={14} aria-hidden="true" /> {t('aux_sso_add')}
        </button>
        </Can>
      </div>

      {providers.length === 0 ? (
        <div className="bg-surface rounded-lg border border-line py-16 text-center">
          <Fingerprint size={28} className="mx-auto text-fg-subtle mb-3" aria-hidden="true" />
          <p className="text-sm font-medium text-fg-subtle">{t('aux_sso_empty')}</p>
          <p className="text-xs text-fg-subtle mt-1">{t('aux_sso_empty_hint')}</p>
        </div>
      ) : (
        <div className="space-y-3">
          {providers.map(p => (
            <div key={p.id} className="bg-surface rounded-lg border border-line p-4 space-y-3">
              <div className="flex items-start justify-between">
                <div className="flex items-start gap-3 min-w-0">
                  <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${p.active ? 'bg-success-bg' : 'bg-surface-2'}`}>
                    <Fingerprint size={16} className={p.active ? 'text-success-fg' : 'text-fg-subtle'} aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-semibold text-fg">{p.name}</p>
                      {p.active
                        ? <span className="text-xs px-1.5 py-0.5 bg-success-bg text-success-fg rounded-full">{t('aux_active_lc')}</span>
                        : <span className="text-xs px-1.5 py-0.5 bg-surface-2 text-fg-subtle rounded-full">{t('aux_inactive_lc')}</span>}
                    </div>
                    <p className="text-xs text-fg-subtle mt-0.5">{t('aux_sso_domain')}: <span className="font-medium">{p.domainName}</span>
                      {p.forcedDomains.length > 0 && <> · {t('aux_sso_allowed_lc')}: {p.forcedDomains.join(', ')}</>}</p>
                    <p className="text-xs font-mono text-fg-subtle mt-0.5 truncate max-w-[480px]" title={p.discoveryUrl}>{p.discoveryUrl}</p>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <Can area="identity" access="write" mode="hide">
                  <button type="button" aria-label={t('aux_sso_test_discovery')} onClick={() => void test(p.id)} disabled={testing === p.id}
                    className="p-1.5 text-fg-subtle hover:text-accent-fg disabled:opacity-40" title={t('aux_sso_test_discovery')}>
                    <TestTube2 size={13} aria-hidden="true" />
                  </button>
                  </Can>
                  <a href={p.discoveryUrl} target="_blank" rel="noopener noreferrer" className="p-1.5 text-fg-subtle hover:text-accent-fg"
                    title={t('aux_sso_open_discovery')} aria-label={t('aux_sso_open_discovery')}>
                    <ExternalLink size={13} aria-hidden="true" />
                  </a>
                  <button type="button" aria-label={t('action_edit')} onClick={() => setEditingProvider(p)} className="p-1.5 text-fg-subtle hover:text-accent-fg" title={t('action_edit')}>
                    <Edit2 size={13} aria-hidden="true" />
                  </button>
                  <Can area="identity" access="write" mode="hide">
                  <button type="button" aria-label={t('action_delete')}
                    onClick={() => { void (async () => {
                      if (await confirm({ title: t('aux_sso_delete_title').replace('{name}', p.name), message: t('aux_sso_delete_message'), confirmLabel: t('action_delete') })) deleteMut.mutate(p.id);
                    })(); }}
                    disabled={deleteMut.isPending}
                    className="p-1.5 text-fg-subtle hover:text-danger-fg disabled:opacity-40" title={t('action_delete')}>
                    <Trash2 size={13} aria-hidden="true" />
                  </button>
                  </Can>
                </div>
              </div>
              <div className="pt-3 border-t border-line flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-subtle">
                <span>Client ID: <code className="font-mono text-fg-muted">{p.clientId}</code></span>
                {p.autoProvision ? <Mark kind="ok">{t('aux_sso_autoprov')}</Mark> : <Mark kind="no">{t('aux_sso_no_autoprov')}</Mark>}
                {p.requireEmailVerified ? <Mark kind="ok">{t('aux_sso_verified_required')}</Mark> : <Mark kind="warn">{t('aux_sso_verified_unchecked')}</Mark>}
                {p.allowLinking && <Mark kind="ok">{t('aux_sso_linking_short')}</Mark>}
                {p.requireMfa && <Mark kind="ok">{t('aux_sso_mfa_short')}</Mark>}
              </div>
              <div className="flex items-center gap-2 text-xs">
                <span className="text-fg-subtle shrink-0">{t('aux_sso_redirect_uri')}:</span>
                <code className="font-mono text-fg-muted bg-surface-2 px-2 py-0.5 rounded truncate" title={p.redirectUri}>{p.redirectUri}</code>
                <button type="button" aria-label={t('aux_copy')} onClick={() => { void navigator.clipboard.writeText(p.redirectUri); toast.success(t('aux_copied')); }}
                  className="p-1 text-fg-subtle hover:text-accent-fg" title={t('aux_copy')}><Copy size={12} aria-hidden="true" /></button>
              </div>
              {results[p.id] && <DiscoveryBox r={results[p.id]!} />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Info Section ─────────────────────────────────────────────────────────────

function InfoSection() {
  const t = useT();
  return (
    <div className="space-y-4 max-w-2xl text-sm text-fg-muted">
      <div className="card p-5 space-y-2">
        <p className="font-semibold text-fg-muted">{t('aux_sso_info_flow')}</p>
        <p>{t('aux_sso_info_flow_1')}</p>
        <p>{t('aux_sso_info_flow_2')} <code className="bg-surface-2 px-1 rounded text-xs">https://&lt;Host&gt;/auth/sso/&lt;Provider-ID&gt;/callback</code> — {t('aux_sso_info_flow_3')}</p>
      </div>
      <div className="card p-5 space-y-2">
        <p className="font-semibold text-fg-muted">{t('aux_sso_info_accounts')}</p>
        <ul className="list-disc pl-5 space-y-1">
          <li>{t('aux_sso_info_acc_1')}</li>
          <li>{t('aux_sso_info_acc_2')}</li>
          <li>{t('aux_sso_info_acc_3')}</li>
          <li>{t('aux_sso_info_acc_4')}</li>
          <li>{t('aux_sso_info_acc_5')}</li>
        </ul>
      </div>
    </div>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────

export function SsoPage() {
  const t = useT();
  const confirm = useConfirm();
  const [section, setSection] = useState<Section>('providers');

  async function select(id: Section) {
    if (id === section) return;
    if (hasUnsaved() && !(await confirm({
      title: t('unsaved_switch_title'), message: t('unsaved_leave_message'), confirmLabel: t('unsaved_switch_confirm'),
    }))) return;
    setSection(id);
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className={PAGE_CLASS}>
        <PageHeader titleKey="nav_sso" description={t('aux_sso_desc')} />
        <Tabs label={t('nav_sso')} active={section} onSelect={(id) => { void select(id); }}
          tabs={[{ id: 'providers', label: t('aux_sso_tab_providers') }, { id: 'info', label: t('aux_sso_tab_info') }]}>
          {section === 'providers' && <ProvidersSection />}
          {section === 'info'      && <InfoSection />}
        </Tabs>
      </div>
    </div>
  );
}
