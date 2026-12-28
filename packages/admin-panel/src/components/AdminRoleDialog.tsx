import { useId, useRef, useState, type FormEvent } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { api } from '../api/client.js';
import { Modal } from './Modal.js';
import { useConfirm } from './ConfirmDialog.js';
import { useT } from '../i18n/useT.js';
import { ApiError, errorMessage } from '../lib/errors.js';
import { isScopableRole } from '../lib/permissions.js';
import {
  ADMIN_ROLES, assignmentBody, candidates, domainOptions, initialChoice, roleErrorKey, saveBlocker,
  type DomainOption, type RoleAccount,
} from '../lib/adminRoles.js';

const BLOCKER_TEXT = { account: 'rbac_need_account', role: 'rbac_need_role', domains: 'rbac_need_domains' } as const;
const option = 'flex items-start gap-2 text-sm text-fg cursor-pointer';

/** Text of a role API error in the UI language. */
export function useRoleError(): (err: unknown) => string {
  const t = useT();
  return (err) => {
    const key = roleErrorKey(err instanceof ApiError ? err.code : undefined);
    return key ? t(key) : errorMessage(err);
  };
}

/** Gives an account an admin role (`admin` null) or changes role and area of an admin. */
export function AdminRoleDialog({ admin, accounts, ownId, onSaved, onClose }: {
  admin: RoleAccount | null;
  accounts: readonly RoleAccount[];
  ownId: string | undefined;
  onSaved: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const confirm = useConfirm();
  const errorText = useRoleError();
  const id = useId();
  const [account, setAccount] = useState(admin);
  const [choice, setChoice] = useState(() => initialChoice(admin));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const blocker = saveBlocker(account, choice);
  const name = account ? account.displayName || account.email : '';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!account || !choice.role || blocker || busy) return;
    if (choice.role === 'ORGANIZATION_MANAGEMENT' && !(await confirm({
      title: t('rbac_full_title'), message: t('rbac_full_message').replace('{name}', () => name), confirmLabel: t('rbac_full_confirm'),
    }))) return;
    setBusy(true);
    setError(null);
    try {
      await api.put(`/admin/organisation/role-assignments/${account.id}`, assignmentBody(choice.role, choice));
      onSaved();
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <Modal onClose={() => { if (!busy) onClose(); }} closeOnBackdrop={!busy} labelledBy={`${id}-title`}
      className="bg-surface rounded-lg shadow-xl w-full max-w-md p-6">
      <h2 id={`${id}-title`} className="text-base font-semibold text-fg mb-4">{t(admin ? 'rbac_change_title' : 'rbac_add')}</h2>
      <form className="space-y-4" onSubmit={(e) => { void submit(e); }}>
        {admin ? (
          <p className="text-sm font-medium text-fg break-words">
            {name}<span className="block text-xs font-normal text-fg-subtle break-all">{admin.email}</span>
          </p>
        ) : <AccountPicker accounts={accounts} picked={account} onPick={setAccount} />}

        <fieldset className="space-y-2">
          <legend className="mb-2 text-sm font-semibold text-fg">{t('rbac_role')}</legend>
          {ADMIN_ROLES.map((r) => (
            <label key={r} className={option}>
              <input type="radio" name={`${id}-role`} className="mt-0.5" checked={choice.role === r}
                onChange={() => setChoice((c) => ({ ...c, role: r }))} />
              <span>{t(`role_label_${r}`)}<span className="block text-xs text-fg-subtle">{t(`role_desc_${r}`)}</span></span>
            </label>
          ))}
        </fieldset>

        {choice.role && isScopableRole(choice.role) && (
          <fieldset className="space-y-2">
            <legend className="mb-2 text-sm font-semibold text-fg">{t('rbac_area')}</legend>
            {([true, false] as const).map((all) => (
              <label key={String(all)} className={option}>
                <input type="radio" name={`${id}-area`} className="mt-0.5" checked={choice.all === all}
                  onChange={() => setChoice((c) => ({ ...c, all }))} />
                {t(all ? 'rbac_all_domains' : 'rbac_some_domains')}
              </label>
            ))}
            {!choice.all && <DomainChecklist picked={choice.picked} onChange={(picked) => setChoice((c) => ({ ...c, picked }))} />}
          </fieldset>
        )}

        {admin && admin.id === ownId && <p className="text-sm text-warning-fg">{t('rbac_own_warning')}</p>}
        {admin && <p className="text-xs text-fg-subtle">{t('mox_sessions_end_message')}</p>}
        {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <p id={`${id}-reason`} role="status" className="mr-auto text-xs text-fg-subtle">
            {blocker && blocker !== 'unchanged' && t(BLOCKER_TEXT[blocker])}
          </p>
          <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>{t('action_cancel')}</button>
          <button type="submit" className="btn-primary" disabled={blocker !== null || busy} aria-describedby={`${id}-reason`}>
            {busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {t('action_save')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

const MAX_HITS = 8;

function AccountPicker({ accounts, picked, onPick }: {
  accounts: readonly RoleAccount[]; picked: RoleAccount | null; onPick: (a: RoleAccount | null) => void;
}) {
  const t = useT();
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const found = picked ? [] : candidates(accounts, query);
  const hits = found.slice(0, MAX_HITS);
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-sm font-semibold text-fg">{t('rbac_account')}</label>
      <input id={id} ref={inputRef} type="search" className="input w-full" autoComplete="off" value={query}
        placeholder={t('rbac_search')} aria-controls={`${id}-hits`}
        onChange={(e) => { setQuery(e.target.value); onPick(null); }} />
      <ul id={`${id}-hits`} aria-label={t('rbac_hits')} hidden={hits.length === 0}
        className="mt-1 max-h-40 divide-y divide-line overflow-y-auto rounded border border-line">
        {hits.map((a) => (
          <li key={a.id}>
            <button type="button" className="w-full px-3 py-1.5 text-left text-sm text-fg outline-none hover:bg-surface-2 focus-visible:bg-surface-2"
              onClick={() => { onPick(a); setQuery(a.email); inputRef.current?.focus(); }}>
              {a.displayName || a.email}
              <span className="block text-xs text-fg-subtle break-all">{a.email}{!a.active && ` · ${t('rbac_inactive')}`}</span>
            </button>
          </li>
        ))}
      </ul>
      <p role="status" className="mt-1 text-xs text-fg-subtle">
        {picked ? picked.displayName : query.trim() && (found.length === 0 ? t('rbac_no_account')
          : found.length > MAX_HITS && t('list_capped_note').replace('{n}', String(MAX_HITS)))}
      </p>
    </div>
  );
}

function DomainChecklist({ picked, onChange }: { picked: DomainOption[]; onChange: (d: DomainOption[]) => void }) {
  const t = useT();
  const [query, setQuery] = useState('');
  // searched on the server: an installation may have more domains than one page
  const domains = useQuery({
    queryKey: ['admin-rbac-domains', query.trim()],
    queryFn: () => api.get<{ domains?: DomainOption[]; total?: number }>(`/admin/domains?limit=200&search=${encodeURIComponent(query.trim())}`)
      .then((r) => ({ items: (r.domains ?? []).map((d) => ({ id: d.id, name: d.name })), total: r.total ?? 0 })),
    placeholderData: keepPreviousData,
  });
  const { items, total } = domains.data ?? { items: [], total: 0 };
  const isPicked = (d: DomainOption) => picked.some((p) => p.id === d.id);
  return (
    <div className="pl-6">
      <input type="search" className="input mb-2 w-full" value={query} onChange={(e) => setQuery(e.target.value)}
        placeholder={t('rbac_domain_search')} aria-label={t('rbac_domain_search')} />
      {total > items.length && <p className="mb-2 text-xs text-fg-subtle">{t('list_capped_note').replace('{n}', String(items.length))}</p>}
      {domains.isError && (
        <div role="alert" className="mb-2 flex flex-wrap items-center gap-3 text-sm text-danger-fg">
          <span>{t('mcp_load_failed')}</span>
          <button type="button" className="btn-secondary" onClick={() => { void domains.refetch(); }}>{t('mcp_retry')}</button>
        </div>
      )}
      <div className="max-h-48 space-y-1 overflow-y-auto">
        {domainOptions(items, picked, query).map((d) => (
          <label key={d.id} className={option}>
            <input type="checkbox" className="mt-0.5" checked={isPicked(d)}
              onChange={() => onChange(isPicked(d) ? picked.filter((p) => p.id !== d.id) : [...picked, d])} />
            <span className="break-all">{d.name}</span>
          </label>
        ))}
      </div>
    </div>
  );
}
