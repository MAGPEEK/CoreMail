/** The right-click menu of a calendar event: texts, icons and what each entry does (which entries: lib/calendarEventMenu.ts). */
import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import {
  CalendarCheck, CalendarX, CircleHelp, Copy, Download, Eye, Forward, Lock, Pencil, Printer, Repeat, Reply, ReplyAll, Tag, Trash2,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { api, downloadFile, fetchBlob } from '../api/client.js';
import type { Calendar, CalendarEvent } from '../api/types.js';
import { useCategoryDefs } from '../components/CategoryPicker.js';
import type { ContextMenuItem } from '../components/ContextMenu.js';
import { EventPrint } from '../components/calendar/EventPrint.js';
import { fmt, useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { deleteAlreadyDone, deleteConfirmKeys, type DeletedEvent } from '../lib/calendarDelete.js';
import { duplicateDefaults, eventMenuEntries, eventPath, type EventMenuAction, type EventMenuEntry } from '../lib/calendarEventMenu.js';
import { subjectFor } from '../lib/composeQuote.js';
import { confirmDialog } from '../lib/confirm.js';
import { toastError } from '../lib/errors.js';
import { categoryOptions, isSelected, toggleCategory } from '../lib/itemCategories.js';
import { calendarEventPath, calendarOccurrencePath } from '../lib/mailLinks.js';
import { OWN_MAILBOX } from '../lib/mailboxContext.js';
import { formatRecipient } from '../lib/recipients.js';
import { exportFileName } from '../lib/vcardFile.js';
import { oversizedAttachment } from '../lib/webmailFeatures.js';
import { useUiStore } from '../store/ui.js';
import { useWebmailFeatures } from './useWebmailFeatures.js';

const LABEL: Record<Exclude<EventMenuEntry['label'], 'scope' | 'open' | 'delete' | 'categorize'>, TranslationKey> = {
  print: 'mail_cmd_print', reply: 'reply', replyAll: 'reply_all', forward: 'forward',
  ACCEPTED: 'mlx_inv_accept', DECLINED: 'mlx_inv_decline', TENTATIVE: 'mlx_inv_maybe',
  showAs: 'dlg_ev_show_as', FREE: 'dlg_show_free', BUSY: 'dlg_show_busy', OOF: 'dlg_show_oof',
  private: 'cal_menu_private', duplicate: 'cal_menu_duplicate', ics: 'cal_menu_ics',
};
const ICON: Partial<Record<EventMenuEntry['label'], ReactNode>> = {
  open: <Pencil size={16} />, print: <Printer size={16} />, delete: <Trash2 size={16} />,
  ACCEPTED: <CalendarCheck size={16} />, DECLINED: <CalendarX size={16} />, TENTATIVE: <CircleHelp size={16} />,
  reply: <Reply size={16} />, replyAll: <ReplyAll size={16} />, forward: <Forward size={16} />,
  showAs: <Eye size={16} />, categorize: <Tag size={16} />, private: <Lock size={16} />, duplicate: <Copy size={16} />, ics: <Download size={16} />,
};
const ANSWERED = { ACCEPTED: 'mlx_inv_accepted', TENTATIVE: 'mlx_inv_tentative', DECLINED: 'mlx_inv_declined' } as const;

/** `menuFor`: the menu of an event (null: none); `printView`: to be rendered by the page (one event being printed). */
export function useEventMenu({ calendars, defaultCalendarId, onDuplicate }: {
  calendars: readonly Calendar[]; defaultCalendarId: string; onDuplicate: (defaults: ReturnType<typeof duplicateDefaults>) => void;
}): { menuFor: (ev: CalendarEvent) => ContextMenuItem[] | null; printView: ReactNode } {
  const t = useT();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const defs = useCategoryDefs();
  const { features, content } = useWebmailFeatures();
  const openCompose = useUiStore((s) => s.openCompose);
  const [printing, setPrinting] = useState<CalendarEvent | null>(null);
  const changed = (ev: CalendarEvent) => {
    void qc.invalidateQueries({ queryKey: ['calendar-events'] });
    void qc.invalidateQueries({ queryKey: ['event', ev.id] });
  };

  const remove = async (ev: CalendarEvent, scope: 'event' | 'occurrence' | 'series') => {
    const path = eventPath(ev.id, scope, ev.recurrenceId);
    // who gets mail depends on whose meeting it is: only the server knows; unreadable → the plain question
    const informs = ev.attendees?.length ? await api.get<CalendarEvent>(path).then((e) => e.deleteInforms, () => null) : null;
    const ok = await confirmDialog({
      title: scope === 'occurrence' ? t('confirm_occurrence_delete_title') : fmt(t('confirm_event_delete_title'), { name: ev.summary }),
      message: deleteConfirmKeys(scope, informs).map((k) => t(k)).join(' '),
      confirmLabel: t('confirm_delete'),
    });
    if (!ok) return;
    const deleted = await api.delete<DeletedEvent>(path)
      .catch((e: unknown) => { if (!deleteAlreadyDone(e)) throw e; return null; });
    if (deleted?.organizerInformed === false) toast.error(t('dlg_ev_deleted_uninformed'), { duration: 8000 });
    else toast.success(t(scope === 'occurrence' ? 'dlg_ev_occ_deleted' : 'dlg_ev_deleted'));
    qc.removeQueries({ queryKey: ['event', ev.id] });
    void qc.invalidateQueries({ queryKey: ['calendar-events'] });
  };

  const mail = (ev: CalendarEvent, to: readonly string[]) => {
    const nameOf = (email: string) => ev.attendees?.find((a) => a.email.toLowerCase() === email)?.cn ?? '';
    openCompose({ mode: 'new', mailbox: OWN_MAILBOX, toAddrs: to.map((a) => formatRecipient(nameOf(a), a)), subject: subjectFor('reply', ev.summary) });
    navigate('/mail');
  };

  const run = async (ev: CalendarEvent, action: EventMenuAction): Promise<void> => {
    const at = 'scope' in action ? eventPath(ev.id, action.scope, ev.recurrenceId) : eventPath(ev.id, ev.recurrenceId ? 'occurrence' : 'event', ev.recurrenceId);
    const icsName = exportFileName(ev.summary, 'Termin', 'ics');
    switch (action.kind) {
      case 'open':
        navigate(action.scope === 'occurrence' && ev.recurrenceId ? calendarOccurrencePath(ev.id, ev.recurrenceId) : calendarEventPath(ev.id));
        return;
      case 'delete': await remove(ev, action.scope); return;
      case 'print': setPrinting(await api.get<CalendarEvent>(at)); return;
      case 'answer': {
        const { organizerInformed } = await api.post<{ organizerInformed?: false }>(eventPath(ev.id, action.scope, ev.recurrenceId, '/response'), { answer: action.answer })
          .finally(() => changed(ev));
        if (organizerInformed === false) toast.error(t('cal_answer_uninformed'), { duration: 8000 });
        else toast.success(t(ANSWERED[action.answer]));
        return;
      }
      case 'reply': mail(ev, [ev.replyTo!.organizer!]); return;
      case 'replyAll': mail(ev, ev.replyTo!.all); return;
      case 'forward': {
        const file = new File([await fetchBlob(eventPath(ev.id, action.scope, ev.recurrenceId, '/ics'))], icsName, { type: 'text/calendar' });
        const max = content.maxUploadBytes;
        if (max !== null && oversizedAttachment([file], max)) {
          toast.error(fmt(t('compose_attachment_too_large'), { name: file.name, max: Math.max(1, Math.round(max / 1024 / 1024)) }));
          return;
        }
        openCompose({ mode: 'new', mailbox: OWN_MAILBOX, subject: subjectFor('forward', ev.summary), attachments: [file] });
        navigate('/mail');
        return;
      }
      case 'showAs': await api.put(at, { showAs: action.showAs }).finally(() => changed(ev)); return;
      case 'private': await api.put(at, { classification: action.on ? 'PRIVATE' : 'PUBLIC' }).finally(() => changed(ev)); return;
      case 'duplicate': {
        const source = await api.get<CalendarEvent>(at);
        const same = calendars.find((c) => c.id === ev.calendarId);
        onDuplicate(duplicateDefaults(source, action.scope, same && same.permission !== 'READ' ? same.id : defaultCalendarId));
        return;
      }
      case 'ics': await downloadFile(eventPath(ev.id, action.scope, ev.recurrenceId, '/ics'), icsName); return;
    }
  };

  const setCategory = (ev: CalendarEvent, name: string) => {
    const categories = toggleCategory(ev.categories ?? [], name);
    // at once in the list: the next click counts from here, not from what was drawn before the save returned
    qc.setQueriesData<CalendarEvent[]>({ queryKey: ['calendar-events'] }, (rows) => rows?.map((r) => (r.id === ev.id ? { ...r, categories } : r)));
    api.put(eventPath(ev.id, 'series', null), { categories }).catch(toastError).finally(() => changed(ev));
  };
  const categoryItems = (ev: CalendarEvent): ContextMenuItem[] => {
    const options = categoryOptions(defs, ev.categories ?? []);
    return [
      ...options.map((o): ContextMenuItem => ({
        label: o.name,
        icon: <span className={`w-3 h-3 rounded-sm ${o.color ? '' : 'border border-line-strong'}`} style={o.color ? { backgroundColor: o.color } : {}} />,
        checked: isSelected(ev.categories ?? [], o.name),
        onClick: () => setCategory(ev, o.name),
      })),
      ...(options.length ? [{ type: 'divider' as const }] : []),
      { label: t('mail_cmd_categories_manage'), icon: <Tag size={16} />, onClick: () => navigate('/settings#categories') },
    ];
  };

  const labelOf = (e: EventMenuEntry): string => {
    switch (e.label) {
      case 'scope': return t(e.scope === 'series' ? 'dlg_occ_series' : 'dlg_occ_only');
      case 'open': return t(e.scope === 'occurrence' ? 'cal_menu_open_occ' : e.scope === 'series' ? 'cal_menu_open_series' : 'cal_menu_open');
      case 'delete': return t(e.scope === 'occurrence' ? 'dlg_ev_delete_occ' : e.scope === 'series' ? 'cal_menu_delete_series' : 'delete');
      case 'categorize': return t(e.scope === 'series' ? 'cal_menu_categorize_series' : 'mail_cmd_categorize');
      // the same word is an answer and a "show as" value
      case 'TENTATIVE': return t(e.action?.kind === 'showAs' ? 'dlg_show_tentative' : 'mlx_inv_maybe');
      default: return t(LABEL[e.label]);
    }
  };
  const item = (ev: CalendarEvent, e: EventMenuEntry): ContextMenuItem => {
    const { action } = e;
    return {
      label: labelOf(e),
      icon: e.scope === 'series' && e.label !== 'delete' && e.label !== 'categorize' ? <Repeat size={16} /> : e.action?.kind === 'showAs' ? null : ICON[e.label],
      ...(e.label === 'delete' ? { danger: true } : {}),
      ...(e.checked === undefined ? {} : { checked: e.checked }),
      ...(e.disabled ? { disabled: true, title: t(e.label !== 'delete' ? 'cal_menu_series_private' : ev.protected ? 'cal_menu_protected' : 'cal_menu_read_only') } : {}),
      ...(e.separatorBefore ? { separator: 'before' as const } : {}),
      ...(e.label === 'categorize' ? { children: categoryItems(ev) } : e.children ? { children: e.children.map((c) => item(ev, c)) } : {}),
      ...(action ? { onClick: () => { run(ev, action).catch(toastError); } } : {}),
    };
  };

  return {
    menuFor: (ev) => {
      const calendar = calendars.find((c) => c.id === ev.calendarId);
      return eventMenuEntries(ev, {
        readOnly: calendar?.permission === 'READ', own: !!calendar && !calendar.shared, mayCreate: !!defaultCalendarId, categories: features.categories,
      })?.map((e) => item(ev, e)) ?? null;
    },
    printView: printing && <EventPrint event={printing} onDone={() => setPrinting(null)} />,
  };
}
