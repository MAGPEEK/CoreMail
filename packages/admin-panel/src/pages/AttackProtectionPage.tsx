/**
 * BCP → Schutz → Angriffsschutz: everything that is blocked right now in one list, the
 * exceptions, and what the server does on its own. Server: api-gateway
 * routes/admin/security-protection.ts, docs/attack-protection.md.
 *
 * Area hygiene: write access (HYGIENE_MANAGEMENT / Organization Management)
 * may change things, VIEW_ONLY_ORG reads; organisation-wide admins only.
 */
import { useId, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Check, Plus } from 'lucide-react';
import { api } from '../api/client.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { FormDialog } from '../components/FormDialog.js';
import { NumberInput } from '../components/NumberInput.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { Tabs } from '../components/Tabs.js';
import { Toggle } from '../components/Toggle.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges.js';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { useLanguageStore } from '../store/language.js';
import { ApiError, errorMessage, toastError } from '../lib/errors.js';
import { fill } from '../lib/backupOverview.js';
import { changedKeys } from '../lib/unsaved.js';
import {
  AUTO_REFRESH_MS, EXPIRY_CHOICES, GEOIP_ATTRIBUTION_URL, countryName, displayCidr, escalationText, mergeBlocked, protocolLabel, unlockProblem, unlockRow, untilView, windowView,
  type BlockedRow, type IpRuleView, type LocksView, type ProtectionSettingsView, type RulesView,
} from '../lib/attackProtection.js';
import { LoadError, Notice } from './backups/shared.js';

const API = '/admin/security/protection';

interface AttackSummary { byProtocol?: Array<{ protocol: string; count: number }>; total24h?: number }
type Counted = 'atk_events' | 'atk_failures' | 'atk_minutes_left' | 'atk_days' | 'atk_in_days' | 'atk_minutes' | 'atk_seconds';

