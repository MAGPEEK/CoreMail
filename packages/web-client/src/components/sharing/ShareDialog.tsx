import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2, X } from 'lucide-react';
import { api } from '../../api/client.js';
import type { ShareGrant, SharePermission } from '../../api/types.js';
import { Modal } from '../Modal.js';
import { Avatar } from '../Avatar.js';
import { personName } from '../../lib/sharing.js';
import { fmt, useT } from '../../i18n/useT.js';

/**
 * 10.23: one dialog for sharing a task list or a notebook (owner only). The person is
 * picked from the own domain's directory (`GET /contacts?q=`, users only) or typed as an
 * address; the server answers one identical error for any address that cannot be a grantee.
 */

interface Suggest { id: string; displayName: string; email: string }

const FIELD = 'border border-line-strong rounded-md h-9 max-md:h-11 px-2 text-base bg-surface text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg min-w-0';
const ICON_BTN = 'btn-icon max-md:min-w-11 max-md:min-h-11';

/** Where the shares of a collection live and which caches show them. */
export const SHARE_TARGETS = {
  list: { path: (id: string) => `/task-lists/${id}/shares`, key: (id: string) => ['task-lists', 'shares', id] as const, roots: [['task-lists'], ['tasks']] },
  notebook: { path: (id: string) => `/notebooks/${id}/shares`, key: (id: string) => ['notebooks', 'shares', id] as const, roots: [['notebooks'], ['notes']] },
} as const;

interface Props { kind: 'list' | 'notebook'; id: string; name: string; onClose: () => void }

