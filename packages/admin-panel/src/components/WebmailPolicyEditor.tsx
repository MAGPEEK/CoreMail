/**
 * Webmail policy of one level. Server: plain switches and the save bar of the page.
 * Domain / mailbox (tab of an edit panel): "like server" | on | off, own values in bold.
 * Saving sends only what changed.
 */
import { useEffect, useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import { WriteGuard } from './Can.js';
import { useConfirm } from './ConfirmDialog.js';
import { useReportDirty } from './EditPanel.js';
import { SaveBar } from './SaveBar.js';
import { Toggle } from './Toggle.js';
import { LoadError } from '../pages/backups/shared.js';
import { useLeaveGuard } from '../hooks/useLeaveGuard.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import type { AdminArea } from '../lib/adminAreas.js';
import { errorMessage } from '../lib/errors.js';
import type { ProtocolSetting } from '../lib/protocolAccess.js';
import {
  EXTERNAL_IMAGE_MODES, FEATURE_GROUPS, addTyped, draftFromView, formatExtensions, parseExtensionText, patchFromDraft,
  patchSize, turnsOffAppPasswords,
  type ContentKey, type ExternalImageMode, type ListDraft, type PolicyDraft, type PolicyExceptions, type WebmailFeature,
  type WebmailPolicyView,
} from '../lib/webmailPolicies.js';

const IMAGE_KEYS: Record<ExternalImageMode, TranslationKey> = {
  ask: 'wp_images_ask', contacts: 'wp_images_contacts', block: 'wp_images_block',
};
const CONTENT_LABELS: Record<ContentKey, TranslationKey> = {
  blockedExtensions: 'wp_blocked', downloadOnlyExtensions: 'wp_save_only', maxUploadMb: 'wp_upload', externalImages: 'wp_images',
};
const GROUP_KEYS = { areas: 'wp_group_areas', mail: 'wp_group_mail', account: 'wp_group_account' } as const;
const featureKey = (f: WebmailFeature) => `wp_feature_${f}` as const;
const hintOf = (f: WebmailFeature, on: boolean): TranslationKey | null =>
  f === 'appPasswords' ? 'wp_app_hint' : f === 'sharedMailboxes' ? 'wp_shared_hint' : f === 'rules' && !on ? 'wp_rules_off_hint' : null;

function Row({ label, hint, own = false, children, htmlFor }: {
  label: string; hint?: ReactNode; own?: boolean; children: ReactNode; htmlFor?: string;
}) {
  const text = `text-sm text-fg ${own ? 'font-semibold' : ''}`;
  return (
    <div className="flex min-h-10 items-center justify-between gap-4 py-1">
      <div className="min-w-0">
        {htmlFor ? <label htmlFor={htmlFor} className={text}>{label}</label> : <p className={text}>{label}</p>}
        {hint && <p className="text-xs text-fg-subtle">{hint}</p>}
      </div>
      {children}
    </div>
  );
}

/** File types as removable entries plus one input; Enter, comma or leaving the field adds. */
function TypeList({ id, value, onChange, canWrite }: { id: string; value: ListDraft; onChange: (v: ListDraft) => void; canWrite: boolean }) {
  const t = useT();
  const { invalid } = parseExtensionText(value.typing);
  const [checked, setChecked] = useState(false);
  const error = checked && invalid.length > 0;
  const add = () => { setChecked(true); if (value.typing) onChange(addTyped(value)); };
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        {value.list.map((type) => (
          <span key={type} className="inline-flex items-center gap-1 rounded bg-surface-2 py-0.5 pl-2 pr-1 text-sm text-fg">
            {type}
            {canWrite && (
              <button type="button" className="rounded p-0.5 text-fg-subtle hover:text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg"
                aria-label={t('wp_type_remove').replace('{type}', type)}
                onClick={() => { onChange({ ...value, list: value.list.filter((x) => x !== type) }); document.getElementById(id)?.focus(); }}>
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </span>
        ))}
        {canWrite && (
          <input id={id} type="text" className="input w-44 py-1" autoComplete="off" value={value.typing} placeholder={t('wp_type_add')}
            aria-invalid={error} aria-describedby={`${id}-error`}
            onChange={(e) => { setChecked(false); onChange({ ...value, typing: e.target.value }); }}
            onBlur={add}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); } }} />
        )}
        {!canWrite && value.list.length === 0 && <span className="text-sm text-fg-subtle">{t('wp_none')}</span>}
      </div>
      <p id={`${id}-error`} role="status" className="text-xs text-danger-fg">
        {error && t('wp_type_invalid').replace('{list}', invalid.join(', '))}
      </p>
    </div>
  );
}

