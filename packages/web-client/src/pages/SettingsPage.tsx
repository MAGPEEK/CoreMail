import { useState, useEffect, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useLocation, Link } from 'react-router-dom';
import {
  User, PenLine, BellOff, Shield, Key, HardDrive, Trash2, Inbox,
  ChevronDown, Loader2, Lock, Palette, Sun, Moon, Monitor, Check,
  ShieldCheck, ShieldOff, Copy, RefreshCw, AlertTriangle, Globe, CalendarDays,
  Tag, Star, Plus, Pencil, X as XIcon, Smartphone, AlertCircle,
  Layout, PanelRight, PanelBottom, EyeOff, Rows3, Clock, ListFilter,
  Cable, Mail as MailIcon, BookUser, Info, RotateCcw, Bell, FileText,
  KeyRound, Timer, BookOpen, Archive,
} from 'lucide-react';
import { JunkFolderIcon } from '../components/JunkFolderIcon.js';
import { RulesSection } from '../components/RulesSection.js';
import { RecoverDeletedItemsPanel } from '../components/RecoverDeletedItems.js';
import { MailboxAccessLog } from '../components/MailboxAccessLog.js';
import { QuotaIndicator } from '../components/QuotaIndicator.js';
import { quotaColor, type QuotaLevel } from '../lib/quota.js';
import { SignatureSettings } from '../components/settings/SignatureSettings.js';
import { PANE_CARD_CLASS } from '../lib/paneLayout.js';
import { BackgroundSettings } from '../components/settings/BackgroundSettings.js';
import { TemplateSettings } from '../components/settings/TemplateSettings.js';
import { ProfilePhotoSettings } from '../components/settings/ProfilePhotoSettings.js';
import { ReadingSettings } from '../components/settings/ReadingSettings.js';
import { ComposeSettings } from '../components/settings/ComposeSettings.js';
import { RegionalSettings } from '../components/settings/RegionalSettings.js';
import { CalendarSettings } from '../components/settings/CalendarSettings.js';
import { MailSortSettings } from '../components/settings/MailSortSettings.js';
import { SessionsPanel, DevicesPanel, TrustedDevicesPanel } from '../components/settings/SecurityPanels.js';
import { SmimeSettingsPanel } from '../components/settings/SmimePanel.js';
import { useMfaEnforcement } from '../hooks/useMfaEnforcement.js';
import { RecoveryEmailPanel } from '../components/settings/RecoveryEmailPanel.js';
import { PasskeysPanel } from '../components/settings/PasskeysPanel.js';
import { NotificationsSection } from '../components/NotificationsSection.js';
import { ViewKeyboardSettings } from '../components/ViewKeyboardSettings.js';
import { api, apiFetch, fetchBlob, saveBlob } from '../api/client.js';
import {
  APPLE_PROFILE_TICKET_PATH, appleProfileFileName, appleProfilePath, isAppleMobileDevice, openAppleProfileTicket,
  type AppleProfileKind,
} from '../lib/appleProfile.js';
import { externalClientSections, type ClientProtocols } from '../lib/externalClients.js';
import { PasswordPromptDialog, type ReauthKind } from '../components/PasswordPromptDialog.js';
import { apiErrorFromBody, ApiError } from '../lib/errors.js';
import { totpConfirmFailure } from '../lib/totpSetup.js';
import {
  settingsNavClass, SETTINGS_NAV, resolveSettingsSection, type SettingsSection,
} from '../lib/settingsNav.js';
import { queryView } from '../lib/queryView.js';
import { useRegional } from '../store/preferences.js';
import { formatDateTime } from '../lib/regionalFormat.js';
import { QueryState, SkeletonRows } from '../components/QueryState.js';
import { confirmDialog } from '../lib/confirm.js';
import { webauthnAuthenticate, webauthnRegister, webauthnErrorMessage, webauthnSupported } from '../lib/webauthn.js';
import { reauthBodyOf, reauthChoices, reusableReauth, type ReauthBody } from '../lib/reauthChoices.js';
import { listPasskeys, reauthOptions } from '../api/passkeys.js';
import { useThemeStore, ACCENT_COLORS, useUiPrefs, type ThemeMode, type Density, type ReadingPane } from '../store/ui.js';
import { useAuthStore } from '../store/auth.js';
import { useLanguageStore } from '../store/language.js';
import { LANGS } from '../i18n/translations.js';
import { fmt, useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { useBranding } from '../hooks/useBranding.js';
import { accentFillChannels, hexToChannels, DEFAULT_ACCENT_RGB } from '../lib/branding.js';
import { copyToClipboard } from '../api/clipboard.js';
import toast from 'react-hot-toast';
import { useWebmailFeatures } from '../hooks/useWebmailFeatures.js';
import { isSettingsSectionVisible } from '../lib/webmailFeatures.js';

// ── Types ─────────────────────────────────────────────────────────────────────

interface RetentionTagDto {
  id: string;
  name: string;
  description: string;
  retentionDays: number;
  action: 'MOVE_TO_ARCHIVE' | 'DELETE_AND_ALLOW_RECOVERY' | 'PERMANENTLY_DELETE' | 'MARK_AS_PAST_RETENTION_LIMIT';
  isSystem: boolean;
}

interface AppPassword {
  id: string;
  name: string;
  lastUsedAt: string | null;
  createdAt: string;
}

interface Category {
  id: string;
  name: string;
  color: string;
  isFavorite?: boolean;
  sortOrder?: number;
}

// 14 predefined pastel colors
const CATEGORY_PALETTE = [
  '#EF4444', '#F97316', '#F59E0B', '#EAB308',
  '#84CC16', '#22C55E', '#10B981', '#14B8A6',
  '#06B6D4', '#0EA5E9', '#3B82F6', '#6366F1',
  '#8B5CF6', '#EC4899',
];

interface OofData {
  enabled: boolean;
  internalMessage: string;
  externalMessage: string;
  externalEnabled: boolean;
  externalOnlyContacts: boolean;
  useTimeRange: boolean;
  startDate: string | null;
  endDate: string | null;
}

// SigData is now defined in SignatureSection.tsx

interface StorageFolder { id: string; name: string; displayName: string; sizeBytes: number; messageCount: number }
interface StorageData {
  quotaBytes: number; usedBytes: number; folders: StorageFolder[];
  // v8.1: quota levels (bytes, 0 = unlimited)
  limits?: { warningBytes: number; prohibitSendBytes: number; prohibitSendReceiveBytes: number };
  level?: QuotaLevel;
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function fmtBytes(b: number): string {
  if (b === 0) return '0 B';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(2)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(2)} MB`;
  return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function today()    { return new Date().toISOString().split('T')[0]!; }
function tomorrow() { const d = new Date(); d.setDate(d.getDate() + 1); return d.toISOString().split('T')[0]!; }

// Password strength ───────────────────────────────────────────────────────────
function getPasswordStrength(pw: string): { score: 0 | 1 | 2 | 3 | 4; label: TranslationKey | null; colorClass: string } {
  if (!pw) return { score: 0, label: null, colorClass: '' };
  let score = 0;
  if (pw.length >= 8)  score++;
  if (pw.length >= 12) score++;
  if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) score++;
  if (/[0-9]/.test(pw)) score++;
  if (/[^a-zA-Z0-9]/.test(pw)) score++;
  const s = Math.min(score, 4) as 0 | 1 | 2 | 3 | 4;
  const labels: (TranslationKey | null)[] = [null, 'set_pw_weak', 'set_pw_fair', 'set_pw_good', 'set_pw_strong'];
  // 10.12: status tokens (danger → warning → success), readable in both themes
  const colorClasses = ['', 'bg-danger', 'bg-warning', 'bg-warning', 'bg-success'];
  return { score: s, label: labels[s] ?? null, colorClass: colorClasses[s] ?? '' };
}

// ── Toggle ────────────────────────────────────────────────────────────────────
function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="flex items-center gap-3 cursor-pointer select-none">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={() => onChange(!checked)}
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg ${
          checked ? 'bg-accent' : 'bg-line-strong'
        }`}
      >
        <span className={`inline-block h-4 w-4 transform rounded-full bg-surface shadow transition-transform ${
          checked ? 'translate-x-6' : 'translate-x-1'
        }`} />
      </button>
      <span className="text-sm text-fg">{label}</span>
    </label>
  );
}

function SaveBar({ dirty, pending, disabled = false, onSave, children }: {
  dirty: boolean; pending: boolean; disabled?: boolean; onSave: () => void; children?: React.ReactNode;
}) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-center gap-3 pt-4 mt-2 border-t border-line">
      <button type="button" onClick={onSave} className="btn-primary" disabled={pending || disabled}>
        {pending ? <><Loader2 size={14} className="animate-spin" aria-hidden="true" /> {t('set_saving')}</> : t('save')}
      </button>
      {children}
      {dirty && !pending && <span role="status" className="text-xs text-warning-fg">{t('set_unsaved')}</span>}
    </div>
  );
}

