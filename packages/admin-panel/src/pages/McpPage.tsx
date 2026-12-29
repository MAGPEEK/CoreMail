/**
 * 10.3: BCP → Infrastruktur → MCP. One card (switch, endpoint URL, client IP
 * allowlist) and the admin's own MCP tokens (Organization Management: everyone's).
 * Server: api-gateway routes/admin/mcp.ts, docs/mcp.md.
 *
 * Visible to every admin role (own tokens); the switch and the allowlist are
 * editable with write access to the servers area only (`canManage`), the
 * allowlist is shown with read access to it (the server omits it otherwise).
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import { api } from '../api/client.js';
import { Toggle } from '../components/Toggle.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SaveBar } from '../components/SaveBar.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { CopyButton, McpTokenDialog } from '../components/McpTokenDialog.js';
import { useT } from '../i18n/useT.js';
import { useLanguageStore } from '../store/language.js';
import { fmtDate } from '../lib/format.js';
import { localDay } from '../lib/logEntries.js';
import {
  expiresSoon, settingsChanges, shortAllowlist, visibleTokens,
  type McpDraft, type McpSettingsView, type McpTokenView,
} from '../lib/mcp.js';

const POLL_MS = 60_000;
const LINK_CLASS = 'text-sm text-accent-fg hover:underline';

function LoadFailed({ onRetry }: { onRetry: () => void }) {
  const t = useT();
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-danger-fg">
      <span>{t('mcp_load_failed')}</span>
      <button type="button" className="btn-secondary" onClick={onRetry}>{t('mcp_retry')}</button>
    </div>
  );
}

function Spinner() {
  const t = useT();
  return <Loader2 size={16} role="status" aria-label={t('action_loading')} className="animate-spin text-fg-subtle" />;
}

export function McpPage() {
  const t = useT();
  const lang = useLanguageStore((x) => x.lang);
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [showAll, setShowAll] = useState(false);
  const [showEnded, setShowEnded] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editingIps, setEditingIps] = useState(false);
  // 10.12: the switch and the allowlist are a draft, saved via the SaveBar; only edited fields are held
  const [draft, setDraft] = useState<McpDraft>({});

  const settings = useQuery<McpSettingsView>({
    queryKey: ['admin-mcp-settings'],
    queryFn: () => api.get('/admin/mcp/settings'),
    refetchInterval: POLL_MS,
  });
  const tokenList = useQuery<{ tokens: McpTokenView[] }>({
    queryKey: ['admin-mcp-tokens', showAll],
    queryFn: () => api.get(`/admin/mcp/tokens${showAll ? '?all=true' : ''}`),
    refetchInterval: POLL_MS,
  });
  const s = settings.data;

  const discard = () => { setDraft({}); setEditingIps(false); saveSettings.reset(); };
  const saveSettings = useMutation({
    mutationFn: (patch: { enabled?: boolean; allowedIps?: string[] }) =>
      api.put<Partial<McpSettingsView>>('/admin/mcp/settings', patch),
    onSuccess: async (saved) => {
      toast.success(t('mcp_saved'));
      await qc.cancelQueries({ queryKey: ['admin-mcp-settings'] });
      qc.setQueryData<McpSettingsView>(['admin-mcp-settings'], (old) => (old ? { ...old, ...saved } : old));
      setDraft({});
      setEditingIps(false);
      void qc.invalidateQueries({ queryKey: ['admin-mcp-settings'] });
    },
  });
  const revokeToken = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/mcp/tokens/${encodeURIComponent(id)}`),
    onSuccess: () => {
      toast.success(t('mcp_revoked'));
      void qc.invalidateQueries({ queryKey: ['admin-mcp-tokens'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const revoke = async (id: string) => {
    if (await confirm({ title: t('aux_mcp_revoke_title'), message: t('aux_mcp_revoke_message'), confirmLabel: t('mcp_revoke') })) revokeToken.mutate(id);
  };

  const { patch, count, invalid } = s ? settingsChanges(s, draft) : { patch: {}, count: 0, invalid: [] };
  const saveError = invalid.length > 0
    ? `${t('mcp_allowlist_invalid')} ${invalid.join(', ')}`
    : saveSettings.error?.message ?? null;
  const { rows, ended } = visibleTokens(tokenList.data?.tokens ?? [], showEnded);
  const ips = s?.allowedIps;

  const lastUsed = (iso: string): string => {
    const d = new Date(iso);
    return localDay(d) === localDay(new Date())
      ? `${t('slg_today')}, ${d.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })}`
      : fmtDate(d, lang);
  };
  // below `sm` the table rows stack and each cell names itself
  const cellLabel = (text: string) => <span className="sm:hidden text-fg-subtle">{text}: </span>;
  const cell = 'block sm:table-cell sm:py-2 sm:pr-3 text-fg-muted';

  return (
    <div className={`${PAGE_CLASS} space-y-6`}>
      <PageHeader titleKey="nav_mcp" description={t('aux_mcp_desc')} />

      {!s ? (settings.isError ? <LoadFailed onRetry={() => { void settings.refetch(); }} /> : <Spinner />) : (
        <section className="bg-surface border border-line rounded divide-y divide-line">
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <h2 className="text-sm font-medium text-fg">{t('mcp_switch_label')}</h2>
            <div className="flex items-center gap-3 shrink-0">
              <span className="text-sm text-fg-subtle">{s.enabled ? t('mcp_status_on') : t('mcp_status_off')}</span>
              <Toggle
                active={draft.enabled ?? s.enabled}
                disabled={!s.canManage || saveSettings.isPending}
                label={t('mcp_switch_label')}
                onToggle={() => setDraft((d) => ({ ...d, enabled: !(d.enabled ?? s.enabled) }))}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-4 px-4 py-2">
            <h2 className="text-sm font-medium text-fg shrink-0">{t('mcp_endpoint')}</h2>
            <div className="flex items-center gap-2 min-w-0">
              <code className="font-mono text-sm text-fg-muted truncate" title={s.endpointUrl}>{s.endpointUrl}</code>
              <CopyButton text={s.endpointUrl} label={t('mcp_copy_url')} />
            </div>
          </div>
          {ips !== undefined && (
            <div className="px-4 py-3 space-y-2">
              <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <h2 className="text-sm font-medium text-fg shrink-0">{t('mcp_allowed_for')}</h2>
                <div className="flex items-center gap-3 min-w-0">
                  <span className="text-sm text-fg-muted truncate" title={ips.join(', ')}>
                    {ips.length === 0
                      ? t('mcp_all_ips')
                      : `${ips.length} ${ips.length === 1 ? t('mcp_address_one') : t('mcp_address_many')}: ${shortAllowlist(ips)}`}
                  </span>
                  {/* an untouched field can be closed again; with edits the SaveBar decides */}
                  {s.canManage && (!editingIps || count === 0) && (
                    <button type="button" className={`${LINK_CLASS} shrink-0`} aria-expanded={editingIps}
                      onClick={() => {
                        setDraft(({ allowText: _, ...rest }) => rest);
                        setEditingIps((x) => !x);
                      }}>
                      {editingIps ? t('action_close') : ips.length === 0 ? t('mcp_restrict') : t('mcp_change')}
                    </button>
                  )}
                </div>
              </div>
              {editingIps && s.canManage && (
                <>
                  <textarea
                    ref={focusOnMount}
                    value={draft.allowText ?? ips.join('\n')}
                    onChange={(e) => setDraft((d) => ({ ...d, allowText: e.target.value }))}
                    readOnly={saveSettings.isPending}
                    rows={4}
                    aria-label={t('mcp_allowlist_title')}
                    aria-describedby="mcp-allow-hint"
                    aria-invalid={invalid.length > 0}
                    className="input font-mono"
                  />
                  <p id="mcp-allow-hint" className="text-xs text-fg-subtle">{t('mcp_allowlist_hint')}</p>
                </>
              )}
            </div>
          )}
        </section>
      )}

      <section className="space-y-3" aria-labelledby="mcp-tokens">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="mcp-tokens" className="text-base font-semibold text-fg">{showAll ? t('mcp_tokens_all') : t('mcp_tokens_mine')}</h2>
          <button type="button" className="btn-primary" disabled={!s} onClick={() => setCreating(true)}>
            <Plus size={14} aria-hidden="true" />{t('mcp_token_create')}
          </button>
        </div>

        {!tokenList.data ? (tokenList.isError ? <LoadFailed onRetry={() => { void tokenList.refetch(); }} /> : <Spinner />) : rows.length === 0 ? (
          <p className="text-sm text-fg-subtle">{t('mcp_no_tokens')}</p>
        ) : (
          <div className="bg-surface border border-line rounded px-4">
            <table className="block sm:table w-full text-sm">
              <thead className="sr-only sm:not-sr-only">
                <tr className="text-left text-xs text-fg-subtle border-b border-line">
                  <th className="py-2 pr-3 font-medium">{t('mcp_token_name')}</th>
                  {showAll && <th className="py-2 pr-3 font-medium">{t('mcp_col_owner')}</th>}
                  <th className="py-2 pr-3 font-medium">{t('mcp_token_mode')}</th>
                  <th className="py-2 pr-3 font-medium">{t('mcp_col_expires')}</th>
                  <th className="py-2 pr-3 font-medium">{t('mcp_col_last_used')}</th>
                  <th className="py-2"><span className="sr-only">{t('mcp_revoke')}</span></th>
                </tr>
              </thead>
              <tbody className="block sm:table-row-group divide-y divide-line">
                {rows.map((tok) => (
                  <tr key={tok.id} className="relative block sm:table-row py-3 sm:py-0 align-top">
                    <td className="block sm:table-cell sm:py-2 sm:pr-3 pr-10 break-words">
                      <span className="font-medium text-fg">{tok.name}</span>
                      <code className="block font-mono text-xs text-fg-subtle">{tok.prefix}…</code>
                    </td>
                    {showAll && <td className={`${cell} break-all`}>{cellLabel(t('mcp_col_owner'))}{tok.owner ?? '—'}</td>}
                    <td className={cell}>{cellLabel(t('mcp_token_mode'))}{tok.mode === 'write' ? t('mcp_mode_write') : t('mcp_mode_read')}</td>
                    <td className={cell}>
                      {cellLabel(t('mcp_col_expires'))}{fmtDate(new Date(tok.expiresAt), lang)}
                      {tok.status !== 'active' && (
                        <span className="block text-xs text-fg-subtle">{tok.status === 'revoked' ? t('mcp_status_revoked') : t('mcp_status_expired')}</span>
                      )}
                      {expiresSoon(tok) && <span className="block text-xs text-warning-fg">{t('mcp_expires_soon')}</span>}
                    </td>
                    <td className={cell}>
                      {cellLabel(t('mcp_col_last_used'))}
                      {tok.lastUsedAt ? (
                        <span title={tok.lastUsedIp ?? undefined}>
                          {lastUsed(tok.lastUsedAt)}
                          {tok.lastUsedIp && <span className="block text-xs text-fg-subtle">{tok.lastUsedIp}</span>}
                        </span>
                      ) : t('mcp_never_used')}
                    </td>
                    <td className="absolute right-0 top-2 sm:static sm:table-cell sm:py-1 text-right">
                      {tok.status === 'active' && (
                        <button
                          type="button" aria-label={`${t('mcp_revoke')}: ${tok.name}`} title={t('mcp_revoke')}
                          disabled={revokeToken.isPending}
                          onClick={() => { void revoke(tok.id); }}
                          className="p-2 rounded text-fg-subtle hover:text-danger-fg hover:bg-surface-2 disabled:opacity-40"
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="flex flex-wrap gap-4">
          {ended > 0 && (
            <button type="button" className={LINK_CLASS} onClick={() => setShowEnded((x) => !x)}>
              {showEnded ? t('mcp_ended_hide') : t('mcp_ended_show').replace('{n}', String(ended))}
            </button>
          )}
          {s?.canSeeAllTokens && (
            <button type="button" className={LINK_CLASS} onClick={() => setShowAll((x) => !x)}>
              {showAll ? t('mcp_show_mine') : t('mcp_tokens_all')}
            </button>
          )}
        </div>
      </section>

      {s && (
        <SaveBar count={count} saving={saveSettings.isPending} canWrite={s.canManage && invalid.length === 0} error={count > 0 ? saveError : null}
          onSave={() => saveSettings.mutate(patch)} onDiscard={discard} />
      )}

      {creating && s && (
        <McpTokenDialog settings={s} onClose={() => setCreating(false)}
          onCreated={() => { void qc.invalidateQueries({ queryKey: ['admin-mcp-tokens'] }); }} />
      )}
    </div>
  );
}

const focusOnMount = (el: HTMLTextAreaElement | null) => el?.focus();
