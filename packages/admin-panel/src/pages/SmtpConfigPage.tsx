import { useEffect, useId, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Terminal, Package, MessageSquare, Clock, Network, CheckCircle, Info, SendHorizonal,
  Loader2, XCircle, Globe, Printer, Gauge,
} from 'lucide-react';
import { api } from '../api/client.js';
import toast from 'react-hot-toast';
import { Toggle } from '../components/Toggle.js';
import { errorMessage } from '../lib/errors.js';
import { smtpGreetingPreview } from '../lib/smtpBanner.js';
import { WriteGuard } from '../components/Can.js';
import { DeviceRelaySection } from '../components/DeviceRelaySection.js';
import { SendRateSection } from '../components/SendRateSection.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SubNav, type SubNavGroup } from '../components/SubNav.js';
import { SaveBar } from '../components/SaveBar.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { changeCount, changedKeys, hasUnsaved } from '../lib/unsaved.js';

// ── Types ─────────────────────────────────────────────────────────────────────

interface SmtpSettings {
  extStarttls:          boolean;
  extAuthPlain:         boolean;
  extAuthLogin:         boolean;
  extPipelining:        boolean;
  extSize:              boolean;
  ext8bitmime:          boolean;
  extEnhancedStatus:    boolean;
  // The following DB fields are kept for backwards compatibility but are
  // ignored by the server:
  //   extAuthCramMd5 — not implemented
  //   extSmtputf8, extDsn, extChunking — implemented (9.0), switched via the
  //   SMTP_EXT_SMTPUTF8 / SMTP_EXT_DSN / SMTP_EXT_CHUNKING environment variables
  localDeliveryEnabled: boolean;
  bannerOverride:       boolean;
  bannerText:           string;
  // relaying* and outboundFilterEnabled are still stored but not shown and never
  // evaluated (no outbound scanning). IP-based relay for devices is the separate
  // "Geräte-Relay" (DeviceRelaySection, own settings row).
  // 10.12: greylisting (incl. the whitelist) is edited only under Schutzfilter.
  maxConnections:       number;
  maxConnectionsPerIp:  number;
  maxMessageSizeMb:     number;
  maxRecipients:        number;
  connectionTimeoutSec: number;
  greetingDelaySec:     number;
  maxAuthFailures:      number;
  /** 10.12: ServerSettings.maxMessageSizeMb (IMAP, REST/JMAP/EAS/MAPI) — saving the SMTP value writes both. */
  serverMaxMessageSizeMb: number | null;
  // Outgoing delivery
  outboundMode:          'mx' | 'smarthost';
  smarthostHost:         string;
  smarthostPort:         number;
  smarthostTls:          boolean;
  smarthostImplicitTls:  boolean;
  smarthostUsername:     string;
  smarthostPassword:     string;
}

type Section = 'connection' | 'outgoing' | 'delivery' | 'sendrate' | 'esmtp' | 'banner' | 'devicerelay';
/** Reference items of the sub-nav (links to the page where that setting lives). */
type NavId = Section | 'ref-greylisting' | 'ref-dns';
const SECTIONS: Section[] = ['connection', 'outgoing', 'delivery', 'sendrate', 'esmtp', 'banner', 'devicerelay'];
const isSection = (v: string | null): v is Section => SECTIONS.includes(v as Section);

interface SectionProps { s: SmtpSettings; onSave: (d: Partial<SmtpSettings>) => void; pending: boolean }

// ── Shared helpers ────────────────────────────────────────────────────────────

function pick<K extends keyof SmtpSettings>(s: SmtpSettings, keys: readonly K[]): Pick<SmtpSettings, K> {
  return Object.fromEntries(keys.map((k) => [k, s[k]])) as Pick<SmtpSettings, K>;
}

/** Only the changed fields: each section saves just what it changed (no stray writes of other columns). */
function changes<T extends object>(saved: T, draft: T): Partial<T> {
  return Object.fromEntries(changedKeys(saved, draft).map((k) => [k, draft[k]])) as Partial<T>;
}

/** Draft of one section next to its saved values (re-initialised when the saved values change). */
function useDraft<T extends object>(saved: T) {
  const [draft, setDraft] = useState(saved);
  useEffect(() => { setDraft(saved); }, [saved]);
  return { draft, setDraft, count: changeCount(saved, draft), discard: () => setDraft(saved) };
}

function SectionHead({ title, desc }: { title: string; desc: string }) {
  return (
    <div>
      <h2 className="text-base font-semibold text-fg">{title}</h2>
      <p className="text-xs text-fg-subtle mt-0.5">{desc}</p>
    </div>
  );
}

