import { useEffect, useId, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '../lib/errors.js';
import { WriteGuard } from '../components/Can.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { protectionFeatureMatrix } from '../lib/protectionStatus.js';
import {
  visibleSections, resolveSection, scannerNotice, scannerNotices, absentScanners,
  type ScannerCapabilities, type ScannerNotice, type ProtectionSection,
} from '../lib/protectionVisibility.js';
import {
  LayoutDashboard, Zap, Bug, Database, Clock, Globe, Paperclip, ListFilter, ShieldAlert,
  CheckCircle, XCircle, RefreshCw, Plus, Trash2, AlertTriangle, AlertCircle, Info,
} from 'lucide-react';
import { api } from '../api/client.js';
import toast from 'react-hot-toast';
import { Toggle } from '../components/Toggle.js';
import { ClamavSettingsSection } from '../components/ClamavSettingsSection.js';
import { SenderListsSection } from '../components/SenderListsSection.js';
import { SpoofingSection } from '../components/SpoofingSection.js';
import { dnsblActionOptions } from '../lib/senderLists.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SubNav } from '../components/SubNav.js';
import { SaveBar } from '../components/SaveBar.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { useT } from '../i18n/useT.js';
import { useLanguageStore } from '../store/language.js';
import { changeCount, changedKeys, hasUnsaved } from '../lib/unsaved.js';

// ── Types ─────────────────────────────────────────────────────────────────────

interface SecuritySettings {
  greylistEnabled:           boolean;
  greylistWaitSec:           number;
  greylistTtlHours:          number;
  /** 10.12: SmtpSettings.greylistWhitelist (read by the security filter), edited only here. */
  greylistWhitelist:         string[];
  dnsblEnabled:              boolean;
  dnsblZones:                string[];
  geoipMode:                 'DISABLED' | 'WHITELIST' | 'BLACKLIST';
  geoipCountries:            string[];
  attachmentEnabled:         boolean;
  attachmentMaxSizeMb:       number;
  attachmentBlockedExt:      string[];
  // Rspamd
  rspamdEnabled:             boolean;
  rspamdGreylistScore:       number;
  rspamdSpamScore:           number;
  rspamdRejectScore:         number;
  rspamdBlockOnFailure:      boolean;
  rspamdAutolearn:           boolean;
  rspamdAutolearnSpam:       number;
  rspamdAutolearnHam:        number;
  rspamdAddSpamHeader:       boolean;
  rspamdExtendedHeaders:     boolean;
  rspamdRewriteSubject:      boolean;
  rspamdSubjectTag:          string;
  rspamdPhishingEnabled:     boolean;
  rspamdFuzzyEnabled:        boolean;
  rspamdUrlEnabled:          boolean;
  rspamdMxCheckEnabled:      boolean;
  // ClamAV
  clamavEnabled:             boolean;
  clamavAction:              'quarantine' | 'reject' | 'pass';
  clamavBlockOnFailure:      boolean;
  clamavScanArchives:        boolean;
  clamavScanHtml:            boolean;
  clamavBlockEncryptedArch:  boolean;
  clamavMaxFileSizeMb:       number;
  clamavMaxScanSizeMb:       number;
}

interface RspamdStat {
  version?:     string;
  uptime?:      number;
  scanned?:     number;
  spam_count?:  number;
  ham_count?:   number;
  connections?: number;
  actions?: {
    reject?:       number;
    'add header'?: number;
    greylist?:     number;
  };
}

interface ContainerStatus {
  rspamd: { online: boolean; stat?: RspamdStat; error?: string };
  clamav: { online: boolean; version?: string; error?: string };
}

/** GET /admin/security/clamav/status (clamd VERSION/STATS). */
interface ClamavLiveStatus {
  online: boolean;
  version?: { raw: string; engine?: string; signatureVersion?: number; signatureDate?: string };
  signatureAgeHours?: number;
  error?: string;
}

interface SectionProps { settings: SecuritySettings; onSave: (d: Partial<SecuritySettings>) => void; pending: boolean }

// ── Sub-navigation ────────────────────────────────────────────────────────────

type Section = ProtectionSection;

const SUB_NAV: { id: Section; icon: React.ElementType }[] = [
  { id: 'overview',    icon: LayoutDashboard },
  { id: 'rspamd',      icon: Zap },
  { id: 'antivirus',   icon: Bug },
  { id: 'dnsbl',       icon: Database },
  { id: 'senderlists', icon: ListFilter },
  { id: 'spoofing',    icon: ShieldAlert },
  { id: 'greylisting', icon: Clock },
  { id: 'geoip',       icon: Globe },
  { id: 'attachments', icon: Paperclip },
];
const SECTION_LABEL = {
  overview: 'smx_nav_overview', rspamd: 'smx_nav_rspamd', antivirus: 'smx_nav_antivirus', dnsbl: 'smx_nav_dnsbl',
  senderlists: 'smx_nav_senderlists', spoofing: 'smx_nav_spoofing', greylisting: 'smx_nav_greylisting',
  geoip: 'smx_nav_geoip', attachments: 'smx_nav_attachments',
} as const satisfies Record<Section, string>;
const isSection = (v: string | null): v is Section => SUB_NAV.some((n) => n.id === v);

// ── Helpers: draft per section ────────────────────────────────────────────────

/** Only the changed fields: each section saves just what it changed. */
function changes<T extends object>(saved: T, draft: T): Partial<T> {
  return Object.fromEntries(changedKeys(saved, draft).map((k) => [k, draft[k]])) as Partial<T>;
}

/** Draft of one section next to its saved values (re-initialised when the saved values change). */
function useDraft<T extends object>(saved: T) {
  const [draft, setDraft] = useState(saved);
  useEffect(() => { setDraft(saved); }, [saved]);
  return { draft, setDraft, count: changeCount(saved, draft), discard: () => setDraft(saved) };
}

/** "Sekunden · Standard: 300" — unit and default of a numeric field. */
function useHint() {
  const t = useT();
  return (unit: string, def: number | string) => `${unit ? `${unit} · ` : ''}${t('hint_default')}: ${def}`;
}

// ── Helper: online badge ───────────────────────────────────────────────────────

function OnlineBadge({ online }: { online: boolean }) {
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium px-2 py-0.5 rounded-full ${
      online ? 'bg-success-bg text-success-fg' : 'bg-danger-bg text-danger-fg'
    }`}>
      <span className={`w-1.5 h-1.5 rounded-full ${online ? 'bg-success' : 'bg-danger'}`} />
      {online ? 'Online' : 'Offline'}
    </span>
  );
}

// ── Helper: scanner deployment notice (9.3) ────────────────────────────────────

/** Neutral info line (scanner not deployed) or warning (deployed, not reachable). */
function ScannerNoticeLine({ notice }: { notice: ScannerNotice }) {
  const t = useT();
  const warn = notice.tone === 'warning';
  return (
    <div role={warn ? 'alert' : 'note'} className={`rounded-lg px-3 py-2 text-xs flex items-start gap-1.5 border ${
      warn ? 'bg-warning-bg border-warning-line text-warning-fg' : 'bg-surface-2 border-line text-fg-muted'
    }`}>
      {warn ? <AlertTriangle size={12} className="shrink-0 mt-0.5" /> : <Info size={12} className="shrink-0 mt-0.5" />}
      <span>
        {notice.text}
        {notice.docsUrl && (
          <> <a href={notice.docsUrl} target="_blank" rel="noopener noreferrer"
            className="text-accent-fg underline-offset-2 hover:underline focus-visible:underline">{t('smx_docs')}</a></>
        )}
      </span>
    </div>
  );
}

const CAPABILITIES_KEY = ['admin', 'security', 'capabilities'] as const;

// ── Helper: number input ──────────────────────────────────────────────────────

function NumInput({ label, value, onChange, min, max, step = 1, hint }:
  { label: string; value: number; onChange: (v: number) => void; min: number; max: number; step?: number; hint: string }) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 py-2.5 border-b border-line last:border-0">
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="text-sm text-fg-muted">{label}</label>
        <p className="text-[11px] text-fg-subtle mt-0.5">{hint}</p>
      </div>
      <input
        id={id} type="number" min={min} max={max} step={step} value={value}
        onChange={e => onChange(parseFloat(e.target.value) || min)}
        className="w-24 shrink-0 border border-line-strong rounded px-2 py-1 text-sm text-right focus:outline-none focus:ring-2 focus:ring-accent-fg"
      />
    </div>
  );
}

// ── Helper: toggle row ────────────────────────────────────────────────────────

function ToggleRow({ label, desc, value, onChange }:
  { label: string; desc?: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between py-2.5 border-b border-line last:border-0">
      <div>
        <p className="text-sm text-fg font-medium">{label}</p>
        {desc && <p className="text-xs text-fg-subtle mt-0.5">{desc}</p>}
      </div>
      <Toggle active={value} label={label} onToggle={() => onChange(!value)} />
    </div>
  );
}

// ── Country codes (ISO 3166-1 alpha-2; names come from Intl.DisplayNames) ──────

const COUNTRY_CODES = [
  'AF','AL','DZ','AD','AO','AR','AM','AU','AT','AZ','BD','BY','BE','BO','BA','BR','BG','CN','CL','CO',
  'HR','CY','CZ','DK','EG','EE','FI','FR','GE','DE','GH','GR','GT','HU','IN','ID','IR','IQ','IE','IL',
  'IT','JP','KZ','KE','KR','XK','KW','KG','LV','LB','LT','LU','MK','MY','ML','MT','MX','MD','ME','MA',
  'NL','NZ','NG','NO','PK','PE','PH','PL','PT','RO','RU','SA','RS','SK','SI','ZA','ES','SE','CH','TW',
  'TJ','TH','TR','TM','UA','AE','GB','US','UZ','VN','YE','ZW',
];

// ═════════════════════════════════════════════════════════════════════════════
// OverviewSection
// ═════════════════════════════════════════════════════════════════════════════

function OverviewSection({ settings, caps }: { settings: SecuritySettings; caps: ScannerCapabilities | undefined }) {
  const t = useT();
  const lang = useLanguageStore((st) => st.lang);
  const qc = useQueryClient();
  // 9.3: scanners not deployed in this installation get no status card / matrix row
  const absent = absentScanners(caps);
  const notices = scannerNotices(caps);
  const { data: status, isLoading, dataUpdatedAt } = useQuery({
    queryKey: ['admin', 'security', 'status'],
    queryFn: () => api.get<ContainerStatus>('/admin/security/status'),
    refetchInterval: 30_000,
    enabled: !(absent.rspamd && absent.clamav),
  });
  // /status only pings rspamd — the counters come from /rspamd/stat (was never shown)
  const { data: rspamdStat } = useQuery({
    queryKey: ['admin', 'security', 'rspamd', 'stat'],
    queryFn:  () => api.get<RspamdStat>('/admin/security/rspamd/stat'),
    enabled:  !absent.rspamd && !!status?.rspamd.online,
    retry: false,
  });
  const { data: zones } = useQuery({
    queryKey: ['admin', 'dnsbl-zones'],
    queryFn: () => api.get<DnsblZone[]>('/admin/security/dnsbl'),
  });

  // ClamAV: the clamd VERSION/STATS status (same query as the Antivirus section)
  const { data: c, isLoading: clamavLoading } = useQuery({
    queryKey: ['admin', 'security', 'clamav', 'status'],
    queryFn:  () => api.get<ClamavLiveStatus>('/admin/security/clamav/status'),
    refetchInterval: 60_000,
    retry: false,
    enabled: !absent.clamav,
  });

  const r = status?.rspamd;
  const stat = rspamdStat ?? r?.stat;
  const features = protectionFeatureMatrix(
    settings,
    { rspamd: status ? !!r?.online : undefined, clamav: c ? c.online : undefined },
    zones?.filter((z) => z.enabled && !z.isWhitelist).map((z) => z.host),
    absent,
  );

  function fmtUptime(sec?: number) {
    if (!sec) return '—';
    const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
    return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
  }

  return (
    <div className="space-y-5">
      {notices.length > 0 && (
        <div className="space-y-2">
          {notices.map((n) => <ScannerNoticeLine key={n.scanner} notice={n} />)}
        </div>
      )}

      {!(absent.rspamd && absent.clamav) && (<>
      <div className="flex items-center justify-between">
        <h2 className="text-base font-semibold text-fg">{t('smx_ov_status')}</h2>
        <button type="button" onClick={() => {
          void qc.invalidateQueries({ queryKey: ['admin', 'security', 'status'] });
          void qc.invalidateQueries({ queryKey: ['admin', 'security', 'clamav', 'status'] });
          void qc.invalidateQueries({ queryKey: CAPABILITIES_KEY });
        }}
          className="btn-ghost text-xs gap-1">
          <RefreshCw size={13} className={isLoading ? 'animate-spin' : ''} />
          {t('action_refresh')}
        </button>
      </div>

      {dataUpdatedAt > 0 && (
        <p className="text-xs text-fg-subtle">
          {t('smx_ov_updated')} {new Date(dataUpdatedAt).toLocaleTimeString(lang)}
        </p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {/* Rspamd card */}
        {!absent.rspamd && (
        <div className="card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-info-bg flex items-center justify-center">
                <Zap size={16} className="text-info-fg" />
              </div>
              <div>
                <p className="text-sm font-semibold text-fg">Rspamd</p>
                <p className="text-xs text-fg-subtle">{stat?.version ? `v${stat.version} · ` : ''}{t('smx_ov_antispam')}</p>
              </div>
            </div>
            {isLoading ? <span className="text-xs text-fg-subtle">…</span> : <OnlineBadge online={!!r?.online} />}
          </div>

          {r?.online && stat && (
            <div className="grid grid-cols-3 gap-2 pt-1 border-t border-line">
              <div className="text-center">
                <p className="text-lg font-bold text-fg">{(stat.scanned ?? 0).toLocaleString()}</p>
                <p className="text-[10px] text-fg-subtle">{t('smx_ov_scanned')}</p>
              </div>
              <div className="text-center">
                <p className="text-lg font-bold text-danger-fg">{(stat.spam_count ?? 0).toLocaleString()}</p>
                <p className="text-[10px] text-fg-subtle">Spam</p>
              </div>
              <div className="text-center">
                <p className="text-lg font-bold text-success-fg">{(stat.ham_count ?? 0).toLocaleString()}</p>
                <p className="text-[10px] text-fg-subtle">Ham</p>
              </div>
            </div>
          )}
          {r?.online && stat?.uptime !== undefined && (
            <p className="text-xs text-fg-subtle border-t border-line pt-2">
              {t('smx_ov_uptime')}: {fmtUptime(stat.uptime)}
            </p>
          )}
          {!r?.online && r?.error && (
            <p className="text-xs text-danger-fg flex items-center gap-1">
              <AlertTriangle size={11} /> {r.error}
            </p>
          )}
        </div>
        )}

        {/* ClamAV card */}
        {!absent.clamav && (
        <div className="card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-success-bg flex items-center justify-center">
                <Bug size={16} className="text-success-fg" />
              </div>
              <div>
                <p className="text-sm font-semibold text-fg">ClamAV</p>
                <p className="text-xs text-fg-subtle">{t('smx_ov_antivirus')}</p>
              </div>
            </div>
            {clamavLoading ? <span className="text-xs text-fg-subtle">…</span> : <OnlineBadge online={!!c?.online} />}
          </div>

          {c?.online && c.version && (
            <div className="pt-1 border-t border-line">
              <p className="text-xs text-fg-muted font-mono bg-surface-2 rounded px-2 py-1 break-all">
                {c.version.engine ? `ClamAV ${c.version.engine}` : c.version.raw}
                {c.version.signatureVersion !== undefined && ` · ${t('smx_ov_signatures')} ${c.version.signatureVersion}`}
              </p>
            </div>
          )}
          {!c?.online && c?.error && (
            <p className="text-xs text-danger-fg flex items-center gap-1">
              <AlertTriangle size={11} /> {c.error}
            </p>
          )}
          {c?.online && c.signatureAgeHours !== undefined && (
            <p className={`text-xs border-t border-line pt-2 ${c.signatureAgeHours > 48 ? 'text-warning-fg' : 'text-fg-subtle'}`}>
              {t('smx_ov_sig_age').replace('{n}', String(c.signatureAgeHours))}
            </p>
          )}
        </div>
        )}
      </div>
      </>)}

      {/* Feature matrix */}
      <div className="card overflow-hidden">
        <div className="px-4 py-2.5 bg-surface-2 border-b border-line">
          <p className="text-xs font-semibold text-fg-subtle uppercase tracking-wide">{t('smx_ov_active_measures')}</p>
        </div>
        <table className="w-full text-sm">
          <tbody className="divide-y divide-line">
            {features.map(f => (
              <tr key={f.label} className="hover:bg-surface-2 transition-colors">
                <td className="px-4 py-2.5 font-medium text-fg w-48">{f.label}</td>
                <td className="px-4 py-2.5 text-fg-subtle text-xs">{f.note}</td>
                <td className="px-4 py-2.5 text-right pr-5">
                  {f.ok
                    ? <CheckCircle size={16} className="text-success-fg ml-auto" aria-label={t('smx_ov_on')} />
                    : <XCircle    size={16} className="text-danger-fg  ml-auto" aria-label={t('smx_ov_off')} />}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// RspamdSection
// ═════════════════════════════════════════════════════════════════════════════

function RspamdSection({ settings, onSave, pending }: SectionProps) {
  // Only what the security filter evaluates: switch, spam (→ Junk) and reject
  // thresholds, the failure policy and the X-Spam-* headers. Greylist score,
  // autolearn, subject rewriting and module switches are not applied (rspamd
  // modules and Bayes autolearn are configured in the rspamd container).
  const t = useT();
  const hint = useHint();
  const saved = useMemo(() => ({
    rspamdEnabled:         settings.rspamdEnabled,
    rspamdSpamScore:       settings.rspamdSpamScore,
    rspamdRejectScore:     settings.rspamdRejectScore,
    rspamdBlockOnFailure:  settings.rspamdBlockOnFailure ?? false,
    rspamdAddSpamHeader:   settings.rspamdAddSpamHeader,
    rspamdExtendedHeaders: settings.rspamdExtendedHeaders,
  }), [settings]);
  const { draft, setDraft, count, discard } = useDraft(saved);
  const set = (patch: Partial<typeof saved>) => setDraft(d => ({ ...d, ...patch }));

  const { data: stat, isLoading } = useQuery({
    queryKey: ['admin', 'security', 'rspamd', 'stat'],
    queryFn:  () => api.get<RspamdStat>('/admin/security/rspamd/stat'),
    retry: false,
  });

  function save() {
    if (draft.rspamdSpamScore >= draft.rspamdRejectScore) { toast.error(t('smx_rspamd_score_order')); return; }
    onSave(changes(saved, draft));
  }

  return (
    <div className="space-y-5">
      <h2 className="text-base font-semibold text-fg">{t('smx_rspamd_title')}</h2>

      {/* Live stats */}
      {isLoading && <p className="text-xs text-fg-subtle">{t('smx_rspamd_loading')}</p>}
      {stat && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {[
            { label: t('smx_rspamd_version'), value: stat.version ?? '—' },
            { label: t('smx_ov_scanned'),     value: (stat.scanned ?? 0).toLocaleString() },
            { label: 'Spam',                  value: (stat.spam_count ?? 0).toLocaleString() },
            { label: t('smx_ov_uptime'),      value: stat.uptime ? `${Math.floor(stat.uptime / 3600)}h` : '—' },
          ].map(s => (
            <div key={s.label} className="card p-3 text-center">
              <p className="text-lg font-bold text-fg">{s.value}</p>
              <p className="text-xs text-fg-subtle">{s.label}</p>
            </div>
          ))}
        </div>
      )}

      {/* ── Action thresholds ──────────────────────────────────────────── */}
      <div className="card p-4 space-y-1">
        <p className="text-xs font-semibold text-fg-subtle uppercase tracking-wide pb-2 border-b border-line">
          {t('smx_rspamd_thresholds')}
        </p>
        <div className="bg-info-bg border border-info-line rounded-lg px-3 py-2 text-xs text-info-fg my-2">
          {t('smx_rspamd_thresholds_info')}
        </div>
        <ToggleRow label={t('smx_rspamd_enabled')} desc={t('smx_rspamd_enabled_desc')}
          value={draft.rspamdEnabled} onChange={v => set({ rspamdEnabled: v })} />
        <NumInput label={t('smx_rspamd_spam')} hint={hint(t('smx_unit_points'), 6)}
          value={draft.rspamdSpamScore} onChange={v => set({ rspamdSpamScore: v })} min={0} max={100} step={0.5} />
        <NumInput label={t('smx_rspamd_reject')} hint={hint(t('smx_unit_points'), 15)}
          value={draft.rspamdRejectScore} onChange={v => set({ rspamdRejectScore: v })} min={0} max={100} step={0.5} />
      </div>

      <details className="card p-4">
        <summary className="cursor-pointer text-sm font-semibold text-fg-muted">
          {t('advanced_section')} — {t('smx_rspamd_failure_headers')}
        </summary>
        <div className="mt-2 space-y-1">
          <ToggleRow label={t('smx_rspamd_block')} desc={t('smx_rspamd_block_desc')}
            value={draft.rspamdBlockOnFailure} onChange={v => set({ rspamdBlockOnFailure: v })} />
          <ToggleRow label={t('smx_rspamd_headers')} desc={t('smx_rspamd_headers_desc')}
            value={draft.rspamdAddSpamHeader} onChange={v => set({ rspamdAddSpamHeader: v })} />
          <ToggleRow label={t('smx_rspamd_ext_headers')} desc={t('smx_rspamd_ext_headers_desc')}
            value={draft.rspamdExtendedHeaders} onChange={v => set({ rspamdExtendedHeaders: v })} />
        </div>
      </details>

      <div className="bg-surface-2 border border-line rounded-lg px-4 py-3 text-xs text-fg-muted">
        {t('smx_rspamd_info')}
      </div>

      <SaveBar count={count} saving={pending} onSave={save} onDiscard={discard} />
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// DnsblSection — DB-based zone management with actions, score, test, stats
// ═════════════════════════════════════════════════════════════════════════════

interface DnsblZone {
  id: string;
  host: string;
  name: string;
  description?: string | null;
  enabled: boolean;
  action: 'REJECT' | 'TAG' | 'SCORE_ONLY';
  weight: number;
  isWhitelist: boolean;
  sortOrder: number;
  isBuiltin: boolean;
}

interface DnsblTestResult {
  zoneId: string;
  host: string;
  name: string;
  enabled: boolean;
  isWhitelist: boolean;
  listed: boolean;
  response: string | null;
}

interface DnsblStats {
  days: number;
  total: number;
  perZone: { zoneId: string; host: string; name: string; hits: number }[];
  recent: { id: string; ip: string; hitAt: string; response: string | null; zoneHost: string; zoneName: string }[];
}

function ActionBadge({ action }: { action: DnsblZone['action'] }) {
  const t = useT();
  const styles = {
    REJECT:     'bg-danger-bg text-danger-fg border-danger-line',
    TAG:        'bg-warning-bg text-warning-fg border-warning-line',
    SCORE_ONLY: 'bg-info-bg text-info-fg border-info-line',
  } as const;
  const labels = { REJECT: t('smx_dnsbl_reject'), TAG: t('smx_dnsbl_tag'), SCORE_ONLY: 'Score' } as const;
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold border ${styles[action]}`}>
      {labels[action]}
    </span>
  );
}

