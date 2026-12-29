import { useId, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { useLanguageStore } from '../store/language.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { FormDialog } from '../components/FormDialog.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SaveBar } from '../components/SaveBar.js';
import { Toggle } from '../components/Toggle.js';
import { LoadError, Notice } from './backups/shared.js';
import { fill } from '../lib/backupOverview.js';
import { errorMessage } from '../lib/errors.js';
import { rateLimitEnvVar, rateLimitForm, type RateLimitForm } from '../lib/apiRateLimit.js';
import {
  AUDIT_MIN_DAYS, RETENTION_FIELDS, RETENTION_MAX_DAYS, changedEdits, parseRetention, parseWhole, retentionGroups, retentionLosses,
  saveRequests, validEmail, withStored, type PageForm, type Retention, type RetentionField, type SaveGroup,
} from '../lib/globalSettings.js';

/**
 * BCP → Einstellungen: one row per setting in four groups. The simple fields
 * share one save bar; retention, maintenance mode and API limit are dialogs
 * that save themselves. Server: api-gateway routes/admin/global-settings.ts.
 */

interface GlobalSettings extends Partial<Retention>, RateLimitForm {
  orgName: string;
  adminEmail: string;
  minPasswordLength: number;
  inactivityTimeoutMinutes: number;
  auditLogEnabled: boolean;
  mailboxAccessAuditEnabled?: boolean;
  /** Rate-limit fields an API_RATE_LIMIT_* environment variable overrides. */
  apiRateLimitEnvOverrides?: string[];
  maintenanceMode: boolean;
  maintenanceMessage: string;
}

const KEY = ['admin-settings'];
const PASSWORD_LENGTHS = [8, 10, 12];
const INACTIVITY_MINUTES = [15, 30, 60, 0];
const MAX_MESSAGE = 500;

const RETENTION_LABELS: Record<RetentionField, TranslationKey> = {
  systemLogRetentionDays: 'gst_log_system', mailFlowRetentionDays: 'gst_log_mailflow', dnsblHitRetentionDays: 'gst_log_dnsbl',
  auditLogRetentionDays: 'gst_log_audit', mailboxAccessAuditRetentionDays: 'gst_log_mailbox',
};
const GROUP_LABELS: Record<SaveGroup, TranslationKey> = { org: 'gst_organisation', security: 'gst_signin_and_logs' };

const pageForm = (s: GlobalSettings): PageForm => ({
  orgName: s.orgName, adminEmail: s.adminEmail, minPasswordLength: s.minPasswordLength, inactivityTimeoutMinutes: s.inactivityTimeoutMinutes,
  auditLogEnabled: s.auditLogEnabled ?? true, mailboxAccessAuditEnabled: s.mailboxAccessAuditEnabled ?? true,
});
const retentionOf = (s: GlobalSettings): Retention => ({
  systemLogRetentionDays: s.systemLogRetentionDays ?? 0, mailFlowRetentionDays: s.mailFlowRetentionDays ?? 0,
  dnsblHitRetentionDays: s.dnsblHitRetentionDays ?? 0, auditLogRetentionDays: s.auditLogRetentionDays ?? 0,
  mailboxAccessAuditRetentionDays: s.mailboxAccessAuditRetentionDays ?? 180,
});

// ── Building blocks ───────────────────────────────────────────────────────────

function Group({ title, children }: { title: TranslationKey; children: ReactNode }) {
  const t = useT();
  return (
    <section>
      <h2 className="mb-2 text-base font-semibold text-fg">{t(title)}</h2>
      <div className="divide-y divide-line rounded-lg border border-line bg-surface text-sm">{children}</div>
    </section>
  );
}

