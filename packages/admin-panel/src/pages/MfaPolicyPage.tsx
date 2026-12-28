import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Info, Loader2, Pencil, Plus, Search, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges.js';
import { FormDialog } from '../components/FormDialog.js';
import { NumberInput } from '../components/NumberInput.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SaveBar } from '../components/SaveBar.js';
import { Toggle } from '../components/Toggle.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { LoadError, Notice } from './backups/shared.js';
import { fill } from '../lib/backupOverview.js';
import { errorMessage } from '../lib/errors.js';
import {
  ADMIN_GRACE_MAX_DAYS, REMEMBER_MAX_DAYS, REMEMBER_PRESETS, adminsWithoutMfa, changedFields, factorMissing, formProblem,
  overrideLeavesAdminWithoutMfa, rememberChoice, requiredFor, weakensPolicy,
  type AdminAccount, type AdminRule, type MfaCounts, type MfaLevel, type MfaPolicyForm, type OverrideChoice,
} from '../lib/mfaPolicy.js';

/**
 * BCP → Authentifizierung → Mehrstufige Anmeldung: one table with the rules of
 * administrators and users, and the exceptions of single accounts. Server:
 * GET/PUT /admin/settings/mfa-policy (area organisation), /admin/user-mfa (area
 * recipients, scoped). Docs: docs/mfa-policy.md.
 */

interface PolicyResponse {
  policy: MfaPolicyForm;
  admins: AdminAccount[];
  counts: { admins: MfaCounts; users: MfaCounts };
}

interface Account {
  id: string;
  email: string;
  displayName: string;
  role: string;
  mfaPolicy: MfaLevel | null;
  enrolled: boolean;
  /** The signed-in admin's own account: the server refuses an exception. */
  self: boolean;
}
interface AccountList { items: Account[]; more: boolean }

const LEVEL_KEYS: Record<MfaLevel, TranslationKey> = { off: 'mfp_level_off', optional: 'mfp_level_optional', required: 'mfp_level_required' };
const LEVELS: ReadonlyArray<[MfaLevel, TranslationKey]> = [
  ['off', LEVEL_KEYS.off], ['optional', LEVEL_KEYS.optional], ['required', LEVEL_KEYS.required],
];
const ADMIN_RULES: ReadonlyArray<[AdminRule, TranslationKey]> = [['as_users', 'mfp_as_users'], ['required', 'mfp_level_required']];
const EXCEPTION_LIMIT = 500;

// ── Building blocks ───────────────────────────────────────────────────────────

