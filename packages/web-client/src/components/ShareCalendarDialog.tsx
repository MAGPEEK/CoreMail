import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2, Share2, Eye, UserPlus, Copy, Link as LinkIcon, ChevronDown, X } from 'lucide-react';
import { Modal } from './Modal.js';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import type { Calendar, CalendarShare } from '../api/types.js';
import { fmt, useT } from '../i18n/useT.js';
import { confirmDialog } from '../lib/confirm.js';

/**
 * v3.18.14 Calendar Sharing — dialog for managing the shares of one's own
 * calendar. Opened via the sidebar context menu "Share and permissions",
 * or via the toolbar button "Share calendar" (then with `allowCalendarPicker`).
 *
 * v3.18.18: extended with (1) calendar picker in the header when opened from
 * the toolbar, (2) CalDAV URL section at the end for external access.
 *
 * Features:
 *  - User autocomplete (reuse `/contacts?q=`)
 *  - Permission-Select: Read / Read+Write
 *  - List of existing shares with permission toggle and delete
 *  - CalDAV URLs to copy (account URL + per-calendar URL)
 */

interface ContactSuggest {
  id: string;
  displayName: string;
  email: string;
  company?: string;
}

interface CalDavInfo {
  accountUrl: string;
  username: string;
  authHint: string;
  calendars: Array<{
    id: string;
    name: string;
    isDefault: boolean;
    url: string;
  }>;
}

type Perm = 'READ' | 'WRITE';