function Row({ label, hint, htmlFor, error, children }: {
  label: string; hint: string;
  /** Id of the field; its hint and error get `${htmlFor}-hint` / `-err`. */
  htmlFor?: string;
  error?: string | null; children: ReactNode;
}) {
  return (
    <div className="grid items-center gap-x-6 gap-y-2 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_17.5rem]">
      <div className="min-w-0">
        {htmlFor ? <label htmlFor={htmlFor} className="text-fg">{label}</label> : <p className="text-fg">{label}</p>}
        <p {...(htmlFor ? { id: `${htmlFor}-hint` } : {})} className="text-xs text-fg-muted">{hint}</p>
      </div>
      <div className="min-w-0">
        {children}
        {error && <p id={`${htmlFor}-err`} role="alert" className="mt-1 text-xs text-danger-fg">{error}</p>}
      </div>
    </div>
  );
}

/** State text with its control, right-aligned next to the row text and left-aligned below it on a phone. */
const Side = ({ children }: { children: ReactNode }) => <div className="flex flex-wrap items-center gap-3 sm:justify-end">{children}</div>;

const describedBy = (id: string, error: unknown) => ({ 'aria-describedby': `${id}-hint${error ? ` ${id}-err` : ''}`, 'aria-invalid': !!error });

function Switch({ value, onChange, label, canWrite }: { value: boolean; onChange: (v: boolean) => void; label: string; canWrite: boolean }) {
  const t = useT();
  return (
    <Side>
      <span className="text-fg-muted">{t(value ? 'gst_on' : 'gst_off')}</span>
      {canWrite && <Toggle active={value} onToggle={() => onChange(!value)} label={label} />}
    </Side>
  );
}

function Choice({ id, value, options, text, onChange, canWrite }: {
  id: string; value: number; options: number[]; text: (n: number) => string; onChange: (n: number) => void; canWrite: boolean;
}) {
  if (!canWrite) return <p id={id} className="text-fg sm:text-right">{text(value)}</p>;
  return (
    <select id={id} className="input" value={value} onChange={(e) => onChange(Number(e.target.value))} {...describedBy(id, null)}>
      {options.map((n) => <option key={n} value={n}>{text(n)}</option>)}
    </select>
  );
}

/** A whole number with its unit; the typed text stays until it is valid. */
function NumberRow({ label, unit, value, onChange, error, note, disabled = false }: {
  label: string; unit: string; value: string; onChange: (v: string) => void; error: string | null; note?: string | undefined; disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <label htmlFor={id} className="min-w-0 flex-1 text-fg">{label}</label>
      <input id={id} inputMode="numeric" autoComplete="off" className="input w-24 text-right tabular-nums" value={value} disabled={disabled}
        onChange={(e) => onChange(e.target.value)} aria-invalid={!!error} aria-describedby={`${id}-unit ${id}-note`} />
      <span id={`${id}-unit`} className="w-20 text-fg-muted">{unit}</span>
      <p id={`${id}-note`} className={`w-full text-xs empty:hidden ${error ? 'text-danger-fg' : 'text-fg-muted'}`}>{error ?? note}</p>
    </div>
  );
}

/** Saves a dialog; the answer holds the whole settings, so the page needs no second request. */
function useSettingsWrite(path: 'org' | 'security' | 'maintenance', onDone: () => void) {
  const t = useT();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: object) => api.put<GlobalSettings>(`/admin/settings/${path}`, body),
    onSuccess: (r) => { qc.setQueryData(KEY, r); toast.success(t('gst_saved')); onDone(); },
    onError: (e) => toast.error(errorMessage(e)),
  });
}

// ── Dialogs ───────────────────────────────────────────────────────────────────

function useDays() {
  const t = useT();
  return (n: number) => (n === 0 ? t('gst_unlimited') : `${n} ${t(n === 1 ? 'unit_day' : 'unit_days')}`);
}