function ToggleRow({ label, desc, value, onChange, warn }: {
  label: string; desc?: string; value: boolean;
  onChange: (v: boolean) => void; warn?: string;
}) {
  return (
    <div className="flex items-start justify-between py-3 border-b border-line last:border-0">
      <div className="flex-1 pr-6">
        <p className="text-sm font-medium text-fg">{label}</p>
        {desc && <p className="text-xs text-fg-subtle mt-0.5">{desc}</p>}
        {warn && value === false && (
          <p className="text-xs text-warning-fg mt-0.5 flex items-center gap-1">
            <Info size={10} /> {warn}
          </p>
        )}
      </div>
      <Toggle active={value} label={label} onToggle={() => onChange(!value)} />
    </div>
  );
}

function NumInput({ label, desc, hint, value, onChange, min, max }: {
  label: string; desc?: string; hint: string; value: number;
  onChange: (v: number) => void; min: number; max: number;
}) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 py-3 border-b border-line last:border-0">
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="text-sm font-medium text-fg">{label}</label>
        {desc && <p className="text-xs text-fg-subtle mt-0.5">{desc}</p>}
        <p className="text-[11px] text-fg-subtle mt-0.5">{hint}</p>
      </div>
      <input
        id={id} type="number" min={min} max={max} value={value}
        onChange={e => onChange(parseInt(e.target.value, 10) || min)}
        className="w-24 shrink-0 border border-line-strong rounded px-2 py-1 text-sm text-right focus:outline-none focus:ring-2 focus:ring-accent-fg"
      />
    </div>
  );
}

/** "MB · Standard: 25" — unit and default of a numeric field. */
function useHint() {
  const t = useT();
  return (unit: string, def: number | string) => `${unit ? `${unit} · ` : ''}${t('hint_default')}: ${def}`;
}

// ── ESMTP Extension row with risk badge ───────────────────────────────────────

type Risk = 'safe' | 'caution' | 'advanced';
interface ExtDef {
  key: 'extStarttls' | 'extAuthPlain' | 'extAuthLogin' | 'extPipelining' | 'extSize' | 'ext8bitmime' | 'extEnhancedStatus';
  label: string;
  rfc: string;
  desc: TranslationKey;
  risk: Risk;
  warnOff?: TranslationKey;
}

const EXT_DEFS: ExtDef[] = [
  { key: 'extStarttls',       label: 'STARTTLS',         rfc: 'RFC 3207',  risk: 'safe',
    desc: 'smx_ext_starttls', warnOff: 'smx_ext_starttls_off' },
  { key: 'extAuthPlain',      label: 'AUTH PLAIN',       rfc: 'RFC 4616',  risk: 'safe', desc: 'smx_ext_auth_plain' },
  { key: 'extAuthLogin',      label: 'AUTH LOGIN',       rfc: 'RFC draft', risk: 'safe', desc: 'smx_ext_auth_login' },
  { key: 'extPipelining',     label: 'PIPELINING',       rfc: 'RFC 2920',  risk: 'safe', desc: 'smx_ext_pipelining' },
  { key: 'extSize',           label: 'SIZE',             rfc: 'RFC 1870',  risk: 'safe', desc: 'smx_ext_size' },
  { key: 'ext8bitmime',       label: '8BITMIME',         rfc: 'RFC 6152',  risk: 'safe', desc: 'smx_ext_8bitmime' },
  { key: 'extEnhancedStatus', label: 'ENHANCEDSTATUSCODES', rfc: 'RFC 2034', risk: 'safe', desc: 'smx_ext_enhanced' },
  // Deliberately NOT available as toggles:
  //   CRAM-MD5 (RFC 2195/4954) — not implemented (handleAuth only knows PLAIN+LOGIN, 504 on CRAM-MD5)
  //   SMTPUTF8 (RFC 6531), DSN (RFC 3461), CHUNKING + BINARYMIME (RFC 3030) — implemented
  //   (9.0), on by default, switched via SMTP_EXT_* environment variables; shown read-only
  //   in ENV_EXT_DEFS below.
];
const EXT_KEYS = EXT_DEFS.map((e) => e.key);

/** Implemented extensions switched by environment variables (read-only in the BCP). */
const ENV_EXT_DEFS: { label: string; rfc: string; env: string }[] = [
  { label: 'SMTPUTF8',            rfc: 'RFC 6531', env: 'SMTP_EXT_SMTPUTF8' },
  { label: 'DSN',                 rfc: 'RFC 3461', env: 'SMTP_EXT_DSN' },
  { label: 'CHUNKING, BINARYMIME', rfc: 'RFC 3030', env: 'SMTP_EXT_CHUNKING' },
];

const RISK_BADGE: Record<Risk, string> = {
  safe:     'bg-success-bg text-success-fg',
  caution:  'bg-warning-bg text-warning-fg',
  advanced: 'bg-info-bg text-info-fg',
};
const RISK_LABEL: Record<Risk, TranslationKey> = {
  safe: 'hint_default', caution: 'smx_risk_caution', advanced: 'advanced_section',
};

// ═════════════════════════════════════════════════════════════════════════════
// EsmtpSection
// ═════════════════════════════════════════════════════════════════════════════