function SectionTitle({ title, desc }: { title: string; desc?: string | undefined }) {
  return (
    <div>
      <h2 className="text-lg font-semibold leading-snug text-fg">{title}</h2>
      {desc && <p className="text-sm text-fg-subtle mt-0.5 leading-relaxed">{desc}</p>}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// PROFILE
// ═══════════════════════════════════════════════════════════════════════════════
function ProfileSection() {
  const t = useT();
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ['user-profile'],
    queryFn: () => api.get<{ displayName: string; email: string; quotaBytes: number; usedBytes: number }>('/user/profile'),
  });
  const [name, setName] = useState('');
  useEffect(() => { if (data?.displayName) setName(data.displayName); }, [data?.displayName]);
  const dirty = data !== undefined && name !== (data.displayName ?? '');

  const mutation = useMutation({
    mutationFn: () => api.put('/user/profile', { displayName: name }),
    onSuccess: () => { toast.success(t('set_profile_saved')); void qc.invalidateQueries({ queryKey: ['user-profile'] }); },
    onError: (err: Error) => toast.error(err.message),
  });

  return (
    <div className="space-y-5">
      <SectionTitle title={t('set_profile_title')} desc={t('set_profile_desc')} />
      <ProfilePhotoSettings />
      <div className="space-y-4 max-w-md">
        <div>
          <label htmlFor="profile-email" className="block text-sm font-medium text-fg-muted mb-1">{t('set_profile_email')}</label>
          <input id="profile-email" className="input bg-surface-2 text-fg-subtle cursor-not-allowed" value={data?.email ?? ''} disabled />
        </div>
        <div>
          <label htmlFor="profile-name" className="block text-sm font-medium text-fg-muted mb-1">{t('set_profile_name')}</label>
          <input id="profile-name" className="input" value={name} onChange={e => setName(e.target.value)} placeholder={t('set_profile_name_ph')} />
        </div>
      </div>
      <SaveBar dirty={dirty} pending={mutation.isPending} onSave={() => mutation.mutate()} />
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// CHANGE PASSWORD
// ═══════════════════════════════════════════════════════════════════════════════
function PasswordSection() {
  const t = useT();
  const [currentPw,  setCurrentPw]  = useState('');
  const [newPw,      setNewPw]      = useState('');
  const [confirmPw,  setConfirmPw]  = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew,     setShowNew]     = useState(false);

  const strength = getPasswordStrength(newPw);
  const mismatch = confirmPw.length > 0 && newPw !== confirmPw;

  const mutation = useMutation({
    mutationFn: () => api.post<{ ok: boolean }>('/user/change-password', { currentPassword: currentPw, newPassword: newPw }),
    onSuccess: () => {
      toast.success(t('set_pw_changed'));
      setCurrentPw('');
      setNewPw('');
      setConfirmPw('');
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const canSubmit = currentPw.length > 0 && newPw.length >= 8 && newPw === confirmPw && !mutation.isPending;

  return (
    <div className="space-y-5">
      <SectionTitle title={t('set_pw_title')} desc={t('set_pw_desc')} />

      <div className="space-y-4 max-w-md">
        <div>
          <label htmlFor="pw-current" className="block text-sm font-medium text-fg-muted mb-1">{t('set_pw_current')}</label>
          <div className="relative">
            <input
              id="pw-current"
              type={showCurrent ? 'text' : 'password'}
              className="input pr-10"
              value={currentPw}
              onChange={e => setCurrentPw(e.target.value)}
              placeholder={t('set_pw_current_ph')}
              autoComplete="current-password"
            />
            <button aria-label={showCurrent ? t('set_pw_hide') : t('set_pw_show')}
              type="button"
              onClick={() => setShowCurrent(v => !v)}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-fg-subtle hover:text-fg-muted"
            >
              {showCurrent ? <EyeOffIcon /> : <EyeIcon />}
            </button>
          </div>
        </div>

        <div>
          <label htmlFor="pw-new" className="block text-sm font-medium text-fg-muted mb-1">{t('set_pw_new')}</label>
          <div className="relative">
            <input
              id="pw-new"
              type={showNew ? 'text' : 'password'}
              className="input pr-10"
              value={newPw}
              onChange={e => setNewPw(e.target.value)}
              placeholder={t('set_pw_new_ph')}
              autoComplete="new-password"
              aria-describedby={newPw.length > 0 ? 'pw-strength' : undefined}
            />
            <button aria-label={showNew ? t('set_pw_hide') : t('set_pw_show')}
              type="button"
              onClick={() => setShowNew(v => !v)}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-fg-subtle hover:text-fg-muted"
            >
              {showNew ? <EyeOffIcon /> : <EyeIcon />}
            </button>
          </div>

          {newPw.length > 0 && (
            <div className="mt-2 space-y-1">
              <div className="flex gap-1" aria-hidden="true">
                {[1, 2, 3, 4].map(i => (
                  <div
                    key={i}
                    className={`h-1.5 flex-1 rounded-full transition-colors ${
                      i <= strength.score ? strength.colorClass : 'bg-surface-3'
                    }`}
                  />
                ))}
              </div>
              {strength.label && (
                <p id="pw-strength" className={`text-xs font-medium ${
                  strength.score <= 1 ? 'text-danger-fg'
                  : strength.score <= 3 ? 'text-warning-fg'
                  : 'text-success-fg'
                }`}>
                  {t('set_pw_strength')} {t(strength.label)}
                </p>
              )}
            </div>
          )}
        </div>

        <div>
          <label htmlFor="pw-confirm" className="block text-sm font-medium text-fg-muted mb-1">{t('set_pw_confirm')}</label>
          <input
            id="pw-confirm"
            type="password"
            className={`input ${mismatch ? 'border-danger-line focus:border-danger-line focus:ring-danger-line' : ''}`}
            value={confirmPw}
            onChange={e => setConfirmPw(e.target.value)}
            placeholder={t('set_pw_confirm_ph')}
            autoComplete="new-password"
            aria-invalid={mismatch}
          />
          {mismatch && (
            <p className="text-xs text-danger-fg mt-1">{t('set_pw_mismatch')}</p>
          )}
        </div>

        <button
          onClick={() => mutation.mutate()}
          className="btn-primary"
          disabled={!canSubmit}
        >
          {mutation.isPending ? <><Loader2 size={14} className="animate-spin" /> {t('set_pw_submit')}…</> : t('set_pw_submit')}
        </button>
      </div>
    </div>
  );
}

// Minimal SVG icons for password visibility ──────────────────────────────────
function EyeIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}
function EyeOffIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
      <line x1="1" y1="1" x2="23" y2="23" />
    </svg>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// DESIGN (THEME)
// ═══════════════════════════════════════════════════════════════════════════════
const THEME_OPTIONS: { id: ThemeMode; label: TranslationKey; desc: TranslationKey; icon: React.ElementType }[] = [
  { id: 'light',  label: 'set_theme_light',  desc: 'set_theme_light_desc',  icon: Sun     },
  { id: 'dark',   label: 'set_theme_dark',   desc: 'set_theme_dark_desc',   icon: Moon    },
  { id: 'system', label: 'set_theme_system', desc: 'set_theme_system_desc', icon: Monitor },
];

// The previews deliberately show the fixed light and dark look, independent of the active theme.
const THEME_PREVIEW = {
  // theme-guard-ignore: theme picker preview shows the light look in every theme
  light: { frame: 'bg-white border-gray-200', bar: 'bg-gray-100', dot: 'bg-gray-300', line: 'bg-gray-200', side: 'bg-gray-100', pane: 'bg-white border-gray-200' },
  // theme-guard-ignore: theme picker preview shows the dark look in every theme
  dark: { frame: 'bg-gray-800 border-gray-600', bar: 'bg-gray-700', dot: 'bg-gray-500', line: 'bg-gray-500', side: 'bg-gray-700', pane: 'bg-gray-800 border-gray-600' },
};

function ThemeSection() {
  const t = useT();
  const { theme, accentRgb, setTheme, setAccent } = useThemeStore();
  const { allowUserAccent, primaryColor } = useBranding();
  // 9.3: the brand colour is the default; a personal choice counts only while the
  // organisation allows it (lib/branding.ts resolveAccentChannels).
  const brandFill = accentFillChannels(hexToChannels(primaryColor) ?? DEFAULT_ACCENT_RGB);
  const followsBrand = !allowUserAccent || accentRgb === null;

  return (
    <div className="space-y-6">
      <SectionTitle title={t('set_theme_title')} desc={t('set_theme_desc')} />

      {/* Color scheme */}
      <div className="space-y-3">
        <p className="text-sm font-medium text-fg-muted">{t('set_theme_scheme')}</p>
        <div className="grid grid-cols-3 gap-3 max-w-lg">
          {THEME_OPTIONS.map(({ id, label, desc, icon: Icon }) => {
            const active = theme === id;
            const pv = id === 'dark' ? THEME_PREVIEW.dark : THEME_PREVIEW.light;
            return (
              <button
                key={id}
                aria-pressed={active}
                onClick={() => setTheme(id)}
                className={`relative flex flex-col items-center gap-2 p-4 rounded-xl border-2 transition-all text-left ${
                  active
                    ? 'border-accent bg-accent/5'
                    : 'border-line hover:border-line-strong bg-surface'
                }`}
              >
                {active && (
                  <span className="absolute top-2 right-2 w-5 h-5 bg-accent rounded-full flex items-center justify-center">
                    <Check size={11} className="text-white" strokeWidth={3} />
                  </span>
                )}
                {/* Preview box */}
                <div className={`w-full h-14 rounded-lg overflow-hidden border ${pv.frame}`} aria-hidden="true">
                  <div className={`h-4 ${pv.bar} flex items-center gap-1 px-2`}>
                    <span className={`w-1.5 h-1.5 rounded-full ${pv.dot}`} />
                    <span className={`w-8 h-1 rounded ${pv.line}`} />
                  </div>
                  <div className="flex gap-1 p-1.5">
                    <span className={`w-8 h-6 rounded ${pv.side}`} />
                    <span className={`flex-1 h-6 rounded ${pv.pane} border`} />
                  </div>
                </div>
                <div className="flex items-center gap-1.5 w-full">
                  <Icon size={13} className={active ? 'text-accent-fg' : 'text-fg-subtle'} />
                  <span className={`text-xs font-semibold ${active ? 'text-accent-fg' : 'text-fg-muted'}`}>{t(label)}</span>
                </div>
                <p className="text-xs text-fg-subtle leading-tight w-full">{t(desc)}</p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Accent color — 9.3: brand default, personal choice only when allowed */}
      <fieldset className="space-y-3 min-w-0 border-0 p-0 m-0" disabled={!allowUserAccent} aria-describedby="accent-color-hint">
        <legend className="text-sm font-medium text-fg-muted mb-3">{t('set_theme_accent')}</legend>
        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            title={t('set_theme_accent_org')}
            aria-label={t('set_theme_accent_org')}
            aria-pressed={followsBrand}
            onClick={() => setAccent(null)}
            className={`w-9 h-9 rounded-full border-2 transition-all flex items-center justify-center disabled:cursor-not-allowed disabled:opacity-60 ${
              followsBrand ? 'border-line-strong ring-2 ring-line-strong ring-offset-2' : 'border-transparent'
            }`}
            style={{ backgroundColor: `rgb(${brandFill})` }}
          >
            {followsBrand && <Check size={14} className="text-white" strokeWidth={3} aria-hidden="true" />}
          </button>
          {ACCENT_COLORS.map(({ name, hex, rgb }) => {
            const active = !followsBrand && accentRgb === rgb;
            return (
              <button
                key={rgb}
                type="button"
                title={name}
                aria-label={name}
                aria-pressed={active}
                onClick={() => setAccent(rgb)}
                className={`w-9 h-9 rounded-full border-2 transition-all flex items-center justify-center disabled:cursor-not-allowed disabled:opacity-60 ${
                  active ? 'border-line-strong ring-2 ring-line-strong ring-offset-2' : 'border-transparent'
                }`}
                style={{ backgroundColor: hex }}
              >
                {active && <Check size={14} className="text-white" strokeWidth={3} aria-hidden="true" />}
              </button>
            );
          })}
        </div>
        <p id="accent-color-hint" className="text-xs text-fg-subtle">
          {allowUserAccent ? t('set_theme_accent_hint') : t('set_theme_accent_locked')}
        </p>
      </fieldset>

      {/* 10.1: background picture behind the panes */}
      <BackgroundSettings />
    </div>
  );
}

// SIGNATURES — component now in components/SignatureSection.tsx
// (extracted for richer features: images, links, fonts, font sizes)

// ═══════════════════════════════════════════════════════════════════════════════
// AUTOMATIC REPLIES (OOF)
// ═══════════════════════════════════════════════════════════════════════════════
function OofSection() {
  const t = useT();
  const qc = useQueryClient();
  const oofQuery = useQuery({
    queryKey: ['user-oof'],
    queryFn: () => api.get<OofData>('/user/oof'),
  });
  const { data } = oofQuery;

  const [enabled,              setEnabled]              = useState(false);
  const [useTimeRange,         setUseTimeRange]         = useState(false);
  const [startDate,            setStartDate]            = useState(today());
  const [startTime,            setStartTime]            = useState('08:00');
  const [endDate,              setEndDate]              = useState(tomorrow());
  const [endTime,              setEndTime]              = useState('18:00');
  const [internalMsg,          setInternalMsg]          = useState('');
  const [externalEnabled,      setExternalEnabled]      = useState(true);
  const [externalOnlyContacts, setExternalOnlyContacts] = useState(false);
  const [externalMsg,          setExternalMsg]          = useState('');
  // 10.12: the saved state, for the "unsaved changes" hint
  const [baseline,             setBaseline]             = useState<string | null>(null);

  const snapshot = () => JSON.stringify([enabled, useTimeRange, startDate, startTime, endDate, endTime, internalMsg, externalEnabled, externalOnlyContacts, externalMsg]);

  useEffect(() => {
    if (!data) return;
    const s = data.startDate ? new Date(data.startDate) : null;
    const e = data.endDate ? new Date(data.endDate) : null;
    const next = {
      startDate: s ? s.toISOString().split('T')[0]! : today(), startTime: s ? s.toTimeString().slice(0, 5) : '08:00',
      endDate: e ? e.toISOString().split('T')[0]! : tomorrow(), endTime: e ? e.toTimeString().slice(0, 5) : '18:00',
    };
    setEnabled(data.enabled);
    setUseTimeRange(data.useTimeRange);
    setInternalMsg(data.internalMessage);
    setExternalEnabled(data.externalEnabled);
    setExternalOnlyContacts(data.externalOnlyContacts);
    setExternalMsg(data.externalMessage);
    setStartDate(next.startDate); setStartTime(next.startTime);
    setEndDate(next.endDate); setEndTime(next.endTime);
    setBaseline(JSON.stringify([data.enabled, data.useTimeRange, next.startDate, next.startTime, next.endDate, next.endTime,
      data.internalMessage, data.externalEnabled, data.externalOnlyContacts, data.externalMessage]));
  }, [data]);

  const mutation = useMutation({
    mutationFn: () => api.put('/user/oof', {
      enabled,
      internalMessage: internalMsg,
      externalMessage: externalMsg,
      externalEnabled,
      externalOnlyContacts,
      useTimeRange,
      ...(useTimeRange ? {
        startDate: `${startDate}T${startTime}:00`,
        endDate:   `${endDate}T${endTime}:00`,
      } : {}),
    }),
    onSuccess: () => { toast.success(t('set_oof_saved')); void qc.invalidateQueries({ queryKey: ['user-oof'] }); },
    onError: () => toast.error(t('set_save_failed')),
  });

  const HOURS = Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, '0')}:00`);

  if (oofQuery.isLoading) return <SkeletonRows rows={4} label={t('state_loading')} />;
  if (oofQuery.isError) return <QueryState view="error" onRetry={() => { void oofQuery.refetch(); }} emptyText="" />;

  return (
    <div className="space-y-5 max-w-xl">
      <div>
        <SectionTitle title={t('set_oof_title')} desc={t('set_oof_desc')} />
        <p className="text-xs text-fg-subtle mt-1">{t('set_oof_once')}</p>
      </div>

      <Toggle checked={enabled} onChange={setEnabled} label={t('set_oof_enable')} />

      {enabled && (
        <div className="space-y-5 pl-1">

          {/* Time range */}
          <div className="space-y-3">
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input type="checkbox" checked={useTimeRange} onChange={e => setUseTimeRange(e.target.checked)}
                className="w-4 h-4 accent-accent rounded" />
              <span className="text-sm text-fg-muted">{t('set_oof_range')}</span>
            </label>

            {/* 10.12: a real disabled fieldset instead of a dimmed div */}
            <fieldset disabled={!useTimeRange} className="space-y-2 min-w-0 border-0 m-0 p-0 pl-6 disabled:opacity-40">
              <legend className="sr-only">{t('set_oof_range')}</legend>
              <div className="flex items-center gap-3">
                <span id="oof-start" className="text-sm text-fg-muted w-16">{t('set_oof_start')}</span>
                <input type="date" value={startDate} onChange={e => setStartDate(e.target.value)}
                  aria-labelledby="oof-start" className="input text-sm w-36" />
                <div className="relative">
                  <select value={startTime} onChange={e => setStartTime(e.target.value)}
                    aria-labelledby="oof-start" className="input text-sm pr-8 appearance-none w-28">
                    {HOURS.map(h => <option key={h} value={h}>{h}</option>)}
                  </select>
                  <ChevronDown size={14} className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-subtle pointer-events-none" />
                </div>
              </div>
              <div className="flex items-center gap-3">
                <span id="oof-end" className="text-sm text-fg-muted w-16">{t('set_oof_end')}</span>
                <input type="date" value={endDate} onChange={e => setEndDate(e.target.value)}
                  aria-labelledby="oof-end" className="input text-sm w-36" />
                <div className="relative">
                  <select value={endTime} onChange={e => setEndTime(e.target.value)}
                    aria-labelledby="oof-end" className="input text-sm pr-8 appearance-none w-28">
                    {HOURS.map(h => <option key={h} value={h}>{h}</option>)}
                  </select>
                  <ChevronDown size={14} className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-subtle pointer-events-none" />
                </div>
              </div>
              {useTimeRange && (
                <p className="text-xs text-accent-fg pl-0">{t('set_oof_calendar')}</p>
              )}
            </fieldset>
          </div>

          {/* Internal reply */}
          <div className="space-y-2">
            <label htmlFor="oof-internal" className="block text-sm font-medium text-fg-muted">{t('set_oof_internal')}</label>
            <textarea
              id="oof-internal"
              value={internalMsg} onChange={e => setInternalMsg(e.target.value)}
              rows={4} className="input resize-none text-sm"
              placeholder={t('set_oof_internal_ph')} />
          </div>

          {/* External reply */}
          <div className="space-y-3 pt-1">
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input type="checkbox" checked={externalEnabled} onChange={e => setExternalEnabled(e.target.checked)}
                className="w-4 h-4 accent-accent rounded" />
              <span className="text-sm text-fg-muted">{t('set_oof_external')}</span>
            </label>

            <fieldset disabled={!externalEnabled} className="space-y-3 min-w-0 border-0 m-0 p-0 pl-6 disabled:opacity-40">
              <legend className="sr-only">{t('set_oof_external')}</legend>
              <label className="flex items-center gap-2.5 cursor-pointer">
                <input type="checkbox" checked={externalOnlyContacts} onChange={e => setExternalOnlyContacts(e.target.checked)}
                  className="w-4 h-4 accent-accent rounded" />
                <span className="text-sm text-fg-muted">{t('set_oof_contacts_only')}</span>
              </label>
              <textarea
                value={externalMsg} onChange={e => setExternalMsg(e.target.value)}
                aria-label={t('set_oof_external_msg')}
                rows={4} className="input resize-none text-sm"
                placeholder={t('set_oof_external_ph')} />
            </fieldset>
          </div>
        </div>
      )}

      <SaveBar dirty={baseline !== null && snapshot() !== baseline} pending={mutation.isPending} onSave={() => mutation.mutate()} />
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// STORAGE
// ═══════════════════════════════════════════════════════════════════════════════

const FOLDER_COLORS: Record<string, string> = {
  INBOX:   '#3b82f6',
  Sent:    '#f59e0b',
  Trash:   '#6b7280',
  Junk:    '#eab308',
  Drafts:  '#8b5cf6',
  Archive: '#10b981',
};
const FALLBACK_COLORS = ['#06b6d4', '#ec4899', '#f97316', '#14b8a6', '#a78bfa'];

const FOLDER_ICON_MAP: Record<string, React.ElementType> = {
  // 10.10.1: the same icons as the folder pane (emoji rendered as pictures on Windows)
  INBOX: Inbox,
  Trash: Trash2,
  Junk:  JunkFolderIcon,
};

// v8.1: Recover deleted items
function RecoverSection() {
  const t = useT();
  return (
    <div className="space-y-4 max-w-3xl">
      <h2 className="text-lg font-semibold text-fg">{t('recover_title')}</h2>
      <RecoverDeletedItemsPanel />
    </div>
  );
}

// 9.1: quotas of the shared mailboxes the user can read (one bar each; hidden when none
// or when a mailbox has no quota). Module level (never define components inline).
function SharedMailboxQuotas() {
  const t = useT();
  const { data = [] } = useQuery<Array<{ id: string; email: string; displayName: string; permissions: string[] }>>({
    queryKey: ['user-shared-mailboxes'],
    queryFn: () => api.get('/user/shared-mailboxes'),
    staleTime: 60_000,
  });
  const readable = data.filter((m) => m.permissions.includes('FULL_ACCESS') || m.permissions.includes('READ_ONLY'));
  if (readable.length === 0) return null;
  return (
    <div>
      <h3 className="text-sm font-semibold text-fg mb-1">{t('quota_shared_mailboxes')}</h3>
      <div className="space-y-1">
        {readable.map((m) => (
          <QuotaIndicator key={m.id} sharedMailboxId={m.id} label={m.displayName ? `${m.displayName} (${m.email})` : m.email} className="py-1" />
        ))}
      </div>
    </div>
  );
}

function StorageSection() {
  const t = useT();
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState<string | null>(null);

  const storageQuery = useQuery<StorageData>({
    queryKey: ['user-storage'],
    queryFn:  () => api.get<StorageData>('/user/storage'),
  });
  const { data, refetch } = storageQuery;

  const emptyMut = useMutation({
    mutationFn: (folderId: string) => api.delete(`/user/folders/${folderId}/empty`),
    onSuccess: () => {
      toast.success(t('folder_emptied'));
      setConfirming(null);
      void refetch();
      void qc.invalidateQueries({ queryKey: ['folders'] });
    },
    onError: () => toast.error(t('spg_storage_empty_failed')),
  });

  if (storageQuery.isLoading) return <SkeletonRows rows={4} label={t('state_loading')} />;
  if (storageQuery.isError) return <QueryState view="error" onRetry={() => { void refetch(); }} emptyText="" />;

  const quota = data?.quotaBytes ?? 0;
  const used  = data?.usedBytes  ?? 0;
  const pct   = quota > 0 ? Math.min((used / quota) * 100, 100) : 0;
  const folders = data?.folders ?? [];

  // Color per folder
  const colorFor = (name: string, idx: number) =>
    FOLDER_COLORS[name] ?? FALLBACK_COLORS[idx % FALLBACK_COLORS.length]!;

  const FOLDER_DISPLAY: Record<string, TranslationKey> = {
    INBOX:   'inbox',
    Drafts:  'drafts',
    Sent:    'sent',
    Trash:   'trash',
    Junk:    'junk',
    Archive: 'archive',
  };
  const folderName = (f: StorageFolder) => { const k = FOLDER_DISPLAY[f.name]; return k ? t(k) : f.displayName; };

  return (
    <div className="space-y-6 max-w-2xl">
      <SectionTitle title={t('section_storage')} desc={fmt(t('spg_storage_desc'), { quota: fmtBytes(quota) })} />

      {/* Usage display */}
      <div className="space-y-2">
        <p className={`text-sm ${data?.level && data.level !== 'ok' ? quotaColor(data.level).text : 'text-fg-muted'}`}>
          {fmt(t('spg_storage_used'), { used: fmtBytes(used), quota: fmtBytes(quota), pct: pct.toFixed(1) })}
        </p>
        {/* v8.1: quota levels */}
        {data?.limits && (
          <ul className="text-xs text-fg-subtle space-y-0.5">
            {data.limits.warningBytes > 0 && <li>{fmt(t('spg_storage_warn_at'), { size: fmtBytes(data.limits.warningBytes) })}</li>}
            {data.limits.prohibitSendBytes > 0 && <li>{fmt(t('spg_storage_send_at'), { size: fmtBytes(data.limits.prohibitSendBytes) })}</li>}
            {data.limits.prohibitSendReceiveBytes > 0 && <li>{fmt(t('spg_storage_all_at'), { size: fmtBytes(data.limits.prohibitSendReceiveBytes) })}</li>}
          </ul>
        )}
        {data?.level && data.level !== 'ok' && (
          <p className={`text-sm font-medium ${quotaColor(data.level).text}`}>
            {data.level === 'warning' ? t('spg_storage_level_warning')
              : data.level === 'prohibitSend' ? t('spg_storage_level_send')
                : t('spg_storage_level_all')}
          </p>
        )}

        {/* Stacked bar */}
        <div className="h-4 w-full bg-surface-2 rounded-full overflow-hidden flex" aria-hidden="true">
          {folders.map((f, i) => {
            const w = quota > 0 ? (f.sizeBytes / quota) * 100 : 0;
            if (w < 0.5) return null;
            return (
              <div key={f.id} title={`${folderName(f)}: ${fmtBytes(f.sizeBytes)}`}
                style={{ width: `${w}%`, backgroundColor: colorFor(f.name, i) }}
                className="h-full transition-all" />
            );
          })}
        </div>

        {/* Legend */}
        <div className="flex flex-wrap gap-x-4 gap-y-1 mt-1">
          {folders.filter(f => f.sizeBytes > 0).map((f, i) => (
            <div key={f.id} className="flex items-center gap-1.5 text-xs text-fg-muted">
              <span className="w-3 h-3 rounded-sm shrink-0" style={{ backgroundColor: colorFor(f.name, i) }} />
              {folderName(f)}
            </div>
          ))}
        </div>
      </div>

      <SharedMailboxQuotas />

      {/* Table */}
      <div>
        <h3 className="text-sm font-semibold text-fg mb-1">{t('spg_storage_manage')}</h3>
        <p className="text-xs text-fg-subtle mb-3">{t('spg_storage_manage_desc')}</p>

        {folders.length === 0 ? (
          <p className="text-sm text-fg-subtle py-4">{t('spg_storage_no_data')}</p>
        ) : (
          <div role="region" aria-label={t('spg_storage_table')} tabIndex={0} className="border border-line rounded-lg overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-surface-2 border-b border-line">
                <tr>
                  <th className="text-left px-4 py-2.5 text-xs font-medium text-fg-subtle">{t('spg_storage_col_folder')}</th>
                  <th className="text-left px-4 py-2.5 text-xs font-medium text-fg-subtle">{t('spg_storage_col_size')}</th>
                  <th className="text-left px-4 py-2.5 text-xs font-medium text-fg-subtle">{t('spg_storage_col_messages')}</th>
                  <th className="text-right px-4 py-2.5 text-xs font-medium text-fg-subtle">{t('spg_storage_col_manage')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {folders.map((f, i) => {
                  const FIcon = FOLDER_ICON_MAP[f.name] ?? Trash2;
                  const isConfirming = confirming === f.id;
                  const displayName = folderName(f);
                  return (
                    <tr key={f.id} className="hover:bg-surface-2">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <span style={{ color: colorFor(f.name, i) }} aria-hidden="true">
                            <FIcon size={14} />
                          </span>
                          <span className="text-fg">{displayName}</span>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-fg-muted">{fmtBytes(f.sizeBytes)}</td>
                      <td className="px-4 py-3 text-fg-muted">{f.messageCount.toLocaleString()}</td>
                      <td className="px-4 py-3 text-right">
                        {isConfirming ? (
                          <div className="flex items-center justify-end gap-2">
                            <span className="text-xs text-fg-subtle">{t('spg_storage_sure')}</span>
                            <button onClick={() => emptyMut.mutate(f.id)} disabled={emptyMut.isPending}
                              className="px-2 py-1 text-xs font-medium text-white bg-danger rounded hover:bg-danger/90 transition-colors">
                              {emptyMut.isPending ? '…' : t('spg_storage_yes_empty')}
                            </button>
                            <button onClick={() => setConfirming(null)}
                              className="px-2 py-1 text-xs text-fg-muted hover:text-fg">
                              {t('cancel')}
                            </button>
                          </div>
                        ) : (
                          <button onClick={() => setConfirming(f.id)}
                            aria-label={fmt(t('spg_storage_empty_folder'), { name: displayName })}
                            className="flex items-center gap-1.5 ml-auto px-3 py-1.5 text-xs font-medium text-fg-muted border border-line-strong rounded hover:bg-surface-2 hover:text-danger-fg hover:border-danger-line transition-colors">
                            <Trash2 size={12} aria-hidden="true" />
                            {t('confirm_empty')}
                            <ChevronDown size={11} className="text-fg-subtle" aria-hidden="true" />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// SECURITY
// ═══════════════════════════════════════════════════════════════════════════════
// ── TOTP setup wizard (integrated) ────────────────────────────────────────────
type TotpStep = 'idle' | 'setup' | 'confirm' | 'done';

interface MfaStatus {
  totpEnabled: boolean;
  webauthnCount: number;
  /** 10.6: second-factor-only security keys (webauthnCount also counts passkeys) */
  securityKeyCount?: number;
  /** 10.6: passkeys (they can confirm changes, security keys cannot) */
  passkeyCount?: number;
  backupCodesCount: number;
}

interface TotpSetupData {
  secret: string;
  otpauthUrl: string;
  qrCodeDataUrl: string;
  /** 10.8.2: identifies this setup; sent back with the confirmation (absent on older servers). */
  setupId?: string;
  /** 10.8.2: an earlier, unconfirmed setup was replaced — its scanned entry is invalid now. */
  replacedPending?: boolean;
}

// Auth fetch helper for /auth/* routes (outside /api/v1/) — Bearer header + token refresh
async function authFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const isGet = !init.method || init.method === 'GET';
  const res = await apiFetch(path, init, isGet ? null : 'application/json');
  if (!res.ok) {
    // REAUTH_REQUIRED / REAUTH_FAILED / REAUTH_LOCKED / TOTP_ALREADY_ENABLED → readable text
    const body = await res.json().catch(() => ({ error: res.statusText })) as unknown;
    throw apiErrorFromBody(body, res.status);
  }
  return res.json() as Promise<T>;
}

/** JSON body helper for re-authenticated MFA changes (password, code or passkey — lib/reauthChoices.ts). */
function withReauth(reauth: ReauthBody, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...extra, ...reauth });
}

interface ReauthRequest {
  title: string;
  confirmLabel: string;
  run: (reauth: ReauthBody) => Promise<void>;
}

/**
 * Settings → Sicherheit. 10.5: `enrolmentOnly` = the mandatory enrolment page
 * (pages/MfaEnrolmentPage.tsx): only the TOTP and security-key cards — the
 * other panels call APIs that answer MFA_ENROLMENT_REQUIRED until a factor is set up.
 */
export function SecuritySection({ enrolmentOnly = false }: { enrolmentOnly?: boolean } = {}) {
  const t = useT();
  const qc = useQueryClient();
  const email = useAuthStore((s) => s.email);
  const [totpStep, setTotpStep] = useState<TotpStep>('idle');
  const [setupData, setSetupData] = useState<TotpSetupData | null>(null);
  const [confirmDigits, setConfirmDigits] = useState(['', '', '', '', '', '']);
  const [confirmError, setConfirmError] = useState('');
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [regenCodes, setRegenCodes] = useState<string[] | null>(null);
  const [reauth, setReauth] = useState<ReauthRequest | null>(null);
  const [keyName, setKeyName] = useState(() => t('spg_key_default_name'));
  const [keyBusy, setKeyBusy] = useState(false);
  const digitRefs = useRef<(HTMLInputElement | null)[]>([]);
  // Password entered when starting the TOTP wizard — reused for the backup codes
  // generated right after the confirmation (no second prompt). 10.14.0: a code or a
  // passkey cannot be reused (reusableReauth) — then the backup codes ask again.
  const setupReauthRef = useRef<ReauthBody | null>(null);

  // 10.6: policy "off" → no new factor is offered (enrolled ones stay and can be removed)
  const { data: enforcement } = useMfaEnforcement();
  const enrolmentOffered = enforcement?.enrolmentOffered !== false;
  const { data: mfaStatus, isLoading: statusLoading } = useQuery<MfaStatus>({
    queryKey: ['mfa-status'],
    queryFn: () => authFetch<MfaStatus>('/auth/mfa/status'),
    staleTime: 0,
  });

  const { data: profile } = useQuery({
    queryKey: ['user', 'profile'],
    queryFn: () => api.get<{ email: string }>('/user/profile'),
    enabled: !email,
  });
  // 10.14.0: the same query as the passkeys panel — passkey-only accounts get no password field
  const { data: passkeyList } = useQuery({ queryKey: ['passkeys'], queryFn: listPasskeys, staleTime: 0 });
  const choices = reauthChoices(mfaStatus, passkeyList?.passwordLoginDisabled, webauthnSupported());

  const invalidateStatus = () => {
    void qc.invalidateQueries({ queryKey: ['mfa-status'] });
    void qc.invalidateQueries({ queryKey: ['mfa-enforcement'] }); // 10.5: grace banner of the app frame
  };

  const startTotpSetup = () => setReauth({
    title: t('spg_totp_setup'),
    confirmLabel: t('spg_next'),
    run: async (reauth) => {
      const data = await authFetch<TotpSetupData>('/auth/mfa/totp/setup', {
        method: 'POST', body: withReauth(reauth, { accountName: email ?? profile?.email }),
      });
      setupReauthRef.current = reusableReauth(reauth);
      setSetupData(data);
      setTotpStep('setup');
    },
  });

  const confirmMutation = useMutation({
    // the confirmation needs no re-authentication (the code of the new secret proves the setup)
    mutationFn: (code: string) =>
      authFetch<{ ok: boolean }>('/auth/mfa/totp/confirm', {
        method: 'POST',
        body: JSON.stringify({ code, ...(setupData?.setupId ? { setupId: setupData.setupId } : {}) }),
      }),
    onSuccess: async () => {
      const reauth = setupReauthRef.current;
      setupReauthRef.current = null;
      if (!reauth) {
        // 10.14.0: confirmed with a code or a passkey (single use) — the backup codes ask again
        toast.success(t('spg_totp_enabled'));
        setTotpStep('idle');
        invalidateStatus();
        regenerateBackupCodes();
        return;
      }
      try {
        const data = await authFetch<{ codes: string[] }>('/auth/mfa/backup-codes/generate', {
          method: 'POST', body: withReauth(reauth),
        });
        setBackupCodes(data.codes);
      } catch (err) {
        toast.error(fmt(t('spg_backup_codes_failed'), { error: (err as Error).message }));
        setBackupCodes([]);
      }
      setTotpStep('done');
      invalidateStatus();
    },
    onError: (e: Error) => {
      // 10.8.2: say what to do instead of a bare "Invalid TOTP code" (lib/totpSetup.ts)
      const failure = e instanceof ApiError ? totpConfirmFailure(e.code, e.status) : { key: null, restart: false };
      setConfirmError(failure.key ? t(failure.key) : e.message);
      setConfirmDigits(['', '', '', '', '', '']);
      if (failure.restart) {
        // the scanned QR code belongs to a replaced setup — back to the start (the message stays)
        setSetupData(null);
        setupReauthRef.current = null;
        setTotpStep('idle');
        return;
      }
      setTimeout(() => digitRefs.current[0]?.focus(), 50);
    },
  });

  const disableTotp = () => setReauth({
    title: t('spg_totp_disable'),
    confirmLabel: t('spg_totp_disable'),
    run: async (reauth) => {
      await authFetch<{ ok: boolean }>('/auth/mfa/totp', { method: 'DELETE', body: withReauth(reauth) });
      toast.success(t('spg_totp_disabled'));
      setTotpStep('idle');
      setSetupData(null);
      setBackupCodes(null);
      setRegenCodes(null);
      invalidateStatus();
    },
  });

  const regenerateBackupCodes = () => setReauth({
    title: t('spg_backup_regen'),
    confirmLabel: t('spg_backup_regen_confirm'),
    run: async (reauth) => {
      const data = await authFetch<{ codes: string[] }>('/auth/mfa/backup-codes/generate', {
        method: 'POST', body: withReauth(reauth),
      });
      setRegenCodes(data.codes);
      toast.success(t('spg_backup_regen_done'));
      invalidateStatus();
    },
  });

  // WebAuthn: register a security key / passkey
  const registerSecurityKey = () => setReauth({
    title: t('spg_key_add_title'),
    confirmLabel: t('spg_next'),
    run: async (reauth) => {
      setKeyBusy(true);
      try {
        const accountEmail = email ?? profile?.email ?? '';
        const options = await authFetch<unknown>('/auth/mfa/webauthn/register/start', {
          method: 'POST', body: withReauth(reauth, { email: accountEmail }),
        });
        let response: Record<string, unknown>;
        try {
          response = await webauthnRegister(options);
        } catch (err) {
          throw new Error(webauthnErrorMessage(err));
        }
        await authFetch<{ ok: boolean }>('/auth/mfa/webauthn/register/finish', {
          // the start already re-authenticated; finish checks the registration challenge
          method: 'POST', body: JSON.stringify({ response, name: keyName.trim() || t('spg_key_default_name') }),
        });
        toast.success(t('spg_key_registered'));
        invalidateStatus();
      } finally {
        setKeyBusy(false);
      }
    },
  });

  // OTP digit helpers
  const handleDigitChange = (i: number, val: string) => {
    const digit = val.replace(/\D/g, '').slice(-1);
    const next = [...confirmDigits];
    next[i] = digit;
    setConfirmDigits(next);
    if (digit && i < 5) digitRefs.current[i + 1]?.focus();
  };
  const handleDigitKeyDown = (i: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace' && !confirmDigits[i] && i > 0) digitRefs.current[i - 1]?.focus();
  };
  const handleDigitPaste = (e: React.ClipboardEvent) => {
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
    if (pasted.length === 6) { e.preventDefault(); setConfirmDigits(pasted.split('')); digitRefs.current[5]?.focus(); }
  };

  const copySecret = () => {
    if (setupData?.secret) {
      copyToClipboard(setupData.secret)
        .then(() => toast.success(t('spg_secret_copied')))
        .catch(() => toast.error(t('spg_copy_failed')));
    }
  };
  const copyBackupCodes = () => {
    if (backupCodes) {
      copyToClipboard(backupCodes.join('\n'))
        .then(() => toast.success(t('spg_backup_copied')))
        .catch(() => toast.error(t('spg_copy_failed')));
    }
  };

  return (
    <div className="space-y-5 max-w-lg">
      {!enrolmentOnly && <SectionTitle title={t('set_mfa_title')} desc={t('set_mfa_desc')} />}

      {/* App passwords (link stays) */}
      {!enrolmentOnly && (
      <div className="bg-surface-2 border border-line rounded-lg p-4">
        <div className="flex items-center gap-2 mb-2">
          <Key size={15} className="text-fg-subtle" aria-hidden="true" />
          <span className="text-sm font-medium">{t('app_passwords')}</span>
        </div>
        <p className="text-xs text-fg-subtle mb-3">{t('spg_app_pw_card_desc')}</p>
        {/* In-app section (the old link opened the raw /auth/app-passwords JSON API, which needs a header token) */}
        <Link to="/settings#appPasswords" className="btn-secondary text-xs">
          {t('spg_app_pw_manage')}
        </Link>
      </div>
      )}

      {/* ── 2FA card ── */}
      <div className="bg-surface-2 border border-line rounded-lg p-4 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Shield size={15} className="text-fg-subtle" aria-hidden="true" />
            <span className="text-sm font-medium">{t('spg_totp_title')}</span>
          </div>
          {statusLoading ? (
            <Loader2 size={14} className="animate-spin text-fg-subtle" role="status" aria-label={t('state_loading')} />
          ) : mfaStatus?.totpEnabled ? (
            <span className="flex items-center gap-1 text-xs font-medium text-success-fg bg-success-bg px-2 py-0.5 rounded-full">
              <ShieldCheck size={12} aria-hidden="true" /> {t('spg_active')}
            </span>
          ) : (
            <span className="flex items-center gap-1 text-xs font-medium text-fg-subtle bg-surface-3 px-2 py-0.5 rounded-full">
              <ShieldOff size={12} aria-hidden="true" /> {t('spg_inactive')}
            </span>
          )}
        </div>

        {/* 10.6: policy "off" — no setup offered */}
        {!enrolmentOffered && !mfaStatus?.totpEnabled && totpStep === 'idle' && (
          <p className="text-xs text-fg-subtle">{t('mfa_not_offered')}</p>
        )}

        {/* ── Status: inactive → start setup ── */}
        {enrolmentOffered && !mfaStatus?.totpEnabled && totpStep === 'idle' && (
          <>
            <p className="text-xs text-fg-subtle">{t('spg_totp_intro')}</p>
            {confirmError && (
              <p className="text-xs text-danger-fg flex items-center gap-1">
                <AlertTriangle size={12} className="shrink-0" /> {confirmError}
              </p>
            )}
            <button
              onClick={() => { setConfirmError(''); startTotpSetup(); }}
              className="btn-primary text-xs flex items-center gap-1.5"
            >
              <ShieldCheck size={13} aria-hidden="true" />
              {t('spg_totp_setup')}
            </button>
          </>
        )}

        {/* ── Step 1: Show QR code ── */}
        {totpStep === 'setup' && setupData && (
          <div className="space-y-3">
            {setupData.replacedPending && (
              <p role="alert" className="text-xs text-warning-fg flex items-center gap-1">
                <AlertTriangle size={12} className="shrink-0" /> {t('totp_setup_replaced_pending')}
              </p>
            )}
            <p className="text-xs text-fg-muted font-medium">{t('spg_totp_step1')}</p>
            <div className="flex justify-center">
              <img src={setupData.qrCodeDataUrl} alt={t('spg_totp_qr_alt')} className="w-40 h-40 border border-line rounded" />
            </div>
            <div>
              <p className="text-xs text-fg-subtle mb-1">{t('spg_totp_manual')}</p>
              <div className="flex items-center gap-2 bg-surface border border-line rounded px-3 py-1.5">
                <code className="text-xs font-mono text-fg-muted flex-1 select-all break-all">{setupData.secret}</code>
                <button aria-label={t('spg_totp_copy_secret')} title={t('spg_totp_copy_secret')} onClick={copySecret} className="text-fg-subtle hover:text-fg-muted shrink-0">
                  <Copy size={13} />
                </button>
              </div>
            </div>
            <button
              onClick={() => { setTotpStep('confirm'); setTimeout(() => digitRefs.current[0]?.focus(), 50); }}
              className="btn-primary text-xs"
            >
              {t('spg_totp_to_code')}
            </button>
          </div>
        )}

        {/* ── Step 2: Confirm code ── */}
        {totpStep === 'confirm' && (
          <div className="space-y-3">
            <p className="text-xs text-fg-muted font-medium">{t('spg_totp_step2')}</p>
            <div className="flex gap-2" onPaste={handleDigitPaste}>
              {confirmDigits.map((d, i) => (
                <input
                  key={i}
                  ref={(el) => { digitRefs.current[i] = el; }}
                  type="text"
                  inputMode="numeric"
                  maxLength={1}
                  aria-label={fmt(t('spg_totp_digit'), { n: String(i + 1) })}
                  value={d}
                  onChange={(e) => handleDigitChange(i, e.target.value)}
                  onKeyDown={(e) => handleDigitKeyDown(i, e)}
                  className="w-9 h-11 text-center text-lg font-semibold tabular-nums border-2 border-line-strong rounded-lg focus:outline-none focus:border-accent-fg focus-visible:ring-2 focus-visible:ring-accent-fg transition-colors"
                  style={{ borderColor: d ? 'var(--color-accent)' : undefined }}
                />
              ))}
            </div>
            {confirmError && (
              <p role="alert" className="text-xs text-danger-fg flex items-center gap-1">
                <AlertTriangle size={12} className="shrink-0" /> {confirmError}
              </p>
            )}
            <div className="flex gap-2">
              <button
                onClick={() => confirmMutation.mutate(confirmDigits.join(''))}
                disabled={confirmMutation.isPending || confirmDigits.join('').length < 6}
                className="btn-primary text-xs flex items-center gap-1.5"
              >
                {confirmMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                {t('spg_confirm')}
              </button>
              <button onClick={() => { setTotpStep('setup'); setConfirmError(''); setConfirmDigits(['', '', '', '', '', '']); }}
                className="btn-secondary text-xs">
                {t('spg_back')}
              </button>
            </div>
          </div>
        )}

        {/* ── Step 3: Success + backup codes ── */}
        {totpStep === 'done' && backupCodes && (
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-success-fg text-sm font-medium">
              <ShieldCheck size={16} aria-hidden="true" /> {t('spg_totp_enabled')}
            </div>
            <div>
              <p className="text-xs text-fg-muted font-medium mb-1">{t('spg_backup_codes_label')}</p>
              <p className="text-xs text-fg-subtle mb-2">{t('spg_backup_codes_hint')}</p>
              <div className="grid grid-cols-2 gap-1 bg-surface border border-line rounded p-3 font-mono text-xs">
                {backupCodes.map((c, i) => <span key={i} className="text-fg-muted">{c}</span>)}
              </div>
              <button onClick={copyBackupCodes} className="mt-2 flex items-center gap-1 text-xs text-fg-subtle hover:text-fg-muted">
                <Copy size={11} aria-hidden="true" /> {t('spg_copy_all')}
              </button>
            </div>
            <button onClick={() => setTotpStep('idle')} className="btn-secondary text-xs">{t('spg_done')}</button>
          </div>
        )}

        {/* ── Active: management ── */}
        {mfaStatus?.totpEnabled && totpStep === 'idle' && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3 text-xs text-fg-muted">
              <div className="bg-surface border border-line rounded p-2 text-center">
                <p className="font-semibold text-base text-fg">{mfaStatus.backupCodesCount}</p>
                <p>{t('spg_backup_remaining')}</p>
              </div>
            </div>
            <div className="flex gap-2 flex-wrap">
              <button
                onClick={regenerateBackupCodes}
                className="btn-secondary text-xs flex items-center gap-1.5"
              >
                <RefreshCw size={12} aria-hidden="true" />
                {t('spg_backup_regen')}
              </button>
              <button
                onClick={disableTotp}
                className="text-xs flex items-center gap-1.5 px-3 py-1.5 border border-danger-line text-danger-fg rounded hover:bg-danger-bg disabled:opacity-50"
              >
                <ShieldOff size={12} aria-hidden="true" />
                {t('spg_totp_disable')}
              </button>
            </div>
            {regenCodes && (
              <div>
                <p className="text-xs text-fg-muted font-medium mb-1">{t('spg_backup_new')}</p>
                <div className="grid grid-cols-2 gap-1 bg-surface border border-line rounded p-3 font-mono text-xs">
                  {regenCodes.map((c, i) => <span key={i} className="text-fg-muted">{c}</span>)}
                </div>
                <button
                  onClick={() => {
                    copyToClipboard(regenCodes.join('\n'))
                      .then(() => toast.success(t('spg_copied')))
                      .catch(() => toast.error(t('spg_copy_failed')));
                  }}
                  className="mt-1 flex items-center gap-1 text-xs text-fg-subtle hover:text-fg-muted"
                >
                  <Copy size={11} aria-hidden="true" /> {t('spg_copy_all')}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* ── Security keys (WebAuthn / passkeys) ── */}
      <div className="bg-surface-2 border border-line rounded-lg p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Key size={15} className="text-fg-subtle" aria-hidden="true" />
            <span className="text-sm font-medium">{t('spg_keys_title')}</span>
          </div>
          {!statusLoading && (
            <span className="text-xs font-medium text-fg-muted bg-surface-3 px-2 py-0.5 rounded-full">
              {fmt(t('spg_keys_count'), { n: String(mfaStatus?.securityKeyCount ?? mfaStatus?.webauthnCount ?? 0) })}
            </span>
          )}
        </div>
        <p className="text-xs text-fg-subtle">{t('spg_keys_desc')}</p>
        {!enrolmentOffered ? (
          <p className="text-xs text-fg-subtle">{t('mfa_not_offered')}</p>
        ) : webauthnSupported() ? (
          <div className="flex items-center gap-2 flex-wrap">
            <input
              value={keyName}
              onChange={(e) => setKeyName(e.target.value.slice(0, 60))}
              aria-label={t('spg_key_name_label')}
              className="input text-xs flex-1 min-w-[11.4286rem]"
              placeholder={t('spg_key_name_placeholder')}
            />
            <button
              onClick={registerSecurityKey}
              disabled={keyBusy}
              className="btn-primary text-xs flex items-center gap-1.5 disabled:opacity-50"
            >
              {keyBusy ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Key size={12} aria-hidden="true" />}
              {t('spg_key_add')}
            </button>
          </div>
        ) : (
          <p className="text-xs text-warning-fg">{t('spg_webauthn_unsupported')}</p>
        )}
      </div>

      {/* 10.6: passkeys (also on the mandatory enrolment page — a passkey is a second factor) */}
      <PasskeysPanel enrolmentOnly={enrolmentOnly} />

      {/* 10.6: external recovery address for "Passwort vergessen?" — 10.12: sessions, devices,
          S/MIME and the access log moved to "Sitzungen & Inaktivität" and "Sicherheit" */}
      {!enrolmentOnly && (
      <div className="border-t border-line pt-6">
        <RecoveryEmailPanel />
      </div>
      )}

      {reauth && (
        <PasswordPromptDialog
          title={reauth.title}
          confirmLabel={reauth.confirmLabel}
          allowPassword={choices.password}
          allowMfaCode={choices.mfaCode}
          onPasskey={choices.passkey ? async () => {
            // 10.14.0: like the passkeys panel — a passkey assertion confirms the change
            const opts = await reauthOptions();
            let response: unknown;
            try {
              response = await webauthnAuthenticate(opts.publicKey);
            } catch (err) {
              throw new Error(webauthnErrorMessage(err));
            }
            await reauth.run({ webauthnFlowId: opts.flowId, webauthnResponse: response });
          } : undefined}
          onConfirm={(secret, kind) => reauth.run(reauthBodyOf(secret, kind))}
          onClose={() => setReauth(null)}
        />
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// APP PASSWORDS SECTION (uses authFetch from SecuritySection)
// ═══════════════════════════════════════════════════════════════════════════════
function AppPasswordsSection() {
  const t = useT();
  const regional = useRegional();
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [createdPw, setCreatedPw] = useState<{ name: string; password: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const { data: list = [], isLoading } = useQuery({
    queryKey: ['app-passwords'],
    queryFn: () => authFetch<AppPassword[]>('/auth/app-passwords'),
  });

  // v8.1: creating an app password needs re-authentication (current password or
  // an authenticator/backup code); the dialog shows server errors and stays open.
  const [reauthFor, setReauthFor] = useState<string | null>(null);
  const createWithReauth = async (secret: string, kind: ReauthKind) => {
    const name = reauthFor ?? '';
    const data = await authFetch<{ id: string; password: string }>('/auth/app-passwords', {
      method: 'POST',
      body: JSON.stringify(kind === 'mfa' ? { name, mfaCode: secret } : { name, currentPassword: secret }),
    });
    qc.invalidateQueries({ queryKey: ['app-passwords'] });
    setCreatedPw({ name, password: data.password });
    setCreating(false);
    setNewName('');
  };
  const startCreate = () => { if (newName.trim()) setReauthFor(newName.trim()); };

  const deleteMutation = useMutation({
    mutationFn: (id: string) => authFetch(`/auth/app-passwords/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['app-passwords'] });
      toast.success(t('spg_app_pw_revoked'));
    },
    onError: (e: Error) => toast.error(e.message || t('spg_app_pw_revoke_failed')),
  });

  const copyPw = async () => {
    if (!createdPw) return;
    try {
      await copyToClipboard(createdPw.password);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      toast.error(t('spg_app_pw_copy_failed'));
    }
  };

  return (
    <section>
      <div className="flex items-start justify-between gap-3 mb-1">
        <h2 className="text-lg font-semibold text-fg">{t('app_passwords')}</h2>
        {!createdPw && (
          <button onClick={() => setCreating(true)} className="btn-primary text-sm">
            <Plus size={14} aria-hidden="true" /> {t('app_password_create')}
          </button>
        )}
      </div>
      <p className="text-sm text-fg-muted mb-6 max-w-lg">{t('app_passwords_help')}</p>

      {/* "Here is your new password" — shown once */}
      {createdPw && (
        <div className="mb-6 border-2 border-accent rounded-md p-4 bg-accent/5 animate-fly-in origin-top">
          <div className="flex items-start gap-2 mb-3">
            <AlertCircle size={18} className="text-accent-fg shrink-0 mt-0.5" />
            <div className="flex-1">
              <p className="text-sm font-medium text-fg">„{createdPw.name}"</p>
              <p className="text-xs text-fg-muted mt-0.5">{t('spg_app_pw_show_once')}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 bg-surface border border-line rounded p-3">
            <code className="flex-1 font-mono text-sm tracking-wider text-fg select-all">
              {createdPw.password}
            </code>
            <button
              onClick={copyPw}
              className="btn-secondary text-xs whitespace-nowrap"
            >
              {copied ? <><Check size={12} className="text-success-fg" /> {t('app_password_copied')}</> : <><Copy size={12} /> {t('app_password_copy')}</>}
            </button>
          </div>
          <div className="mt-3 flex justify-end">
            <button onClick={() => setCreatedPw(null)} className="btn-primary text-xs">
              <Check size={12} /> {t('app_password_done')}
            </button>
          </div>
        </div>
      )}

      {/* Inline editor for new passwords */}
      {creating && !createdPw && (
        <div className="mb-4 border border-line rounded-md p-4 bg-info-bg/40 animate-fly-in origin-top">
          <label htmlFor="app-password-name" className="block text-sm font-medium text-fg-muted mb-1">{t('spg_app_pw_name_label')}</label>
          <input
            id="app-password-name"
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            autoFocus
            placeholder={t('spg_app_pw_placeholder')}
            className="input text-sm"
            onKeyDown={(e) => {
              if (e.key === 'Enter') startCreate();
              if (e.key === 'Escape') { setCreating(false); setNewName(''); }
            }}
          />
          <div className="mt-3 flex items-center gap-2 justify-end">
            <button onClick={() => { setCreating(false); setNewName(''); }} className="btn-ghost text-xs">
              <XIcon size={13} aria-hidden="true" /> {t('cancel')}
            </button>
            <button
              onClick={startCreate}
              disabled={!newName.trim() || reauthFor !== null}
              className="btn-primary text-xs"
            >
              {reauthFor !== null ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Check size={13} aria-hidden="true" />}
              {t('spg_create')}
            </button>
          </div>
        </div>
      )}

      {reauthFor !== null && (
        <PasswordPromptDialog
          title={t('spg_app_pw_reauth_title')}
          confirmLabel={t('spg_create')}
          description={t('spg_app_pw_reauth_desc')}
          allowMfaCode
          onConfirm={createWithReauth}
          onClose={() => setReauthFor(null)}
        />
      )}

      {/* List */}
      <div className="border border-line rounded-md divide-y divide-line bg-surface">
        <div className="px-4 py-2 text-xs font-medium text-fg-subtle bg-surface-2 rounded-t-md">
          {t('spg_app_pw_list_head')}
        </div>
        {isLoading ? (
          <SkeletonRows rows={2} label={t('state_loading')} />
        ) : list.length === 0 ? (
          <div className="px-4 py-6 text-sm text-fg-subtle text-center">{t('app_password_empty')}</div>
        ) : (
          list.map((ap) => (
            <div key={ap.id} className="px-4 py-2.5 flex items-center gap-3 group hover:bg-surface-2 transition-colors">
              <Smartphone size={16} className="text-fg-subtle shrink-0" aria-hidden="true" />
              <div className="flex-1 min-w-0">
                <p className="text-sm text-fg truncate" title={ap.name}>{ap.name}</p>
                <p className="text-xs text-fg-subtle">
                  {t('app_password_created')}: {formatDateTime(new Date(ap.createdAt), regional)}
                  {' · '}
                  {ap.lastUsedAt
                    ? `${t('app_password_last_used')}: ${formatDateTime(new Date(ap.lastUsedAt), regional)}`
                    : t('app_password_never_used')}
                </p>
              </div>
              <button
                onClick={async () => {
                  if (await confirmDialog({ title: t('confirm_app_pw_revoke_title'), message: t('confirm_app_pw_revoke_body'), confirmLabel: t('confirm_revoke') })) deleteMutation.mutate(ap.id);
                }}
                className="p-1.5 rounded text-fg-subtle hover:text-danger-fg hover:bg-danger-bg transition-all active:scale-90 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100"
                title={t('app_password_revoke')} aria-label={t('app_password_revoke')}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))
        )}
      </div>
    </section>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// CATEGORIES SECTION
// ═══════════════════════════════════════════════════════════════════════════════
function CategoriesSection() {
  const t = useT();
  const qc = useQueryClient();
  const { data: categories = [], isLoading } = useQuery({
    queryKey: ['categories'],
    queryFn: () => api.get<Category[]>('/categories'),
  });

  const [editing, setEditing] = useState<Category | null>(null);
  const [creating, setCreating] = useState(false);

  const createMutation = useMutation({
    mutationFn: (body: { name: string; color: string }) =>
      api.post<Category>('/categories', body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['categories'] });
      toast.success(t('spg_category_created'));
      setCreating(false);
    },
    onError: (e: Error) => toast.error(e.message || t('spg_error')),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Partial<Category> }) =>
      api.patch(`/categories/${id}`, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['categories'] });
      setEditing(null);
    },
    onError: (e: Error) => toast.error(e.message || t('spg_error')),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.delete(`/categories/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['categories'] });
      qc.invalidateQueries({ queryKey: ['messages'] });
      toast.success(t('spg_category_deleted'));
    },
    onError: (e: Error) => toast.error(e.message || t('spg_error')),
  });

  return (
    <section>
      <div className="flex items-start justify-between gap-3 mb-1">
        <h2 className="text-lg font-semibold text-fg">{t('categories')}</h2>
        <button
          onClick={() => setCreating(true)}
          className="btn-primary text-sm"
        >
          <Plus size={14} aria-hidden="true" /> {t('new_category')}
        </button>
      </div>
      <p className="text-sm text-fg-muted mb-6 max-w-lg">{t('categories_help')}</p>

      {/* List */}
      <div className="border border-line rounded-md divide-y divide-line bg-surface">
        <div className="px-4 py-2 text-xs font-medium text-fg-subtle bg-surface-2 rounded-t-md">
          {t('category_name')}
        </div>
        {isLoading ? (
          <SkeletonRows rows={3} label={t('state_loading')} />
        ) : categories.length === 0 && !creating ? (
          <div className="px-4 py-6 text-sm text-fg-subtle text-center">{t('no_categories')}</div>
        ) : (
          <>
            {categories.map((cat) =>
              editing?.id === cat.id ? (
                <CategoryEditRow
                  key={cat.id}
                  initial={cat}
                  onCancel={() => setEditing(null)}
                  onSave={(body) => updateMutation.mutate({ id: cat.id, body })}
                />
              ) : (
                <CategoryRow
                  key={cat.id}
                  cat={cat}
                  onEdit={() => setEditing(cat)}
                  onDelete={async () => {
                    if (await confirmDialog({ title: fmt(t('confirm_category_delete_title'), { name: cat.name }), message: t('confirm_category_delete_body'), confirmLabel: t('confirm_delete') })) {
                      deleteMutation.mutate(cat.id);
                    }
                  }}
                  onToggleFavorite={() => updateMutation.mutate({ id: cat.id, body: { isFavorite: !cat.isFavorite } })}
                />
              )
            )}
            {creating && (
              <CategoryEditRow
                initial={{ id: '', name: '', color: CATEGORY_PALETTE[10]! }}
                onCancel={() => setCreating(false)}
                onSave={(body) => createMutation.mutate({ name: body.name!, color: body.color! })}
              />
            )}
          </>
        )}
      </div>
    </section>
  );
}

function CategoryRow({
  cat, onEdit, onDelete, onToggleFavorite,
}: {
  cat: Category;
  onEdit: () => void;
  onDelete: () => void;
  onToggleFavorite: () => void;
}) {
  const t = useT();
  return (
    <div className="px-4 py-2.5 flex items-center gap-3 group hover:bg-surface-2 transition-colors">
      <Tag size={16} style={{ color: cat.color, fill: `${cat.color}33` }} className="shrink-0" aria-hidden="true" />
      <span className="flex-1 text-sm text-fg truncate" title={cat.name}>{cat.name}</span>
      <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
        <button aria-label={t('spg_favorite')} aria-pressed={!!cat.isFavorite}
          onClick={onToggleFavorite}
          className="p-1.5 rounded text-fg-subtle hover:text-warning-fg hover:bg-surface-2 transition-all active:scale-90"
          title={t('spg_favorite')}
        >
          <Star size={14} className={cat.isFavorite ? 'fill-warning-fg text-warning-fg' : ''} aria-hidden="true" />
        </button>
        <button aria-label={t('edit')} onClick={onEdit} className="p-1.5 rounded text-fg-subtle hover:text-fg-muted hover:bg-surface-2 transition-all active:scale-90" title={t('edit')}>
          <Pencil size={14} aria-hidden="true" />
        </button>
        <button aria-label={t('delete')} onClick={onDelete} className="p-1.5 rounded text-fg-subtle hover:text-danger-fg hover:bg-danger-bg transition-all active:scale-90" title={t('delete')}>
          <Trash2 size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function CategoryEditRow({
  initial, onCancel, onSave,
}: {
  initial: { id: string; name: string; color: string };
  onCancel: () => void;
  onSave: (body: { name?: string; color?: string }) => void;
}) {
  const t = useT();
  const [name, setName]   = useState(initial.name);
  const [color, setColor] = useState(initial.color);

  return (
    <div className="px-4 py-3 bg-info-bg/40">
      <div className="flex items-center gap-3 mb-3">
        <Tag size={16} style={{ color, fill: `${color}33` }} className="shrink-0" aria-hidden="true" />
        <input
          type="text"
          aria-label={t('category_name')}
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoFocus
          placeholder={t('spg_category_placeholder')}
          className="input flex-1 text-sm"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && name.trim()) onSave({ name: name.trim(), color });
            if (e.key === 'Escape') onCancel();
          }}
        />
      </div>
      <div className="flex flex-wrap gap-1.5 mb-3">
        {CATEGORY_PALETTE.map((c) => (
          <button
            key={c}
            onClick={() => setColor(c)}
            className={`w-6 h-6 rounded-full transition-all duration-150 ${color === c ? 'ring-2 ring-offset-2 ring-line-strong' : ''}`}
            style={{ backgroundColor: c }}
            aria-label={fmt(t('spg_color'), { color: c })}
            aria-pressed={color === c}
          />
        ))}
      </div>
      <div className="flex items-center gap-2 justify-end">
        <button onClick={onCancel} className="btn-ghost text-xs">
          <XIcon size={13} aria-hidden="true" /> {t('cancel')}
        </button>
        <button
          onClick={() => name.trim() && onSave({ name: name.trim(), color })}
          disabled={!name.trim()}
          className="btn-primary text-xs"
        >
          <Check size={13} aria-hidden="true" /> {t('save')}
        </button>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// LANGUAGE SECTION
// ═══════════════════════════════════════════════════════════════════════════════
function LanguageSection() {
  const t = useT();
  const { lang, pending, setPending, applyPending } = useLanguageStore();
  const dirty = pending !== lang;

  return (
    <section className="space-y-5">
      <SectionTitle title={t('section_language')} desc={t('lang_help')} />

      <div className="space-y-2" role="radiogroup" aria-label={t('section_language')}>
        {LANGS.map(({ code, flag, nameKey }) => {
          const selected = pending === code;
          return (
            <button
              key={code}
              role="radio"
              aria-checked={selected}
              onClick={() => setPending(code)}
              className={`w-full flex items-center gap-3 px-4 py-3 rounded-md border text-left transition-colors ${
                selected
                  ? 'border-accent bg-accent/5 text-fg'
                  : 'border-line hover:border-line-strong text-fg-muted'
              }`}
            >
              <span className="text-2xl" aria-hidden="true">{flag}</span>
              <span className="flex-1 font-medium">{t(nameKey)}</span>
              {selected && <Check size={18} className="text-accent-fg" aria-hidden="true" />}
            </button>
          );
        })}
      </div>

      <SaveBar dirty={dirty} pending={false} disabled={!dirty} onSave={() => { applyPending(); toast.success(t('lang_changed')); }}>
        {dirty && (
          <button type="button" onClick={() => setPending(lang)} className="btn-ghost">{t('cancel')}</button>
        )}
      </SaveBar>
    </section>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// INACTIVITY TIMEOUT — personal override of the global value
// ═══════════════════════════════════════════════════════════════════════════════
function InactivitySection() {
  interface Prefs { inactivityTimeoutMinutes: number | null; inactivityTimeoutMinutesGlobal: number }
  const t = useT();
  const qc = useQueryClient();
  const prefsQuery = useQuery<Prefs>({
    queryKey: ['user-preferences'],
    queryFn: () => api.get<Prefs>('/user/preferences'),
  });
  const { data } = prefsQuery;

  const [localVal, setLocalVal] = useState<string>('');
  const [usePersonal, setUsePersonal] = useState(false);

  useEffect(() => {
    if (!data) return;
    const personal = data.inactivityTimeoutMinutes;
    setUsePersonal(personal !== null);
    setLocalVal(personal !== null ? String(personal) : String(data.inactivityTimeoutMinutesGlobal));
  }, [data]);

  const saveMutation = useMutation({
    mutationFn: (val: number | null) => api.put('/user/preferences', { inactivityTimeoutMinutes: val }),
    onSuccess: () => {
      toast.success(t('set_saved'));
      void qc.invalidateQueries({ queryKey: ['user-preferences'] });
    },
    onError: () => toast.error(t('set_save_failed')),
  });

  const globalVal = data?.inactivityTimeoutMinutesGlobal ?? 30;

  const QUICK = [
    { label: t('set_inact_off'), value: 0 },
    { label: '5 min', value: 5 },
    { label: '15 min', value: 15 },
    { label: '30 min', value: 30 },
    { label: '1 h', value: 60 },
    { label: '2 h', value: 120 },
  ];

  const numVal = parseInt(localVal, 10);
  const isValid = !Number.isNaN(numVal) && numVal >= 0 && numVal <= 1440;
  const saved = data?.inactivityTimeoutMinutes ?? null;
  const dirty = data !== undefined && (usePersonal !== (saved !== null) || (usePersonal && numVal !== saved));

  function handleSave() {
    if (!isValid) return;
    saveMutation.mutate(usePersonal ? numVal : null); // null = use the server setting
  }

  if (prefsQuery.isLoading) return <SkeletonRows rows={3} label={t('state_loading')} />;
  if (prefsQuery.isError) return <QueryState view="error" onRetry={() => { void prefsQuery.refetch(); }} emptyText="" />;

  return (
    <section className="space-y-6">
      <SectionTitle title={t('set_inact_title')} desc={t('set_inact_desc')} />

      <div className="bg-info-bg border border-info-line rounded-lg px-4 py-3 text-sm text-accent-fg">
        <span className="font-medium">{t('set_inact_global')}</span>{' '}
        {globalVal === 0 ? t('set_inact_off') : fmt(t('set_inact_minutes'), { n: globalVal })}
      </div>

      <div className="space-y-3">
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={usePersonal}
            onChange={(e) => {
              setUsePersonal(e.target.checked);
              if (!e.target.checked) setLocalVal(String(globalVal));
            }}
            className="h-4 w-4 rounded border-line-strong text-accent-fg focus:ring-accent-fg"
          />
          <span className="text-sm font-medium text-fg-muted">{t('set_inact_personal')}</span>
        </label>

        {usePersonal && (
          <div className="space-y-3 pl-6">
            <div className="flex items-center gap-3">
              <input
                id="inactivity-minutes"
                type="number"
                value={localVal}
                onChange={(e) => setLocalVal(e.target.value)}
                min={0}
                max={1440}
                className="input w-24"
              />
              <label htmlFor="inactivity-minutes" className="text-sm text-fg-subtle">{t('set_inact_unit')}</label>
            </div>

            <div className="flex flex-wrap gap-2">
              {QUICK.map(({ label, value }) => (
                <button
                  key={value}
                  aria-pressed={numVal === value}
                  onClick={() => setLocalVal(String(value))}
                  className={`px-3 py-1 text-xs rounded-full border transition-colors ${
                    numVal === value
                      ? 'bg-accent text-white border-accent'
                      : 'border-line-strong text-fg-muted hover:border-accent hover:text-accent-fg'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {isValid && numVal > 0 && numVal < 5 && (
              <p className="text-xs text-warning-fg">{t('set_inact_short')}</p>
            )}
          </div>
        )}
      </div>

      <SaveBar dirty={dirty} pending={saveMutation.isPending} disabled={usePersonal && !isValid} onSave={handleSave}>
        {saved !== null && (
          <button
            type="button"
            onClick={() => { setUsePersonal(false); setLocalVal(String(globalVal)); saveMutation.mutate(null); }}
            className="btn-ghost"
          >
            {t('set_inact_reset')}
          </button>
        )}
      </SaveBar>
    </section>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// NAVIGATION