export function ShareDialog({ kind, id, name, onClose }: Props) {
  const t = useT();
  const qc = useQueryClient();
  const target = SHARE_TARGETS[kind];
  const [text, setText] = useState('');
  const [debounced, setDebounced] = useState('');
  const [permission, setPermission] = useState<SharePermission>('WRITE');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [error, setError] = useState('');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const shares = useQuery({ queryKey: target.key(id), queryFn: () => api.get<ShareGrant[]>(target.path(id)) });
  const grants = useMemo(() => shares.data ?? [], [shares.data]);
  const suggest = useQuery({
    queryKey: ['contact-suggest-share', debounced],
    queryFn: () => api.get<Suggest[]>(`/contacts?q=${encodeURIComponent(debounced)}`),
    enabled: debounced.length >= 1,
    staleTime: 30_000,
  });
  const taken = useMemo(() => new Set(grants.map((g) => g.user.email.toLowerCase())), [grants]);
  const suggestions = useMemo(
    () => (suggest.data ?? []).filter((c) => c.id.startsWith('gal-') && !taken.has(c.email.toLowerCase())).slice(0, 6),
    [suggest.data, taken],
  );

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: target.key(id) });
    for (const root of target.roots) void qc.invalidateQueries({ queryKey: root });
  };
  const fail = (e: Error) => setError(e.message);
  const add = useMutation({
    mutationFn: (email: string) => api.post(target.path(id), { email, permission }),
    onSuccess: () => { setText(''); setDebounced(''); setOpen(false); setError(''); refresh(); },
    onError: fail,
  });
  const change = useMutation({
    mutationFn: (v: { shareId: string; permission: SharePermission }) => api.patch(`${target.path(id)}/${v.shareId}`, { permission: v.permission }),
    onSuccess: () => { setError(''); refresh(); },
    onError: fail,
  });
  const remove = useMutation({
    mutationFn: (shareId: string) => api.delete(`${target.path(id)}/${shareId}`),
    onSuccess: () => { setError(''); refresh(); },
    onError: fail,
  });

  const typed = text.trim();
  const submit = (email?: string) => {
    const address = email ?? (typed.includes('@') ? typed : suggestions[0]?.email);
    if (!address) { setError(t('share_pick_person')); return; }
    setError('');
    add.mutate(address);
  };
  const onInput = (v: string) => {
    setText(v);
    setActive(0);
    setError('');
    window.clearTimeout(timer.current);
    setOpen(v.trim().length >= 1);
    timer.current = window.setTimeout(() => setDebounced(v.trim()), 220);
  };
  const listId = 'share-suggest';
  const showList = open && suggestions.length > 0;

  return (
    <Modal onClose={onClose} label={fmt(t('share_title'), { name })} className="bg-surface rounded-lg shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
      <div className="px-6 py-4 border-b border-line flex items-center gap-3">
        <h2 className="flex-1 min-w-0 text-lg font-semibold text-fg truncate">{fmt(t('share_title'), { name })}</h2>
        <button type="button" className={ICON_BTN} onClick={onClose} aria-label={t('share_close')} title={t('share_close')}>
          <X size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>

      <div className="px-6 py-4 flex flex-col gap-4">
        <form className="flex items-start gap-2 flex-wrap" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          <div className="relative flex-1 min-w-[12rem]">
            <input
              value={text}
              role="combobox"
              aria-expanded={showList}
              aria-controls={listId}
              aria-autocomplete="list"
              aria-label={t('share_person')}
              placeholder={t('share_person')}
              autoComplete="off"
              maxLength={254}
              onChange={(e) => onInput(e.target.value)}
              onKeyDown={(e) => {
                if (!showList) return;
                if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => (i + 1) % suggestions.length); }
                else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => (i - 1 + suggestions.length) % suggestions.length); }
                else if (e.key === 'Enter') { const pick = suggestions[active]; if (pick) { e.preventDefault(); submit(pick.email); } }
                else if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); }
              }}
              className={`${FIELD} w-full`}
            />
            {showList && (
              <ul id={listId} role="listbox" aria-label={t('share_person')} className="absolute z-10 left-0 right-0 top-full mt-1 rounded-lg border border-line bg-surface shadow-lg py-1">
                {suggestions.map((c, i) => (
                  <li key={c.id} role="option" aria-selected={i === active}>
                    <button
                      type="button"
                      tabIndex={-1}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => submit(c.email)}
                      className={`flex items-center gap-3 w-full h-11 px-3 text-left ${i === active ? 'bg-accent/10' : 'hover:bg-surface-2'}`}
                    >
                      <Avatar seed={c.email} name={c.displayName} size="xs" />
                      <span className="min-w-0 flex-1">
                        <span className="block text-base text-fg truncate">{c.displayName || c.email}</span>
                        {c.displayName && <span className="block text-sm text-fg-subtle truncate">{c.email}</span>}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <select value={permission} aria-label={t('share_permission')} onChange={(e) => setPermission(e.target.value as SharePermission)} className={FIELD}>
            <option value="WRITE">{t('share_write')}</option>
            <option value="READ">{t('share_read')}</option>
          </select>
          <button type="submit" className="btn-primary h-9 max-md:h-11" disabled={add.isPending || !typed}>{t('share_submit')}</button>
        </form>
        {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}

        <ul aria-label={t('share_list')} className="flex flex-col">
          {grants.map((g) => (
            <li key={g.id} className="flex items-center gap-3 min-h-12 max-md:min-h-14">
              <Avatar seed={g.user.email} name={g.user.name} size="sm" />
              <span className="min-w-0 flex-1">
                <span className="block text-base text-fg truncate">{personName(g.user)}</span>
                {g.user.name.trim() && <span className="block text-sm text-fg-subtle truncate">{g.user.email}</span>}
              </span>
              <select
                value={g.permission}
                aria-label={fmt(t('share_permission_of'), { name: personName(g.user) })}
                onChange={(e) => change.mutate({ shareId: g.id, permission: e.target.value as SharePermission })}
                className={FIELD}
              >
                <option value="WRITE">{t('share_write')}</option>
                <option value="READ">{t('share_read')}</option>
              </select>
              <button type="button" className={ICON_BTN} aria-label={t('share_remove')} title={t('share_remove')} onClick={() => remove.mutate(g.id)}>
                <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </li>
          ))}
          {shares.isSuccess && grants.length === 0 && <li className="py-3 text-base text-fg-subtle">{t('share_none')}</li>}
        </ul>

        <p className="text-sm text-fg-subtle">{t('share_hint')}</p>
      </div>
    </Modal>
  );
}