/** Server page: which domains and mailboxes keep their own values whatever is set here. */
function Exceptions() {
  const t = useT();
  const id = useId();
  const [open, setOpen] = useState(false);
  const guard = useLeaveGuard();
  const { data, isError, refetch } = useQuery<PolicyExceptions>({
    queryKey: ['webmail-policies', 'exceptions'],
    queryFn: () => api.get<PolicyExceptions>('/admin/webmail-policies/exceptions'),
  });
  if (!data) return isError ? <div className="mb-4"><LoadError onRetry={() => { void refetch(); }} /></div> : null;
  if (data.total === 0) return null;
  const count = (n: number, one: TranslationKey, many: TranslationKey) => (n === 0 ? [] : [n === 1 ? t(one) : t(many).replace('{n}', String(n))]);
  const domains = data.items.filter((e) => e.level === 'domain').length;
  const list = [...count(domains, 'wp_exc_domain_one', 'wp_exc_domain_many'), ...count(data.total - domains, 'wp_exc_user_one', 'wp_exc_user_many')].join(', ');
  return (
    <section className="mb-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-sm text-fg">{t('wp_exceptions').replace('{list}', list)}</p>
        {data.items.length > 0 && (
          <button type="button" className="text-sm text-accent-fg hover:underline" aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)}>
            {t(open ? 'wp_exc_hide' : 'wp_exc_show')}
          </button>
        )}
      </div>
      <ul id={id} hidden={!open} className="mt-2 divide-y divide-line rounded border border-line bg-surface">
        {data.items.map((e) => ({ ...e, to: `/${e.level === 'domain' ? 'domains' : 'mailboxes'}?q=${encodeURIComponent(e.name)}` })).map((e) => (
          <li key={e.id} className="px-4 py-2 text-sm">
            <Link className="text-accent-fg hover:underline break-all" to={e.to} onClick={guard(e.to)}>{e.name}</Link>
            <p className="text-xs text-fg-subtle">
              {[
                ...(Object.entries(e.features) as Array<[WebmailFeature, 'on' | 'off']>).map(([f, v]) => `${t(featureKey(f))} ${t(v === 'on' ? 'proto_state_on' : 'proto_state_off')}`),
                ...e.content.map((k) => t(CONTENT_LABELS[k])),
              ].join(' · ')}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function WebmailPolicyEditor({ path, area }: {
  /** API path of the level, e.g. /admin/webmail-policies/domains/<id>. */
  path: string;
  /** Area whose write access the level needs (servers, recipients). */
  area: AdminArea;
}) {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { can } = usePermissions();
  const canWrite = can(area, 'write');
  const id = useId();
  const { data: view, isError, refetch } = useQuery<WebmailPolicyView>({
    queryKey: ['webmail-policies', path],
    queryFn: () => api.get<WebmailPolicyView>(path),
  });
  const [draft, setDraft] = useState<PolicyDraft | null>(null);
  useEffect(() => { if (view) setDraft(draftFromView(view)); }, [view]);

  const save = useMutation({
    mutationFn: (body: object) => api.put<WebmailPolicyView>(path, body),
    onSuccess: ({ users: _users, ...next }) => {
      qc.setQueryData(['webmail-policies', path], next);
      void qc.invalidateQueries({ queryKey: ['webmail-policies'] }); // other levels inherit from this one
      toast.success(t('wp_saved'));
    },
    onError: (e) => toast.error(`${t('wp_save_error')}: ${errorMessage(e)}`),
  });

  const result = view && draft ? patchFromDraft(view, draft) : null;
  const count = result === null ? 0 : result.ok ? patchSize(result.patch) : 1;
  useReportDirty(count > 0);

  if (!view || !draft || !result) {
    return isError ? <LoadError onRetry={() => { void refetch(); }} />
      : <p className="flex justify-center p-8 text-fg-subtle"><Loader2 size={16} className="animate-spin" aria-label={t('dt_loading')} /></p>;
  }

  const global = view.level === 'global';
  const like = view.level === 'user' ? t('wp_like_user') : t('wp_like_domain');
  const inherited = view.inherited.content;
  const submit = async () => {
    if (!result.ok || save.isPending) return;
    if (turnsOffAppPasswords(view, draft)
      && !(await confirm({ title: t('wp_app_confirm_title'), message: t('wp_app_confirm_message'), confirmLabel: t('wp_app_confirm_button') }))) return;
    save.mutate(result.patch);
  };

  const feature = (f: WebmailFeature) => {
    const label = t(featureKey(f));
    const setting = draft.features[f];
    const set = (v: ProtocolSetting) => setDraft({ ...draft, features: { ...draft.features, [f]: v } });
    const hint = hintOf(f, setting === 'inherit' ? view.inherited.features[f] : setting === 'on');
    return (
      <Row key={f} label={label} own={!global && setting !== 'inherit'} hint={hint && t(hint)} {...(global ? {} : { htmlFor: `${id}-${f}` })}>
        {global
          ? <Toggle active={setting === 'on'} disabled={!canWrite} label={label} onToggle={() => set(setting === 'on' ? 'off' : 'on')} />
          : (
            <select id={`${id}-${f}`} value={setting} onChange={(e) => set(e.target.value as ProtocolSetting)} className="input w-44 shrink-0 py-1">
              <option value="inherit">{`${like} (${t(view.inherited.features[f] ? 'proto_state_on' : 'proto_state_off')})`}</option>
              <option value="on">{t('proto_setting_on')}</option>
              <option value="off">{t('proto_setting_off')}</option>
            </select>
          )}
      </Row>
    );
  };

  /** Value row: below the server level with "like server (value)" in front of the own value. */
  const valueRow = (key: 'blockedExtensions' | 'downloadOnlyExtensions' | 'maxUploadMb', hint: string | null, inheritedText: string, field: ReactNode) => (
    <div key={key} role="group" aria-labelledby={`${id}-${key}-label`} className="grid gap-x-8 gap-y-1 py-2 sm:grid-cols-[14rem_minmax(0,1fr)]">
      <div>
        <label id={`${id}-${key}-label`} htmlFor={`${id}-${key}`} className={`text-sm text-fg ${!global && !draft[key].inherit ? 'font-semibold' : ''}`}>{t(CONTENT_LABELS[key])}</label>
        {hint && <p className="text-xs text-fg-subtle">{hint}</p>}
      </div>
      <div className="space-y-2">
        {!global && (
          <label className="flex items-center gap-2 text-sm text-fg-muted">
            <input type="checkbox" checked={draft[key].inherit}
              onChange={(e) => setDraft({ ...draft, [key]: { ...draft[key], inherit: e.target.checked } })} />
            {`${like} (${inheritedText})`}
          </label>
        )}
        {(global || !draft[key].inherit) && field}
      </div>
    </div>
  );
  const listRow = (key: 'blockedExtensions' | 'downloadOnlyExtensions', hint: TranslationKey) =>
    valueRow(key, t(hint), inherited[key].length ? formatExtensions(inherited[key]) : t('wp_none'),
      <TypeList id={`${id}-${key}`} value={draft[key]} canWrite={canWrite} onChange={(v) => setDraft((d) => d && ({ ...d, [key]: v }))} />);

  // the saved own value and what applies; no note while another value is typed
  const ownLimit = view.settings.content.maxUploadMb;
  const cap = view.effective.content.maxUploadMb;
  const invalidUpload = !result.ok && result.error === 'maxUploadMb';
  const card = global ? 'rounded border border-line bg-surface p-5' : '';

  return (
    <div>
      {global ? <Exceptions /> : <p className="mb-3 text-sm text-fg-muted">{t(view.level === 'domain' ? 'wp_hint_domain' : 'wp_hint_user')}</p>}
      <WriteGuard area={area}>
        <div className={`grid gap-x-12 gap-y-6 ${global ? `${card} md:grid-cols-2 xl:grid-cols-3` : ''}`}>
          {FEATURE_GROUPS.map((g) => (
            // subgrid: the headings share one height, so the first switches stand on one line
            <section key={g.id} aria-labelledby={`${id}-${g.id}`} className="row-span-2 grid grid-rows-subgrid gap-y-0">
              <div className="border-b border-line pb-2">
                <h2 id={`${id}-${g.id}`} className="text-base font-semibold text-fg">{t(GROUP_KEYS[g.id])}</h2>
                {g.id === 'areas' && <p className="text-xs text-fg-subtle">{t('wp_group_areas_hint')}</p>}
              </div>
              <div className="pt-1">{g.features.filter((f) => view.features.includes(f)).map(feature)}</div>
            </section>
          ))}
        </div>

        <section aria-labelledby={`${id}-content`} className={`${global ? 'mt-4' : 'mt-6'} ${card}`}>
          <h2 id={`${id}-content`} className="mb-1 border-b border-line pb-2 text-base font-semibold text-fg">{t('wp_content_title')}</h2>
          {listRow('blockedExtensions', 'wp_blocked_hint')}
          {listRow('downloadOnlyExtensions', 'wp_save_only_hint')}
          {valueRow('maxUploadMb', global ? t('wp_upload_hint_global') : null, inherited.maxUploadMb === null ? t('wp_upload_unlimited') : `${inherited.maxUploadMb} MB`, (
            <div>
              <span className="flex items-center gap-2 text-sm text-fg-muted">
                <input id={`${id}-maxUploadMb`} type="text" inputMode="numeric" value={draft.maxUploadMb.text} aria-invalid={invalidUpload}
                  aria-describedby={`${id}-upload-note`} className="input w-24 py-1"
                  onChange={(e) => setDraft({ ...draft, maxUploadMb: { inherit: false, text: e.target.value } })} />
                MB
              </span>
              <p id={`${id}-upload-note`} role="status" className={`text-xs ${invalidUpload ? 'text-danger-fg' : 'text-fg-subtle'}`}>
                {invalidUpload ? t('wp_upload_invalid')
                  : ownLimit !== null && cap !== null && ownLimit > cap && draft.maxUploadMb.text.trim() === String(ownLimit) && t('wp_upload_capped').replace('{n}', String(cap))}
              </p>
            </div>
          ))}
          <div className="grid items-center gap-x-8 gap-y-1 py-2 sm:grid-cols-[14rem_minmax(0,1fr)]">
            <label htmlFor={`${id}-images`} className={`text-sm text-fg ${!global && draft.externalImages !== 'inherit' ? 'font-semibold' : ''}`}>{t('wp_images')}</label>
            <select id={`${id}-images`} value={draft.externalImages} className="input w-auto max-w-full justify-self-start py-1"
              onChange={(e) => setDraft({ ...draft, externalImages: e.target.value as PolicyDraft['externalImages'] })}>
              {!global && <option value="inherit">{`${like} (${t(IMAGE_KEYS[inherited.externalImages])})`}</option>}
              {EXTERNAL_IMAGE_MODES.map((m) => <option key={m} value={m}>{t(IMAGE_KEYS[m])}</option>)}
            </select>
          </div>
        </section>

        {!global && (
          <div className="mt-3 flex justify-end">
            <button type="button" className="btn-primary flex items-center gap-2 disabled:opacity-50"
              onClick={() => { void submit(); }} disabled={count === 0 || !result.ok || save.isPending}>
              {save.isPending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
              {t('action_save')}
            </button>
          </div>
        )}
      </WriteGuard>
      {global && (
        <SaveBar count={count} saving={save.isPending} canWrite={canWrite && result.ok}
          onSave={() => { void submit(); }} onDiscard={() => setDraft(draftFromView(view))} />
      )}
    </div>
  );
}
