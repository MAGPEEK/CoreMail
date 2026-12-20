import { useState, useEffect, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Building2, Shield, Wrench,
  AlertTriangle, Info,
  Eye, RefreshCw, Globe, Mail,
  ToggleLeft, ToggleRight, History,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { Link } from 'react-router-dom';
import { api } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SaveBar } from '../components/SaveBar.js';
import { WriteGuard } from '../components/Can.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { changeCount } from '../lib/unsaved.js';
import { API_RATE_LIMIT_FORM_DEFAULTS, rateLimitForm, rateLimitEnvNote, rateLimitLocked } from '../lib/apiRateLimit.js';
import { NumberInput as SharedNumberInput } from '../components/NumberInput.js';

// ── Types ─────────────────────────────────────────────────────────────────────
interface GlobalSettings {
  id: string;
  // Organisation
  orgName:        string;
  adminEmail:     string;
  // Mail (read-only here since 10.12 — edited under SMTP & Routing → Verbindung)
  maxMessageSizeMb:    number;
  // Security
  minPasswordLength:           number;
  inactivityTimeoutMinutes:    number;
  requireMfaForAdmins:         boolean;
  // 10.5: "MFA für alle Benutzer erzwingen" (optional in older servers' answers)
  requireMfaForAllUsers?:               boolean;
  mfaEnforcementGraceDays?:             number;
  mfaEnforcementBlocksPrimaryPassword?: boolean;
  selfServicePasswordReset:    boolean;
  auditLogEnabled:             boolean;
  apiRateLimitEnabled:         boolean;
  apiRateLimitWindowMin:       number;
  apiRateLimitPerIp:           number;
  apiRateLimitPerUser:         number;
  /** Rate-limit fields an API_RATE_LIMIT_* environment variable overrides (read-only). */
  apiRateLimitEnvOverrides?:   string[];
  mailboxAccessAuditEnabled?:       boolean;
  mailboxAccessAuditRetentionDays?: number;
  // 10.13: log retention in days (0 = keep)
  systemLogRetentionDays?: number;
  mailFlowRetentionDays?:  number;
  dnsblHitRetentionDays?:  number;
  auditLogRetentionDays?:  number;
  // Maintenance
  maintenanceMode:    boolean;
  maintenanceMessage: string;
  // Server-URLs (read-only)
  publicHostname: string;
  updatedAt: string;
}

/** Schema defaults (prisma ServerSettings) shown in the hint lines. */
const DEFAULTS = {
  minPasswordLength: 8, inactivityTimeoutMinutes: 30, mailboxAccessAuditRetentionDays: 180,
  systemLogRetentionDays: 0, mailFlowRetentionDays: 0, dnsblHitRetentionDays: 0, auditLogRetentionDays: 0,
} as const;
/** 10.13: the audit log is kept forever (0) or at least this long (server refuses less). */
const AUDIT_MIN_RETENTION_DAYS = 365;

