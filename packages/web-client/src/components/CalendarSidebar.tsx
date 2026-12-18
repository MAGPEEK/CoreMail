import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Plus, MoreHorizontal, ChevronDown, ChevronRight, Eye,
  // Icons for calendar selection
  Calendar as CalendarIcon, Home, Briefcase, Plane, Heart, Star, Trophy, Gift,
  Cake, Music, Camera, Car, Bike, Bus, Train,
  Coffee, Utensils, Wine, ShoppingBag, ShoppingCart,
  Book, GraduationCap, Pencil, Brush, Stethoscope, Pill, Badge,
  Footprints, Dumbbell, Palette as PaletteIcon,
  Building, Wrench, Hammer, Code,
  Sun, Moon, Cloud, Umbrella, TreePine, Flower,
  Users, User, UserPlus,
  ClipboardCheck, Target, CheckSquare, Flag, AlertCircle, Bell,
  CreditCard, DollarSign, Wallet,
  Share2, Pencil as Edit3, Trash2, ArrowUp, ArrowDown,
  Link as LinkIcon,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import type { Calendar } from '../api/types.js';
import { useUiPrefs } from '../store/ui.js';
import { ContextMenu, type ContextMenuItem } from './ContextMenu.js';
import { PromptDialog } from './PromptDialog.js';
import { MiniCalendar } from './MiniCalendar.js';
import { ShareCalendarDialog } from './ShareCalendarDialog.js';
import { SplitButton } from './SplitButton.js';
import { fmt, useT } from '../i18n/useT.js';
import { confirmDialog } from '../lib/confirm.js';
import { queryView } from '../lib/queryView.js';
import { QueryState } from './QueryState.js';
import { useAriaKeys } from '../hooks/useShortcuts.js';
import { readableTextOn } from '../lib/readableText.js';

// ─── Icon-Map: Lucide-Icon-Name → Component ───────────────────────────────────
export const ICON_MAP: Record<string, React.ElementType> = {
  Calendar: CalendarIcon, Home, Briefcase, Plane, Heart, Star, Trophy, Gift,
  Cake, Music, Camera, Car, Bike, Bus, Train,
  Coffee, Utensils, Wine, ShoppingBag, ShoppingCart,
  Book, GraduationCap, Pencil, Brush, Stethoscope, Badge, Pill,
  Footprints, Dumbbell, Palette: PaletteIcon,
  Building, Wrench, Hammer, Code,
  Sun, Moon, Cloud, Umbrella, TreePine, Flower,
  Users, User, UserPlus,
  ClipboardCheck, Target, CheckSquare, Flag, AlertCircle, Bell,
  CreditCard, DollarSign, Wallet,
};

// Order in the icon grid (curated)
const ICON_PALETTE: string[] = [
  'Plane', 'Calendar', 'Briefcase', 'Trophy', 'Home',
  'Badge', 'ShoppingBag', 'Users', 'AlertCircle', 'Music', 'Car',
  'Star', 'User', 'UserPlus', 'Utensils', 'Heart', 'Target',
  'Camera', 'Book', 'Cake', 'Code', 'Bus', 'Bell',
  'CreditCard', 'Bike', 'Train', 'GraduationCap', 'Dumbbell', 'Stethoscope',
  'Building', 'Wrench', 'Footprints', 'CheckSquare', 'ClipboardCheck', 'Flag',
];

// 16 calendar colors
const COLOR_PALETTE = [
  '#A2433D', '#E64A19', '#F37E2F', '#FBC02D', '#8B5E3C', '#7CB342', '#388E3C', '#0EA5A4',
  '#06B6D4', '#3B82F6', '#1E40AF', '#5E35B1', '#9333EA', '#D81B60', '#EC4899', '#64748B',
];

interface MenuState {
  x: number; y: number;
  items: ContextMenuItem[];
}

type DialogState =
  | { kind: 'create' }
  | { kind: 'rename'; cal: Calendar }
  | { kind: 'share'; cal: Calendar }
  | null;