function RetentionDialog({ settings, onClose }: { settings: GlobalSettings; onClose: () => void }) {
  const t = useT();
  const days = useDays();
  const confirm = useConfirm();
  const [stored] = useState(() => retentionOf(settings));
  const [text, setText] = useState(() => Object.fromEntries(RETENTION_FIELDS.map((k) => [k, String(stored[k])])) as Record<RetentionField, string>);
  const parsed = Object.fromEntries(RETENTION_FIELDS.map((k) => [k, parseRetention(k, text[k])])) as Record<RetentionField, number | null>;
  const valid = RETENTION_FIELDS.every((k) => parsed[k] !== null);
  const changed = RETENTION_FIELDS.filter((k) => parsed[k] !== stored[k]);
  useUnsavedChanges(changed.length > 0);
  const save = useSettingsWrite('security', onClose);
  const onSubmit = async () => {
    const next = parsed as Retention;
    const losses = retentionLosses(stored, next);
    if (losses.length > 0 && !(await confirm({
      title: t('gst_loss_title'),
      message: fill(t('gst_loss_text'), { logs: losses.map((k) => fill(t('gst_loss_item'), { log: t(RETENTION_LABELS[k]), days: days(next[k]) })).join(', ') }),
      confirmLabel: t('gst_loss_ok'),
    }))) return;
    save.mutate(Object.fromEntries(changed.map((k) => [k, next[k]])));
  };
  return (
    <FormDialog title={t('gst_retention')} onClose={onClose} canSave={valid && changed.length > 0} busy={save.isPending} onSubmit={() => void onSubmit()}>
      <p className="text-fg-muted">{t('gst_retention_zero')}</p>
      {RETENTION_FIELDS.map((k) => (
        <NumberRow key={k} label={t(RETENTION_LABELS[k])} unit={t(text[k].trim() === '1' ? 'unit_day' : 'unit_days')} value={text[k]} onChange={(v) => setText({ ...text, [k]: v })}
          error={parsed[k] !== null ? null : fill(t(k === 'auditLogRetentionDays' ? 'gst_retention_audit_invalid' : 'gst_number_invalid'), { min: k === 'auditLogRetentionDays' ? AUDIT_MIN_DAYS : 0, max: RETENTION_MAX_DAYS })} />
      ))}
    </FormDialog>
  );
}

function MaintenanceDialog({ settings, onClose }: { settings: GlobalSettings; onClose: () => void }) {
  const t = useT();
  const id = useId();
  const on = settings.maintenanceMode;
  const [message, setMessage] = useState(settings.maintenanceMessage);
  const dirty = message !== settings.maintenanceMessage;
  useUnsavedChanges(dirty);
  const save = useSettingsWrite('maintenance', onClose);
  return (
    <FormDialog title={t(on ? 'gst_maint_message' : 'gst_maint_start')} onClose={onClose} canSave={!on || dirty} busy={save.isPending}
      onSubmit={() => save.mutate({ maintenanceMode: true, maintenanceMessage: message })} {...(on ? {} : { submitLabel: t('gst_turn_on') })}>
      {!on && <p className="text-fg">{t('gst_maint_effect')}</p>}
      <div>
        <label htmlFor={id} className="field-label">{t('gst_maint_message_label')}</label>
        <textarea id={id} className="input resize-y" rows={3} maxLength={MAX_MESSAGE} value={message} onChange={(e) => setMessage(e.target.value)} />
      </div>
    </FormDialog>
  );
}

const RATE_FIELDS = [
  ['apiRateLimitWindowMin', 'gst_rate_window', 'gst_minutes', 1, 1440],
  ['apiRateLimitPerUser', 'gst_rate_user', 'gst_requests', 10, 1_000_000],
  ['apiRateLimitPerIp', 'gst_rate_ip', 'gst_requests', 10, 1_000_000],
] as const;