// ── Helpers ───────────────────────────────────────────────────────────────────
function fmtDate(iso: string) {
  return new Date(iso).toLocaleString('de-DE', {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

/** The three groups of the page, each saved to its own endpoint. */
function groupsOf(cfg: GlobalSettings) {
  return {
    org: { orgName: cfg.orgName, adminEmail: cfg.adminEmail },
    sec: {
      minPasswordLength: cfg.minPasswordLength,
      inactivityTimeoutMinutes: cfg.inactivityTimeoutMinutes,
      auditLogEnabled: cfg.auditLogEnabled ?? true,
      ...rateLimitForm(cfg),
      mailboxAccessAuditEnabled: cfg.mailboxAccessAuditEnabled ?? true,
      mailboxAccessAuditRetentionDays: cfg.mailboxAccessAuditRetentionDays ?? DEFAULTS.mailboxAccessAuditRetentionDays,
      systemLogRetentionDays: cfg.systemLogRetentionDays ?? DEFAULTS.systemLogRetentionDays,
      mailFlowRetentionDays: cfg.mailFlowRetentionDays ?? DEFAULTS.mailFlowRetentionDays,
      dnsblHitRetentionDays: cfg.dnsblHitRetentionDays ?? DEFAULTS.dnsblHitRetentionDays,
      auditLogRetentionDays: cfg.auditLogRetentionDays ?? DEFAULTS.auditLogRetentionDays,
    },
    maint: { maintenanceMode: cfg.maintenanceMode, maintenanceMessage: cfg.maintenanceMessage },
  };
}
type Groups = ReturnType<typeof groupsOf>;
const GROUP_PATH: Record<keyof Groups, string> = { org: '/admin/settings/org', sec: '/admin/settings/security', maint: '/admin/settings/maintenance' };

// ── Field components ──────────────────────────────────────────────────────────
function FieldGroup({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor?: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-[220px_1fr] gap-2 sm:gap-4 py-4 border-b border-line last:border-0">
      <div>
        <label className="text-sm font-medium text-fg-muted" {...(htmlFor ? { htmlFor } : {})}>{label}</label>
        {hint && <p className="text-xs text-fg-subtle mt-0.5 leading-snug">{hint}</p>}
      </div>
      <div className="space-y-1">{children}</div>
    </div>
  );
}

function TextInput({ id, value, onChange, placeholder = '', type = 'text', maxLength }: {
  id: string; value: string; onChange: (v: string) => void;
  placeholder?: string; type?: string; maxLength?: number;
}) {
  return (
    <input id={id} type={type} value={value} onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder} maxLength={maxLength} className="input" />
  );
}

function NumberInput({ id, value, onChange, min, max, unit, dflt, disabled = false, label }: {
  id?: string; value: number; onChange: (v: number) => void; min: number; max: number; unit?: string;
  /** Default shown after the unit ("Minuten · Standard: 30"). */
  dflt?: number; disabled?: boolean; label?: string;
}) {
  const t = useT();
  return (
    <div className="flex items-center gap-2">
      <SharedNumberInput id={id} value={value} onValueChange={onChange}
        min={min} max={max} disabled={disabled} aria-label={label} className="input w-28 disabled:opacity-50" />
      {(unit || dflt !== undefined) && (
        <span className="text-sm text-fg-subtle">
          {[unit, dflt !== undefined ? `${t('hint_default')}: ${dflt}` : null].filter(Boolean).join(' · ')}
        </span>
      )}
    </div>
  );
}

function Textarea({ id, value, onChange, placeholder = '', rows = 3 }: {
  id: string; value: string; onChange: (v: string) => void; placeholder?: string; rows?: number;
}) {
  return (
    <textarea id={id} value={value} onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder} rows={rows} className="input resize-none" />
  );
}

function Toggle({ id, value, onChange, label, disabled = false }: {
  id?: string; value: boolean; onChange: (v: boolean) => void; label?: string; disabled?: boolean;
}) {
  return (
    <button id={id} type="button" role="switch" aria-checked={value} onClick={() => onChange(!value)} disabled={disabled}
      className={`flex items-center gap-2 text-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${value ? 'text-accent-fg' : 'text-fg-subtle'}`}>
      {value ? <ToggleRight size={26} className="text-accent-fg" aria-hidden="true" /> : <ToggleLeft size={26} className="text-fg-subtle" aria-hidden="true" />}
      {label && <span>{label}</span>}
    </button>
  );
}

// ── Section wrapper ───────────────────────────────────────────────────────────
function Section({ icon: Icon, title, description, children }: {
  icon: React.ElementType; title: string; description: string; children: React.ReactNode;
}) {
  return (
    <section className="card">
      <div className="flex items-start gap-3 mb-1">
        <div className="w-9 h-9 rounded-lg bg-accent/10 flex items-center justify-center shrink-0 mt-0.5">
          <Icon size={16} className="text-accent-fg" aria-hidden="true" />
        </div>
        <div>
          <h2 className="text-sm font-semibold text-fg">{title}</h2>
          <p className="text-xs text-fg-subtle mt-0.5">{description}</p>
        </div>
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}

// ── Main page ─────────────────────────────────────────────────────────────────
export function SettingsPage() {
  const t = useT();
  const { can } = usePermissions();
  const qc = useQueryClient();

  const { data: cfg, isLoading } = useQuery({
    queryKey: ['admin-settings'],
    queryFn:  () => api.get<GlobalSettings>('/admin/settings'),
  });

  // Only settings the server actually applies are offered (v9.1 review: the former
  // description/logo/language/time zone/welcome text, attachment size, trash days,
  // lockout count, token lifetime and self-registration fields were saved but never read).
  // 10.12: one draft for the whole page, one SaveBar; each changed group goes to its endpoint.
  const saved = useMemo(() => (cfg ? groupsOf(cfg) : null), [cfg]);
  const [draft, setDraft] = useState<Groups | null>(saved);
  useEffect(() => { setDraft(saved); }, [saved]);
  const count = saved && draft
    ? changeCount(saved.org, draft.org) + changeCount(saved.sec, draft.sec) + changeCount(saved.maint, draft.maint)
    : 0;

  const saveMut = useMutation({
    mutationFn: async (d: Groups) => {
      // sequential: a failing group keeps its edits (no re-init before all succeeded)
      for (const g of ['org', 'sec', 'maint'] as const) {
        if (saved && changeCount(saved[g], d[g]) > 0) await api.put<GlobalSettings>(GROUP_PATH[g], d[g]);
      }
    },
    onSuccess: () => { toast.success(t('aux_settings_saved')); void qc.invalidateQueries({ queryKey: ['admin-settings'] }); },
    onError: (e: Error) => toast.error(e.message),
  });

  if (isLoading || !draft) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="flex items-center gap-2 text-fg-subtle">
          <RefreshCw size={16} className="animate-spin" aria-hidden="true" />
          <span className="text-sm">{t('settings_loading')}</span>
        </div>
      </div>
    );
  }

  const { org, sec, maint } = draft;
  function updOrg<K extends keyof Groups['org']>(k: K, v: Groups['org'][K])       { setDraft(d => d && ({ ...d, org: { ...d.org, [k]: v } })); }
  function updSec<K extends keyof Groups['sec']>(k: K, v: Groups['sec'][K])       { setDraft(d => d && ({ ...d, sec: { ...d.sec, [k]: v } })); }
  function updMaint<K extends keyof Groups['maint']>(k: K, v: Groups['maint'][K]) { setDraft(d => d && ({ ...d, maint: { ...d.maint, [k]: v } })); }
  const envNote = rateLimitEnvNote(cfg?.apiRateLimitEnvOverrides);

  return (
    <div className={`${PAGE_CLASS} space-y-5`}>
      <PageHeader titleKey="nav_global_settings" description={t('aux_settings_desc')} />
      <p className="-mt-4 text-xs text-fg-subtle">
        {t('settings_page_saved')} {cfg ? fmtDate(cfg.updatedAt) : '—'}
        {cfg?.publicHostname && (
          <span className="ml-3 inline-flex items-center gap-1">
            <Globe size={11} aria-hidden="true" />
            {cfg.publicHostname}
          </span>
        )}
      </p>

      {/* 10.12: read-only admins see the fields disabled — no edits, so no SaveBar / unsaved prompt */}
      <WriteGuard area="organisation" className="space-y-5">
      {/* ── Maintenance mode banner ────────────────────────────────────────── */}
      {maint.maintenanceMode && (
        <div className="flex items-center gap-3 bg-warning-bg border border-warning-line rounded-lg px-4 py-3 text-warning-fg">
          <AlertTriangle size={16} className="shrink-0 text-warning-fg" aria-hidden="true" />
          <div>
            <p className="text-sm font-semibold">{t('settings_maint_banner_hd')}</p>
            <p className="text-xs mt-0.5">{t('settings_maint_banner_body')}</p>
          </div>
        </div>
      )}

      {/* ══ SECTION 1: ORGANIZATION ══════════════════════════════════════════ */}
      <Section icon={Building2} title={t('settings_org_title')} description={t('settings_org_desc')}>

        <FieldGroup label={t('settings_org_name')} hint={t('settings_org_name_hint')} htmlFor="set-org-name">
          <TextInput id="set-org-name" value={org.orgName} onChange={(v) => updOrg('orgName', v)} placeholder="z.B. Musterfirma Mail" maxLength={100} />
        </FieldGroup>

        <FieldGroup label={t('settings_org_admin_email')} hint={t('settings_org_admin_hint')} htmlFor="set-org-admin">
          <TextInput id="set-org-admin" value={org.adminEmail} onChange={(v) => updOrg('adminEmail', v)} type="email" placeholder="admin@example.com" />
        </FieldGroup>

      </Section>

      {/* ══ SECTION 2: SECURITY POLICIES ═════════════════════════════════════ */}
      <Section icon={Shield} title={t('settings_sec_title')} description={t('settings_sec_desc')}>

        <FieldGroup label={t('settings_sec_pw_len')} hint={t('settings_sec_pw_len_hint')} htmlFor="set-pw-len">
          <NumberInput id="set-pw-len" value={sec.minPasswordLength} onChange={(v) => updSec('minPasswordLength', v)} min={8} max={64}
            unit={t('unit_chars')} dflt={DEFAULTS.minPasswordLength} />
          <div className="flex gap-1 mt-1">
            {[8, 10, 12, 14, 16].map((n) => (
              <button key={n} type="button" onClick={() => updSec('minPasswordLength', n)}
                className={`text-xs px-2 py-0.5 rounded border transition-colors ${sec.minPasswordLength === n ? 'border-accent bg-accent/10 text-accent-fg' : 'border-line text-fg-subtle hover:border-line-strong'}`}>
                {n}
              </button>
            ))}
          </div>
        </FieldGroup>

        <FieldGroup label={t('settings_sec_inactivity')} hint={t('settings_sec_inactivity_hint')} htmlFor="set-inactivity">
          <NumberInput id="set-inactivity" value={sec.inactivityTimeoutMinutes} onChange={(v) => updSec('inactivityTimeoutMinutes', v)} min={0} max={1440}
            unit={t('unit_minutes')} dflt={DEFAULTS.inactivityTimeoutMinutes} />
          <div className="flex gap-1 mt-1 flex-wrap">
            {[0, 5, 10, 15, 30, 60, 120].map((n) => (
              <button key={n} type="button" onClick={() => updSec('inactivityTimeoutMinutes', n)}
                className={`text-xs px-2 py-0.5 rounded border transition-colors ${sec.inactivityTimeoutMinutes === n ? 'border-accent bg-accent/10 text-accent-fg' : 'border-line text-fg-subtle hover:border-line-strong'}`}>
                {n === 0 ? t('settings_sec_inactivity_off') : `${n} min`}
              </button>
            ))}
          </div>
          {sec.inactivityTimeoutMinutes === 0 ? (
            <p className="text-xs text-fg-subtle mt-1">{t('settings_sec_inactivity_off')} — Benutzer werden nur beim Token-Ablauf abgemeldet</p>
          ) : (
            <p className="text-xs text-fg-subtle mt-1">
              Automatischer Logout nach {sec.inactivityTimeoutMinutes} {sec.inactivityTimeoutMinutes === 1 ? 'Minute' : 'Minuten'} Inaktivität
              {sec.inactivityTimeoutMinutes < 5 && (
                <span className="text-warning-fg ml-2 inline-flex items-center gap-1"><AlertTriangle size={14} aria-hidden="true" />Sehr kurze Zeit — könnte Benutzer stören</span>
              )}
            </p>
          )}
        </FieldGroup>

        <FieldGroup
          label="Audit-Log"
          hint="Protokolliert alle ändernden Admin-Aktionen sowie Exporte und Backup-Downloads. Kritische Aktionen (Einstellungen, der Audit-Schalter selbst, Audit-Log-Exporte, Postfach- und Domain-Löschungen) werden auch bei ausgeschaltetem Audit-Log IMMER protokolliert — Compliance-Anforderung gegen Insider-Threats."
        >
          <Toggle
            value={sec.auditLogEnabled}
            onChange={(v) => updSec('auditLogEnabled', v)}
            label={sec.auditLogEnabled
              ? 'Aktiviert — alle Admin-Aktionen werden protokolliert'
              : 'Deaktiviert — nur kritische Aktionen werden noch protokolliert'}
          />
          {!sec.auditLogEnabled && (
            <div className="flex items-start gap-2 mt-2 text-xs text-danger-fg bg-danger-bg border border-danger-line rounded px-3 py-2">
              <AlertTriangle size={12} className="shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <strong>Achtung:</strong> Compliance-Anforderungen (DSGVO Art. 32, SOX, HIPAA, TISAX, ISO 27001) verlangen lückenlose Protokollierung administrativer Aktionen.
                Ein Ausschalten kann zu Audit-Findings führen. Diese Aktion selbst wird ungeachtet des Toggle-Werts protokolliert.
              </div>
            </div>
          )}
        </FieldGroup>

        {/* 9.4: mailbox access audit (delegates / shared mailbox users) */}
        <FieldGroup label={t('settings_sec_mbx_audit')} hint={t('settings_sec_mbx_audit_hint')}>
          <Toggle value={sec.mailboxAccessAuditEnabled} onChange={(v) => updSec('mailboxAccessAuditEnabled', v)}
            label={sec.mailboxAccessAuditEnabled ? t('settings_sec_mbx_audit_on') : t('status_disabled')} />
        </FieldGroup>

        {/* 10.12: rarely changed fields */}
        <details className="mt-2 group">
          <summary className="cursor-pointer select-none py-2 text-sm font-medium text-fg-muted hover:text-fg">{t('advanced_section')}</summary>

          <FieldGroup
            label="API-Ratenbegrenzung"
            hint="Begrenzt die Anfragen je Zeitfenster. Angemeldete Webmail- und Verwaltungssitzungen zählen je Benutzer, alle übrigen Anfragen – auch Mailprogramme über ActiveSync, CalDAV/CardDAV oder JMAP – je IP-Adresse. Statische Dateien und der Live-Ereignisstrom zählen nicht."
          >
            <Toggle value={sec.apiRateLimitEnabled} onChange={(v) => updSec('apiRateLimitEnabled', v)}
              disabled={rateLimitLocked(cfg?.apiRateLimitEnvOverrides, 'apiRateLimitEnabled')}
              label={sec.apiRateLimitEnabled ? 'Aktiviert' : 'Deaktiviert — keine globale Begrenzung (der Anmeldeschutz bleibt aktiv)'} />
            {sec.apiRateLimitEnabled && (
              <div className="grid grid-cols-1 sm:grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 mt-2 text-sm text-fg-muted">
                <label htmlFor="set-rl-window">Zeitfenster</label>
                <NumberInput id="set-rl-window" value={sec.apiRateLimitWindowMin} onChange={(v) => updSec('apiRateLimitWindowMin', v)} min={1} max={1440}
                  unit={t('unit_minutes')} dflt={API_RATE_LIMIT_FORM_DEFAULTS.apiRateLimitWindowMin}
                  disabled={rateLimitLocked(cfg?.apiRateLimitEnvOverrides, 'apiRateLimitWindowMin')} />
                <label htmlFor="set-rl-user">Je Benutzer</label>
                <NumberInput id="set-rl-user" value={sec.apiRateLimitPerUser} onChange={(v) => updSec('apiRateLimitPerUser', v)} min={10} max={1000000}
                  unit="Anfragen" dflt={API_RATE_LIMIT_FORM_DEFAULTS.apiRateLimitPerUser}
                  disabled={rateLimitLocked(cfg?.apiRateLimitEnvOverrides, 'apiRateLimitPerUser')} />
                <label htmlFor="set-rl-ip">Je IP-Adresse (übrige Anfragen)</label>
                <NumberInput id="set-rl-ip" value={sec.apiRateLimitPerIp} onChange={(v) => updSec('apiRateLimitPerIp', v)} min={10} max={1000000}
                  unit="Anfragen" dflt={API_RATE_LIMIT_FORM_DEFAULTS.apiRateLimitPerIp}
                  disabled={rateLimitLocked(cfg?.apiRateLimitEnvOverrides, 'apiRateLimitPerIp')} />
              </div>
            )}
            {envNote && (
              <div role="note" className="flex items-start gap-2 mt-2 text-xs text-fg-muted bg-surface-2 border border-line rounded px-3 py-2">
                <Info size={12} className="shrink-0 mt-0.5" aria-hidden="true" />
                {envNote}
              </div>
            )}
          </FieldGroup>

          <FieldGroup label={t('aux_settings_mbx_retention')} hint={t('settings_sec_mbx_audit_retention_hint')} htmlFor="set-mbx-retention">
            <NumberInput id="set-mbx-retention" value={sec.mailboxAccessAuditRetentionDays} onChange={(v) => updSec('mailboxAccessAuditRetentionDays', v)}
              min={0} max={3650} unit={t('settings_sec_mbx_audit_days')} dflt={DEFAULTS.mailboxAccessAuditRetentionDays} />
          </FieldGroup>
        </details>
      </Section>

      {/* ══ 10.13: LOG RETENTION (saved with the security group) ════════════════ */}
      <Section icon={History} title={t('logret_title')} description={t('logret_desc')}>
        {sec.systemLogRetentionDays === 0 && sec.mailFlowRetentionDays === 0 && sec.dnsblHitRetentionDays === 0 && (
          <div role="note" className="flex items-start gap-2 mb-3 text-xs text-fg-muted bg-surface-2 border border-line rounded px-3 py-2">
            <Info size={12} className="shrink-0 mt-0.5" aria-hidden="true" />
            {t('logret_unlimited_note')}
          </div>
        )}
        <FieldGroup label={t('logret_system')} hint={t('logret_system_hint')} htmlFor="set-ret-system">
          <NumberInput id="set-ret-system" value={sec.systemLogRetentionDays} onChange={(v) => updSec('systemLogRetentionDays', v)}
            min={0} max={3650} unit={t('logret_days')} dflt={DEFAULTS.systemLogRetentionDays} />
        </FieldGroup>
        <FieldGroup label={t('logret_mailflow')} hint={t('logret_mailflow_hint')} htmlFor="set-ret-mailflow">
          <NumberInput id="set-ret-mailflow" value={sec.mailFlowRetentionDays} onChange={(v) => updSec('mailFlowRetentionDays', v)}
            min={0} max={3650} unit={t('logret_days')} dflt={DEFAULTS.mailFlowRetentionDays} />
        </FieldGroup>
        <FieldGroup label={t('logret_dnsbl')} hint={t('logret_dnsbl_hint')} htmlFor="set-ret-dnsbl">
          <NumberInput id="set-ret-dnsbl" value={sec.dnsblHitRetentionDays} onChange={(v) => updSec('dnsblHitRetentionDays', v)}
            min={0} max={3650} unit={t('logret_days')} dflt={DEFAULTS.dnsblHitRetentionDays} />
        </FieldGroup>
        <FieldGroup label={t('logret_audit')} hint={t('logret_audit_hint')} htmlFor="set-ret-audit">
          <NumberInput id="set-ret-audit" value={sec.auditLogRetentionDays} onChange={(v) => updSec('auditLogRetentionDays', v)}
            min={0} max={3650} unit={sec.auditLogRetentionDays === 0 ? `${t('logret_days')} (${t('logret_forever')})` : t('logret_days')} dflt={DEFAULTS.auditLogRetentionDays} />
          {sec.auditLogRetentionDays > 0 && sec.auditLogRetentionDays < AUDIT_MIN_RETENTION_DAYS && (
            <p role="alert" className="text-xs text-danger-fg">{t('logret_audit_min')}</p>
          )}
        </FieldGroup>
        <p className="text-xs text-fg-subtle pt-3">{t('logret_attack_note')}</p>
      </Section>

      {/* ══ SECTION 3: MAINTENANCE MODE ═══════════════════════════════════════ */}
      <Section icon={Wrench} title={t('settings_maint_title')} description={t('settings_maint_desc')}>

        <FieldGroup label={t('settings_maint_field')} hint={t('settings_maint_field_hint')}>
          <Toggle value={maint.maintenanceMode} onChange={(v) => updMaint('maintenanceMode', v)}
            label={maint.maintenanceMode ? t('settings_maint_on') : t('settings_maint_off')} />
          {maint.maintenanceMode && (
            <div className="flex items-center gap-2 mt-2 px-3 py-2 bg-danger-bg border border-danger-line rounded text-xs text-danger-fg">
              <AlertTriangle size={12} className="shrink-0" aria-hidden="true" />
              <strong>Achtung:</strong>&nbsp;{t('settings_maint_warn')}
            </div>
          )}
        </FieldGroup>

        <FieldGroup label={t('settings_maint_msg')} hint={t('settings_maint_msg_hint')} htmlFor="set-maint-msg">
          <Textarea id="set-maint-msg" value={maint.maintenanceMessage} onChange={(v) => updMaint('maintenanceMessage', v)} rows={3} />
          <p className="text-xs text-fg-subtle">{t('settings_maint_msg_chars')}</p>
        </FieldGroup>

        {maint.maintenanceMessage && (
          <div className="mt-3 border border-dashed border-warning-line rounded-lg p-4 bg-warning-bg">
            <p className="text-xs font-medium text-warning-fg mb-2 flex items-center gap-1">
              <Eye size={12} aria-hidden="true" /> {t('settings_maint_preview')}
            </p>
            <div className="bg-surface rounded p-3 border border-warning-line text-sm text-fg-muted text-center">
              <Wrench size={28} className="mx-auto mb-2 text-warning-fg" aria-hidden="true" />
              <p className="font-semibold text-fg mb-1">{t('settings_maint_preview_hd')}</p>
              <p className="text-fg-muted text-xs">{maint.maintenanceMessage}</p>
            </div>
          </div>
        )}
      </Section>

      {/* ══ Read-only: values edited on other pages (10.12) ═════════════════════ */}
      <Section icon={Mail} title={t('subnav_references')} description={t('aux_settings_refs_desc')}>
        <FieldGroup label={t('aux_settings_max_msg')} hint={t('settings_mail_max_msg_hint')}>
          <p className="text-sm text-fg">{cfg?.maxMessageSizeMb ?? '—'} {t('unit_mb')}</p>
          <Link to="/smtp-config?section=connection" className="text-xs text-accent-fg hover:underline">
            {t('edit_under')} {t('nav_smtp_config')} → {t('smx_nav_connection')}
          </Link>
        </FieldGroup>
      </Section>

      {/* ── Info-Box ──────────────────────────────────────────────────────────── */}
      <div className="flex items-center gap-3 bg-info-bg border border-info-line rounded-lg px-4 py-3 text-info-fg">
        <Info size={15} className="shrink-0" aria-hidden="true" />
        <p className="text-xs">
          {t('settings_urls_info')}
        </p>
      </div>

      </WriteGuard>

      {can('organisation', 'write') && (
        <SaveBar count={count} saving={saveMut.isPending} onSave={() => saveMut.mutate(draft)} onDiscard={() => setDraft(saved)} />
      )}
    </div>
  );
}