export function CalendarSidebar({
  calendars,
  selectedDate,
  onSelectDate,
  onNewEvent,
  query,
}: {
  calendars: Calendar[];
  selectedDate: Date;
  onSelectDate: (d: Date) => void;
  /** 10.7: "Neuer Termin" at the top of the calendar list card. */
  onNewEvent?: () => void;
  /** 10.12: state of the calendars query (loading / error / empty list). */
  query?: { isLoading: boolean; isError: boolean; refetch: () => unknown } | undefined;
}) {
  const ariaKeys = useAriaKeys();
  const qc = useQueryClient();
  const t = useT();
  const { hiddenCalendarIds, toggleCalendar, showOnlyCalendar } = useUiPrefs();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [expandedOwned, setExpandedOwned] = useState(true);
  const [expandedShared, setExpandedShared] = useState(true);

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['calendars'] });
    qc.invalidateQueries({ queryKey: ['calendar-events'] });
  };

  const createCal = useMutation({
    mutationFn: (body: { name: string; color: string }) =>
      api.post<Calendar>('/calendar', body),
    onSuccess: () => { invalidate(); toast.success(t('dlg_cal_created')); },
    onError: (e: Error) => toast.error(e.message),
  });

  const patchCal = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api.patch(`/calendar/${id}`, body),
    onSuccess: () => invalidate(),
    onError: (e: Error) => toast.error(e.message),
  });

  const deleteCal = useMutation({
    mutationFn: (id: string) => api.delete(`/calendar/${id}`),
    onSuccess: () => { invalidate(); toast.success(t('dlg_cal_deleted')); },
    onError: (e: Error) => toast.error(e.message),
  });

  const reorderCal = useMutation({
    mutationFn: (ids: string[]) => api.post('/calendar/reorder', { ids }),
    onSuccess: () => invalidate(),
  });

  // v3.18.16: Grantee operations directly via shareId
  const removeSharedAccess = useMutation({
    mutationFn: async (cal: Calendar) => {
      if (!cal.shared || !cal.shareId) throw new Error(t('dlg_cal_no_share_id'));
      await api.delete(`/calendar/${cal.id}/shares/${cal.shareId}`);
    },
    onSuccess: () => { invalidate(); toast.success(t('dlg_cal_removed')); },
    onError: (e: Error) => toast.error(e.message),
  });

  // Change per-grantee color (PATCH /mine-shares/:shareId)
  const patchMineShare = useMutation({
    mutationFn: (vars: { shareId: string; body: Record<string, unknown> }) =>
      api.patch(`/calendar/mine-shares/${vars.shareId}`, vars.body),
    onSuccess: () => invalidate(),
    onError: (e: Error) => toast.error(e.message),
  });

  // Reorder shared calendars
  const reorderShared = useMutation({
    mutationFn: (ids: string[]) => api.post('/calendar/mine-shares/reorder', { ids }),
    onSuccess: () => invalidate(),
  });

  // v3.18.18: CalDAV info for copy-URL action
  interface CalDavInfoLite {
    accountUrl: string;
    calendars: Array<{ id: string; url: string }>;
  }
  const { data: caldavInfo } = useQuery<CalDavInfoLite>({
    queryKey: ['caldav-info'],
    queryFn: () => api.get<CalDavInfoLite>('/calendar/caldav-info'),
    staleTime: 5 * 60_000,
  });

  const copyCalDavUrl = async (calId: string) => {
    const url = caldavInfo?.calendars.find((c) => c.id === calId)?.url;
    if (!url) { toast.error(t('dlg_caldav_missing')); return; }
    try {
      await navigator.clipboard.writeText(url);
      toast.success(t('dlg_caldav_copied'));
    } catch {
      toast.error(t('dlg_copy_failed'));
    }
  };

  // Split own vs. shared calendars
  const ownedCalendars = useMemo(
    () => calendars.filter((c) => !c.shared).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)),
    [calendars],
  );
  const sharedCalendars = useMemo(
    () => calendars
      .filter((c) => c.shared)
      .sort((a, b) =>
        (a.sortOrder ?? 0) - (b.sortOrder ?? 0)
        || (a.name ?? '').localeCompare(b.name ?? '')
      ),
    [calendars],
  );

  const moveCalendar = (id: string, dir: -1 | 1) => {
    const idx = ownedCalendars.findIndex((c) => c.id === id);
    const swap = idx + dir;
    if (idx < 0 || swap < 0 || swap >= ownedCalendars.length) return;
    const next = [...ownedCalendars];
    [next[idx]!, next[swap]!] = [next[swap]!, next[idx]!];
    reorderCal.mutate(next.map((c) => c.id));
  };

  const moveSharedCalendar = (calId: string, dir: -1 | 1) => {
    const idx = sharedCalendars.findIndex((c) => c.id === calId);
    const swap = idx + dir;
    if (idx < 0 || swap < 0 || swap >= sharedCalendars.length) return;
    const next = [...sharedCalendars];
    [next[idx]!, next[swap]!] = [next[swap]!, next[idx]!];
    // shareId instead of calendarId for backend reorder (backend filters on granteeId)
    const ids = next.map((c) => c.shareId).filter((id): id is string => !!id);
    reorderShared.mutate(ids);
  };

  // 10.12: loading / error / empty state of the calendar list
  const listView = query ? queryView(query, ownedCalendars.length) : 'data';

  // Context menu for own calendars
  const buildOwnedMenu = (cal: Calendar): ContextMenuItem[] => {
    const allIds = calendars.map((c) => c.id);
    const idx = ownedCalendars.findIndex((c) => c.id === cal.id);
    const isHidden = hiddenCalendarIds.includes(cal.id);
    return [
      {
        label: t('dlg_cal_only_this'),
        icon: <Eye size={14} />,
        disabled: !isHidden && hiddenCalendarIds.length === calendars.length - 1,
        onClick: () => showOnlyCalendar(cal.id, allIds),
      },
      { type: 'divider' },
      {
        label: t('cal_share_title'),
        icon: <Share2 size={14} />,
        onClick: () => setDialog({ kind: 'share', cal }),
      },
      {
        label: t('dlg_caldav_copy'),
        icon: <LinkIcon size={14} />,
        onClick: () => { void copyCalDavUrl(cal.id); },
      },
      {
        label: t('dlg_cal_color'),
        icon: <PaletteIcon size={14} />,
        children: [
          {
            label: t('dlg_cal_color_auto'),
            icon: <span className="w-3.5 h-3.5 rounded-full bg-surface-3 ring-1 ring-inset ring-line" />,
            onClick: () => patchCal.mutate({ id: cal.id, body: { color: '#006d77' } }),
          },
          { type: 'divider' },
          {
            type: 'color-grid',
            colors: COLOR_PALETTE,
            current: cal.color,
            onPick: (c) => patchCal.mutate({ id: cal.id, body: { color: c } }),
          },
        ],
      },
      {
        label: t('dlg_cal_icon'),
        icon: <Star size={14} />,
        children: [
          {
            label: t('dlg_cal_no_icon'),
            icon: <CalendarIcon size={14} className="text-fg-subtle" />,
            onClick: () => patchCal.mutate({ id: cal.id, body: { icon: null } }),
          },
          { type: 'divider' },
          ...ICON_PALETTE.filter((name) => ICON_MAP[name]).map((name) => {
            const Icon = ICON_MAP[name]!;
            return {
              label: name,
              icon: <Icon size={14} style={{ color: cal.color }} />,
              onClick: () => patchCal.mutate({ id: cal.id, body: { icon: name } }),
            };
          }),
        ],
      },
      { type: 'divider' },
      {
        label: t('dlg_move_up'),
        icon: <ArrowUp size={14} />,
        disabled: idx === 0,
        onClick: () => moveCalendar(cal.id, -1),
      },
      {
        label: t('dlg_move_down'),
        icon: <ArrowDown size={14} />,
        disabled: idx === ownedCalendars.length - 1,
        onClick: () => moveCalendar(cal.id, 1),
      },
      { type: 'divider' },
      {
        label: t('rename'),
        icon: <Edit3 size={14} />,
        onClick: () => setDialog({ kind: 'rename', cal }),
      },
      {
        label: t('delete'),
        icon: <Trash2 size={14} />,
        danger: true,
        disabled: cal.isDefault === true,
        onClick: async () => {
          if (await confirmDialog({ title: fmt(t('confirm_cal_delete_title'), { name: cal.name }), message: t('confirm_cal_delete_body'), confirmLabel: t('confirm_delete') })) {
            deleteCal.mutate(cal.id);
          }
        },
      },
    ];
  };

  // Context menu for shared calendars (grantee view)
  // v3.18.16: extended with color + reorder via shareId
  const buildSharedMenu = (cal: Calendar): ContextMenuItem[] => {
    const allIds = calendars.map((c) => c.id);
    const isHidden = hiddenCalendarIds.includes(cal.id);
    const idx = sharedCalendars.findIndex((c) => c.id === cal.id);
    const shareId = cal.shareId ?? '';
    return [
      {
        label: t('dlg_cal_only_this'),
        icon: <Eye size={14} />,
        disabled: !isHidden && hiddenCalendarIds.length === calendars.length - 1,
        onClick: () => showOnlyCalendar(cal.id, allIds),
      },
      { type: 'divider' },
      {
        label: t('dlg_cal_color'),
        icon: <PaletteIcon size={14} />,
        children: [
          {
            label: t('dlg_cal_color_owner'),
            icon: <span className="w-3.5 h-3.5 rounded-full bg-surface-3 ring-1 ring-inset ring-line" />,
            onClick: () => patchMineShare.mutate({ shareId, body: { localColor: null } }),
          },
          { type: 'divider' },
          {
            type: 'color-grid',
            colors: COLOR_PALETTE,
            current: cal.color,
            onPick: (c) => patchMineShare.mutate({ shareId, body: { localColor: c } }),
          },
        ],
      },
      { type: 'divider' },
      {
        label: t('dlg_move_up'),
        icon: <ArrowUp size={14} />,
        disabled: idx === 0,
        onClick: () => moveSharedCalendar(cal.id, -1),
      },
      {
        label: t('dlg_move_down'),
        icon: <ArrowDown size={14} />,
        disabled: idx === sharedCalendars.length - 1,
        onClick: () => moveSharedCalendar(cal.id, 1),
      },
      { type: 'divider' },
      {
        label: t('cal_share_remove_self'),
        icon: <Trash2 size={14} />,
        danger: true,
        onClick: async () => {
          if (await confirmDialog({ title: t('confirm_cal_leave_title'), message: t('confirm_cal_leave_body'), confirmLabel: t('confirm_remove') })) {
            removeSharedAccess.mutate(cal);
          }
        },
      },
    ];
  };

  const renderCalendarRow = (cal: Calendar, isShared: boolean) => {
    const isHidden = hiddenCalendarIds.includes(cal.id);
    const Icon = cal.icon ? ICON_MAP[cal.icon] : null;
    return (
      <div
        key={cal.id}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, items: isShared ? buildSharedMenu(cal) : buildOwnedMenu(cal) });
        }}
        className="group flex items-center gap-2 px-2 py-1.5 rounded hover:bg-surface-2 transition-colors"
      >
        {/* Checkbox / color circle */}
        <button
          onClick={() => toggleCalendar(cal.id)}
          className="shrink-0 w-4 h-4 rounded-full border-2 flex items-center justify-center transition-all duration-150 active:scale-90"
          style={{
            borderColor: cal.color,
            backgroundColor: isHidden ? 'transparent' : cal.color,
          }}
          role="checkbox"
          aria-checked={!isHidden}
          aria-label={cal.name}
        >
          {!isHidden && <span className="text-[10px] leading-none" style={{ color: readableTextOn(cal.color) }}>✓</span>}
        </button>

        {isShared
          ? <Share2 size={12} style={{ color: cal.color }} className="shrink-0 opacity-70" />
          : Icon && <Icon size={14} style={{ color: cal.color }} className="shrink-0" />
        }

        <div className="flex-1 min-w-0">
          <span className="block text-sm text-fg-muted truncate" title={cal.name}>{cal.name}</span>
          {isShared && (
            <span className="block text-[10px] text-fg-subtle truncate" title={cal.ownerDisplayName ?? cal.ownerEmail ?? undefined}>
              {t(cal.permission === 'WRITE' ? 'dlg_perm_edit_short' : 'dlg_perm_read_short')} · {cal.ownerDisplayName ?? cal.ownerEmail ?? '?'}
            </span>
          )}
        </div>

        {/* Three-dot menu */}
        <button
          onClick={(e) => {
            e.stopPropagation();
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            setMenu({
              x: r.left, y: r.bottom,
              items: isShared ? buildSharedMenu(cal) : buildOwnedMenu(cal),
            });
          }}
          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 max-md:opacity-100 p-1 rounded hover:bg-surface-3 text-fg-subtle transition-all duration-150 active:scale-90"
          aria-label={t('dlg_options')}
        >
          <MoreHorizontal size={14} />
        </button>
      </div>
    );
  };

  return (
    <aside aria-label={t('dlg_cal_list')} className="w-60 max-w-full shrink-0 flex flex-col pt-2 pl-2">
      {onNewEvent && (
        <div className="pr-2 pb-2 coremail-no-print">
          <SplitButton label={t('cal_new_event')} icon={<Plus size={16} />} onClick={onNewEvent} keyshortcuts={ariaKeys('calendar.new')} />
        </div>
      )}
      {/* Mini calendar at the top */}
      <MiniCalendar selectedDate={selectedDate} onSelectDate={onSelectDate} />

      <div className="border-t border-line mx-2" />

      <div className="px-3 my-2">
        <button
          onClick={() => setDialog({ kind: 'create' })}
          className="w-full flex items-center gap-2 px-2 py-1.5 text-sm text-accent-fg hover:bg-accent/10 rounded transition-all duration-150 active:scale-95"
        >
          <Plus size={15} />
          <span className="font-medium">{t('dlg_cal_add')}</span>
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-1 pb-3">
        {/* Own calendars */}
        <button
          onClick={() => setExpandedOwned(!expandedOwned)}
          aria-expanded={expandedOwned}
          className="w-full flex items-center gap-1 mt-2 mb-1 px-2 text-xs font-semibold text-fg-subtle uppercase tracking-wide hover:text-fg-muted"
        >
          {expandedOwned ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          {t('cal_share_my_calendars')}
        </button>

        {expandedOwned && (listView === 'data'
          ? ownedCalendars.map((cal) => renderCalendarRow(cal, false))
          : <QueryState view={listView} onRetry={() => { void query?.refetch(); }} rows={3}
              emptyText={t('dlg_cal_empty')}
              emptyAction={{ label: t('dlg_cal_add'), icon: <Plus size={14} />, onClick: () => setDialog({ kind: 'create' }) }} />)}

        {/* Shared with me */}
        {sharedCalendars.length > 0 && (
          <>
            <button
              onClick={() => setExpandedShared(!expandedShared)}
              aria-expanded={expandedShared}
              className="w-full flex items-center gap-1 mt-3 mb-1 px-2 text-xs font-semibold text-fg-subtle uppercase tracking-wide hover:text-fg-muted"
            >
              {expandedShared ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              {t('cal_share_shared_with_me')}
            </button>
            {expandedShared && sharedCalendars.map((cal) => renderCalendarRow(cal, true))}
          </>
        )}
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}

      {dialog?.kind === 'create' && (
        <PromptDialog
          title={t('dlg_cal_new')}
          label={t('dlg_cal_name')}
          placeholder={t('dlg_cal_name_ph')}
          confirmText={t('dlg_create')}
          onCancel={() => setDialog(null)}
          onConfirm={async (name) => {
            await createCal.mutateAsync({ name, color: COLOR_PALETTE[Math.floor(Math.random() * COLOR_PALETTE.length)]! });
            setDialog(null);
          }}
        />
      )}

      {dialog?.kind === 'rename' && (
        <PromptDialog
          title={t('dlg_cal_rename')}
          label={t('dlg_cal_new_name')}
          initialValue={dialog.cal.name}
          confirmText={t('save')}
          onCancel={() => setDialog(null)}
          onConfirm={async (name) => {
            if (name === dialog.cal.name) { setDialog(null); return; }
            await patchCal.mutateAsync({ id: dialog.cal.id, body: { name } });
            setDialog(null);
          }}
        />
      )}

      {dialog?.kind === 'share' && (
        <ShareCalendarDialog
          calendar={dialog.cal}
          onClose={() => setDialog(null)}
        />
      )}
    </aside>
  );
}