function DnsblSection({ settings, onSave, pending, rspamdAbsent }: SectionProps & { rspamdAbsent: boolean }) {
  const t = useT();
  const lang = useLanguageStore((st) => st.lang);
  const confirm = useConfirm();
  const qc = useQueryClient();
  const actionOptions = dnsblActionOptions(rspamdAbsent);
  const saved = useMemo(() => ({ dnsblEnabled: settings.dnsblEnabled }), [settings]);
  const { draft, setDraft, count, discard } = useDraft(saved);
  const [tab, setTab] = useState<'zones' | 'test' | 'stats'>('zones');
  const ids = { host: useId(), name: useId() };

  // ── Zones (each row saves at once — own endpoint per zone) ─────────────────
  const { data: zones = [], isLoading: zonesLoading } = useQuery({
    queryKey: ['admin', 'dnsbl-zones'],
    queryFn: () => api.get<DnsblZone[]>('/admin/security/dnsbl'),
  });

  const invalidateZones = () => qc.invalidateQueries({ queryKey: ['admin', 'dnsbl-zones'] });

  const patchZone = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Partial<DnsblZone> }) =>
      api.patch(`/admin/security/dnsbl/${id}`, body),
    onSuccess: invalidateZones,
    onError: (e: Error) => toast.error(e.message || t('smx_save_error')),
  });

  const deleteZone = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/security/dnsbl/${id}`),
    onSuccess: () => { invalidateZones(); toast.success(t('smx_dnsbl_deleted')); },
    onError: (e: Error) => toast.error(e.message || t('smx_delete_error')),
  });

  const createZone = useMutation({
    mutationFn: (body: Partial<DnsblZone>) =>
      api.post<DnsblZone>('/admin/security/dnsbl', body),
    onSuccess: () => { invalidateZones(); toast.success(t('smx_dnsbl_created')); setNewHost(''); setNewName(''); setShowAdd(false); },
    onError: (e: Error) => toast.error(e.message || t('smx_create_error')),
  });

  const [showAdd, setShowAdd] = useState(false);
  const [newHost, setNewHost] = useState('');
  const [newName, setNewName] = useState('');
  const [newAction, setNewAction] = useState<DnsblZone['action']>('REJECT');
  const [newWeight, setNewWeight] = useState(5);
  const [newWhitelist, setNewWhitelist] = useState(false);

  async function removeZone(z: DnsblZone) {
    if (!(await confirm({
      title: t('smx_dnsbl_delete_title').replace('{name}', z.name),
      message: t('smx_dnsbl_delete_msg'),
      confirmLabel: t('action_delete'),
    }))) return;
    deleteZone.mutate(z.id);
  }

  // ── Test ───────────────────────────────────────────────────────────────────
  const [testIp, setTestIp] = useState('');
  const testMutation = useMutation({
    mutationFn: (ip: string) => api.post<{ ip: string; results: DnsblTestResult[] }>('/admin/security/dnsbl/test', { ip }),
    onError: (e: Error) => toast.error(e.message || t('smx_dnsbl_test_failed')),
  });

  // ── Stats ──────────────────────────────────────────────────────────────────
  const [statsDays, setStatsDays] = useState(7);
  const { data: stats } = useQuery({
    queryKey: ['admin', 'dnsbl-stats', statsDays],
    queryFn: () => api.get<DnsblStats>(`/admin/security/dnsbl/stats?days=${statsDays}`),
    enabled: tab === 'stats',
    refetchInterval: tab === 'stats' ? 30_000 : false,
  });
  const daysLabel = (d: number) => d === 1 ? '24 h' : t('smx_days').replace('{n}', String(d));

  return (
    <div className="space-y-5">
      <h2 className="text-base font-semibold text-fg">{t('smx_dnsbl_title')}</h2>

      <div className="card p-4 space-y-1">
        <ToggleRow
          label={t('smx_dnsbl_enabled')}
          desc={t('smx_dnsbl_enabled_desc')}
          value={draft.dnsblEnabled}
          onChange={v => setDraft({ dnsblEnabled: v })}
        />
      </div>

      {/* Tabs */}
      <div className="flex gap-1 border-b border-line">
        {[
          { id: 'zones' as const, label: t('smx_dnsbl_tab_zones'), count: zones.length },
          { id: 'test'  as const, label: t('smx_dnsbl_tab_test'),  count: undefined },
          { id: 'stats' as const, label: t('smx_dnsbl_tab_stats'), count: undefined },
        ].map(({ id, label, count: n }) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`px-4 py-2 text-sm border-b-2 transition-colors ${
              tab === id
                ? 'border-accent-fg text-accent-fg font-semibold'
                : 'border-transparent text-fg-subtle hover:text-fg-muted'
            }`}
          >
            {label}
            {n !== undefined && (
              <span className="ml-1.5 text-xs bg-surface-2 px-1.5 py-0.5 rounded-full text-fg-muted">{n}</span>
            )}
          </button>
        ))}
      </div>

      {/* TAB: Zones */}
      {tab === 'zones' && (
        <>
          <div className="flex items-center justify-between">
            <p className="text-sm text-fg-muted">
              {t('smx_dnsbl_active_of').replace('{n}', String(zones.filter(z => z.enabled).length)).replace('{total}', String(zones.length))}
            </p>
            <button type="button" onClick={() => setShowAdd((v) => !v)} className="btn-secondary text-sm gap-1">
              <Plus size={13} /> {t('smx_dnsbl_own_zone')}
            </button>
          </div>
          <p className="text-xs text-fg-subtle">
            {t('smx_dnsbl_actions_info')}{rspamdAbsent ? ` ${t('smx_dnsbl_rspamd_absent')}` : ''}
          </p>

          {showAdd && (
            <div className="card p-4 border-2 border-accent/30 space-y-3">
              <p className="text-sm font-semibold text-fg-muted">{t('smx_dnsbl_new_zone')}</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <label htmlFor={ids.host} className="sr-only">{t('smx_dnsbl_host')}</label>
                  <input id={ids.host} value={newHost} onChange={(e) => setNewHost(e.target.value)} placeholder="dnsbl.example.org"
                    className="w-full border border-line-strong rounded px-2 py-1.5 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-accent-fg" />
                </div>
                <div>
                  <label htmlFor={ids.name} className="sr-only">{t('smx_dnsbl_display_name')}</label>
                  <input id={ids.name} value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={t('smx_dnsbl_display_name')}
                    className="w-full border border-line-strong rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent-fg" />
                </div>
              </div>
              <div className="flex items-center gap-3 flex-wrap">
                <select value={newAction} onChange={(e) => setNewAction(e.target.value as DnsblZone['action'])}
                  aria-label={t('smx_dnsbl_action')} className="border border-line-strong rounded px-2 py-1.5 text-sm">
                  {actionOptions.map((o) => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}
                </select>
                <label className="text-sm text-fg-muted flex items-center gap-1">
                  Score:
                  <input type="number" min={0} max={100} value={newWeight} onChange={(e) => setNewWeight(parseInt(e.target.value, 10) || 0)}
                    className="w-16 border border-line-strong rounded px-2 py-1 text-sm" />
                </label>
                <label className="text-sm text-fg-muted flex items-center gap-1.5">
                  <input type="checkbox" checked={newWhitelist} onChange={(e) => setNewWhitelist(e.target.checked)} />
                  {t('smx_dnsbl_whitelist')}
                </label>
              </div>
              <p className="text-[11px] text-fg-subtle">{t('smx_dnsbl_score_hint')}</p>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setShowAdd(false)} className="btn-ghost text-sm">{t('action_cancel')}</button>
                <button
                  type="button"
                  onClick={() => createZone.mutate({ host: newHost.trim(), name: newName.trim() || newHost.trim(), action: newAction, weight: newWeight, isWhitelist: newWhitelist, enabled: true })}
                  disabled={!newHost.trim() || createZone.isPending}
                  className="btn-primary text-sm">
                  {t('smx_create')}
                </button>
              </div>
            </div>
          )}

          {/* Zone cards */}
          <div className="space-y-2">
            {zonesLoading && <p className="text-sm text-fg-subtle">{t('action_loading')}</p>}
            {zones.map((z) => (
              <div key={z.id} className={`card p-3 ${!z.enabled ? 'bg-surface-2' : ''}`}>
                <div className="flex items-start gap-3">
                  <Toggle active={z.enabled} label={z.name} onToggle={() => patchZone.mutate({ id: z.id, body: { enabled: !z.enabled } })} />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-semibold text-fg">{z.name}</span>
                      <code className="text-xs text-fg-subtle">{z.host}</code>
                      {z.isWhitelist && (
                        <span className="text-[10px] bg-success-bg text-success-fg border border-success-line px-1.5 py-0.5 rounded">WHITELIST</span>
                      )}
                      {z.isBuiltin && (
                        <span className="text-[10px] bg-surface-2 text-fg-muted px-1.5 py-0.5 rounded">{t('smx_dnsbl_builtin')}</span>
                      )}
                      {!z.enabled && (
                        <span className="text-[10px] bg-surface-3 text-fg-muted px-1.5 py-0.5 rounded">{t('smx_state_off')}</span>
                      )}
                      <ActionBadge action={z.action} />
                    </div>
                    {z.description && (
                      <p className="text-xs text-fg-subtle mt-1">{z.description}</p>
                    )}
                    <div className="flex items-center gap-3 mt-2">
                      <label className="flex items-center gap-1 text-xs text-fg-muted">
                        {t('smx_dnsbl_action')}:
                        <select value={z.action}
                          onChange={(e) => patchZone.mutate({ id: z.id, body: { action: e.target.value as DnsblZone['action'] } })}
                          className="border border-line rounded px-1.5 py-0.5 text-xs">
                          {actionOptions.map((o) => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}
                        </select>
                      </label>
                      <label className="flex items-center gap-1 text-xs text-fg-muted">
                        Score:
                        <input type="number" min={0} max={100} defaultValue={z.weight}
                          onBlur={(e) => {
                            const v = parseInt(e.target.value, 10);
                            if (Number.isFinite(v) && v !== z.weight) patchZone.mutate({ id: z.id, body: { weight: v } });
                          }}
                          className="w-14 border border-line rounded px-1.5 py-0.5 text-xs" />
                      </label>
                    </div>
                  </div>
                  {!z.isBuiltin && (
                    <button type="button" aria-label={t('smx_dnsbl_delete_title').replace('{name}', z.name)}
                      onClick={() => { void removeZone(z); }} className="text-fg-subtle hover:text-danger-fg transition-colors p-1">
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      {/* TAB: Test */}
      {tab === 'test' && (
        <div className="card p-4 space-y-3">
          <p className="text-sm font-semibold text-fg-muted">{t('smx_dnsbl_test_title')}</p>
          <p className="text-xs text-fg-subtle">{t('smx_dnsbl_test_desc')}</p>
          <div className="flex gap-2">
            <input
              value={testIp}
              aria-label={t('smx_dnsbl_test_title')}
              onChange={(e) => setTestIp(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && testIp.trim() && testMutation.mutate(testIp.trim())}
              placeholder={t('smx_dnsbl_test_placeholder')}
              className="flex-1 border border-line-strong rounded px-3 py-1.5 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-accent-fg"
            />
            <button type="button" onClick={() => testIp.trim() && testMutation.mutate(testIp.trim())}
              disabled={!testIp.trim() || testMutation.isPending}
              className="btn-primary text-sm gap-1">
              {testMutation.isPending ? <RefreshCw size={13} className="animate-spin" /> : <Database size={13} />}
              {t('smx_dnsbl_test_run')}
            </button>
          </div>

          {testMutation.data && (
            <div className="border-t border-line pt-3 space-y-1.5">
              <p className="text-xs text-fg-subtle">{t('smx_dnsbl_result_for')} <code className="font-mono">{testMutation.data.ip}</code>:</p>
              {testMutation.data.results.map((r) => (
                <div key={r.zoneId} className={`flex items-center gap-2 px-3 py-1.5 rounded text-sm ${
                  r.listed
                    ? (r.isWhitelist ? 'bg-success-bg' : 'bg-danger-bg')
                    : 'bg-surface-2'
                }`}>
                  {r.listed
                    ? <CheckCircle size={14} className={r.isWhitelist ? 'text-success-fg' : 'text-danger-fg'} />
                    : <XCircle size={14} className="text-fg-subtle" />}
                  <span className="font-medium">{r.name}</span>
                  <code className="text-xs text-fg-subtle">{r.host}</code>
                  {!r.enabled && <span className="text-[10px] bg-surface-3 px-1.5 rounded">{t('smx_state_off')}</span>}
                  <span className="ml-auto text-xs">
                    {r.listed
                      ? <span className={r.isWhitelist ? 'text-success-fg font-mono' : 'text-danger-fg font-mono'}>{t('smx_dnsbl_listed')} → {r.response}</span>
                      : <span className="text-fg-subtle">{t('smx_dnsbl_not_listed')}</span>}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB: Statistics */}
      {tab === 'stats' && (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <span className="text-sm text-fg-muted">{t('smx_dnsbl_period')}</span>
            {[1, 7, 30].map((d) => (
              <button key={d}
                type="button"
                aria-pressed={statsDays === d}
                onClick={() => setStatsDays(d)}
                className={`px-3 py-1 text-xs rounded-full transition-colors ${
                  statsDays === d ? 'bg-accent text-white' : 'bg-surface-2 text-fg-muted hover:bg-surface-3'
                }`}>
                {daysLabel(d)}
              </button>
            ))}
          </div>

          {stats && (
            <>
              <div className="card p-4">
                <p className="text-2xl font-bold text-fg">{stats.total.toLocaleString(lang)}</p>
                <p className="text-xs text-fg-subtle">{t('smx_dnsbl_hits_in').replace('{period}', daysLabel(stats.days))}</p>
              </div>

              <div className="card p-4">
                <p className="text-sm font-semibold text-fg-muted mb-2">{t('smx_dnsbl_top_zones')}</p>
                {stats.perZone.length === 0
                  ? <p className="text-xs text-fg-subtle">{t('smx_dnsbl_no_hits')}</p>
                  : stats.perZone.map((p) => (
                      <div key={p.zoneId} className="flex items-center gap-2 py-1.5">
                        <span className="text-sm font-medium text-fg-muted">{p.name}</span>
                        <code className="text-xs text-fg-subtle">{p.host}</code>
                        <div className="flex-1 bg-surface-2 h-2 rounded">
                          <div className="bg-accent h-2 rounded" style={{ width: `${stats.perZone[0] ? (p.hits / stats.perZone[0].hits) * 100 : 0}%` }} />
                        </div>
                        <span className="text-sm tabular-nums text-fg-muted w-16 text-right">{p.hits}</span>
                      </div>
                    ))}
              </div>

              <div className="card p-4">
                <p className="text-sm font-semibold text-fg-muted mb-2">{t('smx_dnsbl_recent')}</p>
                {stats.recent.length === 0
                  ? <p className="text-xs text-fg-subtle">{t('smx_dnsbl_no_hits')}</p>
                  : (
                    <div className="space-y-1 max-h-80 overflow-y-auto">
                      {stats.recent.map((h) => (
                        <div key={h.id} className="flex items-center gap-2 text-xs py-1 border-b border-line last:border-0">
                          <AlertTriangle size={11} className="text-danger-fg shrink-0" />
                          <code className="font-mono text-fg-muted w-32 truncate" title={h.ip}>{h.ip}</code>
                          <span className="text-fg-muted">{h.zoneName}</span>
                          <span className="ml-auto text-fg-subtle">{new Date(h.hitAt).toLocaleString(lang)}</span>
                        </div>
                      ))}
                    </div>
                  )}
              </div>
            </>
          )}
        </div>
      )}

      <SaveBar count={count} saving={pending} onSave={() => onSave(changes(saved, draft))} onDiscard={discard} />
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// GreylistingSection (10.12: the only greylisting editor, incl. the whitelist)
// ═════════════════════════════════════════════════════════════════════════════

const QUICK_WHITELIST = ['127.0.0.1', '::1', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];

function GreylistingSection({ settings, onSave, pending }: SectionProps) {
  const t = useT();
  const hint = useHint();
  const newId = useId();
  const saved = useMemo(() => ({
    greylistEnabled:   settings.greylistEnabled,
    greylistWaitSec:   settings.greylistWaitSec,
    greylistTtlHours:  settings.greylistTtlHours,
    greylistWhitelist: settings.greylistWhitelist ?? [],
  }), [settings]);
  const { draft, setDraft, count, discard } = useDraft(saved);
  const set = (patch: Partial<typeof saved>) => setDraft(d => ({ ...d, ...patch }));
  const { greylistWaitSec: wait, greylistTtlHours: ttl, greylistWhitelist: whitelist } = draft;
  const [newEntry, setNewEntry] = useState('');
  const waitMin = Math.round(wait / 60);

  function addEntry(value = newEntry) {
    const e = value.trim();
    if (e && !whitelist.includes(e)) set({ greylistWhitelist: [...whitelist, e] });
    setNewEntry('');
  }

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-base font-semibold text-fg">{t('smx_nav_greylisting')}</h2>
        <p className="text-xs text-fg-subtle mt-0.5">{t('smx_grey_desc')}</p>
      </div>

      <div className="card p-4 space-y-1">
        <ToggleRow
          label={t('smx_grey_enabled')}
          desc={t('smx_grey_enabled_desc')}
          value={draft.greylistEnabled}
          onChange={v => set({ greylistEnabled: v })}
        />
        <NumInput label={t('smx_grey_wait')} hint={hint(t('smx_unit_sec'), 300)}
          value={wait} onChange={v => set({ greylistWaitSec: v })} min={60} max={3600} step={60} />
        <NumInput label={t('smx_grey_ttl')} hint={`${t('smx_grey_ttl_desc')} · ${hint(t('smx_unit_hours'), 4)}`}
          value={ttl} onChange={v => set({ greylistTtlHours: v })} min={1} max={168} />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {[
          { label: t('smx_grey_wait'), value: `${waitMin} min`, sub: `${wait} s` },
          { label: t('smx_grey_ttl'),  value: `${ttl} h`,       sub: t('smx_grey_ttl_card') },
          { label: t('smx_grey_protocol'), value: 'SMTP 451',   sub: t('smx_grey_temp_error') },
        ].map(c => (
          <div key={c.label} className="card p-3 text-center">
            <p className="text-lg font-bold text-fg">{c.value}</p>
            <p className="text-xs text-fg-subtle">{c.label}</p>
            <p className="text-[10px] text-fg-subtle mt-0.5">{c.sub}</p>
          </div>
        ))}
      </div>

      {/* How it works (matches security-filter greylisting/index.ts) */}
      <div className="card p-4 text-sm text-fg-muted space-y-2">
        <p className="font-medium text-fg">{t('smx_grey_how')}</p>
        <ol className="list-decimal list-inside space-y-1 text-xs text-fg-subtle">
          <li>{t('smx_grey_step1')}</li>
          <li>{t('smx_grey_step2').replace('{n}', String(waitMin)).replace('{h}', String(ttl))}</li>
          <li>{t('smx_grey_step3')}</li>
          <li>{t('smx_grey_step4')}</li>
        </ol>
      </div>

      {/* Whitelist */}
      <div className="card p-4 space-y-3">
        <p className="text-sm font-semibold text-fg-muted">
          {t('smx_grey_wl_title')}
          <span className="text-xs font-normal text-fg-subtle ml-2">{t('smx_grey_wl_desc')}</span>
        </p>
        <div className="flex items-start gap-2 bg-warning-bg border border-warning-line rounded-lg px-3 py-2 text-xs text-warning-fg">
          <AlertCircle size={12} className="shrink-0 mt-0.5" />
          {t('smx_grey_wl_warn')}
        </div>
        {whitelist.length === 0 && (
          <p className="text-xs text-fg-subtle italic">{t('smx_grey_wl_empty')}</p>
        )}
        <div className="space-y-1.5">
          {whitelist.map(e => (
            <div key={e} className="flex items-center justify-between bg-surface-2 rounded px-3 py-1.5">
              <span className="text-sm font-mono text-fg-muted truncate" title={e}>{e}</span>
              <button type="button" aria-label={t('smx_remove_entry').replace('{entry}', e)}
                onClick={() => set({ greylistWhitelist: whitelist.filter(x => x !== e) })}
                className="text-fg-subtle hover:text-danger-fg transition-colors">
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
        <div className="flex gap-2">
          <label htmlFor={newId} className="sr-only">{t('smx_grey_wl_title')}</label>
          <input id={newId} value={newEntry} onChange={e => setNewEntry(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && addEntry()}
            placeholder={t('smx_grey_wl_placeholder')}
            className="flex-1 min-w-0 border border-line-strong rounded px-3 py-1.5 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-accent-fg"
          />
          <button type="button" onClick={() => addEntry()} className="btn-secondary text-sm gap-1">
            <Plus size={13} /> {t('action_add')}
          </button>
        </div>
        <div className="flex flex-wrap gap-1.5 pt-1 border-t border-line">
          <p className="w-full text-xs text-fg-subtle mb-0.5">{t('smx_quick_add')}</p>
          {QUICK_WHITELIST.filter(e => !whitelist.includes(e)).map(e => (
            <button key={e} type="button" onClick={() => addEntry(e)}
              className="text-xs bg-surface-2 hover:bg-surface-3 text-fg-muted px-2 py-0.5 rounded font-mono transition-colors">
              + {e}
            </button>
          ))}
        </div>
      </div>

      <SaveBar count={count} saving={pending} onSave={() => onSave(changes(saved, draft))} onDiscard={discard} />
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// GeoipSection
// ═════════════════════════════════════════════════════════════════════════════

function GeoipSection({ settings, onSave, pending }: SectionProps) {
  const t = useT();
  const lang = useLanguageStore((s) => s.lang);
  const saved = useMemo(() => ({ geoipMode: settings.geoipMode, geoipCountries: settings.geoipCountries }), [settings]);
  const { draft, setDraft, count, discard } = useDraft(saved);
  const { geoipMode: mode, geoipCountries: countries } = draft;
  const [search, setSearch] = useState('');

  const named = useMemo(() => {
    const dn = new Intl.DisplayNames([lang], { type: 'region' });
    return COUNTRY_CODES.map((code) => [code, dn.of(code) ?? code] as const)
      .sort((a, b) => a[1].localeCompare(b[1], lang));
  }, [lang]);
  const q = search.toLowerCase();
  const filtered = named.filter(([code, name]) => name.toLowerCase().includes(q) || code.toLowerCase().includes(q));

  function toggle(code: string) {
    setDraft(d => ({ ...d, geoipCountries: d.geoipCountries.includes(code) ? d.geoipCountries.filter(c => c !== code) : [...d.geoipCountries, code] }));
  }

  const MODES = {
    DISABLED:  { title: t('smx_state_off'),       desc: t('smx_geo_off_desc') },
    WHITELIST: { title: 'Whitelist',              desc: t('smx_geo_wl_desc') },
    BLACKLIST: { title: 'Blacklist',              desc: t('smx_geo_bl_desc') },
  } as const;

  return (
    <div className="space-y-5">
      <h2 className="text-base font-semibold text-fg">{t('smx_geo_title')}</h2>

      <div className="card p-4 space-y-3">
        <p className="text-sm font-semibold text-fg-muted">{t('smx_geo_mode')}</p>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {(['DISABLED', 'WHITELIST', 'BLACKLIST'] as const).map(m => (
            <button key={m} type="button" aria-pressed={mode === m} onClick={() => setDraft(d => ({ ...d, geoipMode: m }))}
              className={`rounded-lg border px-3 py-2.5 text-sm font-medium transition-colors text-left ${
                mode === m ? 'border-accent-fg bg-accent/10 text-accent-fg' : 'border-line text-fg-muted hover:border-line-strong'
              }`}>
              <p className="font-semibold">{MODES[m].title}</p>
              <p className="text-[10px] mt-0.5 text-fg-subtle">{MODES[m].desc}</p>
            </button>
          ))}
        </div>
      </div>

      {mode !== 'DISABLED' && (
        <div className="card p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold text-fg-muted">
              {mode === 'WHITELIST' ? t('smx_geo_allowed') : t('smx_geo_blocked')}
              <span className="ml-2 text-xs font-normal text-fg-subtle">{t('smx_geo_selected').replace('{n}', String(countries.length))}</span>
            </p>
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder={`${t('action_search')}…`}
              aria-label={t('smx_geo_search')}
              className="border border-line-strong rounded px-2 py-1 text-xs w-36 focus:outline-none focus:ring-2 focus:ring-accent-fg"
            />
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-1 max-h-64 overflow-y-auto">
            {filtered.map(([code, name]) => (
              <label key={code} className="flex items-center gap-1.5 px-2 py-1.5 rounded hover:bg-surface-2 cursor-pointer">
                <input type="checkbox" checked={countries.includes(code)} onChange={() => toggle(code)}
                  className="rounded border-line-strong text-accent-fg focus:ring-accent-fg" />
                <span className="text-xs text-fg-muted truncate" title={name}>
                  <span className="font-mono text-fg-subtle mr-1">{code}</span>{name}
                </span>
              </label>
            ))}
          </div>
          {countries.length > 0 && (
            <button type="button" onClick={() => setDraft(d => ({ ...d, geoipCountries: [] }))} className="text-xs text-fg-subtle hover:text-danger-fg">
              {t('smx_geo_reset')}
            </button>
          )}
        </div>
      )}

      <SaveBar count={count} saving={pending} onSave={() => onSave(changes(saved, draft))} onDiscard={discard} />
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// AttachmentsSection
// ═════════════════════════════════════════════════════════════════════════════

const QUICK_EXTS = ['ps1', 'vba', 'jar', 'msp', 'reg', 'inf', 'lnk', 'url', 'xls', 'doc'];

function AttachmentsSection({ settings, onSave, pending }: SectionProps) {
  const t = useT();
  const hint = useHint();
  const newId = useId();
  const saved = useMemo(() => ({
    attachmentEnabled:    settings.attachmentEnabled,
    attachmentMaxSizeMb:  settings.attachmentMaxSizeMb,
    attachmentBlockedExt: settings.attachmentBlockedExt,
  }), [settings]);
  const { draft, setDraft, count, discard } = useDraft(saved);
  const set = (patch: Partial<typeof saved>) => setDraft(d => ({ ...d, ...patch }));
  const exts = draft.attachmentBlockedExt;
  const [newExt, setNewExt] = useState('');

  function addExt(value = newExt) {
    const e = value.trim().toLowerCase().replace(/^\./, '');
    if (e && !exts.includes(e)) set({ attachmentBlockedExt: [...exts, e] });
    setNewExt('');
  }

  return (
    <div className="space-y-5">
      <h2 className="text-base font-semibold text-fg">{t('smx_att_title')}</h2>

      <div className="card p-4 space-y-1">
        <ToggleRow label={t('smx_att_enabled')} desc={t('smx_att_enabled_desc')}
          value={draft.attachmentEnabled} onChange={v => set({ attachmentEnabled: v })} />
        <NumInput label={t('smx_att_max')} hint={hint('MB', 50)}
          value={draft.attachmentMaxSizeMb} onChange={v => set({ attachmentMaxSizeMb: v })} min={1} max={500} />
      </div>

      <div className="card p-4 space-y-3">
        <p className="text-sm font-semibold text-fg-muted">{t('smx_att_blocked')}</p>
        <div className="flex flex-wrap gap-1.5">
          {exts.map(ext => (
            <span key={ext} className="flex items-center gap-1 bg-danger-bg border border-danger-line text-danger-fg text-xs px-2 py-0.5 rounded-full">
              .{ext}
              <button type="button" aria-label={t('smx_remove_entry').replace('{entry}', `.${ext}`)}
                onClick={() => set({ attachmentBlockedExt: exts.filter(e => e !== ext) })}
                className="hover:text-danger-fg ml-0.5">
                <XCircle size={11} />
              </button>
            </span>
          ))}
        </div>
        <div className="flex gap-2">
          <label htmlFor={newId} className="sr-only">{t('smx_att_blocked')}</label>
          <input
            id={newId}
            value={newExt}
            onChange={e => setNewExt(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && addExt()}
            placeholder={t('smx_att_placeholder')}
            className="flex-1 min-w-0 border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent-fg"
          />
          <button type="button" onClick={() => addExt()} className="btn-secondary text-sm gap-1">
            <Plus size={13} /> {t('action_add')}
          </button>
        </div>
        <div className="flex flex-wrap gap-1.5 pt-1 border-t border-line">
          <p className="w-full text-xs text-fg-subtle mb-1">{t('smx_quick_add')}</p>
          {QUICK_EXTS.filter(e => !exts.includes(e)).map(e => (
            <button key={e} type="button" onClick={() => addExt(e)}
              className="text-xs bg-surface-2 hover:bg-surface-3 text-fg-muted px-2 py-0.5 rounded transition-colors">
              +.{e}
            </button>
          ))}
        </div>
      </div>

      <SaveBar count={count} saving={pending} onSave={() => onSave(changes(saved, draft))} onDiscard={discard} />
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// ProtectionPage (root)
// ═════════════════════════════════════════════════════════════════════════════

export function ProtectionPage() {
  const t = useT();
  const confirm = useConfirm();
  // ?section=<id> deep link (e.g. /protection?section=greylisting)
  const [params] = useSearchParams();
  const [section, setSection] = useState<Section>(() => {
    const p = params.get('section');
    return isSection(p) ? p : 'overview';
  });
  const qc = useQueryClient();
  // 9.5: an admin limited to domains manages only the sender lists of its domains —
  // the filter engines and their settings are organisation-wide (API: 403 SCOPE_ORG_ONLY).
  const { scoped } = usePermissions();

  const { data: settings } = useQuery({
    queryKey: ['admin', 'security', 'settings'],
    queryFn:  () => api.get<SecuritySettings>('/admin/security/settings'),
    enabled: !scoped,
  });

  // 9.3: rspamd / ClamAV deployment state — sections of absent scanners are hidden.
  // A failed request hides nothing (unknown state).
  const { data: caps } = useQuery({
    queryKey: CAPABILITIES_KEY,
    queryFn:  () => api.get<ScannerCapabilities>('/admin/security/capabilities'),
    refetchInterval: 60_000,
    retry: false,
    enabled: !scoped,
  });
  const nav = visibleSections(SUB_NAV, caps);
  const active = resolveSection(section, nav);
  const sectionNotice = active === 'rspamd' ? scannerNotice('rspamd', caps?.rspamd)
    : active === 'antivirus' ? scannerNotice('clamav', caps?.clamav)
    : null;

  const saveMut = useMutation({
    mutationFn: (data: Partial<SecuritySettings>) =>
      api.put<SecuritySettings>('/admin/security/settings', data),
    onSuccess: () => {
      toast.success(t('smx_settings_saved'));
      void qc.invalidateQueries({ queryKey: ['admin', 'security', 'settings'] });
    },
    onError: (e) => toast.error(errorMessage(e, t('smx_save_error'))),
  });

  async function select(id: Section) {
    if (id === active) return;
    if (hasUnsaved() && !(await confirm({
      title: t('unsaved_switch_title'), message: t('unsaved_leave_message'), confirmLabel: t('unsaved_switch_confirm'),
    }))) return;
    setSection(id);
  }

  if (scoped) {
    return (
      <div className="h-full overflow-y-auto">
        <div className={PAGE_CLASS}>
          <PageHeader titleKey="nav_protection" description={t('smx_protection_scoped_desc')} />
          <WriteGuard area="hygiene"><SenderListsSection /></WriteGuard>
        </div>
      </div>
    );
  }

  const props = settings ? { settings, onSave: (d: Partial<SecuritySettings>) => saveMut.mutate(d), pending: saveMut.isPending } : null;

  return (
    <div className="flex h-full">
      <SubNav
        label={t('nav_protection')}
        groups={[{ items: nav.map(({ id, icon }) => ({ id, icon, label: t(SECTION_LABEL[id]) })) }]}
        active={active}
        onSelect={(id) => { void select(id); }}
      />

      <div className="flex-1 overflow-y-auto">
        <div className="p-6 max-w-6xl mx-auto">
          <PageHeader titleKey="nav_protection" description={t('smx_protection_desc')} />
          {!props && (
            <div className="text-sm text-fg-subtle">{t('smx_settings_loading')}</div>
          )}
          {props && (
            <>
              {active === 'overview'    && <OverviewSection settings={props.settings} caps={caps} />}
              {/* unavailable scanner: settings stay visible, warning with the reason */}
              {sectionNotice && <div className="mb-4"><ScannerNoticeLine notice={sectionNotice} /></div>}
              {/* Read-only roles (hygiene: read) see the settings disabled — the API answers 403 */}
              {active !== 'overview' && (
                <WriteGuard area="hygiene">
                  {active === 'rspamd'      && <RspamdSection      {...props} />}
                  {active === 'antivirus'   && <ClamavSettingsSection />}
                  {active === 'dnsbl'       && <DnsblSection       {...props} rspamdAbsent={caps?.rspamd.state === 'absent'} />}
                  {active === 'senderlists' && <SenderListsSection />}
                  {active === 'spoofing'    && <SpoofingSection />}
                  {active === 'greylisting' && <GreylistingSection {...props} />}
                  {active === 'geoip'       && <GeoipSection       {...props} />}
                  {active === 'attachments' && <AttachmentsSection {...props} />}
                </WriteGuard>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