// ═══════════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════════
// VIEW
// ═══════════════════════════════════════════════════════════════════════════════
function ViewSection() {
  const t = useT();
  const { density, setDensity, readingPane, setReadingPane, groupByConversation, setGroupByConversation } = useUiPrefs();

  const paneOptions: { value: ReadingPane; label: TranslationKey; desc: TranslationKey; Icon: React.ElementType }[] = [
    { value: 'right',  label: 'set_view_pane_right',  desc: 'set_view_pane_right_desc',  Icon: PanelRight  },
    { value: 'bottom', label: 'set_view_pane_bottom', desc: 'set_view_pane_bottom_desc', Icon: PanelBottom },
    { value: 'off',    label: 'set_view_pane_off',    desc: 'set_view_pane_off_desc',    Icon: EyeOff      },
  ];

  const densityOptions: { value: Density; label: TranslationKey; desc: TranslationKey }[] = [
    { value: 'compact',     label: 'set_view_compact',     desc: 'set_view_compact_desc' },
    { value: 'normal',      label: 'set_view_normal',      desc: 'set_view_normal_desc' },
    { value: 'comfortable', label: 'set_view_comfortable', desc: 'set_view_comfortable_desc' },
  ];

  return (
    <section className="space-y-8">
      <SectionTitle title={t('set_nav_reading')} desc={t('set_view_desc')} />

      {/* ── Reading pane ────────────────────────────────────────────────────── */}
      <fieldset className="border-0 p-0 m-0 min-w-0">
        <legend className="text-sm font-semibold text-fg mb-3 flex items-center gap-2">
          <Layout size={15} className="text-fg-subtle" aria-hidden="true" />
          {t('set_view_pane')}
        </legend>
        <div className="space-y-2">
          {paneOptions.map(({ value, label, desc, Icon }) => (
            <label
              key={value}
              className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                readingPane === value
                  ? 'border-accent bg-accent/5'
                  : 'border-line hover:border-line-strong hover:bg-surface-2'
              }`}
            >
              <input
                type="radio"
                name="readingPane"
                value={value}
                checked={readingPane === value}
                onChange={() => setReadingPane(value)}
                className="text-accent-fg focus:ring-accent-fg"
              />
              <Icon size={16} className={readingPane === value ? 'text-accent-fg' : 'text-fg-subtle'} aria-hidden="true" />
              <div className="flex-1">
                <div className="text-sm font-medium text-fg">{t(label)}</div>
                <div className="text-xs text-fg-subtle">{t(desc)}</div>
              </div>
              {readingPane === value && <Check size={14} className="text-accent-fg shrink-0" aria-hidden="true" />}
            </label>
          ))}
        </div>
      </fieldset>

      {/* ── Message density ──────────────────────────────────────────────────── */}
      <fieldset className="border-0 p-0 m-0 min-w-0">
        <legend className="text-sm font-semibold text-fg mb-3 flex items-center gap-2">
          <Rows3 size={15} className="text-fg-subtle" aria-hidden="true" />
          {t('set_view_density')}
        </legend>
        <div className="space-y-2">
          {densityOptions.map(({ value, label, desc }) => (
            <label
              key={value}
              className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                density === value
                  ? 'border-accent bg-accent/5'
                  : 'border-line hover:border-line-strong hover:bg-surface-2'
              }`}
            >
              <input
                type="radio"
                name="density"
                value={value}
                checked={density === value}
                onChange={() => setDensity(value)}
                className="text-accent-fg focus:ring-accent-fg"
              />
              <div className="flex-1">
                <div className="text-sm font-medium text-fg">{t(label)}</div>
                <div className="text-xs text-fg-subtle">{t(desc)}</div>
              </div>
              {density === value && <Check size={14} className="text-accent-fg shrink-0" aria-hidden="true" />}
            </label>
          ))}
        </div>
      </fieldset>

      {/* ── Conversation view ────────────────────────────────────────────────── */}
      <div>
        <h3 className="text-sm font-semibold text-fg mb-3">{t('set_view_conversations')}</h3>
        <Toggle
          checked={groupByConversation}
          onChange={setGroupByConversation}
          label={t('set_view_group')}
        />
        <p className="text-xs text-fg-subtle mt-2 ml-14">{t('set_view_group_desc')}</p>
      </div>

      {/* ── 9.4: sort order ─────────────────────────────────────────────────── */}
      <MailSortSettings />

      {/* ── Keyboard shortcuts + undo send ───────────────────────────────────── */}
      <ViewKeyboardSettings />
    </section>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// RETENTION POLICIES — read-only overview of the PERSONAL tags