function EsmtpSection({ s, onSave, pending }: SectionProps) {
  const t = useT();
  const saved = useMemo(() => pick(s, EXT_KEYS), [s]);
  const { draft, setDraft, count, discard } = useDraft(saved);

  return (
    <div className="space-y-5">
      <SectionHead title={t('smx_esmtp_title')} desc={t('smx_esmtp_desc')} />

      <div className="flex gap-3 text-xs flex-wrap">
        {(['safe', 'caution', 'advanced'] as Risk[]).map(r => (
          <span key={r} className={`px-2 py-0.5 rounded-full font-medium ${RISK_BADGE[r]}`}>
            {t(RISK_LABEL[r])}
          </span>
        ))}
      </div>

      <div className="card overflow-hidden">
        <table className="w-full">
          <thead className="bg-surface-2 border-b border-line">
            <tr>
              <th className="text-left px-4 py-2.5 text-xs font-semibold text-fg-subtle">{t('smx_col_extension')}</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold text-fg-subtle hidden lg:table-cell">{t('smx_col_description')}</th>
              <th className="text-center px-4 py-2.5 text-xs font-semibold text-fg-subtle">{t('smx_col_type')}</th>
              <th className="text-center px-4 py-2.5 text-xs font-semibold text-fg-subtle">{t('smx_col_active')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {EXT_DEFS.map(ext => {
              const active = draft[ext.key];
              const modified = active !== saved[ext.key];
              return (
                <tr key={ext.key} className={`hover:bg-surface-2 transition-colors ${modified ? 'bg-accent/5' : ''}`}>
                  <td className="px-4 py-2.5">
                    <span className="font-mono text-xs font-semibold text-fg">{ext.label}</span>
                    {ext.warnOff && !active && (
                      <p className="text-[10px] text-warning-fg mt-0.5 flex items-center gap-0.5">
                        <Info size={9} /> {t(ext.warnOff)}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-xs text-fg-subtle hidden lg:table-cell max-w-xs">{t(ext.desc)}</td>
                  <td className="px-4 py-2.5 text-center">
                    <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${RISK_BADGE[ext.risk]}`}>
                      {t(RISK_LABEL[ext.risk])}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-center">
                    <Toggle active={active} label={ext.label} onToggle={() => setDraft(d => ({ ...d, [ext.key]: !active }))} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="bg-info-bg border border-info-line rounded-lg px-4 py-3 text-xs text-info-fg flex items-start gap-2">
        <Info size={13} className="shrink-0 mt-0.5" />
        <span>{t('smx_esmtp_info')}</span>
      </div>

      <div className="bg-surface-2 border border-line rounded-lg px-4 py-3 text-xs text-fg-muted flex items-start gap-2">
        <Info size={13} className="shrink-0 mt-0.5" />
        <span>
          {t('smx_esmtp_env')}{' '}
          {ENV_EXT_DEFS.map((e, i) => (
            <span key={e.env}>
              {i > 0 && ', '}
              <span className="font-mono font-semibold text-fg">{e.label}</span> ({t('smx_esmtp_env_off').replace('{env}', `${e.env}=false`)})
            </span>
          ))}.
        </span>
      </div>

      <SaveBar count={count} saving={pending} onSave={() => onSave(changes(saved, draft))} onDiscard={discard} />
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// DeliverySection
// ═════════════════════════════════════════════════════════════════════════════

function DeliverySection({ s, onSave, pending }: SectionProps) {
  const t = useT();
  const saved = useMemo(() => pick(s, ['localDeliveryEnabled'] as const), [s]);
  const { draft, setDraft, count, discard } = useDraft(saved);
  const enabled = draft.localDeliveryEnabled;

  return (
    <div className="space-y-5">
      <SectionHead title={t('smx_nav_delivery')} desc={t('smx_delivery_desc')} />

      <div className="card p-5 space-y-0">
        <ToggleRow
          label={t('smx_delivery_enabled')}
          desc={t('smx_delivery_enabled_desc')}
          value={enabled}
          onChange={v => setDraft({ localDeliveryEnabled: v })}
          warn={t('smx_delivery_enabled_warn')}
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className={`card p-4 border-2 transition-colors ${enabled ? 'border-success-line bg-success-bg/30' : 'border-line'}`}>
          <div className="flex items-center gap-2 mb-2">
            <CheckCircle size={15} className={enabled ? 'text-success-fg' : 'text-fg-subtle'} />
            <span className="text-sm font-semibold text-fg">{t('smx_state_on')}</span>
          </div>
          <ul className="space-y-1 text-xs text-fg-subtle">
            <li>• {t('smx_delivery_on_1')}</li>
            <li>• {t('smx_delivery_on_2')}</li>
          </ul>
        </div>
        <div className={`card p-4 border-2 transition-colors ${!enabled ? 'border-warning-line bg-warning-bg/30' : 'border-line'}`}>
          <div className="flex items-center gap-2 mb-2">
            <Info size={15} className={!enabled ? 'text-warning-fg' : 'text-fg-subtle'} />
            <span className="text-sm font-semibold text-fg">{t('smx_state_off')}</span>
          </div>
          <ul className="space-y-1 text-xs text-fg-subtle">
            <li>• {t('smx_delivery_off_1')}</li>
            <li>• {t('smx_delivery_off_2')}</li>
            <li>• {t('smx_delivery_off_3')}</li>
          </ul>
        </div>
      </div>

      <SaveBar count={count} saving={pending} onSave={() => onSave(changes(saved, draft))} onDiscard={discard} />
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// BannerSection
// ═════════════════════════════════════════════════════════════════════════════

function BannerSection({ s, onSave, pending }: SectionProps) {
  const t = useT();
  const textId = useId();
  const saved = useMemo(() => pick(s, ['bannerOverride', 'bannerText'] as const), [s]);
  const { draft, setDraft, count, discard } = useDraft(saved);
  const { bannerOverride: override, bannerText: text } = draft;

  // Host name of this BCP as a stand-in for the server host name (ServerSettings.publicHostname)
  const host = window.location.hostname;
  const defaultBanner = smtpGreetingPreview(host, false, '');
  const preview = smtpGreetingPreview(host, override, text);

  return (
    <div className="space-y-5">
      <SectionHead title={t('smx_nav_banner')} desc={t('smx_banner_desc')} />

      <div className="card p-5 space-y-0">
        <ToggleRow
          label={t('smx_banner_override')}
          desc={t('smx_banner_override_desc')}
          value={override}
          onChange={v => setDraft(d => ({ ...d, bannerOverride: v }))}
        />
      </div>

      <div className="card p-5 space-y-4">
        <div>
          <label htmlFor={textId} className="block text-xs font-semibold text-fg-subtle uppercase tracking-wide mb-2">
            {override ? t('smx_banner_custom') : t('smx_banner_default')}
          </label>
          {override ? (
            <textarea
              id={textId}
              value={text}
              onChange={e => { const v = e.target.value.slice(0, 255); setDraft(d => ({ ...d, bannerText: v })); }}
              rows={2}
              placeholder={t('smx_banner_placeholder')}
              className="w-full border border-line-strong rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-accent-fg resize-none"
            />
          ) : (
            <div id={textId} className="bg-surface-2 border border-line rounded-lg px-3 py-2 font-mono text-sm text-fg-muted">
              {defaultBanner}
            </div>
          )}
          <p className="text-xs text-fg-subtle mt-1">
            {override ? t('smx_banner_count').replace('{n}', String(text.length)) : t('smx_banner_default_hint')}
          </p>
        </div>

        <div>
          <p className="text-xs font-semibold text-fg-subtle uppercase tracking-wide mb-2">{t('smx_banner_preview')}</p>
          <div className="bg-surface-2 border border-line rounded-lg p-4 font-mono text-xs space-y-1">
            <p className="text-fg-subtle">{'# telnet mail.example.com 25'}</p>
            <p className="text-success-fg">
              {'220 '}
              <span className="text-fg">{preview}</span>
            </p>
            <p className="text-fg-subtle">{'EHLO client.example.com'}</p>
            <p className="text-success-fg">{'250-mail.example.com'}</p>
            <p className="text-success-fg">{'250-STARTTLS'}</p>
            <p className="text-success-fg">{'250-AUTH PLAIN LOGIN'}</p>
            <p className="text-success-fg">{'250 SIZE 26214400'}</p>
          </div>
        </div>

        <div className="bg-info-bg border border-info-line rounded-lg px-3 py-2 text-xs text-info-fg flex items-start gap-2">
          <Info size={12} className="shrink-0 mt-0.5" />
          <span>{t('smx_banner_info')}</span>
        </div>
      </div>

      <SaveBar count={count} saving={pending} onSave={() => onSave(changes(saved, draft))} onDiscard={discard} />
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// OutgoingSection — outgoing delivery: direct MX or smarthost
// ═════════════════════════════════════════════════════════════════════════════

const PORT_PRESETS = [
  { label: '25 – SMTP', port: 25 },
  { label: '587 – Submission', port: 587 },
  { label: '465 – SMTPS', port: 465 },
  { label: '2525 – Alt', port: 2525 },
];

// shortcut: preset buttons carry provider names (data, not translated text); the lead decides whether they stay.
const PROVIDER_PRESETS = [
  { name: 'SendGrid',    host: 'smtp.sendgrid.net',         port: 587, tls: true,  implTls: false },
  { name: 'Mailjet',     host: 'in-v3.mailjet.com',         port: 587, tls: true,  implTls: false },
  { name: 'Mailgun',     host: 'smtp.mailgun.org',          port: 587, tls: true,  implTls: false },
  { name: 'Postmark',    host: 'smtp.postmarkapp.com',      port: 587, tls: true,  implTls: false },
  { name: 'Amazon SES',  host: 'email-smtp.eu-west-1.amazonaws.com', port: 587, tls: true, implTls: false },
  { name: 'Gmail',       host: 'smtp.gmail.com',            port: 465, tls: false, implTls: true  },
  { name: 'Office 365',  host: 'smtp.office365.com',        port: 587, tls: true,  implTls: false },
  { name: 'IONOS',       host: 'smtp.ionos.de',             port: 587, tls: true,  implTls: false },
  { name: 'Strato',      host: 'smtp.strato.de',            port: 465, tls: false, implTls: true  },
];

function OutgoingSection({ s, onSave, pending }: SectionProps) {
  const t = useT();
  const hint = useHint();
  const ids = { host: useId(), port: useId(), user: useId(), pass: useId() };
  const saved = useMemo(() => ({
    outboundMode:         (s.outboundMode ?? 'mx') as 'mx' | 'smarthost',
    smarthostHost:        s.smarthostHost ?? '',
    smarthostPort:        s.smarthostPort ?? 587,
    smarthostTls:         s.smarthostTls ?? true,
    smarthostImplicitTls: s.smarthostImplicitTls ?? false,
    smarthostUsername:    s.smarthostUsername ?? '',
    smarthostPassword:    '',  // never prefilled (security); empty = keep the stored one
  }), [s]);
  const { draft, setDraft, count, discard } = useDraft(saved);
  const set = (patch: Partial<typeof saved>) => setDraft(d => ({ ...d, ...patch }));
  const { outboundMode: mode, smarthostHost: host, smarthostPort: port, smarthostTls: tls,
    smarthostImplicitTls: implicitTls, smarthostUsername: username, smarthostPassword: password } = draft;
  const passwordStored = s.smarthostPassword === '••••••••';

  const [testStatus, setTestStatus]   = useState<'idle' | 'testing' | 'ok' | 'err'>('idle');
  const [testMsg, setTestMsg]         = useState('');

  async function testConnection() {
    setTestStatus('testing');
    setTestMsg('');
    try {
      // API client: in-memory access token in the Authorization header, refresh + error handling
      const data = await api.post<{ ok: boolean; message: string }>('/admin/smtp-config/test-smarthost', {
        host, port, tls, implicitTls, username, password: password || undefined,
      });
      setTestStatus(data.ok ? 'ok' : 'err');
      setTestMsg(data.message);
    } catch (err) {
      setTestStatus('err');
      setTestMsg(err instanceof Error && err.message ? err.message : t('smx_out_test_failed'));
    }
  }

  function handleSave() {
    if (mode === 'smarthost' && !host.trim()) { toast.error(t('smx_out_host_required')); return; }
    onSave(changes(saved, draft));
  }

  const inputCls = 'w-full border border-line-strong rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent-fg';

  return (
    <div className="space-y-5">
      <SectionHead title={t('smx_out_title')} desc={t('smx_out_desc')} />

      {/* Mode Selector */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {([
          { value: 'mx' as const,        label: t('smx_out_mx'),        desc: t('smx_out_mx_desc'),        icon: '🌐' },
          { value: 'smarthost' as const, label: t('smx_out_smarthost'), desc: t('smx_out_smarthost_desc'), icon: '🔀' },
        ]).map(opt => (
          <button
            key={opt.value}
            type="button"
            aria-pressed={mode === opt.value}
            onClick={() => set({ outboundMode: opt.value })}
            className={`text-left p-4 rounded-lg border-2 transition-all ${
              mode === opt.value
                ? 'border-accent-fg bg-accent/5'
                : 'border-line hover:border-line-strong bg-surface'
            }`}
          >
            <div className="flex items-center gap-2 mb-1.5">
              <span className="text-xl" aria-hidden="true">{opt.icon}</span>
              <span className="font-semibold text-sm text-fg">{opt.label}</span>
              {mode === opt.value && (
                <CheckCircle size={14} className="ml-auto text-accent-fg" />
              )}
            </div>
            <p className="text-xs text-fg-subtle leading-relaxed">{opt.desc}</p>
          </button>
        ))}
      </div>

      {/* MX Info */}
      {mode === 'mx' && (
        <div className="bg-success-bg border border-success-line rounded-lg px-4 py-3 text-xs text-success-fg flex items-start gap-2">
          <CheckCircle size={13} className="shrink-0 mt-0.5 text-success-fg" />
          <div>
            <span className="font-semibold">{t('smx_out_mx_active')}</span>
            <p className="mt-0.5 text-success-fg">{t('smx_out_mx_active_desc')}</p>
          </div>
        </div>
      )}

      {/* Smarthost Settings */}
      {mode === 'smarthost' && (
        <div className="space-y-4">
          {/* Host + Port */}
          <div className="card p-5 space-y-4">
            <p className="text-xs font-semibold text-fg-subtle uppercase tracking-wide border-b border-line pb-2">{t('smx_nav_connection')}</p>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label htmlFor={ids.host} className="block text-xs font-medium text-fg-muted mb-1">{t('smx_out_host')}</label>
                <input
                  id={ids.host}
                  value={host} onChange={e => set({ smarthostHost: e.target.value })}
                  placeholder={t('smx_out_host_placeholder')}
                  className={`${inputCls} font-mono`}
                />
              </div>
              <div>
                <label htmlFor={ids.port} className="block text-xs font-medium text-fg-muted mb-1">{t('smx_out_port')}</label>
                <input
                  id={ids.port}
                  type="number" min={1} max={65535} value={port}
                  onChange={e => set({ smarthostPort: parseInt(e.target.value, 10) || 587 })}
                  className={`${inputCls} text-right font-mono`}
                />
                <p className="text-[11px] text-fg-subtle mt-1">{hint('', 587)}</p>
              </div>
            </div>

            {/* Port quick select */}
            <div className="flex flex-wrap gap-1.5">
              <span className="text-xs text-fg-subtle self-center">{t('smx_quick')}</span>
              {PORT_PRESETS.map(p => (
                <button
                  key={p.port}
                  type="button"
                  onClick={() => {
                    if (p.port === 465) set({ smarthostPort: p.port, smarthostImplicitTls: true, smarthostTls: false });
                    else if (p.port === 587) set({ smarthostPort: p.port, smarthostTls: true, smarthostImplicitTls: false });
                    else set({ smarthostPort: p.port, smarthostTls: false, smarthostImplicitTls: false });
                  }}
                  className={`text-xs px-2 py-0.5 rounded font-mono border transition-colors ${
                    port === p.port
                      ? 'bg-accent text-white border-accent-fg'
                      : 'bg-surface-2 text-fg-muted border-line hover:bg-surface-2'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          {/* TLS — implicit TLS and STARTTLS are mutually exclusive */}
          <div className="card p-5 space-y-0">
            <p className="text-xs font-semibold text-fg-subtle uppercase tracking-wide pb-3 border-b border-line">{t('smx_out_tls')}</p>
            <ToggleRow
              label={t('smx_out_starttls')}
              desc={t('smx_out_starttls_desc')}
              value={tls}
              onChange={v => set(v ? { smarthostTls: true, smarthostImplicitTls: false } : { smarthostTls: false })}
            />
            <ToggleRow
              label={t('smx_out_implicit')}
              desc={t('smx_out_implicit_desc')}
              value={implicitTls}
              onChange={v => set(v ? { smarthostImplicitTls: true, smarthostTls: false } : { smarthostImplicitTls: false })}
            />
          </div>

          {/* Auth */}
          <div className="card p-5 space-y-4">
            <p className="text-xs font-semibold text-fg-subtle uppercase tracking-wide border-b border-line pb-2">{t('smx_out_auth')}</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor={ids.user} className="block text-xs font-medium text-fg-muted mb-1">{t('smx_out_user')}</label>
                <input
                  id={ids.user}
                  value={username} onChange={e => set({ smarthostUsername: e.target.value })}
                  placeholder={t('smx_out_user_placeholder')}
                  autoComplete="off"
                  className={inputCls}
                />
              </div>
              <div>
                <label htmlFor={ids.pass} className="block text-xs font-medium text-fg-muted mb-1">
                  {t('smx_out_password')}
                  {passwordStored && (
                    <span className="ml-1.5 text-fg-subtle font-normal">{t('smx_out_password_stored')}</span>
                  )}
                </label>
                <input
                  id={ids.pass}
                  type="password" value={password} onChange={e => set({ smarthostPassword: e.target.value })}
                  placeholder={passwordStored ? '••••••••' : t('smx_out_password_none')}
                  autoComplete="new-password"
                  className={inputCls}
                />
              </div>
            </div>
          </div>

          {/* Test Connection */}
          <div className="card p-4">
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={testConnection}
                disabled={!host || testStatus === 'testing'}
                className="btn-secondary text-sm gap-2 disabled:opacity-50"
              >
                {testStatus === 'testing'
                  ? <><Loader2 size={13} className="animate-spin" /> {t('smx_out_testing')}</>
                  : <><SendHorizonal size={13} /> {t('smx_out_test')}</>
                }
              </button>
              {testStatus === 'ok' && (
                <span className="flex items-center gap-1.5 text-sm text-success-fg">
                  <CheckCircle size={14} /> {testMsg}
                </span>
              )}
              {testStatus === 'err' && (
                <span className="flex items-center gap-1.5 text-sm text-danger-fg">
                  <XCircle size={14} /> {testMsg}
                </span>
              )}
            </div>
            <p className="text-xs text-fg-subtle mt-2">{t('smx_out_test_hint')}</p>
          </div>

          {/* Provider presets */}
          <details className="card p-4">
            <summary className="cursor-pointer text-xs font-semibold text-fg-subtle uppercase tracking-wide">{t('smx_out_presets')}</summary>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 mt-3">
              {PROVIDER_PRESETS.map(p => (
                <button
                  key={p.name}
                  type="button"
                  onClick={() => set({ smarthostHost: p.host, smarthostPort: p.port, smarthostTls: p.tls, smarthostImplicitTls: p.implTls })}
                  className="text-left px-3 py-2 rounded border border-line hover:border-accent-fg hover:bg-accent/5 transition-colors"
                >
                  <p className="text-xs font-semibold text-fg-muted">{p.name}</p>
                  <p className="text-[10px] text-fg-subtle font-mono truncate" title={`${p.host}:${p.port}`}>{p.host}:{p.port}</p>
                </button>
              ))}
            </div>
          </details>
        </div>
      )}

      <SaveBar count={count} saving={pending} onSave={handleSave} onDiscard={discard} />
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// ConnectionSection
// ═════════════════════════════════════════════════════════════════════════════

const CONN_KEYS = [
  'maxMessageSizeMb', 'maxRecipients', 'maxConnectionsPerIp',
  'maxConnections', 'maxAuthFailures', 'connectionTimeoutSec', 'greetingDelaySec',
] as const;

function ConnectionSection({ s, onSave, pending }: SectionProps) {
  const t = useT();
  const hint = useHint();
  const saved = useMemo(() => pick(s, CONN_KEYS), [s]);
  const { draft, setDraft, count, discard } = useDraft(saved);
  const set = (k: typeof CONN_KEYS[number], v: number) => setDraft(d => ({ ...d, [k]: v }));
  // 10.12: IMAP and the clients still use another size until this editor saves (writes both).
  const serverSize = s.serverMaxMessageSizeMb;
  const sizeDiffers = serverSize != null && serverSize !== s.maxMessageSizeMb;

  function save() {
    onSave({ ...changes(saved, draft), ...(sizeDiffers ? { maxMessageSizeMb: draft.maxMessageSizeMb } : {}) });
  }

  return (
    <div className="space-y-5">
      <SectionHead title={t('smx_conn_title')} desc={t('smx_conn_desc')} />

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {[
          { label: t('smx_conn_card_size'), value: `${draft.maxMessageSizeMb} MB` },
          { label: t('smx_conn_card_rcpt'), value: draft.maxRecipients.toLocaleString() },
          { label: t('smx_conn_card_per_ip'), value: draft.maxConnectionsPerIp.toLocaleString() },
        ].map(c => (
          <div key={c.label} className="card p-3 text-center">
            <p className="text-xl font-bold text-fg">{c.value}</p>
            <p className="text-xs text-fg-subtle">{c.label}</p>
          </div>
        ))}
      </div>

      <div className="card p-5 space-y-0">
        <NumInput label={t('smx_conn_size')}
          desc={t('smx_conn_size_desc')}
          hint={hint('MB', 25)}
          value={draft.maxMessageSizeMb} onChange={v => set('maxMessageSizeMb', v)} min={1} max={500} />
        {sizeDiffers && (
          <p role="note" className="flex items-start gap-1.5 text-xs text-warning-fg bg-warning-bg border border-warning-line rounded px-2 py-1.5 mb-3">
            <Info size={12} className="shrink-0 mt-0.5" />
            {t('smx_conn_size_differs').replace('{n}', String(serverSize))}
          </p>
        )}
        <NumInput label={t('smx_conn_rcpt')}
          desc={t('smx_conn_rcpt_desc')}
          hint={hint(t('smx_unit_rcpt'), 100)}
          value={draft.maxRecipients} onChange={v => set('maxRecipients', v)} min={1} max={10000} />
        <NumInput label={t('smx_conn_per_ip')}
          desc={t('smx_conn_per_ip_desc')}
          hint={hint(t('smx_unit_conn'), 10)}
          value={draft.maxConnectionsPerIp} onChange={v => set('maxConnectionsPerIp', v)} min={1} max={1000} />
      </div>

      <details className="card p-5">
        <summary className="cursor-pointer text-sm font-semibold text-fg-muted">{t('advanced_section')}</summary>
        <div className="mt-2">
          <NumInput label={t('smx_conn_max')}
            desc={t('smx_conn_max_desc')}
            hint={hint(t('smx_unit_conn'), 100)}
            value={draft.maxConnections} onChange={v => set('maxConnections', v)} min={1} max={10000} />
          <NumInput label={t('smx_conn_auth_fail')}
            desc={t('smx_conn_auth_fail_desc')}
            hint={hint(t('smx_unit_attempts'), 5)}
            value={draft.maxAuthFailures} onChange={v => set('maxAuthFailures', v)} min={1} max={100} />
          <NumInput label={t('smx_conn_timeout')}
            desc={t('smx_conn_timeout_desc')}
            hint={hint(t('smx_unit_sec'), 300)}
            value={draft.connectionTimeoutSec} onChange={v => set('connectionTimeoutSec', v)} min={30} max={3600} />
          <NumInput label={t('smx_conn_greeting')}
            desc={t('smx_conn_greeting_desc')}
            hint={hint(t('smx_unit_sec'), 0)}
            value={draft.greetingDelaySec} onChange={v => set('greetingDelaySec', v)} min={0} max={30} />
          <div className="mt-3 bg-info-bg border border-info-line rounded-lg px-4 py-3 text-xs text-info-fg flex items-start gap-2">
            <Info size={13} className="shrink-0 mt-0.5" />
            <span>{t('smx_conn_timeout_info')}</span>
          </div>
        </div>
      </details>

      <SaveBar count={count} saving={pending} onSave={save} onDiscard={discard} />
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════════════
// SmtpConfigPage (root)
// ═════════════════════════════════════════════════════════════════════════════

export function SmtpConfigPage() {
  const t = useT();
  const confirm = useConfirm();
  const qc = useQueryClient();
  // ?section=<id> deep link (e.g. /smtp-config?section=connection)
  const [params] = useSearchParams();
  const [section, setSection] = useState<Section>(() => {
    const p = params.get('section');
    return isSection(p) ? p : 'connection';
  });

  const { data: settings } = useQuery({
    queryKey: ['admin', 'smtp-config', 'settings'],
    queryFn:  () => api.get<SmtpSettings>('/admin/smtp-config/settings'),
  });

  const saveMut = useMutation({
    mutationFn: (data: Partial<SmtpSettings>) =>
      api.put<SmtpSettings>('/admin/smtp-config/settings', data),
    onSuccess: () => {
      toast.success(t('smx_smtp_saved'));
      void qc.invalidateQueries({ queryKey: ['admin', 'smtp-config', 'settings'] });
      // the maximum message size is also ServerSettings (Einstellungen page)
      void qc.invalidateQueries({ queryKey: ['admin-settings'] });
    },
    onError: (e) => toast.error(errorMessage(e, t('smx_save_error'))),
  });

  const groups: SubNavGroup<NavId>[] = [
    { label: t('subnav_frequent'), items: [
      { id: 'connection',  label: t('smx_nav_connection'),  icon: Network },
      { id: 'outgoing',    label: t('smx_nav_outgoing'),    icon: SendHorizonal },
      { id: 'delivery',    label: t('smx_nav_delivery'),    icon: Package },
      // 10.5: per-account hourly send limit (own settings + API, SendRateSection)
      { id: 'sendrate',    label: t('srate_title'),         icon: Gauge },
    ] },
    { label: t('subnav_advanced'), items: [
      { id: 'esmtp',       label: t('smx_nav_esmtp'),       icon: Terminal },
      { id: 'banner',      label: t('smx_nav_banner'),      icon: MessageSquare },
      { id: 'devicerelay', label: t('smx_nav_devicerelay'), icon: Printer },
    ] },
    { label: t('subnav_references'), items: [
      { id: 'ref-greylisting', label: t('smx_nav_greylisting'), icon: Clock, to: '/protection?section=greylisting' },
      { id: 'ref-dns',         label: t('smx_nav_dns'),         icon: Globe, to: '/domains' },
    ] },
  ];

  async function select(id: NavId) {
    if (!isSection(id) || id === section) return;
    if (hasUnsaved() && !(await confirm({
      title: t('unsaved_switch_title'), message: t('unsaved_leave_message'), confirmLabel: t('unsaved_switch_confirm'),
    }))) return;
    setSection(id);
  }

  const props = settings ? { s: settings, onSave: (d: Partial<SmtpSettings>) => saveMut.mutate(d), pending: saveMut.isPending } : null;

  return (
    <div className="flex h-full">
      <SubNav label={t('nav_smtp_config')} groups={groups} active={section} onSelect={(id) => { void select(id); }} />

      <div className="flex-1 overflow-y-auto">
        <div className={PAGE_CLASS}>
          <PageHeader titleKey="nav_smtp_config" description={t('smx_smtp_page_desc')} />
          {/* Geräte-Relay has its own settings row and API */}
          {section === 'devicerelay' && <DeviceRelaySection />}
          {/* Sendelimit: ServerSettings fields with their own API */}
          {section === 'sendrate' && <SendRateSection />}

          {section !== 'devicerelay' && section !== 'sendrate' && (
            !props ? (
              <div className="text-sm text-fg-subtle">{t('smx_smtp_loading')}</div>
            ) : (
              <WriteGuard area="servers">
                {section === 'connection' && <ConnectionSection {...props} />}
                {section === 'outgoing'   && <OutgoingSection   {...props} />}
                {section === 'delivery'   && <DeliverySection   {...props} />}
                {section === 'esmtp'      && <EsmtpSection      {...props} />}
                {section === 'banner'     && <BannerSection     {...props} />}
              </WriteGuard>
            )
          )}
        </div>
      </div>
    </div>
  );
}