/** One choice of a few, shown side by side; the plain value for read-only admins. */
function Segments<T extends string>({ name, label, value, options, onChange, canWrite }: {
  name: string; label: string; value: T | null; options: ReadonlyArray<[T, TranslationKey]>; onChange: (v: T) => void; canWrite: boolean;
}) {
  const t = useT();
  if (!canWrite) return <p className="text-fg">{options.filter(([v]) => v === value).map(([, key]) => t(key))}</p>;
  return (
    <fieldset className="inline-flex min-w-0 max-w-full flex-wrap overflow-hidden rounded border border-line-strong">
      <legend className="sr-only">{label}</legend>
      {options.map(([v, key]) => (
        <label key={v} className="cursor-pointer border-l border-line first-of-type:border-l-0">
          <input type="radio" name={name} className="peer sr-only" checked={value === v} onChange={() => onChange(v)} />
          <span className="block px-3 py-1.5 text-fg-muted peer-checked:bg-accent peer-checked:font-medium peer-checked:text-white peer-focus-visible:ring-2 peer-focus-visible:ring-inset peer-focus-visible:ring-accent-fg forced-colors:peer-checked:outline forced-colors:peer-checked:-outline-offset-2">
            {t(key)}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function Row({ label, admins, users }: { label: string; admins: ReactNode; users: ReactNode }) {
  const t = useT();
  return (
    <div className="grid gap-x-4 gap-y-3 border-t border-line px-4 py-3.5 text-sm sm:grid-cols-[9.5rem_minmax(0,1fr)_minmax(0,1fr)]">
      <h2 className="font-medium text-fg sm:pt-1.5 sm:font-normal sm:text-fg-muted">{label}</h2>
      {([['mfp_admins', admins], ['mfp_users', users]] as const).map(([key, cell]) => cell !== null && (
        <div key={key} className={`min-w-0 space-y-1.5 ${key === 'mfp_users' ? 'sm:col-start-3' : ''}`}>
          {/* stacked on a phone: every cell names its column */}
          <p className="text-xs text-fg-muted sm:hidden">{t(key)}</p>
          {cell}
        </div>
      ))}
    </div>
  );
}

const Hint = ({ children }: { children: ReactNode }) => <p className="text-xs text-fg-muted">{children}</p>;

function Enrolled({ counts }: { counts: MfaCounts }) {
  const t = useT();
  return (
    <p className="flex items-center gap-1.5 text-xs text-fg-muted">
      {counts.total > 0 && counts.enrolled === counts.total && <CheckCircle2 size={14} className="shrink-0 text-success-fg" aria-hidden="true" />}
      {fill(t('mfp_enrolled'), { n: counts.enrolled, total: counts.total })}
    </p>
  );
}

function Days({ value, onChange, min, max, label, canWrite }: {
  value: number; onChange: (v: number) => void; min: number; max: number; label: string; canWrite: boolean;
}) {
  const t = useT();
  const unit = t(value === 1 ? 'unit_day' : 'unit_days');
  if (!canWrite) return <p className="text-fg">{value} {unit}</p>;
  return (
    <span className="inline-flex items-center gap-2 text-fg">
      <NumberInput value={value} min={min} max={max} aria-label={label} onValueChange={onChange} className="input w-20" /> {unit}
    </span>
  );
}

/** The grace period of a group, or why there is none. */
function Grace({ scope, count, none, ...days }: { scope: ReturnType<typeof requiredFor>; count: number; none: TranslationKey } & Parameters<typeof Days>[0]) {
  const t = useT();
  if (scope === 'none') return <p className="text-fg-muted sm:pt-1.5">{t(none)}</p>;
  return (
    <>
      <Days {...days} />
      {scope === 'exceptions' && <ExceptionsOnly count={count} />}
    </>
  );
}

function ExceptionsOnly({ count }: { count: number }) {
  const t = useT();
  return <Hint>{count === 1 ? t('mfp_only_exceptions_one') : fill(t('mfp_only_exceptions'), { n: count })}</Hint>;
}

function Remember({ value, onChange, max, label, canWrite }: {
  value: number; onChange: (v: number) => void; max: number; label: string; canWrite: boolean;
}) {
  const t = useT();
  const text = (d: number) => (d === 0 ? t('mfp_remember_off') : `${d} ${t(d === 1 ? 'unit_day' : 'unit_days')}`);
  // stays while typing: 300 passes 30 on its way
  const [custom, setCustom] = useState(false);
  if (!canWrite) return <p className="text-fg">{text(value)}</p>;
  const choice = custom && value > 0 ? 'custom' : rememberChoice(value);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select className="input w-40" value={choice} aria-label={label}
        onChange={(e) => {
          const own = e.target.value === 'custom';
          setCustom(own);
          onChange(own ? value || Math.min(14, max) : Number(e.target.value));
        }}>
        {REMEMBER_PRESETS.filter((d) => d <= max || d === value).map((d) => <option key={d} value={String(d)}>{text(d)}</option>)}
        {max > 0 && <option value="custom">{t('mfp_remember_custom')}</option>}
      </select>
      {choice === 'custom' && <Days value={value} onChange={onChange} min={1} max={max} label={label} canWrite />}
    </div>
  );
}

function FactorNotice({ text }: { text: string }) {
  const t = useT();
  return (
    <Notice tone="warn" action={
      <a className="shrink-0 underline hover:no-underline" href="/settings#signin" target="_blank" rel="noopener noreferrer">{t('mfp_setup_factor')}</a>
    }>{text}</Notice>
  );
}

// ── Exceptions ────────────────────────────────────────────────────────────────

const nameOf = (a: Account): string => a.displayName || a.email;

function AccountText({ account: a }: { account: Account }) {
  const t = useT();
  return (
    <span className="min-w-0">
      <span className="block break-words text-fg">{nameOf(a)}{a.role !== 'USER' && <span className="text-fg-muted"> · {t(`role_label_${a.role}` as TranslationKey)}</span>}</span>
      <span className="block break-all text-xs text-fg-muted">{a.email}</span>
    </span>
  );
}

function useSaveException(onDone: () => void) {
  const t = useT();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; mfaPolicy: OverrideChoice }) => api.put(`/admin/user-mfa/${v.id}`, { mfaPolicy: v.mfaPolicy }),
    onSuccess: (_r, v) => {
      toast.success(t(v.mfaPolicy === 'inherit' ? 'mfp_exception_removed' : 'mfp_exception_saved'));
      for (const key of ['admin-user-mfa', 'admin-user-mfa-detail', 'admin-mfa-policy']) void qc.invalidateQueries({ queryKey: [key] });
      onDone();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
}

/** Asks first when the choice leaves an administrator without the requirement. */
function useConfirmAdmin(form: Pick<MfaPolicyForm, 'users' | 'admins'>) {
  const t = useT();
  const confirm = useConfirm();
  return async (a: Account, choice: OverrideChoice): Promise<boolean> => !overrideLeavesAdminWithoutMfa(form, a.role, choice)
    || confirm({ title: t('mfp_admin_confirm_title'), message: fill(t('mfp_admin_confirm_text'), { name: nameOf(a) }), confirmLabel: t('mfp_admin_confirm_ok') });
}

function AccountPicker({ onPick }: { onPick: (a: Account) => void }) {
  const t = useT();
  const [q, setQ] = useState('');
  const [asked, setAsked] = useState('');
  useEffect(() => { const timer = setTimeout(() => setAsked(q.trim()), 300); return () => clearTimeout(timer); }, [q]);
  const { data, isError, refetch } = useQuery({
    queryKey: ['admin-user-mfa', 'pick', asked],
    queryFn: () => api.get<AccountList>(`/admin/user-mfa?${new URLSearchParams({ limit: '20', ...(asked ? { q: asked } : {}) }).toString()}`),
  });
  return (
    <div className="space-y-2">
      <label className="field-label" htmlFor="mfp-search">{t('mfp_account')}</label>
      <div className="relative">
        <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-subtle" aria-hidden="true" />
        <input id="mfp-search" type="search" autoComplete="off" className="input pl-8" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('mfp_search')}
          onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }} />
      </div>
      {isError ? <LoadError onRetry={() => void refetch()} /> : !data ? <Loader2 size={16} className="animate-spin text-fg-subtle" aria-label={t('mfp_loading')} /> : (
        <>
          <ul className="max-h-64 divide-y divide-line overflow-y-auto rounded border border-line">
            {data.items.map((a) => (
              <li key={a.id}>
                <button type="button" disabled={a.self} onClick={() => onPick(a)}
                  className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-fg disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent">
                  <AccountText account={a} />
                  <span className="shrink-0 text-xs text-fg-muted">{a.self ? t('mfp_own_account_short') : a.mfaPolicy && t(LEVEL_KEYS[a.mfaPolicy])}</span>
                </button>
              </li>
            ))}
            {data.items.length === 0 && <li className="px-3 py-2 text-fg-muted">{t('mfp_no_match')}</li>}
          </ul>
          <p role="status" className="text-xs text-fg-muted">{data.more && t('mfp_more_matches')}</p>
        </>
      )}
    </div>
  );
}