function RateLimitDialog({ settings, onClose }: { settings: GlobalSettings; onClose: () => void }) {
  const t = useT();
  const [stored] = useState(() => rateLimitForm(settings));
  const [enabled, setEnabled] = useState(stored.apiRateLimitEnabled);
  const [text, setText] = useState(() => ({
    apiRateLimitWindowMin: String(stored.apiRateLimitWindowMin), apiRateLimitPerUser: String(stored.apiRateLimitPerUser), apiRateLimitPerIp: String(stored.apiRateLimitPerIp),
  }));
  const envNote = (field: keyof RateLimitForm) => {
    const name = rateLimitEnvVar(settings.apiRateLimitEnvOverrides, field);
    return name ? fill(t('gst_env'), { name }) : undefined;
  };
  // the server answers with the stored values: where a variable overrides one, the active value is not known here and none is shown
  const switchNote = envNote('apiRateLimitEnabled');
  const showFields = enabled || !!switchNote;
  // hidden fields must neither block the save nor be sent
  const parsed = !showFields ? [] : RATE_FIELDS.map(([k, , , min, max]) => [k, parseWhole(text[k], min, max)] as const);
  const changes = Object.fromEntries([['apiRateLimitEnabled', enabled] as const, ...parsed].filter(([k, v]) => v !== stored[k]));
  const valid = parsed.every(([, v]) => v !== null);
  const dirty = Object.keys(changes).length > 0;
  useUnsavedChanges(dirty);
  const save = useSettingsWrite('security', onClose);
  return (
    <FormDialog title={t('gst_rate')} onClose={onClose} canSave={dirty && valid} busy={save.isPending} onSubmit={() => save.mutate(changes)}>
      <div>
        <div className="flex items-center gap-3">
          <span className="min-w-0 flex-1 text-fg">{t('gst_rate_on')}</span>
          {!switchNote && <span className="text-fg-muted">{t(enabled ? 'gst_on' : 'gst_off')}</span>}
          {!switchNote && <Toggle active={enabled} onToggle={() => setEnabled(!enabled)} label={t('gst_rate_on')} />}
        </div>
        <p className="text-xs text-fg-muted">{switchNote ?? (enabled ? null : t('gst_rate_off_hint'))}</p>
      </div>
      {showFields && RATE_FIELDS.map(([k, label, unit, min, max]) => (
        <NumberRow key={k} label={t(label)} unit={t(unit === 'gst_minutes' && text[k].trim() === '1' ? 'gst_minutes_one' : unit)} value={envNote(k) ? '' : text[k]} onChange={(v) => setText({ ...text, [k]: v })} disabled={!!envNote(k)}
          note={envNote(k) ?? (k === 'apiRateLimitPerIp' ? t('gst_rate_ip_hint') : undefined)}
          error={parseWhole(text[k], min, max) === null ? fill(t('gst_number_invalid'), { min, max }) : null} />
      ))}
    </FormDialog>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────

export function SettingsPage() {
  const t = useT();
  const { data, isError, refetch } = useQuery({ queryKey: KEY, queryFn: () => api.get<GlobalSettings>('/admin/settings') });
  return (
    <div className={`${PAGE_CLASS} space-y-6`}>
      <PageHeader titleKey="nav_global_settings" />
      {isError && !data ? <LoadError onRetry={() => void refetch()} />
        : !data ? <div className="flex h-64 items-center justify-center"><Loader2 size={16} className="animate-spin text-fg-subtle" aria-label={t('gst_loading')} /></div>
          : <SettingsForm settings={data} />}
    </div>
  );
}

function SettingsForm({ settings }: { settings: GlobalSettings }) {
  const t = useT();
  const lang = useLanguageStore((s) => s.lang);
  const days = useDays();
  const qc = useQueryClient();
  const canWrite = usePermissions().can('organisation', 'write');
  const [dialog, setDialog] = useState<'retention' | 'maintenance' | 'rate' | null>(null);
  const saved = pageForm(settings);
  // only the edits are kept, so a dialog that saves (new `settings`) leaves them alone
  const [edits, setEdits] = useState<Partial<PageForm>>({});
  const form: PageForm = { ...saved, ...edits };
  const set = (e: Partial<PageForm>) => setEdits((old) => ({ ...old, ...e }));
  const changes = changedEdits(saved, edits);
  const count = Object.keys(changes).length;
  const nameError = form.orgName.trim() === '' ? t('gst_name_empty') : null;
  const emailError = validEmail(form.adminEmail.trim()) ? null : t('gst_email_invalid');

  const [saveError, setSaveError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: async (sent: Partial<PageForm>) => {
      const done: SaveGroup[] = [];
      for (const { group, body } of saveRequests(sent)) {
        try {
          const trimmed = Object.fromEntries(Object.entries(body).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]));
          qc.setQueryData(KEY, await api.put<GlobalSettings>(`/admin/settings/${group}`, trimmed));
        } catch (e) {
          throw new Error(done.length === 0 ? errorMessage(e)
            : fill(t('gst_partly_saved'), { saved: done.map((g) => t(GROUP_LABELS[g])).join(', '), failed: t(GROUP_LABELS[group]), error: errorMessage(e) }));
        }
        done.push(group);
        if (group === 'security') void qc.invalidateQueries({ queryKey: ['public-settings'] }); // the password suggestion
        // what was typed during the save stays an edit
        setEdits((old) => Object.fromEntries(Object.entries(old).filter(([k, v]) => !(k in body) || v !== body[k as keyof PageForm])) as Partial<PageForm>);
      }
    },
    onMutate: () => setSaveError(null),
    onSuccess: () => toast.success(t('gst_saved')),
    onError: (e) => setSaveError(errorMessage(e)),
  });
  const endMaintenance = useSettingsWrite('maintenance', () => undefined);

  const minutes = (n: number) => (n === 0 ? t('gst_never')
    : n === 60 ? t('gst_after_hour') : n % 60 === 0 ? fill(t('gst_after_hours'), { n: n / 60 })
      : n === 1 ? t('gst_after_minute') : fill(t('gst_after_minutes'), { n }));
  const list = new Intl.ListFormat(lang, { type: 'conjunction' });
  const retentionText = retentionGroups(retentionOf(settings)).map((g) => `${list.format(g.fields.map((k) => t(RETENTION_LABELS[k])))} ${days(g.days)}`).join(', ');
  const rate = rateLimitForm(settings);
  const rateEnv = rateLimitEnvVar(settings.apiRateLimitEnvOverrides, 'apiRateLimitEnabled');

  return (
    <>
      {settings.maintenanceMode && (
        <Notice tone="warn" action={canWrite && (
          <span className="flex gap-3">
            <button type="button" className="underline hover:no-underline" onClick={() => setDialog('maintenance')}>{t('gst_maint_message')}</button>
            <button type="button" className="font-semibold underline hover:no-underline" disabled={endMaintenance.isPending} onClick={() => endMaintenance.mutate({ maintenanceMode: false })}>{t('gst_maint_end')}</button>
          </span>
        )}>
          <p className="font-semibold">{t('gst_maint_active')}</p>
          {settings.maintenanceMessage && <p className="break-words">{settings.maintenanceMessage}</p>}
        </Notice>
      )}

      <Group title="gst_organisation">
        <Row label={t('gst_name')} hint={t('gst_name_hint')} htmlFor="gst-name" error={nameError}>
          {canWrite ? <input id="gst-name" className="input" maxLength={100} value={form.orgName} onChange={(e) => set({ orgName: e.target.value })} {...describedBy('gst-name', nameError)} />
            : <p id="gst-name" className="break-words text-fg sm:text-right">{form.orgName}</p>}
        </Row>
        <Row label={t('gst_email')} hint={t('gst_email_hint')} htmlFor="gst-email" error={emailError}>
          {canWrite ? <input id="gst-email" type="email" className="input" placeholder="admin@example.com" value={form.adminEmail} onChange={(e) => set({ adminEmail: e.target.value })} {...describedBy('gst-email', emailError)} />
            : <p id="gst-email" className="break-all text-fg sm:text-right">{form.adminEmail || '—'}</p>}
        </Row>
      </Group>

      <Group title="gst_signin">
        <Row label={t('gst_password')} hint={t('gst_password_hint')} htmlFor="gst-password">
          <Choice id="gst-password" value={form.minPasswordLength} options={withStored(PASSWORD_LENGTHS, saved.minPasswordLength)} canWrite={canWrite}
            text={(n) => fill(t('gst_password_min'), { n })} onChange={(minPasswordLength) => set({ minPasswordLength })} />
        </Row>
        <Row label={t('gst_inactivity')} hint={t('gst_inactivity_hint')} htmlFor="gst-inactivity">
          <Choice id="gst-inactivity" value={form.inactivityTimeoutMinutes} options={withStored(INACTIVITY_MINUTES, saved.inactivityTimeoutMinutes)} canWrite={canWrite}
            text={minutes} onChange={(inactivityTimeoutMinutes) => set({ inactivityTimeoutMinutes })} />
        </Row>
      </Group>

      <Group title="gst_logs">
        <Row label={t('gst_audit')} hint={t('gst_audit_hint')}>
          <Switch value={form.auditLogEnabled} label={t('gst_audit')} onChange={(auditLogEnabled) => set({ auditLogEnabled })} canWrite={canWrite} />
        </Row>
        <Row label={t('gst_mailbox_access')} hint={t(form.auditLogEnabled ? 'gst_mailbox_access_hint' : 'gst_mailbox_access_paused')}>
          <Switch value={form.mailboxAccessAuditEnabled} label={t('gst_mailbox_access')} onChange={(mailboxAccessAuditEnabled) => set({ mailboxAccessAuditEnabled })} canWrite={canWrite} />
        </Row>
        <Row label={t('gst_retention')} hint={retentionText}>
          {canWrite && <Side><button type="button" className="btn-secondary" aria-label={`${t('gst_retention')}: ${t('gst_edit')}`} onClick={() => setDialog('retention')}>{t('gst_edit')}</button></Side>}
        </Row>
      </Group>

      <Group title="gst_operation">
        <Row label={t('gst_maint')} hint={t('gst_maint_hint')}>
          <Side>
            <span className="text-fg-muted">{t(settings.maintenanceMode ? 'gst_on' : 'gst_off')}</span>
            {canWrite && !settings.maintenanceMode && <button type="button" className="btn-secondary" aria-label={`${t('gst_maint')}: ${t('gst_turn_on')}`} onClick={() => setDialog('maintenance')}>{t('gst_turn_on')}</button>}
          </Side>
        </Row>
        <Row label={t('gst_rate')} hint={canWrite || !rate.apiRateLimitEnabled || settings.apiRateLimitEnvOverrides?.length ? t('gst_rate_hint')
          : fill(t('gst_rate_values'), { minutes: rate.apiRateLimitWindowMin, user: rate.apiRateLimitPerUser, ip: rate.apiRateLimitPerIp })}>
          <Side>
            <span className="text-fg-muted">{rateEnv ? fill(t('gst_env'), { name: rateEnv }) : t(rate.apiRateLimitEnabled ? 'gst_on' : 'gst_off')}</span>
            {canWrite && <button type="button" className="btn-secondary" aria-label={`${t('gst_rate')}: ${t('gst_edit')}`} onClick={() => setDialog('rate')}>{t('gst_edit')}</button>}
          </Side>
        </Row>
      </Group>

      {dialog === 'retention' && <RetentionDialog settings={settings} onClose={() => setDialog(null)} />}
      {dialog === 'maintenance' && <MaintenanceDialog settings={settings} onClose={() => setDialog(null)} />}
      {dialog === 'rate' && <RateLimitDialog settings={settings} onClose={() => setDialog(null)} />}

      <SaveBar count={count} saving={save.isPending} canWrite={canWrite && !nameError && !emailError} error={count > 0 ? saveError : null}
        onSave={() => save.mutate(changes)} onDiscard={() => { setEdits({}); setSaveError(null); }} />
    </>
  );
}