/** Texts with values, in the language of the interface. */
function useTexts() {
  const t = useT();
  const lang = useLanguageStore((s) => s.lang);
  const text = (key: TranslationKey, vars: Record<string, string | number>) => fill(t(key), vars);
  const count = (key: Counted, n: number) => (n === 1 ? t(`${key}_one`) : text(key, { n: n.toLocaleString(lang) }));
  return {
    t, text, count,
    window: (sec: number) => { const w = windowView(sec); return count(`atk_${w.unit}`, w.n); },
    duration: (days: number) => (days === 0 ? t('atk_permanent') : count('atk_days', days)),
    country: (code: string | null | undefined) => countryName(code, lang),
    until: (end: number | null) => {
      const u = untilView(end);
      if (u === 'permanent') return t('atk_permanent');
      return 'minutes' in u ? count('atk_minutes_left', u.minutes) : text('atk_until_at', { at: new Date(u.at).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' }) });
    },
  };
}

// ── Lists ─────────────────────────────────────────────────────────────────────

const ROW = 'grid gap-x-4 gap-y-1 px-4 py-3 text-sm sm:grid-cols-[1.3fr_1.5fr_1fr_8rem]';

function List({ why, empty, children }: { why: TranslationKey; empty: string | null; children: ReactNode }) {
  const t = useT();
  if (empty) return <p className="text-sm text-fg-muted">{empty}</p>;
  return (
    <div className="rounded border border-line bg-surface">
      <div aria-hidden="true" className={`${ROW} hidden border-b border-line text-fg-muted sm:grid`}>
        <span>{t('atk_col_who')}</span><span>{t(why)}</span><span>{t('atk_col_until')}</span><span />
      </div>
      <ul className="divide-y divide-line">{children}</ul>
    </div>
  );
}

function Row({ who, kind, why, until, action }: { who: string; kind: string; why: ReactNode; until: string; action?: ReactNode }) {
  return (
    <li className={ROW}>
      <div className="min-w-0">
        <p className="break-all text-fg">{who}</p>
        <p className="text-fg-muted">{kind}</p>
      </div>
      <div className="min-w-0 break-words">{why}</div>
      <p className="text-fg">{until}</p>
      {action && <div className="mt-1 sm:mt-0 sm:text-right">{action}</div>}
    </li>
  );
}

const kindKey = (who: string): 'atk_kind_ip' | 'atk_kind_range' => (who.includes('/') ? 'atk_kind_range' : 'atk_kind_ip');

function BlockedItem({ row, name, action }: { row: BlockedRow; name: string; action?: ReactNode }) {
  const { t, text, count, country, until } = useTexts();
  const { lock, rule } = row;
  const kind = t(row.kind === 'account' ? 'atk_kind_account' : kindKey(name));
  return (
    <Row who={name} kind={[kind, country(row.country)].filter(Boolean).join(', ')} until={until(row.until)} action={action} why={(
      <>
        {lock && (
          <>
            <p className="text-fg">{lock.failures === null ? t('atk_failures_unknown') : count('atk_failures', lock.failures)}</p>
            <p className="text-fg-muted">
              {[lock.protocol && protocolLabel(lock.protocol), row.kind === 'account' && lock.ip && text('atk_from', { ip: lock.ip })].filter(Boolean).join(', ')}
            </p>
          </>
        )}
        {rule && (
          <>
            <p className="text-fg">{t(rule.auto ? 'atk_by_repeat' : 'atk_by_hand')}</p>
            {/* the note of an automatic entry repeats the line above */}
            {!rule.auto && rule.note && <p className="text-fg-muted">{rule.note}</p>}
          </>
        )}
        {row.exempt && <p className="text-warning-fg">{t('atk_exempt')}</p>}
      </>
    )} />
  );
}

/** Attribution the licence of the country data asks for wherever countries are shown. */
function Attribution() {
  const t = useT();
  return (
    <p className="mt-3 text-xs text-fg-subtle">
      {t('atk_geoip')}{' '}
      <a href={GEOIP_ATTRIBUTION_URL} target="_blank" rel="noopener noreferrer" className="underline hover:text-fg">DB-IP.com</a>
    </p>
  );
}

// ── Dialogs ───────────────────────────────────────────────────────────────────

function Field({ label, hint, error, children }: {
  label: string; hint?: string; error?: string | null;
  children: (aria: { id: string; 'aria-invalid': boolean; 'aria-describedby'?: string }) => ReactNode;
}) {
  const id = useId();
  const note = error ?? hint;
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-sm text-fg">{label}</label>
      {children({ id, 'aria-invalid': !!error, ...(note ? { 'aria-describedby': `${id}-note` } : {}) })}
      {note && <p id={`${id}-note`} {...(error ? { role: 'alert' } : {})} className={`mt-1 text-xs ${error ? 'text-danger-fg' : 'text-fg-subtle'}`}>{note}</p>}
    </div>
  );
}

interface NewRule { kind: 'BLOCK' | 'ALLOW'; cidr: string; note: string; expiresInDays: number | null; confirmOwnIp?: boolean }

/** Adds an entry; asks first when it blocks the admin's own address. null = not confirmed. */
function useAddRule(rules: RulesView) {
  const { t, text } = useTexts();
  const confirm = useConfirm();
  const add = (input: NewRule) => api.post<IpRuleView>(`${API}/rules`, input);
  return {
    add: async (input: NewRule): Promise<IpRuleView | null> => {
      try {
        return await add(input);
      } catch (err) {
        if (!(err instanceof ApiError) || err.code !== 'BLOCKS_OWN_IP') throw err;
        const ok = await confirm({ title: t('atk_own_title'), message: text('atk_own_message', { ip: rules.callerIp }), confirmLabel: t('atk_own_ok') });
        return ok ? add({ ...input, confirmOwnIp: true }) : null;
      }
    },
    errorText: (err: unknown): string => {
      switch (err instanceof ApiError ? err.code : undefined) {
        case 'INVALID_CIDR': case 'VALIDATION': return t('atk_e_cidr');
        case 'TOO_BROAD': return text('atk_e_broad', { v4: rules.minPrefix[4], v6: rules.minPrefix[6] });
        case 'LOOPBACK': return t('atk_e_loopback');
        case 'DUPLICATE': return t('atk_e_duplicate');
        case 'LIMIT': return text('atk_e_limit', { n: rules.maxEntries });
        default: return errorMessage(err);
      }
    },
  };
}

function RuleDialog({ kind, rules, onAdded, onClose }: {
  kind: 'BLOCK' | 'ALLOW'; rules: RulesView; onAdded: (rule: IpRuleView) => void; onClose: () => void;
}) {
  const { t, duration } = useTexts();
  const { add, errorText } = useAddRule(rules);
  const [cidr, setCidr] = useState('');
  const [note, setNote] = useState('');
  const [days, setDays] = useState<number | null>(null);
  useUnsavedChanges(cidr !== '' || note !== '');
  const save = useMutation({
    mutationFn: () => add({ kind, cidr: cidr.trim(), note: note.trim(), expiresInDays: days }),
    onSuccess: (rule) => { if (rule) onAdded(rule); },
    onError: () => undefined, // shown at the field
  });
  return (
    <FormDialog title={t(kind === 'BLOCK' ? 'atk_block' : 'atk_except')} submitLabel={t(kind === 'BLOCK' ? 'atk_block_ok' : 'atk_mine_add')}
      canSave={cidr.trim() !== ''} busy={save.isPending} onSubmit={() => save.mutate()} onClose={onClose}>
      <Field label={t('atk_f_cidr')} hint={t('atk_f_cidr_hint')} error={save.isError ? errorText(save.error) : null}>
        {(aria) => <input {...aria} className="input" autoComplete="off" spellCheck={false} maxLength={64} value={cidr} onChange={(e) => { setCidr(e.target.value); save.reset(); }} />}
      </Field>
      <Field label={t('atk_f_note')}>
        {(aria) => <input {...aria} className="input" autoComplete="off" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />}
      </Field>
      <Field label={t('atk_f_until')}>
        {(aria) => (
          <select {...aria} className="input" value={days ?? 0} onChange={(e) => setDays(Number(e.target.value) || null)}>
            {EXPIRY_CHOICES.map((d) => <option key={d ?? 0} value={d ?? 0}>{duration(d ?? 0)}</option>)}
          </select>
        )}
      </Field>
    </FormDialog>
  );
}

type NumberKey = 'failureAlertThreshold' | 'autoBlockThreshold' | 'autoBlockDays';

function SettingsDialog({ which, stored, onSaved, onClose }: {
  which: 'repeat' | 'mail'; stored: ProtectionSettingsView; onSaved: () => void; onClose: () => void;
}) {
  const { t, text, window, count } = useTexts();
  // what was stored when the dialog opened: the refresh in the background must not reset the input
  const [s] = useState(stored);
  const [draft, setDraft] = useState(s);
  const [checked, setChecked] = useState(false);
  const set = (patch: Partial<ProtectionSettingsView>) => { setDraft((d) => ({ ...d, ...patch })); save.reset(); };
  const wanted = { ...draft, notifyRecipient: draft.notifyRecipient.trim() };
  const changed = changedKeys(s, wanted);
  useUnsavedChanges(changed.length > 0);
  const save = useMutation({
    mutationFn: () => api.put(`${API}/settings`, Object.fromEntries(changed.map((k) => [k, wanted[k]]))),
    onSuccess: onSaved,
    onError: () => undefined, // shown in the dialog
  });
  // the numbers are checked here, so only the recipient is left for the server to refuse
  const badMail = which === 'mail' && save.error instanceof ApiError && save.error.code === 'VALIDATION';
  const outside = (k: NumberKey) => !Number.isInteger(draft[k]) || draft[k] < s.limits[k].min || draft[k] > s.limits[k].max;
  const numbers: NumberKey[] = which === 'repeat' ? ['autoBlockThreshold', 'autoBlockDays'] : ['failureAlertThreshold'];
  const enabled = which === 'repeat' ? 'autoBlockEnabled' : 'notifyEnabled';
  const title = t(which === 'repeat' ? 'atk_repeat' : 'atk_mail');
  const submit = () => {
    setChecked(true);
    if (numbers.some(outside)) return;
    save.mutate();
  };
  const number = (k: NumberKey, label: string, hint?: string) => (
    <Field label={label} {...(hint ? { hint } : {})} error={checked && outside(k) ? text('atk_e_range', s.limits[k]) : null}>
      {(aria) => <NumberInput {...aria} className="input w-28" min={s.limits[k].min} max={s.limits[k].max} value={draft[k]} onValueChange={(v) => set({ [k]: v })} />}
    </Field>
  );
  return (
    <FormDialog title={title} canSave={changed.length > 0} busy={save.isPending} onSubmit={submit} onClose={onClose}>
      <div className="flex items-center justify-between gap-4 text-sm text-fg">
        <span aria-hidden="true">{t(draft[enabled] ? 'atk_on' : 'atk_off')}</span>
        <Toggle active={draft[enabled]} label={title} onToggle={() => set({ [enabled]: !draft[enabled] })} />
      </div>
      {which === 'repeat' ? (
        <>
          {number('autoBlockThreshold', text('atk_f_threshold', { window: count('atk_in_days', s.repeatWindowDays) }))}
          {number('autoBlockDays', t('atk_f_days'), t('atk_f_days_hint'))}
        </>
      ) : (
        <>
          <Field label={t('atk_f_to')} hint={t('atk_f_to_hint')} error={badMail ? t('atk_e_mail') : null}>
            {(aria) => <input {...aria} type="text" inputMode="email" autoComplete="off" className="input" maxLength={254} value={draft.notifyRecipient} onChange={(e) => set({ notifyRecipient: e.target.value })} />}
          </Field>
          {number('failureAlertThreshold', text('atk_f_failures', { window: window(s.failureWindowSec) }), t('atk_f_failures_hint'))}
        </>
      )}
      {save.isError && !badMail && <p role="alert" className="text-danger-fg">{errorMessage(save.error)}</p>}
    </FormDialog>
  );
}

// ── Tab "Automatik" ───────────────────────────────────────────────────────────

function AutoRow({ title, on, state, onEdit, children }: { title: string; on: boolean; state: string; onEdit?: () => void; children: ReactNode }) {
  const t = useT();
  return (
    <li className="flex flex-col gap-3 p-4 text-sm sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="min-w-0 break-words">
        <h2 className="font-medium text-fg">{title}</h2>
        {children}
      </div>
      <div className="flex shrink-0 items-center gap-3">
        <span className={`inline-flex items-center gap-1 ${on ? 'text-success-fg' : 'text-fg-muted'}`}>{on && <Check size={14} aria-hidden="true" />}{state}</span>
        {onEdit && <button type="button" className="btn-secondary" aria-label={`${t('atk_edit')}: ${title}`} onClick={onEdit}>{t('atk_edit')}</button>}
      </div>
    </li>
  );
}

function Automatic({ s, canWrite, onChanged }: { s: ProtectionSettingsView; canWrite: boolean; onChanged: () => void }) {
  const { t, text, count, window, duration } = useTexts();
  const [dialog, setDialog] = useState<'repeat' | 'mail' | null>(null);
  const { ip, account } = s.lockLimits;
  const onOff = (on: boolean) => t(on ? 'atk_on' : 'atk_off');
  const edit = (which: 'repeat' | 'mail') => (canWrite ? { onEdit: () => setDialog(which) } : {});
  const to = s.effectiveRecipients.join(', ');
  return (
    <>
      <ul className="divide-y divide-line rounded border border-line bg-surface">
        <AutoRow title={t('atk_temp')} on state={t('atk_always_on')}>
          <p className="text-fg-muted">
            {ip.windowSec === account.windowSec
              ? text(account.maxFailures === 1 ? 'atk_temp_same_one' : 'atk_temp_same', { ip: ip.maxFailures, account: account.maxFailures, window: window(ip.windowSec) })
              : text('atk_temp_two', {
                ip: count('atk_failures', ip.maxFailures), ipWindow: window(ip.windowSec),
                account: count('atk_failures', account.maxFailures), accountWindow: window(account.windowSec),
              })}
          </p>
        </AutoRow>
        <AutoRow title={t('atk_repeat')} on={s.autoBlockEnabled} state={onOff(s.autoBlockEnabled)} {...edit('repeat')}>
          <p className="text-fg-muted">
            {text('atk_repeat_text', {
              n: s.autoBlockThreshold, window: count('atk_in_days', s.repeatWindowDays),
              steps: escalationText(s.autoBlockSteps, { first: t('atk_first'), then: t('atk_then'), duration }),
            })}
          </p>
        </AutoRow>
        <AutoRow title={t('atk_mail')} on={s.notifyEnabled} state={onOff(s.notifyEnabled)} {...edit('mail')}>
          {to ? (
            <p className="text-fg-muted">
              {s.failureAlertThreshold > 0
                ? text('atk_mail_text', { to, failures: count('atk_failures', s.failureAlertThreshold), window: window(s.failureWindowSec) })
                : text('atk_mail_text_locks', { to })}
            </p>
          ) : s.notifyEnabled && <p role="status" className="text-warning-fg">{t('atk_mail_none')}</p>}
        </AutoRow>
      </ul>
      {dialog && (
        <SettingsDialog which={dialog} stored={s} onClose={() => setDialog(null)}
          onSaved={() => { setDialog(null); toast.success(t('atk_saved')); onChanged(); }} />
      )}
    </>
  );
}

// ── Tab "Nie sperren" ─────────────────────────────────────────────────────────

function Exceptions({ rules, canWrite, onAdd, onChanged }: { rules: RulesView; canWrite: boolean; onAdd: () => void; onChanged: () => void }) {
  const { t, text, country, until } = useTexts();
  const confirm = useConfirm();
  const { add, errorText } = useAddRule(rules);
  const { callerIp: ip, callerVerdict, callerPrivate } = rules;
  const entries = rules.allow.filter((r) => !r.expired);
  const remove = useMutation({
    mutationFn: (r: IpRuleView) => api.delete(`${API}/rules/${encodeURIComponent(r.id)}`),
    onSuccess: (_a, r) => { toast.success(text('atk_removed', { who: displayCidr(r.cidr) })); },
    onError: toastError,
    onSettled: onChanged,
  });
  const addOwn = useMutation({
    mutationFn: () => add({ kind: 'ALLOW', cidr: ip, note: '', expiresInDays: null }),
    onSuccess: () => { toast.success(text('atk_excepted', { who: ip })); },
    onError: (e) => toast.error(errorText(e)),
    onSettled: onChanged,
  });
  const askRemove = async (r: IpRuleView) => {
    if (await confirm({ title: t('atk_remove_title'), message: text('atk_remove_message', { who: displayCidr(r.cidr) }), confirmLabel: t('atk_remove') })) remove.mutate(r);
  };
  const askOwn = async () => {
    if (callerPrivate && !(await confirm({ title: text('atk_private_title', { ip }), message: t('atk_private_message'), confirmLabel: t('atk_mine_add') }))) return;
    addOwn.mutate();
  };
  return (
    <>
      <List why="atk_col_note" empty={entries.length + rules.envExempt.length === 0 ? t('atk_never_none') : null}>
        {entries.map((r) => {
          const who = displayCidr(r.cidr);
          return (
            <Row key={r.id} who={who} kind={[t(kindKey(who)), country(r.country)].filter(Boolean).join(', ')} until={until(r.expiresAt ? Date.parse(r.expiresAt) : null)}
              why={<p className="text-fg">{r.note}</p>}
              action={canWrite && (
                <button type="button" className="btn-secondary" disabled={remove.isPending} aria-label={`${t('atk_remove')}: ${who}`} onClick={() => { void askRemove(r); }}>{t('atk_remove')}</button>
              )} />
          );
        })}
        {rules.envExempt.map((cidr) => (
          <Row key={`env:${cidr}`} who={cidr} kind={t(kindKey(displayCidr(cidr)))} until={t('atk_permanent')}
            why={<><p className="text-fg">{t('atk_env')}</p><p className="break-all text-fg-muted">MAIL_AUTH_EXEMPT_CIDRS</p></>} />
        ))}
      </List>
      {ip && callerVerdict !== 'allow' && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded border border-line bg-surface px-4 py-3">
          <p className="min-w-0 break-words text-sm text-fg-muted">{text('atk_mine', { ip })}</p>
          {canWrite && <button type="button" className="btn-secondary" disabled={addOwn.isPending} onClick={() => { void askOwn(); }}>{t('atk_mine_add')}</button>}
        </div>
      )}
      {canWrite && (
        <button type="button" onClick={onAdd} className="mt-3 flex min-h-8 items-center gap-1.5 text-sm text-accent-fg hover:underline">
          <Plus size={14} aria-hidden="true" /> {t('atk_except')}
        </button>
      )}
    </>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────

/** Events of the last 24 hours in one line; a failed load is never "no events". */
function Events({ data, isError, onRetry }: { data: AttackSummary | undefined; isError: boolean; onRetry: () => void }) {
  const { t, count } = useTexts();
  const lang = useLanguageStore((s) => s.lang);
  if (!data) {
    return isError
      ? <p className="mt-1 text-sm text-danger-fg">{t('atk_events_failed')} <button type="button" className="underline hover:no-underline" onClick={onRetry}>{t('atk_retry')}</button></p>
      : null;
  }
  const byProtocol = data.byProtocol ?? [];
  const total = data.total24h ?? byProtocol.reduce((n, p) => n + p.count, 0);
  const parts = byProtocol.map((p) => `${p.protocol === 'all' ? t('atk_events_overall') : protocolLabel(p.protocol)} ${p.count.toLocaleString(lang)}`);
  return (
    <p className="mt-1 text-sm text-fg-muted">
      {total === 0 ? t('atk_events_none') : count('atk_events', total)}{total > 0 && parts.length > 0 && `: ${parts.join(', ')}`}
    </p>
  );
}

type Tab = 'blocked' | 'never' | 'auto';

export function AttackProtectionPage() {
  const { t, text } = useTexts();
  const lang = useLanguageStore((s) => s.lang);
  const confirm = useConfirm();
  const { can } = usePermissions();
  const canWrite = can('hygiene', 'write');
  const [tab, setTab] = useState<Tab>('blocked');
  const [dialog, setDialog] = useState<'BLOCK' | 'ALLOW' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const headline = useRef<HTMLParagraphElement>(null);

  // every failure is shown in place, so none of them needs a toast as well
  const live = { refetchInterval: AUTO_REFRESH_MS, meta: { silentError: true } };
  const locks = useQuery<LocksView>({ queryKey: ['ap-locks'], queryFn: () => api.get(`${API}/locks`), ...live });
  const rules = useQuery<RulesView>({ queryKey: ['ap-rules'], queryFn: () => api.get(`${API}/rules`), ...live });
  const settings = useQuery<ProtectionSettingsView>({ queryKey: ['ap-settings'], queryFn: () => api.get(`${API}/settings`), ...live });
  const summary = useQuery<AttackSummary>({ queryKey: ['attack-summary'], queryFn: () => api.get('/admin/security/attacks/summary'), ...live });
  const reload = () => { void locks.refetch(); void rules.refetch(); };

  const rows = locks.data && rules.data ? mergeBlocked(locks.data, rules.data.block, locks.dataUpdatedAt) : null;
  const blocked = rows?.filter((r) => !r.exempt).length ?? 0;
  const nameOf = (row: BlockedRow) => row.who ?? t('atk_unknown_account');

  const unlock = useMutation({
    mutationFn: (row: BlockedRow) => unlockRow(row, {
      removeRule: (id) => api.delete(`${API}/rules/${encodeURIComponent(id)}`),
      // the next lock starts at the shortest duration again
      release: (scope, id) => api.post(`${API}/locks/release`, { scope, id, resetStrikes: true }),
    }),
    onMutate: () => setProblem(null),
    onSuccess: (result, row) => {
      const who = nameOf(row);
      const left = unlockProblem(row, result);
      if (left) setProblem(text(left.key, { who, error: errorMessage(left.error), by: left.by ?? '' }));
      else toast.success(text('atk_unlocked', { who }));
      headline.current?.focus(); // the button that had the focus goes with its row
    },
    onSettled: reload,
  });
  const askUnlock = async (row: BlockedRow) => {
    if (row.rule && !(await confirm({
      title: text('atk_unlock_title', { who: nameOf(row) }), message: t('atk_unlock_message'), confirmLabel: t('atk_unlock'), tone: 'primary',
    }))) return;
    unlock.mutate(row);
  };

  const label = (key: TranslationKey, n?: number) => <>{t(key)}{n !== undefined && <span className="tabular-nums">{' '}{n.toLocaleString(lang)}</span>}</>;
  const loading = <p className="text-sm text-fg-subtle" aria-busy="true">{t('action_loading')}</p>;
  const listFailed = (tab === 'blocked' && locks.isError) || rules.isError;

  return (
    <div className={PAGE_CLASS}>
      <PageHeader titleKey="nav_attack_protection" />
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          {rows && (
            <p ref={headline} tabIndex={-1} className="text-lg font-semibold text-fg focus:outline-none">
              {blocked === 0 && !locks.data?.truncated ? t('atk_head_none') : text(locks.data?.truncated ? 'atk_head_more' : 'atk_head', { n: blocked.toLocaleString(lang) })}
            </p>
          )}
          <Events data={summary.data} isError={summary.isError} onRetry={() => { void summary.refetch(); }} />
        </div>
        {canWrite && rules.data && (
          <button type="button" className="btn-primary" onClick={() => setDialog('BLOCK')}><Plus size={14} aria-hidden="true" /> {t('atk_block')}</button>
        )}
      </div>

      <Tabs<Tab> label={t('nav_attack_protection')} active={tab} onSelect={setTab} tabs={[
        { id: 'blocked', label: label('atk_tab_blocked', rows ? blocked : undefined) },
        { id: 'never', label: label('atk_tab_never', rules.data && rules.data.allow.filter((r) => !r.expired).length + rules.data.envExempt.length) },
        { id: 'auto', label: label('atk_tab_auto') },
      ]}>
        {tab === 'auto' ? (
          <div className="space-y-3">
            {settings.isError && <LoadError onRetry={() => { void settings.refetch(); }} />}
            {settings.data ? <Automatic s={settings.data} canWrite={canWrite} onChanged={() => { void settings.refetch(); }} /> : !settings.isError && loading}
          </div>
        ) : (
          <>
            {listFailed && <div className="mb-3"><LoadError onRetry={reload} /></div>}
            {tab === 'blocked' && problem && <div className="mb-3"><Notice tone="error">{problem}</Notice></div>}
            {tab === 'never'
              ? (rules.data ? <Exceptions rules={rules.data} canWrite={canWrite} onAdd={() => setDialog('ALLOW')} onChanged={reload} /> : !listFailed && loading)
              : rows ? (
                <List why="atk_col_why" empty={rows.length === 0 ? t('atk_head_none') : null}>
                  {rows.map((row) => (
                    <BlockedItem key={row.key} row={row} name={nameOf(row)} action={canWrite && (
                      <button type="button" className="btn-secondary" disabled={unlock.isPending} aria-label={`${t('atk_unlock')}: ${nameOf(row)}`}
                        onClick={() => { void askUnlock(row); }}>{t('atk_unlock')}</button>
                    )} />
                  ))}
                </List>
              ) : !listFailed && loading}
            {tab === 'blocked' && locks.data?.truncated && <p className="mt-3 text-sm text-fg-muted">{t('atk_truncated')}</p>}
            {rules.data && <Attribution />}
          </>
        )}
      </Tabs>

      {dialog && rules.data && (
        <RuleDialog kind={dialog} rules={rules.data} onClose={() => setDialog(null)} onAdded={(rule) => {
          toast.success(text(dialog === 'BLOCK' ? 'atk_blocked' : 'atk_excepted', { who: displayCidr(rule.cidr) }));
          setDialog(null);
          reload();
        }} />
      )}
    </div>
  );
}