// ═══════════════════════════════════════════════════════════════════════════════
function RetentionSection() {
  const t = useT();
  const tagsQuery = useQuery({
    queryKey: ['retention-tags'],
    queryFn: () => api.get<RetentionTagDto[]>('/retention-tags'),
  });
  const tags = tagsQuery.data ?? [];
  const view = queryView(tagsQuery, tags.length);

  const actionLabel = (a: RetentionTagDto['action']): string => {
    switch (a) {
      case 'MOVE_TO_ARCHIVE':              return t('retention_action_archive');
      case 'DELETE_AND_ALLOW_RECOVERY':    return t('retention_action_delete_recover');
      case 'PERMANENTLY_DELETE':           return t('retention_action_delete_permanent');
      case 'MARK_AS_PAST_RETENTION_LIMIT': return t('retention_action_mark');
    }
  };

  return (
    <section className="space-y-5">
      <SectionTitle title={t('retention_section_title')} desc={t('retention_section_desc')} />

      <div className="border border-line rounded-md divide-y divide-line bg-surface flex flex-col">
        {view !== 'data' ? (
          <QueryState view={view} onRetry={() => { void tagsQuery.refetch(); }} emptyText={t('retention_no_tags')} rows={3} />
        ) : (
          tags.map((tg) => (
            <div key={tg.id} className="px-4 py-3 flex items-center gap-3">
              <Clock size={16} className="shrink-0 text-fg-subtle" aria-hidden="true" />
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium text-fg truncate" title={tg.name}>{tg.name}</div>
                {tg.description && (
                  <div className="text-xs text-fg-subtle truncate" title={tg.description}>{tg.description}</div>
                )}
              </div>
              <div className="shrink-0 text-xs text-fg-muted tabular-nums">
                {tg.retentionDays} {t('retention_days')}
              </div>
              <div className="shrink-0 text-xs text-fg-subtle w-44 text-right truncate">
                {actionLabel(tg.action)}
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// DEVICES & PROGRAMS (former "Externe Clients") — neutral setup data per protocol
// ═══════════════════════════════════════════════════════════════════════════════

// 9.4: only protocols switched on for the account — `protocols` lists them, the
// setup data of a protocol that is off is null (lib/externalClients.ts).
interface ClientConfig {
  user: { email: string; displayName: string };
  requiresAppPassword: boolean;
  protocols?: ClientProtocols;
  mail: {
    imap: { host: string; port: number; ssl: boolean } | null;
    pop3: { host: string; port: number; ssl: boolean } | null;
    smtp: { host: string; port: number; tls: boolean } | null;
  };
  caldav: {
    accountUrl: string;
    calendars: { id: string; name: string; isDefault: boolean; url: string }[];
  } | null;
  carddav: {
    accountUrl: string;
    defaultUrl: string;
  } | null;
}

function CopyRow({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  const t = useT();
  const copyLabel = fmt(t('set_dev_copy'), { label });
  return (
    <div className="flex items-center gap-3 py-2 border-b border-line last:border-0">
      <span className="text-xs text-fg-subtle w-32 shrink-0">{label}</span>
      <code className={`flex-1 text-xs ${mono ? 'font-mono' : ''} text-fg break-all`}>
        {value}
      </code>
      <button type="button" aria-label={copyLabel}
        onClick={() => { void copyToClipboard(value); toast.success(fmt(t('set_dev_copied'), { label })); }}
        className="shrink-0 p-1.5 text-fg-subtle hover:text-accent-fg rounded hover:bg-surface-2"
        title={copyLabel}
      >
        <Copy size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

// v8.1: automatic setup — Apple configuration profile (.mobileconfig) download and
// hints for clients that configure themselves (autoconfig / Autodiscover).
// Module level (never define components inline). 9.4: `profiles` = the variants
// the account's protocol switches allow (lib/externalClients.ts).
function AutoSetupCard({ email, requiresAppPassword, profiles }: {
  email: string; requiresAppPassword: boolean; profiles: AppleProfileKind[];
}) {
  const t = useT();
  const [busy, setBusy] = useState<AppleProfileKind | null>(null);
  const download = async (kind: AppleProfileKind) => {
    setBusy(kind);
    try {
      if (isAppleMobileDevice(navigator.userAgent, navigator.maxTouchPoints)) {
        // 9.1 iOS/iPadOS: Safari opens the profile installer only on a plain navigation —
        // single-use 60 s ticket instead of the token (blob downloads are unreliable there)
        const { ticket } = await api.post<{ ticket: string }>(APPLE_PROFILE_TICKET_PATH, {});
        openAppleProfileTicket(window.location, kind, ticket);
        return;
      }
      // fetch with the Authorization header — no token in the URL
      saveBlob(await fetchBlob(appleProfilePath(kind)), appleProfileFileName(email, kind));
    } catch {
      toast.error(t('set_dev_profile_failed'));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="mb-6 bg-surface border border-line rounded-lg p-5">
      <h3 className="text-base font-semibold text-fg flex items-center gap-2 mb-1">
        <Smartphone size={16} className="text-accent-fg" aria-hidden="true" /> {t('set_dev_auto_title')}
      </h3>
      <p className="text-xs text-fg-subtle mb-4">{t('set_dev_auto_desc')}</p>
      <div className="flex flex-wrap gap-2">
        {profiles.includes('imap') && (
          <button type="button" onClick={() => void download('imap')} disabled={busy !== null} className="btn-primary">
            {busy === 'imap' ? <Loader2 size={14} className="animate-spin" /> : <Smartphone size={14} aria-hidden="true" />}
            {t('set_dev_profile_imap')}
          </button>
        )}
        {profiles.includes('eas') && (
          <button type="button" onClick={() => void download('eas')} disabled={busy !== null} className="btn-secondary"
            title={t('set_dev_profile_eas_tip')}>
            {busy === 'eas' ? <Loader2 size={14} className="animate-spin" /> : <Smartphone size={14} aria-hidden="true" />}
            {t('set_dev_profile_eas')}
          </button>
        )}
      </div>
      <ol className="list-decimal ml-5 mt-4 text-xs text-fg-muted space-y-1">
        <li>{t('set_dev_profile_step1')}</li>
        <li>{t('set_dev_profile_step2')}</li>
        <li>{requiresAppPassword ? t('set_dev_profile_step3_app') : t('set_dev_profile_step3')}</li>
        <li>{t('set_dev_profile_step4')}</li>
      </ol>
    </div>
  );
}

function ExternalClientsSection() {
  const t = useT();
  const cfgQuery = useQuery<ClientConfig>({
    queryKey: ['client-config'],
    queryFn: () => api.get<ClientConfig>('/user/client-config'),
  });
  const cfg = cfgQuery.data;

  if (cfgQuery.isLoading) return <SkeletonRows rows={4} label={t('state_loading')} />;
  if (!cfg) return <QueryState view="error" onRetry={() => { void cfgQuery.refetch(); }} emptyText="" />;
  const sections = externalClientSections(cfg.protocols);
  const { caldav, carddav } = cfg;
  const password = cfg.requiresAppPassword ? t('set_dev_pw_app') : t('set_dev_pw_login');

  return (
    <section className="space-y-6">
      <SectionTitle title={t('set_nav_devices')} desc={t('set_dev_desc')} />

      {!sections.any && <p className="text-sm text-fg-subtle">{t('set_dev_none')}</p>}

      {/* 10.12: desktop mail programs set themselves up via Autodiscover (calendar over MAPI since 10.11) */}
      {sections.any && (
        <div className="bg-info-bg border border-info-line rounded-lg p-4 flex items-start gap-3">
          <Info size={18} className="text-accent-fg shrink-0 mt-0.5" aria-hidden="true" />
          <p className="text-xs text-accent-fg leading-relaxed">
            {cfg.protocols?.mapi === true ? t('set_dev_mapi_on') : t('set_dev_autodiscover')}
          </p>
        </div>
      )}

      {cfg.requiresAppPassword && (
        <div className="bg-info-bg border border-info-line rounded-lg p-4 flex items-start gap-3">
          <Key size={18} className="text-accent-fg shrink-0 mt-0.5" aria-hidden="true" />
          <div className="flex-1">
            <p className="text-sm font-semibold text-accent-fg">{t('set_dev_app_pw_title')}</p>
            <p className="text-xs text-accent-fg mt-1">{t('set_dev_app_pw_desc')}</p>
            <Link to="/settings#appPasswords" className="btn-secondary text-xs mt-3">{t('set_dev_app_pw_link')}</Link>
          </div>
        </div>
      )}

      {sections.profiles.length > 0 && (
        <AutoSetupCard email={cfg.user.email} requiresAppPassword={cfg.requiresAppPassword} profiles={sections.profiles} />
      )}

      {sections.mail && <div className="bg-surface border border-line rounded-lg p-5">
        <h3 className="text-base font-semibold text-fg flex items-center gap-2 mb-1">
          <MailIcon size={16} className="text-accent-fg" aria-hidden="true" /> {t('set_dev_mail_title')}
        </h3>
        <p className="text-xs text-fg-subtle mb-4">{t('set_dev_mail_desc')}</p>
        <div className="grid md:grid-cols-2 gap-6">
          {cfg.mail.imap && <div>
            <h4 className="text-xs font-medium text-fg-subtle mb-2">{t('set_dev_incoming')}</h4>
            <CopyRow label={t('set_dev_server')} value={cfg.mail.imap.host} />
            <CopyRow label={t('set_dev_port')} value={String(cfg.mail.imap.port)} mono={false} />
            <CopyRow label={t('set_dev_security')} value={cfg.mail.imap.ssl ? 'SSL/TLS' : 'STARTTLS'} mono={false} />
            <CopyRow label={t('set_dev_username')} value={cfg.user.email} />
          </div>}
          {cfg.mail.smtp && <div>
            <h4 className="text-xs font-medium text-fg-subtle mb-2">{t('set_dev_outgoing')}</h4>
            <CopyRow label={t('set_dev_server')} value={cfg.mail.smtp.host} />
            <CopyRow label={t('set_dev_port')} value={String(cfg.mail.smtp.port)} mono={false} />
            <CopyRow label={t('set_dev_security')} value={cfg.mail.smtp.tls ? 'STARTTLS' : t('set_dev_security_none')} mono={false} />
            <CopyRow label={t('set_dev_username')} value={cfg.user.email} />
          </div>}
        </div>
        {cfg.mail.pop3 && <details className="mt-4 text-xs text-fg-subtle">
          <summary className="cursor-pointer hover:text-fg-muted">{t('set_dev_pop3')}</summary>
          <div className="mt-2 ml-3">
            <CopyRow label={t('set_dev_server')} value={cfg.mail.pop3.host} />
            <CopyRow label={t('set_dev_port')} value={String(cfg.mail.pop3.port)} mono={false} />
            <CopyRow label={t('set_dev_security')} value={cfg.mail.pop3.ssl ? 'SSL/TLS' : 'STARTTLS'} mono={false} />
          </div>
        </details>}
      </div>}

      {caldav && <div className="bg-surface border border-line rounded-lg p-5">
        <h3 className="text-base font-semibold text-fg flex items-center gap-2 mb-1">
          <CalendarDays size={16} className="text-accent-fg" aria-hidden="true" /> {t('set_dev_caldav_title')}
        </h3>
        <p className="text-xs text-fg-subtle mb-4">{t('set_dev_caldav_desc')}</p>
        <CopyRow label={t('set_dev_account_url')} value={caldav.accountUrl} />
        <CopyRow label={t('set_dev_username')} value={cfg.user.email} />
        <CopyRow label={t('set_dev_password')} value={password} mono={false} />
        {caldav.calendars.length > 0 && (
          <details className="mt-3 text-xs">
            <summary className="cursor-pointer text-fg-muted hover:text-fg">
              {fmt(t('set_dev_calendar_urls'), { n: caldav.calendars.length })}
            </summary>
            <div className="mt-2 ml-3 space-y-1">
              {caldav.calendars.map((c) => (
                <CopyRow key={c.id} label={c.name + (c.isDefault ? ` (${t('stg_default')})` : '')} value={c.url} />
              ))}
            </div>
          </details>
        )}
      </div>}

      {carddav && <div className="bg-surface border border-line rounded-lg p-5">
        <h3 className="text-base font-semibold text-fg flex items-center gap-2 mb-1">
          <BookUser size={16} className="text-accent-fg" aria-hidden="true" /> {t('set_dev_carddav_title')}
        </h3>
        <p className="text-xs text-fg-subtle mb-4">{t('set_dev_carddav_desc')}</p>
        <CopyRow label={t('set_dev_account_url')} value={carddav.accountUrl} />
        <CopyRow label={t('set_dev_addressbook_url')} value={carddav.defaultUrl} />
        <CopyRow label={t('set_dev_username')} value={cfg.user.email} />
        <CopyRow label={t('set_dev_password')} value={password} mono={false} />
      </div>}
    </section>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// PAGES — 10.12: one navigation entry may stack several former sections
// ═══════════════════════════════════════════════════════════════════════════════
/** "Passwort & MFA": password change (if the policy allows it) + second factors. */
function SignInPage() {
  const { features } = useWebmailFeatures();
  return (
    <div className="space-y-10">
      {isSettingsSectionVisible('password', features) && <PasswordSection />}
      <SecuritySection />
    </div>
  );
}

/** "Sitzungen & Inaktivität": signed-in sessions + automatic sign-out. */
function SessionsPage() {
  return (
    <div className="space-y-10">
      <SessionsPanel />
      <InactivitySection />
    </div>
  );
}

/** "Sicherheit": remembered devices, mobile devices, S/MIME, mailbox access. */
function SecurityDevicesPage() {
  const t = useT();
  return (
    <div className="space-y-8">
      <SectionTitle title={t('section_security')} desc={t('set_security_desc')} />
      <TrustedDevicesPanel />
      <DevicesPanel />
      <SmimeSettingsPanel />
      {/* 9.4: who accessed my mailbox (delegates) */}
      <MailboxAccessLog />
    </div>
  );
}

/** "Lesen & Lesebereich": the former "Ansicht" options + reading behaviour. */
function ReadingPage() {
  return (
    <div className="space-y-10">
      <ViewSection />
      <ReadingSettings />
    </div>
  );
}

/** "Verfassen & Signaturen". */
function ComposePage() {
  const { features } = useWebmailFeatures();
  return (
    <div className="space-y-10">
      <ComposeSettings />
      {isSettingsSectionVisible('signature', features) && <SignatureSettings />}
    </div>
  );
}

/** "Design & Sprache". */
function AppearancePage() {
  const { features } = useWebmailFeatures();
  return (
    <div className="space-y-10">
      {isSettingsSectionVisible('theme', features) && <ThemeSection />}
      <LanguageSection />
    </div>
  );
}

// Distinct icon per entry (lib/settingsNav.test.ts checks there are no duplicates)
const NAV_ICONS: Record<SettingsSection, React.ElementType> = {
  profile:         User,
  signin:          Lock,
  appPasswords:    KeyRound,
  inactivity:      Timer,
  security:        ShieldCheck,
  reading:         BookOpen,
  compose:         PenLine,
  templates:       FileText,
  categories:      Tag,
  rules:           ListFilter,
  oof:             BellOff,
  retention:       Archive,
  storage:         HardDrive,
  recover:         RotateCcw,
  calendar:        CalendarDays,
  appearance:      Palette,
  regional:        Globe,
  notifications:   Bell,
  externalClients: Cable,
};

const SECTION_MAP: Record<SettingsSection, React.ComponentType> = {
  profile:         ProfileSection,
  signin:          SignInPage,
  appPasswords:    AppPasswordsSection,
  inactivity:      SessionsPage,
  security:        SecurityDevicesPage,
  reading:         ReadingPage,
  compose:         ComposePage,
  templates:       TemplateSettings,
  categories:      CategoriesSection,
  rules:           RulesSection,
  oof:             OofSection,
  retention:       RetentionSection,
  storage:         StorageSection,
  recover:         RecoverSection,
  calendar:        CalendarSettings,
  appearance:      AppearancePage,
  regional:        RegionalSettings,
  notifications:   NotificationsSection,
  externalClients: ExternalClientsSection,
};

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN EXPORT
// ═══════════════════════════════════════════════════════════════════════════════
export function SettingsPage() {
  const t = useT();
  // Deep link via hash (e.g. /settings#rules from the message list context menu); former ids are aliases
  const { hash } = useLocation();
  const sectionFromHash = resolveSettingsSection(hash);
  const [section, setSection] = useState<SettingsSection>(sectionFromHash ?? 'profile');
  useEffect(() => { if (sectionFromHash) setSection(sectionFromHash); }, [sectionFromHash]);
  // 9.4: sections of modules the webmail policy switched off are not offered
  const { features } = useWebmailFeatures();
  const shown = isSettingsSectionVisible(section, features) ? section : 'profile';
  const SectionComp = SECTION_MAP[shown];

  return (
    // 10.1: one card floating on the canvas (lib/paneLayout.ts) — the background shows around it
    <div className="flex flex-1 min-w-0 min-h-0 md:p-2">
    <div className={`flex flex-col md:flex-row flex-1 min-w-0 ${PANE_CARD_CLASS}`}>
      {/* Left navigation */}
      <nav aria-label={t('rail_settings')} className="w-full md:w-56 shrink-0 max-md:max-h-[35%] md:border-r max-md:border-b border-line pt-4 overflow-y-auto">
        {SETTINGS_NAV.map(({ group, items }) => (
          <div key={group} className="mb-2">
            <p className="px-4 py-1 text-xs font-medium text-fg-subtle">{t(group as TranslationKey)}</p>
            {items.filter(({ id }) => isSettingsSectionVisible(id, features)).map(({ id, label }) => {
              const Icon = NAV_ICONS[id];
              return (
                <button key={id} type="button" onClick={() => setSection(id)} aria-current={shown === id ? 'page' : undefined}
                  className={settingsNavClass({ active: shown === id })}>
                  {/* same size as the folder icons (FolderItem) */}
                  <Icon size={17} className="shrink-0" aria-hidden="true" />
                  {t(label as TranslationKey)}
                </button>
              );
            })}
          </div>
        ))}
      </nav>

      {/* Right content area — devices & programs needs more width for URLs */}
      <div className="flex-1 min-w-0 overflow-y-auto p-4 md:p-8">
        <div className={shown === 'externalClients' ? 'max-w-5xl' : shown === 'recover' ? 'max-w-3xl' : 'max-w-xl'}>
          <SectionComp />
        </div>
      </div>
    </div>
    </div>
  );
}
