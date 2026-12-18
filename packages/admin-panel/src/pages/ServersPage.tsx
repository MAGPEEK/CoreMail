import { useState, useEffect, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle, Settings, Loader2, Wand2, AlertCircle, RefreshCw, XCircle, HelpCircle } from 'lucide-react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import { errorMessage } from '../lib/errors.js';
import { mergeDerivedUrls, publicOrigin } from '../lib/serverSettings.js';
import { changeCount } from '../lib/unsaved.js';
import { protocolAnchorId } from '../lib/protocolOverview.js';
import { WriteGuard } from '../components/Can.js';
import { ServerRestartCard } from '../components/ServerRestartCard.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { Tabs } from '../components/Tabs.js';
import { SaveBar } from '../components/SaveBar.js';
import { useT } from '../i18n/useT.js';
import { usePermissions } from '../hooks/usePermissions.js';

interface ServerSettings {
  publicHostname:   string;
  useHttps:         boolean;
  httpPort:         number;
  owaUrl:           string;
  easUrl:           string;
  autodiscoverBase: string;
  // v5.7.1: JMAP — default on; 10.12: shown read-only, edited under Protokolle & Clients
  jmapEnabled:      boolean;
}

/** The fields this page edits — JMAP is not one of them (the PUT is partial). */
type EditableSettings = Omit<ServerSettings, 'jmapEnabled'>;

type HealthState = 'up' | 'down' | 'unknown';
interface HealthReport {
  checkedAt: string;
  services: Array<{ name: string; ports: string; description: string; status: HealthState; detail?: string }>;
  dependencies: Array<{ name: string; status: HealthState; detail?: string }>;
}

type Tab = 'health' | 'settings';

/** Only the fields this page edits — the PUT is partial, everything else stays as stored. */
function editable(s: ServerSettings): EditableSettings {
  return {
    publicHostname: s.publicHostname, useHttps: s.useHttps, httpPort: s.httpPort,
    owaUrl: s.owaUrl, easUrl: s.easUrl, autodiscoverBase: s.autodiscoverBase,
  };
}

function StatusBadge({ status }: { status: HealthState }) {
  const t = useT();
  if (status === 'up') {
    return <span className="inline-flex items-center gap-1.5 text-xs text-success-fg"><CheckCircle size={14} aria-hidden="true" /> {t('mox_srv_up')}</span>;
  }
  if (status === 'down') {
    return <span className="inline-flex items-center gap-1.5 text-xs text-danger-fg"><XCircle size={14} aria-hidden="true" /> {t('mox_srv_down')}</span>;
  }
  return <span className="inline-flex items-center gap-1.5 text-xs text-fg-subtle"><HelpCircle size={14} aria-hidden="true" /> {t('mox_srv_unknown')}</span>;
}