export function ShareCalendarDialog({
  calendar: initialCalendar,
  onClose,
  /** List of own calendars for picker mode (toolbar call) */
  ownedCalendars,
}: {
  calendar: Calendar;
  onClose: () => void;
  ownedCalendars?: Calendar[];
}) {
  const qc = useQueryClient();
  const t = useT();

  // v3.18.18: If ownedCalendars is passed → picker mode
  const [selectedCalId, setSelectedCalId] = useState<string>(initialCalendar.id);
  const calendar = useMemo(() => {
    if (!ownedCalendars) return initialCalendar;
    return ownedCalendars.find((c) => c.id === selectedCalId) ?? initialCalendar;
  }, [ownedCalendars, selectedCalId, initialCalendar]);

  const [search, setSearch] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [permission, setPermission] = useState<Perm>('READ');
  const [showSug, setShowSug] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // List of existing shares for the currently selected calendar
  const { data: shares = [], isLoading: sharesLoading } = useQuery<CalendarShare[]>({
    queryKey: ['calendar-shares', calendar.id],
    queryFn: () => api.get<CalendarShare[]>(`/calendar/${calendar.id}/shares`),
    staleTime: 0,
    refetchOnWindowFocus: true,
  });

  // v3.18.18: Load CalDAV URLs once (for all own calendars)
  const { data: caldavInfo } = useQuery<CalDavInfo>({
    queryKey: ['caldav-info'],
    queryFn: () => api.get<CalDavInfo>('/calendar/caldav-info'),
    staleTime: 5 * 60_000,
  });

  // Find the current CalDAV URL for the selected calendar
  const currentCalDavUrl = caldavInfo?.calendars.find((c) => c.id === calendar.id)?.url ?? '';

  // Auto filter: hide already assigned users from suggestions
  const assignedIds = new Set(shares.map((s) => s.granteeId));

  // Suggest query (user hits only)
  const { data: contacts = [] } = useQuery<ContactSuggest[]>({
    queryKey: ['contact-suggest-share', debouncedQ],
    queryFn: () => api.get<ContactSuggest[]>(`/contacts?q=${encodeURIComponent(debouncedQ)}`),
    enabled: debouncedQ.length >= 1,
    staleTime: 30_000,
  });

  const suggestions: ContactSuggest[] = contacts
    .filter((c) => c.id.startsWith('gal-'))
    .map((c) => ({ ...c, id: c.id.replace(/^gal-/, '') }))
    .filter((c) => !assignedIds.has(c.id));

  const onSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = e.target.value;
    setSearch(v);
    setActiveIdx(0);
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    if (v.length >= 1) {
      setShowSug(true);
      debounceTimer.current = setTimeout(() => setDebouncedQ(v), 220);
    } else {
      setShowSug(false);
      setDebouncedQ('');
    }
  };

  const addShare = useMutation({
    mutationFn: (vars: { granteeId: string; permission: Perm }) =>
      api.post<CalendarShare>(`/calendar/${calendar.id}/shares`, vars),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['calendar-shares', calendar.id] });
      void qc.invalidateQueries({ queryKey: ['calendars'] });
      setSearch(''); setDebouncedQ(''); setShowSug(false);
      toast.success('✓');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const updateShare = useMutation({
    mutationFn: (vars: { shareId: string; permission: Perm }) =>
      api.put<CalendarShare>(`/calendar/${calendar.id}/shares/${vars.shareId}`, {
        permission: vars.permission,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['calendar-shares', calendar.id] });
      void qc.invalidateQueries({ queryKey: ['calendars'] });
      toast.success('✓');
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const removeShare = useMutation({
    mutationFn: (shareId: string) =>
      api.delete(`/calendar/${calendar.id}/shares/${shareId}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['calendar-shares', calendar.id] });
      void qc.invalidateQueries({ queryKey: ['calendars'] });
      toast.success(t('cal_share_remove'));
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const pickSuggestion = useCallback((c: ContactSuggest) => {
    addShare.mutate({ granteeId: c.id, permission });
  }, [addShare, permission]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!showSug || suggestions.length === 0) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setActiveIdx((i) => (i + 1) % suggestions.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActiveIdx((i) => (i - 1 + suggestions.length) % suggestions.length); }
    else if (e.key === 'Enter' || e.key === 'Tab') {
      const pick = suggestions[activeIdx];
      if (pick) { e.preventDefault(); pickSuggestion(pick); }
    } else if (e.key === 'Escape') {
      // Close only the suggestion list, not the whole dialog
      e.stopPropagation();
      setShowSug(false);
    }
  };

  const copyToClipboard = async (text: string, label = 'URL') => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(fmt(t('dlg_copied'), { label }));
    } catch {
      toast.error(t('dlg_copy_failed'));
    }
  };

  useEffect(() => () => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
  }, []);

  return (
    <Modal
      onClose={onClose}
      label={t('cal_share_title')}
      overlayClassName="fixed inset-0 bg-scrim/40 flex items-center justify-center z-50 p-4"
      className="bg-surface rounded-lg shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto"
    >
        {/* Header */}
        <div className="px-6 py-4 border-b border-line flex items-center justify-between">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <Share2 size={18} className="text-accent-fg shrink-0" />
            <div className="min-w-0 flex-1">
              <h2 className="text-base font-semibold text-fg">
                {t('cal_share_title')}
              </h2>
              {ownedCalendars && ownedCalendars.length > 1 ? (
                /* v3.18.18: Calendar picker in the header when called from the toolbar */
                <div className="relative mt-0.5">
                  <select
                    value={selectedCalId}
                    onChange={(e) => setSelectedCalId(e.target.value)}
                    className="text-xs bg-transparent border-0 pl-0 pr-5 py-0 text-fg-subtle focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg rounded-sm appearance-none cursor-pointer hover:text-fg-muted"
                  >
                    {ownedCalendars.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}{c.isDefault ? t('dlg_default_suffix') : ''}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={11} className="absolute right-0 top-1/2 -translate-y-1/2 text-fg-subtle pointer-events-none" />
                </div>
              ) : (
                <p className="text-xs text-fg-subtle truncate">
                  <span className="inline-block w-2 h-2 rounded-full mr-1.5 align-middle" style={{ backgroundColor: calendar.color }} />
                  {calendar.name}
                </p>
              )}
            </div>
          </div>
          <button onClick={onClose}
            className="p-1 text-fg-subtle hover:text-fg-muted ml-2"
            aria-label={t('close')}>
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="px-6 py-4 space-y-4">
          {/* Permission selection + input */}
          <div>
            <label className="block text-xs font-medium text-fg-muted mb-1">
              {t('cal_share_add_user')}
            </label>
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <UserPlus size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-subtle" />
                <input
                  ref={inputRef}
                  type="text"
                  value={search}
                  onChange={onSearchChange}
                  onKeyDown={onKeyDown}
                  onFocus={() => { if (suggestions.length > 0) setShowSug(true); }}
                  placeholder={t('cal_share_add_user')}
                  className="w-full border border-line-strong rounded pl-8 pr-3 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg"
                />
                {showSug && suggestions.length > 0 && (
                  <div className="absolute left-0 right-0 top-full mt-1 bg-surface border border-line rounded-md shadow-lg z-10 max-h-60 overflow-y-auto">
                    {suggestions.map((c, idx) => (
                      <button
                        key={c.id}
                        type="button"
                        onMouseDown={(e) => { e.preventDefault(); pickSuggestion(c); }}
                        onMouseEnter={() => setActiveIdx(idx)}
                        className={`w-full text-left px-3 py-2 text-sm border-b border-line last:border-b-0 ${idx === activeIdx ? 'bg-accent/10' : 'hover:bg-surface-2'}`}
                      >
                        <div className="font-medium text-fg truncate">{c.displayName}</div>
                        <div className="text-xs text-fg-subtle truncate">{c.email}</div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <select
                value={permission}
                onChange={(e) => setPermission(e.target.value as Perm)}
                className="border border-line-strong rounded px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-accent-fg"
              >
                <option value="READ">{t('cal_share_perm_read')}</option>
                <option value="WRITE">{t('cal_share_perm_write')}</option>
              </select>
            </div>
            {debouncedQ.length >= 1 && suggestions.length === 0 && (
              <p className="text-xs text-fg-subtle mt-1.5">{t('cal_share_no_users_found')}</p>
            )}
          </div>

          {/* Existing shares */}
          <div>
            <label className="block text-xs font-medium text-fg-muted mb-2">
              {t('cal_share_current')}
            </label>
            {sharesLoading ? (
              <p className="text-sm text-fg-subtle py-2" role="status">{t('state_loading')}</p>
            ) : shares.length === 0 ? (
              <div className="border border-dashed border-line rounded p-4 text-center">
                <Share2 size={20} className="mx-auto text-fg-subtle mb-1.5" />
                <p className="text-sm text-fg-subtle">{t('cal_share_empty')}</p>
              </div>
            ) : (
              <ul className="border border-line rounded divide-y divide-line">
                {shares.map((s) => (
                  <li key={s.id} className="flex items-center gap-3 px-3 py-2.5">
                    <div className="w-8 h-8 rounded-full bg-accent/10 text-accent-fg flex items-center justify-center text-xs font-semibold shrink-0">
                      {(s.granteeDisplayName || s.granteeEmail).slice(0, 2).toUpperCase()}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-fg truncate">
                        {s.granteeDisplayName}
                      </p>
                      <p className="text-xs text-fg-subtle truncate">{s.granteeEmail}</p>
                    </div>
                    <select
                      value={s.permission}
                      onChange={(e) => updateShare.mutate({ shareId: s.id, permission: e.target.value as Perm })}
                      disabled={updateShare.isPending}
                      className="text-xs border border-line-strong rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-accent-fg disabled:opacity-50"
                    >
                      <option value="READ">{t('cal_share_perm_read')}</option>
                      <option value="WRITE">{t('cal_share_perm_write')}</option>
                    </select>
                    <button
                      onClick={async () => {
                        if (await confirmDialog({ title: t('confirm_share_remove_title'), message: t('confirm_share_remove_body'), confirmLabel: t('confirm_remove') })) {
                          removeShare.mutate(s.id);
                        }
                      }}
                      disabled={removeShare.isPending}
                      className="p-1.5 text-fg-subtle hover:text-danger-fg hover:bg-danger-bg rounded disabled:opacity-50"
                      aria-label={t('cal_share_remove')}
                    >
                      <Trash2 size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Permissions note */}
          <div className="bg-info-bg border border-info-line rounded p-3 text-xs text-info-fg">
            <div className="flex items-start gap-2">
              <Eye size={14} className="mt-0.5 shrink-0" />
              <div>
                {t('cal_share_help_read')}<br />
                {t('cal_share_help_write')}<br />
                <span className="block mt-1 text-info-fg">
                  {t('cal_share_help_caldav')}
                </span>
              </div>
            </div>
          </div>

          {/* v3.18.18: CalDAV URL for external access */}
          {caldavInfo && (
            <div className="border border-line rounded p-3 space-y-2">
              <div className="flex items-center gap-2 text-xs font-medium text-fg-muted">
                <LinkIcon size={14} className="text-accent-fg" />
                {t('dlg_caldav_external')}
              </div>
              <div className="text-xs text-fg-subtle">
                {t('dlg_caldav_clients')}
              </div>

              {/* Account-URL (Auto-Discovery) */}
              <div>
                <label className="block text-[10px] font-medium text-fg-subtle uppercase tracking-wide mt-2 mb-1">
                  {t('dlg_caldav_account')}
                </label>
                <div className="flex items-center gap-1.5">
                  <code className="flex-1 px-2 py-1.5 text-[11px] bg-surface-2 border border-line rounded font-mono text-fg-muted truncate">
                    {caldavInfo.accountUrl}
                  </code>
                  <button
                    onClick={() => copyToClipboard(caldavInfo.accountUrl, t('dlg_caldav_account_short'))}
                    className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded shrink-0"
                    aria-label={t('dlg_copy')}
                    title={fmt(t('dlg_copy_label'), { label: t('dlg_caldav_account_short') })}
                  >
                    <Copy size={13} />
                  </button>
                </div>
              </div>

              {/* Per-calendar URL (show only the currently selected one) */}
              {currentCalDavUrl && (
                <div>
                  <label className="block text-[10px] font-medium text-fg-subtle uppercase tracking-wide mt-2 mb-1">
                    {fmt(t('dlg_caldav_direct'), { name: calendar.name })}
                  </label>
                  <div className="flex items-center gap-1.5">
                    <code className="flex-1 px-2 py-1.5 text-[11px] bg-surface-2 border border-line rounded font-mono text-fg-muted truncate">
                      {currentCalDavUrl}
                    </code>
                    <button
                      onClick={() => copyToClipboard(currentCalDavUrl, t('dlg_caldav_cal_url'))}
                      className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded shrink-0"
                      aria-label={t('dlg_copy')}
                      title={fmt(t('dlg_copy_label'), { label: t('dlg_caldav_cal_url') })}
                    >
                      <Copy size={13} />
                    </button>
                  </div>
                </div>
              )}

              <div className="mt-2 pt-2 border-t border-line">
                <div className="flex flex-col gap-0.5 text-[11px] text-fg-muted">
                  <div><strong>{t('dlg_username')}</strong> <span className="font-mono">{caldavInfo.username}</span></div>
                  <div className="text-warning-fg">
                    <strong>{t('dlg_password')}</strong> {t('dlg_app_pw_needed')}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3 border-t border-line flex justify-end">
          <button onClick={onClose} className="btn-secondary">
            {t('cal_share_done')}
          </button>
        </div>
    </Modal>
  );
}