function ExceptionDialog({ account: initial, form, onClose }: { account: Account | null; form: MfaPolicyForm; onClose: () => void }) {
  const t = useT();
  const [account, setAccount] = useState(initial);
  const [level, setLevel] = useState<MfaLevel>(initial?.mfaPolicy ?? 'required');
  const confirmAdmin = useConfirmAdmin(form);
  const save = useSaveException(onClose);
  const changed = account !== null && level !== account.mfaPolicy;
  useUnsavedChanges(changed);
  return (
    <FormDialog title={t(initial ? 'mfp_exception_edit' : 'mfp_exception_new')} onClose={onClose} canSave={changed} busy={save.isPending}
      onSubmit={() => { void (async () => { if (account && await confirmAdmin(account, level)) save.mutate({ id: account.id, mfaPolicy: level }); })(); }}>
      {account === null ? <AccountPicker onPick={(a) => { setAccount(a); setLevel(a.mfaPolicy ?? 'required'); }} /> : (
        <>
          <div className="flex items-start justify-between gap-3">
            <AccountText account={account} />
            {!initial && <button type="button" className="shrink-0 text-accent-fg hover:underline" onClick={() => setAccount(null)}>{t('mfp_other_account')}</button>}
          </div>
          <div>
            <p className="field-label" aria-hidden="true">{t('mfp_factor')}</p>
            <Segments name="mfp-exception" label={t('mfp_factor')} value={level} options={LEVELS} onChange={setLevel} canWrite />
          </div>
          {/* storage mfa-enforcement: only a plain user who was not required before gets a new grace period */}
          {account.role === 'USER' && level === 'required' && <Hint>{t('mfp_exception_grace')}</Hint>}
        </>
      )}
    </FormDialog>
  );
}