export function ServersPage() {
  const t = useT();
  const { can } = usePermissions();
  const [tab, setTab] = useState<Tab>('settings');
  const qc = useQueryClient();

  const { data: settings, isLoading, isError, refetch } = useQuery<ServerSettings>({
    queryKey: ['server-settings'],
    queryFn:  () => api.get<ServerSettings>('/admin/servers/settings'),
    retry: 1,
  });

  const health = useQuery<HealthReport>({
    queryKey: ['server-health'],
    queryFn:  () => api.get<HealthReport>('/admin/servers/health'),
    enabled:  tab === 'health',
    refetchInterval: tab === 'health' ? 30_000 : false,
  });

  // Saved values from the query, the draft re-initialised whenever they change (load, save).
  const saved = useMemo(() => (settings ? editable(settings) : null), [settings]);
  const [draft, setDraft] = useState<EditableSettings | null>(null);
  useEffect(() => { setDraft(saved); }, [saved]);
  const [invalid, setInvalid] = useState(false);

  const saveMutation = useMutation({
    mutationFn: (data: EditableSettings) => api.put<ServerSettings>('/admin/servers/settings', data),
    // the server may re-derive stale URLs — the stored answer becomes the new saved state (and the draft)
    onSuccess: (stored) => {
      qc.setQueryData(['server-settings'], stored);
      toast.success(t('mox_srv_saved'));
    },
    onError: () => undefined, // shown in the SaveBar
  });

  const deriveMutation = useMutation({
    mutationFn: (data: { publicHostname: string; useHttps: boolean; httpPort: number }) =>
      api.post<Record<string, unknown>>('/admin/servers/settings/derive', data),
    // only the URL fields — the suggestions (orgName, ports) must not reach the save
    onSuccess: (d) => setDraft((prev) => (prev ? mergeDerivedUrls(prev, d) : prev)),
  });

  const current = draft;

  function set<K extends keyof EditableSettings>(key: K, value: EditableSettings[K]) {
    setInvalid(false);
    setDraft((prev) => prev ? { ...prev, [key]: value } : null);
  }

  const portValid = !!current && Number.isInteger(current.httpPort) && current.httpPort >= 1 && current.httpPort <= 65535;
  const formValid = !!current && current.publicHostname.trim() !== '' && portValid;

  function handleDerive() {
    if (!current) return;
    deriveMutation.mutate({
      publicHostname: current.publicHostname.trim(),
      useHttps:       current.useHttps,
      httpPort:       current.httpPort,
    });
  }

  function handleSave() {
    if (!current) return;
    if (!formValid) { setInvalid(true); return; }
    saveMutation.mutate({ ...current, publicHostname: current.publicHostname.trim() });
  }

  const saveError = invalid
    ? t('mox_srv_invalid')
    : saveMutation.isError ? `${t('mox_srv_save_error')}: ${errorMessage(saveMutation.error)}` : null;

  const jmapOn = settings?.jmapEnabled ?? true;

  return (
    <div className={PAGE_CLASS}>
      <PageHeader titleKey="nav_servers" description={t('mox_srv_desc')} />

      <Tabs<Tab>
        label={t('nav_servers')}
        tabs={[{ id: 'settings', label: t('mox_srv_tab_addresses') }, { id: 'health', label: t('mox_srv_tab_health') }]}
        active={tab}
        onSelect={setTab}
      >
        {/* ── Tab: Hostname & addresses ───────────────────────────────────────── */}
        {tab === 'settings' && (
          <div className="space-y-6 max-w-3xl">
            {isLoading ? (
              <div className="flex items-center gap-2 text-fg-subtle">
                <Loader2 size={16} className="animate-spin" aria-hidden="true" /> {t('mox_srv_loading')}
              </div>
            ) : isError ? (
              <div role="alert" className="card flex items-center gap-3 text-danger-fg bg-danger-bg border border-danger-line">
                <AlertCircle size={18} className="shrink-0" aria-hidden="true" />
                <div className="flex-1">
                  <p className="font-medium">{t('mox_srv_load_error')}</p>
                  <p className="text-sm text-danger-fg mt-0.5">{t('mox_srv_load_error_hint')}</p>
                </div>
                <button type="button" onClick={() => void refetch()} className="btn-secondary flex items-center gap-1.5 text-sm">
                  <RefreshCw size={14} aria-hidden="true" /> {t('mox_srv_retry')}
                </button>
              </div>
            ) : !current ? (
              <div className="flex items-center gap-2 text-fg-subtle">
                <Loader2 size={16} className="animate-spin" aria-hidden="true" /> {t('mox_srv_loading')}
              </div>
            ) : (
              <WriteGuard area="servers" className="space-y-6">
                {/* Base */}
                <div className="card space-y-4">
                  <div className="flex items-center gap-2 border-b border-line pb-3">
                    <Settings size={16} className="text-fg-subtle" aria-hidden="true" />
                    <h2 className="font-medium text-fg">{t('mox_srv_public_address')}</h2>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div className="sm:col-span-2">
                      <label htmlFor="srv-hostname" className="block text-xs font-medium text-fg-muted mb-1">{t('mox_srv_hostname')}</label>
                      <input
                        id="srv-hostname"
                        className="input w-full"
                        placeholder="mail.example.com"
                        value={current.publicHostname}
                        onChange={(e) => set('publicHostname', e.target.value)}
                      />
                      <p className="text-xs text-fg-subtle mt-1">{t('mox_srv_hostname_hint')}</p>
                    </div>
                    <div>
                      <label htmlFor="srv-port" className="block text-xs font-medium text-fg-muted mb-1">{t('mox_srv_http_port')}</label>
                      <input
                        id="srv-port"
                        className="input w-full"
                        type="number" min={1} max={65535}
                        value={Number.isNaN(current.httpPort) ? '' : current.httpPort}
                        onChange={(e) => set('httpPort', e.target.value === '' ? NaN : Number(e.target.value))}
                      />
                      {portValid
                        ? <p className="text-xs text-fg-subtle mt-1">{t('mox_srv_port_range')}</p>
                        : <p className="text-xs text-danger-fg mt-1">{t('mox_srv_port_range')}</p>}
                    </div>
                  </div>

                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      className="w-4 h-4 rounded border-line-strong"
                      checked={current.useHttps}
                      onChange={(e) => set('useHttps', e.target.checked)}
                    />
                    <span className="text-sm text-fg-muted">{t('mox_srv_use_https')}</span>
                    <span className="text-xs text-fg-subtle">— {t('mox_srv_use_https_hint')}</span>
                  </label>

                  <div className="flex items-center gap-3 flex-wrap">
                    <button
                      type="button"
                      onClick={handleDerive}
                      disabled={deriveMutation.isPending || !formValid}
                      className="btn-secondary flex items-center gap-2 text-sm disabled:opacity-50"
                    >
                      {deriveMutation.isPending
                        ? <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                        : <Wand2 size={14} aria-hidden="true" />}
                      {t('mox_srv_derive')}
                    </button>
                    <span className="text-xs text-fg-subtle">{t('mox_srv_derive_hint')}</span>
                  </div>
                </div>

                {/* Client URLs (Autodiscover) */}
                <div className="card space-y-4">
                  <h2 className="font-medium text-fg border-b border-line pb-3">{t('mox_srv_client_urls')}</h2>
                  {([
                    ['owaUrl',           t('mox_srv_owa_url')],
                    ['easUrl',           t('mox_srv_eas_url')],
                    ['autodiscoverBase', t('mox_srv_autodiscover_url')],
                  ] as const).map(([key, label]) => (
                    <div key={key}>
                      <label htmlFor={`srv-${key}`} className="block text-xs font-medium text-fg-muted mb-1">{label}</label>
                      <input
                        id={`srv-${key}`}
                        className="input w-full font-mono text-sm"
                        value={current[key]}
                        onChange={(e) => set(key, e.target.value)}
                      />
                    </div>
                  ))}
                </div>

                {/* JMAP — read-only here; the switch lives under Protokolle & Clients */}
                <div className="card space-y-3">
                  <h2 className="font-medium text-fg border-b border-line pb-3">JMAP</h2>
                  <p className="text-sm text-fg-muted">
                    {jmapOn ? t('mox_srv_jmap_on') : t('mox_srv_jmap_off')}{' · '}
                    <Link to={`/services#${protocolAnchorId('jmap')}`} className="text-accent-fg hover:underline">
                      {t('edit_under')} {t('nav_services')}
                    </Link>
                  </p>
                  <p className="text-xs text-fg-subtle">
                    {t('mox_srv_jmap_discovery')}{' '}
                    <code className="bg-surface-2 px-1 rounded">{publicOrigin(current.publicHostname.trim() || 'mail.example.com', current.useHttps, portValid ? current.httpPort : 443)}/.well-known/jmap</code>
                    {' · '}{t('mox_srv_jmap_session')} <code className="bg-surface-2 px-1 rounded">/jmap/session</code>
                  </p>
                  <p className="text-xs text-fg-subtle">
                    {t('mox_srv_jmap_dns')}{' '}
                    <code className="bg-surface-2 px-1 rounded">_jmap._tcp.{current.publicHostname.split('.').slice(-2).join('.')} SRV 0 1 {current.useHttps ? 443 : (portValid ? current.httpPort : 80)} {current.publicHostname}</code>
                  </p>
                </div>
              </WriteGuard>
            )}
          </div>
        )}

        {/* ── Tab: Health & Status ─────────────────────────────────────────────── */}
        {tab === 'health' && (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <p className="text-xs text-fg-subtle">
                {health.data
                  ? `${t('mox_srv_checked')} ${new Date(health.data.checkedAt).toLocaleTimeString('de-DE')} — ${t('mox_srv_port_test')}`
                  : t('mox_srv_port_test')}
              </p>
              <button type="button" onClick={() => void health.refetch()} disabled={health.isFetching}
                className="btn-secondary flex items-center gap-1.5 text-xs disabled:opacity-50">
                <RefreshCw size={13} className={health.isFetching ? 'animate-spin' : ''} aria-hidden="true" /> {t('mox_srv_recheck')}
              </button>
            </div>
            {health.isLoading ? (
              <div className="flex items-center gap-2 text-fg-subtle"><Loader2 size={16} className="animate-spin" aria-hidden="true" /> {t('mox_srv_checking')}</div>
            ) : health.isError || !health.data ? (
              <div role="alert" className="card flex items-center gap-3 text-danger-fg bg-danger-bg border border-danger-line">
                <AlertCircle size={18} className="shrink-0" aria-hidden="true" />
                <p className="text-sm">{t('mox_srv_health_error')}: {errorMessage(health.error)}</p>
              </div>
            ) : (
              <>
                <div className="card p-0 overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-surface-2 border-b border-line">
                      <tr>
                        {[t('mox_srv_col_service'), t('mox_srv_col_ports'), t('mox_srv_col_description'), t('mox_srv_col_status')].map((h) => (
                          <th key={h} scope="col" className="text-left px-4 py-2.5 font-medium text-fg-subtle text-xs">{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {health.data.services.map((s) => (
                        <tr key={s.name} className="hover:bg-surface-2">
                          <td className="px-4 py-2.5 font-mono text-sm text-fg-muted">{s.name}</td>
                          <td className="px-4 py-2.5 font-mono text-xs text-fg-subtle">{s.ports}</td>
                          <td className="px-4 py-2.5 text-xs text-fg-muted">{s.description}</td>
                          <td className="px-4 py-2.5">
                            <StatusBadge status={s.status} />
                            {s.detail && <p className="text-[11px] text-fg-subtle mt-0.5">{s.detail}</p>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  {health.data.dependencies.map((d) => (
                    <div key={d.name} className="card flex items-center gap-3">
                      <div className="min-w-0">
                        <p className="font-medium text-fg">{d.name}</p>
                        <StatusBadge status={d.status} />
                        {d.detail && <p className="text-xs text-fg-subtle truncate" title={d.detail}>{d.detail}</p>}
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
            {/* 10.4.2: restart the coremail container (independent of the health query); 10.12.1: full width, flush with the cards above */}
            <div>
              <ServerRestartCard publicHostname={settings?.publicHostname ?? null} />
            </div>
          </div>
        )}
      </Tabs>

      {/* Outside the tab panel: switching to the health tab keeps the draft and its guard. */}
      <SaveBar
        count={changeCount(saved, draft)}
        saving={saveMutation.isPending}
        onSave={handleSave}
        onDiscard={() => { setInvalid(false); saveMutation.reset(); setDraft(saved); }}
        error={saveError}
        canWrite={can('servers', 'write')}
      />
    </div>
  );
}