function Exceptions({ form }: { form: MfaPolicyForm }) {
  const t = useT();
  const confirm = useConfirm();
  const permissions = usePermissions();
  const mayWrite = permissions.can('recipients', 'write');
  const noFactor = factorMissing(permissions);
  const canWrite = mayWrite && !noFactor;
  const [dialog, setDialog] = useState<{ account: Account | null } | null>(null);
  const remove = useSaveException(() => undefined);
  const { data, isError, refetch } = useQuery({
    queryKey: ['admin-user-mfa', 'exceptions'],
    queryFn: () => api.get<AccountList>(`/admin/user-mfa?overrides=1&limit=${EXCEPTION_LIMIT}`),
  });
  const onRemove = async (a: Account) => {
    const message = fill(t(overrideLeavesAdminWithoutMfa(form, a.role, 'inherit') ? 'mfp_admin_confirm_text' : 'mfp_remove_text'), { name: nameOf(a) });
    if (await confirm({ title: t('mfp_remove_title'), message, confirmLabel: t('mfp_remove_ok') })) remove.mutate({ id: a.id, mfaPolicy: 'inherit' });
  };
  return (
    <section className="space-y-3" aria-labelledby="mfp-exceptions">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 id="mfp-exceptions" className="text-base font-semibold text-fg">{t('mfp_exceptions')}</h2>
          <p className="text-xs text-fg-muted">{t('mfp_exceptions_hint')}</p>
        </div>
        {canWrite && (
          <button type="button" className="btn-secondary" onClick={() => setDialog({ account: null })}><Plus size={16} aria-hidden="true" />{t('mfp_exception')}</button>
        )}
      </div>
      {mayWrite && noFactor && <FactorNotice text={t('mfp_exceptions_need_factor')} />}
      {isError && !data ? <LoadError onRetry={() => void refetch()} /> : !data ? <Loader2 size={16} className="animate-spin text-fg-subtle" aria-label={t('mfp_loading')} /> : (
        <ul className="divide-y divide-line rounded-lg border border-line bg-surface text-sm">
          {data.items.length === 0 && <li className="px-4 py-3.5 text-fg-muted">{t('mfp_exceptions_none')}</li>}
          {data.items.map((a) => (
            <li key={a.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
              <span className="min-w-0 flex-1 basis-48"><AccountText account={a} /></span>
              <span className="text-fg">
                {a.mfaPolicy && t(LEVEL_KEYS[a.mfaPolicy])}
                <span className="block text-xs text-fg-muted">{t(a.enrolled ? 'mfp_factor_yes' : 'mfp_factor_no')}</span>
              </span>
              {canWrite && (a.self ? <span className="text-xs text-fg-muted">{t('mfp_own_account_short')}</span> : (
                <span className="flex gap-1">
                  <button type="button" className="btn-icon" aria-label={fill(t('mfp_edit_of'), { name: nameOf(a) })} title={t('mfp_exception_edit')} onClick={() => setDialog({ account: a })}><Pencil size={16} aria-hidden="true" /></button>
                  <button type="button" className="btn-icon" aria-label={fill(t('mfp_remove_of'), { name: nameOf(a) })} title={t('mfp_remove_ok')} disabled={remove.isPending} onClick={() => void onRemove(a)}><Trash2 size={16} aria-hidden="true" /></button>
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
      {data?.more && <p className="text-xs text-warning-fg">{fill(t('mfp_exceptions_more'), { n: EXCEPTION_LIMIT })}</p>}
      {dialog && <ExceptionDialog account={dialog.account} form={form} onClose={() => setDialog(null)} />}
    </section>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────

export function MfaPolicyPage() {
  const t = useT();
  const { data, isError, refetch } = useQuery({
    queryKey: ['admin-mfa-policy'],
    queryFn: () => api.get<PolicyResponse>('/admin/settings/mfa-policy'),
  });
  return (
    <div className={`${PAGE_CLASS} space-y-6`}>
      <PageHeader titleKey="nav_mfa" description={t('mfp_desc')} />
      {isError && !data ? <LoadError onRetry={() => void refetch()} />
        : !data ? <div className="flex h-64 items-center justify-center"><Loader2 size={16} className="animate-spin text-fg-subtle" aria-label={t('mfp_loading')} /></div>
          : <PolicyTable data={data} />}
    </div>
  );
}

function PolicyTable({ data }: { data: PolicyResponse }) {
  const t = useT();
  const qc = useQueryClient();
  const permissions = usePermissions();
  const canWrite = permissions.can('organisation', 'write');
  const saved = data.policy;
  // only the edits are kept: a refetch (after a changed exception) must not wipe them
  const [edits, setEdits] = useState<Partial<MfaPolicyForm>>({});
  const [discards, setDiscards] = useState(0); // new fields after a discard
  const typed: MfaPolicyForm = { ...saved, ...edits };
  // never longer for administrators than for users; the typed value comes back when the other one allows it
  const form: MfaPolicyForm = { ...typed, rememberDaysAdmins: Math.min(typed.rememberDaysAdmins, typed.rememberDays) };
  const set = (e: Partial<MfaPolicyForm>) => setEdits((old) => ({ ...old, ...e }));
  const changes = changedFields(saved, form);
  const count = Object.keys(changes).length;
  const problem = formProblem(form);
  const needsFactor = weakensPolicy(saved, form) && factorMissing(permissions);
  const exposed = useMemo(() => adminsWithoutMfa({ users: form.users, admins: form.admins }, data.admins), [form.users, form.admins, data.admins]);
  const adminScope = requiredFor(form.admins === 'required', data.counts.admins);
  const userScope = requiredFor(form.users === 'required', data.counts.users);

  const save = useMutation({
    mutationFn: () => api.put<PolicyResponse>('/admin/settings/mfa-policy', changes),
    onSuccess: (r) => {
      toast.success(t('mfp_saved'));
      qc.setQueryData(['admin-mfa-policy'], r);
      setEdits({});
      for (const key of ['admin-user-mfa', 'admin-user-mfa-detail', 'admin-settings']) void qc.invalidateQueries({ queryKey: [key] });
    },
  });
  const error = problem ? t(problem === 'remember_admins' ? 'mfp_remember_problem' : 'mfp_admin_grace_problem') : save.isError ? errorMessage(save.error) : null;
  const forGroup = (label: TranslationKey, group: 'mfp_admins' | 'mfp_users') => `${t(label)}: ${t(group)}`;

  return (
    <>
      <div className="space-y-2.5">
        <div className="rounded-lg border border-line bg-surface">
          <div className="grid gap-x-4 gap-y-3 px-4 py-3.5 sm:grid-cols-[9.5rem_minmax(0,1fr)_minmax(0,1fr)]">
            {([['mfp_admins', data.counts.admins], ['mfp_users', data.counts.users]] as const).map(([key, counts]) => (
              <div key={key} className={key === 'mfp_admins' ? 'sm:col-start-2' : ''}>
                <p className="text-sm font-semibold text-fg">{t(key)}</p>
                <Enrolled counts={counts} />
              </div>
            ))}
          </div>
          <Row label={t('mfp_factor')}
            admins={<>
              <Segments name="mfp-admins" label={forGroup('mfp_factor', 'mfp_admins')} value={form.admins} options={ADMIN_RULES} onChange={(admins) => set({ admins })} canWrite={canWrite} />
              {form.admins === 'required' && <Hint>{t('mfp_admins_required_hint')}</Hint>}
              {exposed.length > 0 && (
                <p role="status" className="break-words text-xs text-warning-fg">
                  {t('mfp_exposed')} {exposed.slice(0, 5).map((a) => a.email).join(', ')}{exposed.length > 5 && ` +${exposed.length - 5}`}
                </p>
              )}
            </>}
            users={<>
              <Segments name="mfp-users" label={forGroup('mfp_factor', 'mfp_users')} value={form.users} options={LEVELS} onChange={(users) => set({ users })} canWrite={canWrite} />
              <Hint>{t(`mfp_users_${form.users}_hint`)}</Hint>
            </>} />
          <Row label={t('mfp_grace')}
            admins={<Grace scope={adminScope} none={form.users === 'required' ? 'mfp_as_users' : 'mfp_only_required'} count={data.counts.admins.requiredByException} value={form.adminGraceDays} min={0} max={ADMIN_GRACE_MAX_DAYS}
              label={forGroup('mfp_grace', 'mfp_admins')} onChange={(adminGraceDays) => set({ adminGraceDays })} canWrite={canWrite} />}
            users={<Grace scope={userScope} none="mfp_only_required" count={data.counts.users.requiredByException} value={form.graceDays} min={0} max={90}
              label={forGroup('mfp_grace', 'mfp_users')} onChange={(graceDays) => set({ graceDays })} canWrite={canWrite} />} />
          {userScope !== 'none' && (
            <Row label={t('mfp_mail')} admins={null} users={<>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-fg sm:pt-1">
                <span>{t('mfp_mail_block')}</span>
                {canWrite && <Toggle active={form.blocksPrimaryPassword} label={t('mfp_mail_block')} onToggle={() => set({ blocksPrimaryPassword: !form.blocksPrimaryPassword })} />}
                <span className="text-fg-muted">{t(form.blocksPrimaryPassword ? 'mfp_on' : 'mfp_off')}</span>
              </div>
              <Hint>{t('mfp_mail_block_hint')}</Hint>
              {userScope === 'exceptions' && <ExceptionsOnly count={data.counts.users.requiredByException} />}
            </>} />
          )}
          <Row label={t('mfp_remember')}
            admins={<Remember key={`a${discards}`} value={form.rememberDaysAdmins} max={form.rememberDays} label={forGroup('mfp_remember', 'mfp_admins')}
              onChange={(days) => set({ rememberDaysAdmins: Math.min(days, form.rememberDays) })} canWrite={canWrite} />}
            users={<Remember key={`u${discards}`} value={form.rememberDays} max={REMEMBER_MAX_DAYS} label={forGroup('mfp_remember', 'mfp_users')}
              onChange={(rememberDays) => set({ rememberDays })} canWrite={canWrite} />} />
        </div>
        <p className="flex items-start gap-1.5 text-xs text-fg-muted"><Info size={14} className="mt-px shrink-0" aria-hidden="true" />{t('mfp_app_password')}</p>
      </div>

      {permissions.can('recipients') && <Exceptions form={saved} />}

      {needsFactor && <FactorNotice text={t('mfp_weaken_needs_factor')} />}
      <SaveBar count={count} saving={save.isPending} canWrite={canWrite && !needsFactor && problem === null} error={count > 0 ? error : null}
        onSave={() => save.mutate()} onDiscard={() => { setEdits({}); setDiscards(discards + 1); save.reset(); }} />
    </>
  );
}
