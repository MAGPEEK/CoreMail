import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Save, Trash2, X, Users, Clock, MapPin, Eye, AlignLeft, Bell,
  CheckCircle2, XCircle, HelpCircle, Calendar as CalendarIcon, Loader2, RefreshCw,
} from 'lucide-react';
import { Modal } from './Modal.js';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import type { Calendar, CalendarEvent, EventAttendee, ShowAs } from '../api/types.js';
import { currentPreferences, useRegional } from '../store/preferences.js';
import { instantToWallClock, wallClockToInstant } from '../lib/zonedTime.js';
import { RecurrenceField } from './calendar/RecurrenceField.js';
import { EventNotes } from './calendar/EventNotes.js';
import { hasFormattedEventText } from '../lib/eventText.js';
import { Avatar } from './Avatar.js';
import { usePhotoForAddress } from '../hooks/useUserPhoto.js';
import { fmt, useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { confirmDialog } from '../lib/confirm.js';
import { deleteAlreadyDone, deleteConfirmKeys, type DeletedEvent } from '../lib/calendarDelete.js';
import { toastError } from '../lib/errors.js';

/**
 * Event dialog of the calendar (create & edit).
 *
 *  - Title, attendees (live PARTSTAT badge), date + time, location, notes,
 *    classification (private), "Anzeigen als", reminder (+ per e-mail), recurrence
 *  - Adding attendees turns the appointment into a meeting (invitations are
 *    sent by the server)
 *  - 9.4: `occurrence` edits one occurrence of a series (only its own fields);
 *    delete removes only that occurrence
 *  - Edit mode loads GET /calendar/events/:id (with canWrite flag)
 */

interface AttendeeSuggest {
  id: string;
  displayName: string;
  email: string;
}

interface Props {
  /** null = new event, otherwise event ID for edit mode */
  eventId: string | null;
  /** 9.4: original start (ISO) of the occurrence to edit; absent = the whole event / series */
  occurrence?: string | null;
  /** Default values for create mode */
  defaults?: {
    calendarId?: string;
    dtStart?: string; // ISO
    dtEnd?: string;   // ISO
    allDay?: boolean;
    // 12.8.0: a duplicate (lib/calendarEventMenu.ts duplicateDefaults)
    summary?: string;
    description?: string;
    location?: string;
    classification?: 'PUBLIC' | 'PRIVATE' | 'CONFIDENTIAL';
    showAs?: ShowAs;
    rrule?: string | null;
    reminderMinutes?: number | null;
    reminderByMail?: boolean;
  };
  /** List of available calendars (for picker) */
  calendars: Calendar[];
  /** Default calendar for create when defaults.calendarId is missing */
  defaultWritableCalendarId: string;
  onClose: () => void;
}

// ─── Time picker options (every 15 min) ──────────────────────────────────────
const TIME_OPTIONS: string[] = (() => {
  const out: string[] = [];
  for (let h = 0; h < 24; h++) {
    for (let m = 0; m < 60; m += 15) {
      out.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
    }
  }
  return out;
})();

const PARTSTAT_BADGE: Record<string, { icon: React.ReactNode; color: string; label: TranslationKey }> = {
  ACCEPTED:       { icon: <CheckCircle2 size={12} />, color: 'text-success-fg bg-success-bg', label: 'dlg_ps_accepted' },
  DECLINED:       { icon: <XCircle size={12} />,      color: 'text-danger-fg bg-danger-bg',       label: 'dlg_ps_declined' },
  TENTATIVE:      { icon: <HelpCircle size={12} />,   color: 'text-warning-fg bg-warning-bg', label: 'dlg_ps_tentative' },
  'NEEDS-ACTION': { icon: <Clock size={12} />,        color: 'text-fg-subtle bg-surface-2',      label: 'dlg_ps_waiting' },
};

// 9.4: "Anzeigen als" and reminder choices
const SHOW_AS: Array<[ShowAs, TranslationKey]> = [['FREE', 'dlg_show_free'], ['TENTATIVE', 'dlg_show_tentative'], ['BUSY', 'dlg_show_busy'], ['OOF', 'dlg_show_oof']];
const REMINDERS: number[] = [0, 5, 15, 30, 60, 120, 1440, 2880, 10080];

function reminderLabel(t: (k: TranslationKey) => string, m: number): string {
  if (m === 0) return t('dlg_rem_0');
  if (m === 10080) return t('dlg_rem_week');
  if (m === 1440) return t('dlg_rem_day');
  if (m % 1440 === 0) return fmt(t('dlg_rem_days'), { n: m / 1440 });
  if (m === 60) return t('dlg_rem_hour');
  if (m % 60 === 0) return fmt(t('dlg_rem_hours'), { n: m / 60 });
  return fmt(t('dlg_rem_minutes'), { n: m });
}
const NO_REMINDER = 'none';

/** One attendee: photo / initials (9.5), name, reply status and — when editable — remove. */
function AttendeeChip({ attendee, onRemove }: { attendee: EventAttendee; onRemove: (() => void) | null }) {
  const t = useT();
  const photoUrl = usePhotoForAddress(attendee.email);
  const badge = PARTSTAT_BADGE[attendee.partstat ?? 'NEEDS-ACTION']!;
  return (
    <div className="inline-flex items-center gap-1.5 pl-1 pr-1 py-1 bg-surface-2 rounded text-xs">
      <Avatar seed={attendee.email} name={attendee.cn !== attendee.email ? attendee.cn : null} photoUrl={photoUrl} size="xs" />
      <span className="font-medium text-fg truncate max-w-[11.4286rem]">
        {attendee.cn && attendee.cn !== attendee.email ? `${attendee.cn}` : attendee.email}
      </span>
      <span className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded ${badge.color}`} title={t(badge.label)}>
        {badge.icon}
      </span>
      {onRemove && (
        <button aria-label={fmt(t('dlg_attendee_remove'), { email: attendee.email })} onClick={onRemove} className="p-0.5 text-fg-subtle hover:text-danger-fg ml-0.5">
          <X size={11} />
        </button>
      )}
    </div>
  );
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Calendar arithmetic on `YYYY-MM-DD` strings — no timezone involved. */
function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + days)).toISOString().slice(0, 10);
}

/**
 * All-day range from the API / FullCalendar (`YYYY-MM-DD…`, exclusive end) →
 * dialog values (inclusive last day, as shown to the user).
 */
function allDayToParts(start: string, endExclusive: string): { startDate: string; endDate: string } {
  const startDate = start.slice(0, 10);
  const last = addDays(endExclusive.slice(0, 10), -1);
  return { startDate, endDate: last < startDate ? startDate : last };
}

/** 9.4: date + time fields show the wall clock of the user's zone (Settings → Region, '' = browser). */
function isoToParts(iso: string, timeZone: string): { date: string; time: string } {
  if (!iso) return { date: '', time: '' };
  // Date-only values must not go through Date (would be parsed as UTC midnight)
  if (DATE_ONLY_RE.test(iso)) return { date: iso, time: '' };
  return instantToWallClock(iso, timeZone);
}

function partsToIso(date: string, time: string, timeZone: string): string {
  return date ? wallClockToInstant(date, time || '00:00', timeZone) : '';
}

function addMinutes(iso: string, mins: number): string {
  const d = new Date(iso);
  d.setMinutes(d.getMinutes() + mins);
  return d.toISOString();
}

const inputCls = 'border border-line-strong rounded px-2 py-1.5 text-sm bg-surface focus:outline-none focus:ring-1 focus:ring-accent-fg disabled:opacity-60';

// ─── Component ───────────────────────────────────────────────────────────────
export function EventEditDialog({
  eventId, occurrence = null, defaults, calendars, defaultWritableCalendarId, onClose,
}: Props) {
  const t = useT();
  const qc = useQueryClient();
  const isEdit = eventId !== null;
  const isOccurrence = isEdit && !!occurrence;
  const timeZone = useRegional().timeZone;
  const occurrenceQuery = occurrence ? `?occurrence=${encodeURIComponent(occurrence)}` : '';

  // Edit mode: load event detail
  const { data: existing, isLoading: existingLoading, refetch: refetchEvent } = useQuery<CalendarEvent>({
    queryKey: ['event', eventId, occurrence],
    queryFn: () => api.get<CalendarEvent>(`/calendar/events/${eventId}${occurrenceQuery}`),
    enabled: isEdit,
    staleTime: 0,
  });

  // Form-State
  const [summary, setSummary]         = useState('');
  const [calendarId, setCalendarId]   = useState(defaultWritableCalendarId);
  const [startDate, setStartDate]     = useState('');
  const [startTime, setStartTime]     = useState('09:00');
  const [endDate, setEndDate]         = useState('');
  const [endTime, setEndTime]         = useState('10:00');
  const [allDay, setAllDay]           = useState(false);
  const [location, setLocation]       = useState('');
  const [description, setDescription] = useState('');
  // 12.7: a text with links or HTML (meeting invitations) opens for reading; the field only on request
  const [notesFormatted, setNotesFormatted] = useState(false);
  const [classification, setClassification] = useState<'PUBLIC' | 'PRIVATE' | 'CONFIDENTIAL'>('PUBLIC');
  const [attendees, setAttendees]     = useState<EventAttendee[]>([]);
  const [attendeeInput, setAttendeeInput] = useState('');
  const [showAs, setShowAs]           = useState<ShowAs>('BUSY');
  const [reminderMinutes, setReminderMinutes] = useState<number | null>(null);
  const [reminderByMail, setReminderByMail]   = useState(false);
  const [rrule, setRrule]             = useState<string | null>(null);

  // Initialize form with existing or defaults — only once per open
  const initialized = useRef(false);
  useEffect(() => {
    if (initialized.current) return;
    if (isEdit) {
      if (!existing) return;
      initialized.current = true;
      setSummary(existing.summary ?? '');
      setCalendarId(existing.calendarId);
      if (existing.allDay) {
        const r = allDayToParts(existing.dtStart, existing.dtEnd);
        setStartDate(r.startDate);
        setEndDate(r.endDate);
      } else {
        const s = isoToParts(existing.dtStart, timeZone);
        const e = isoToParts(existing.dtEnd, timeZone);
        setStartDate(s.date); setStartTime(s.time);
        setEndDate(e.date); setEndTime(e.time);
      }
      setAllDay(existing.allDay ?? false);
      setLocation(existing.location ?? '');
      setDescription(existing.description ?? '');
      setNotesFormatted(!!existing.descriptionHtml || hasFormattedEventText(existing.description ?? ''));
      setClassification(existing.classification ?? 'PUBLIC');
      setAttendees(existing.attendees ?? []);
      setShowAs(existing.showAs ?? 'BUSY');
      setReminderMinutes(existing.reminderMinutes ?? null);
      setReminderByMail(existing.reminderByMail ?? false);
      setRrule(existing.rrule ?? null);
    } else {
      initialized.current = true;
      setCalendarId(defaults?.calendarId ?? defaultWritableCalendarId);
      if (defaults?.allDay && defaults.dtStart && defaults.dtEnd) {
        // FullCalendar all-day selection: date strings with an exclusive end
        const r = allDayToParts(defaults.dtStart, defaults.dtEnd);
        setStartDate(r.startDate);
        setEndDate(r.endDate);
      } else {
        const start = defaults?.dtStart ?? new Date(Date.now() + 60 * 60 * 1000).toISOString();
        // 9.4: default meeting duration (Settings → Kalender)
        const end = defaults?.dtEnd ?? addMinutes(start, currentPreferences().calendar.defaultEventMinutes);
        const s = isoToParts(start, timeZone);
        const e = isoToParts(end, timeZone);
        setStartDate(s.date); if (s.time) setStartTime(s.time);
        setEndDate(e.date); if (e.time) setEndTime(e.time);
      }
      setAllDay(defaults?.allDay ?? false);
      setSummary(defaults?.summary ?? '');
      setDescription(defaults?.description ?? '');
      setNotesFormatted(hasFormattedEventText(defaults?.description ?? ''));
      setLocation(defaults?.location ?? '');
      setClassification(defaults?.classification ?? 'PUBLIC');
      setShowAs(defaults?.showAs ?? 'BUSY');
      setRrule(defaults?.rrule ?? null);
      setReminderMinutes(defaults?.reminderMinutes === undefined ? currentPreferences().calendar.defaultReminderMinutes : defaults.reminderMinutes);
      setReminderByMail(defaults?.reminderByMail ?? false);
    }
  }, [isEdit, existing, defaults, defaultWritableCalendarId, timeZone]);

  // ─── Attendee-Autocomplete ──────────────────────────────────────────────────
  const [debouncedQ, setDebouncedQ] = useState('');
  const [showSug, setShowSug] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { data: suggestionsRaw = [] } = useQuery<AttendeeSuggest[]>({
    queryKey: ['contact-suggest-event', debouncedQ],
    queryFn: () => api.get<AttendeeSuggest[]>(`/contacts?q=${encodeURIComponent(debouncedQ)}`),
    enabled: debouncedQ.length >= 1,
    staleTime: 30_000,
  });

  const assignedEmails = new Set(attendees.map((a) => a.email.toLowerCase()));
  const suggestions = suggestionsRaw
    .filter((s) => !assignedEmails.has(s.email.toLowerCase()))
    .slice(0, 8);

  const onAttendeeInputChange = (v: string) => {
    setAttendeeInput(v);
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

  const addAttendee = useCallback((email: string, cn?: string) => {
    const trimmed = email.trim().toLowerCase();
    if (!trimmed || !trimmed.includes('@')) return;
    if (assignedEmails.has(trimmed)) return;
    setAttendees((prev) => [...prev, { email: trimmed, cn: cn ?? trimmed, partstat: 'NEEDS-ACTION', rsvp: true }]);
    setAttendeeInput('');
    setDebouncedQ('');
    setShowSug(false);
  }, [assignedEmails]);

  const onAttendeeKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',' || (e.key === 'Tab' && attendeeInput.includes('@'))) {
      e.preventDefault();
      if (showSug && suggestions[activeIdx]) {
        const s = suggestions[activeIdx];
        addAttendee(s.email, s.displayName);
      } else if (attendeeInput.includes('@')) {
        addAttendee(attendeeInput);
      }
    } else if (e.key === 'ArrowDown' && showSug && suggestions.length > 0) {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % suggestions.length);
    } else if (e.key === 'ArrowUp' && showSug && suggestions.length > 0) {
      e.preventDefault();
      setActiveIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
    } else if (e.key === 'Escape') {
      e.stopPropagation(); // close only the suggestions, not the dialog
      setShowSug(false);
    }
  };

  const removeAttendee = (email: string) => {
    setAttendees((prev) => prev.filter((a) => a.email !== email));
  };

  // ─── Save Mutations ─────────────────────────────────────────────────────────
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['calendar-events'] });
    void qc.invalidateQueries({ queryKey: ['event', eventId] });
  };
  const createMut = useMutation({
    mutationFn: (body: object) => api.post('/calendar/events', body),
    onSuccess: () => {
      toast.success(t(attendees.length > 0 ? 'dlg_ev_meeting_created' : 'dlg_ev_created'));
      invalidate();
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const updateMut = useMutation({
    mutationFn: (body: object) => api.put(`/calendar/events/${eventId}${occurrenceQuery}`, body),
    onSuccess: () => {
      toast.success(t(isOccurrence ? 'dlg_ev_occ_saved' : 'dlg_ev_saved'));
      invalidate();
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const deleteMut = useMutation({
    // 10.14.0: a 404 means the event is already gone — done from the user's view
    mutationFn: () => api.delete<DeletedEvent>(`/calendar/events/${eventId}${occurrenceQuery}`)
      .catch((e: unknown) => { if (!deleteAlreadyDone(e)) throw e; return null; }),
    onSuccess: (deleted) => {
      if (deleted?.organizerInformed === false) toast.error(t('dlg_ev_deleted_uninformed'), { duration: 8000 });
      else toast.success(t(isOccurrence ? 'dlg_ev_occ_deleted' : 'dlg_ev_deleted'));
      // Drop (not invalidate) the open dialog's own detail query: a refetch would GET the
      // deleted event, get 404 and toast "Event not found" through the global QueryCache.
      const own = ['event', eventId, occurrence];
      void qc.cancelQueries({ queryKey: own, exact: true });
      qc.removeQueries({ queryKey: own, exact: true });
      invalidate();
      onClose();
    },
    onError: (e: Error) => toastError(e),
  });

  const canSave = summary.trim().length > 0 && !!startDate && !!endDate &&
                   calendarId && (existing?.canWrite !== false || !isEdit);

  // All-day: plain dates, end EXCLUSIVE (last shown day + 1) — no UTC round-trip.
  const dtStart = allDay ? startDate : partsToIso(startDate, startTime, timeZone);
  const dtEnd   = allDay ? addDays(endDate < startDate ? startDate : endDate, 1) : partsToIso(endDate, endTime, timeZone);

  const handleSave = () => {
    const common = { summary: summary.trim(), dtStart, dtEnd, allDay, description, location, classification, showAs };
    if (isOccurrence) { updateMut.mutate(common); return; }
    // attendees go along only when the guest list changed — the server keeps role / RSVP / reply of the others
    const emailsKey = (list: readonly EventAttendee[]) => list.map((a) => a.email.toLowerCase()).sort().join('\n');
    const attendeesChanged = !isEdit || emailsKey(attendees) !== emailsKey(existing?.attendees ?? []);
    const body = {
      ...common,
      calendarId,
      reminderMinutes,
      reminderByMail: reminderMinutes !== null && reminderByMail,
      rrule: rrule ?? null,
      ...(attendeesChanged ? {
        attendees: attendees.map((a) => ({
          email: a.email,
          ...(a.cn ? { cn: a.cn } : {}),
          ...(a.partstat ? { partstat: a.partstat } : {}),
        })),
      } : {}),
    };
    if (isEdit) updateMut.mutate(body);
    else createMut.mutate(body);
  };

  // v3.18.28 FIX: useMemo MUST be called before every `return` — otherwise
  // the hook order changes between renders → React crash → white
  // page. Hence all hooks moved to the top and the loading `return` AFTER the hooks.
  const readOnly = isEdit && existing?.canWrite === false;
  const currentCal = useMemo(() => calendars.find((c) => c.id === calendarId), [calendars, calendarId]);
  const title = t(readOnly ? 'dlg_ev_title_view' : isOccurrence ? 'dlg_ev_title_occ' : isEdit ? 'dlg_ev_title_edit' : attendees.length > 0 ? 'dlg_ev_title_meeting' : 'dlg_ev_title_new');

  // Loading spinner for edit mode during GET
  if (isEdit && existingLoading) {
    return (
      <Modal
        onClose={onClose}
        label={t('state_loading')}
        overlayClassName="fixed inset-0 bg-scrim/40 flex items-center justify-center z-50 p-4"
        className="bg-surface rounded-lg shadow-xl p-8 text-center"
      >
        <div role="status">
          <Loader2 size={28} className="animate-spin mx-auto text-accent-fg" aria-hidden="true" />
          <p className="text-sm text-fg-subtle mt-3">{t('state_loading')}</p>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      onClose={onClose}
      label={title}
      closeOnBackdrop={false}
      overlayClassName="fixed inset-0 bg-scrim/40 flex items-center justify-center z-50 p-4"
      className="bg-surface rounded-lg shadow-xl w-full max-w-3xl max-h-[92vh] flex flex-col"
    >

        {/* Header — title + refresh + close */}
        <div className="px-5 py-3 border-b border-line flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-fg">{title}</h2>
          <div className="flex items-center gap-2">
            {readOnly && (
              <span className="text-xs text-warning-fg bg-warning-bg px-2 py-1 rounded">
                {t('dlg_read_only')}
              </span>
            )}
            {isEdit && (
              <button aria-label={t('dlg_ev_refresh')}
                onClick={() => void refetchEvent()}
                className="p-1.5 text-fg-subtle hover:text-accent-fg hover:bg-accent/10 rounded"
                title={t('dlg_ev_refresh')}
              >
                <RefreshCw size={14} />
              </button>
            )}
            <button onClick={onClose} className="p-1 text-fg-subtle hover:text-fg-muted" aria-label={t('close')}><X size={16} /></button>
          </div>
        </div>

        {/* Body — scrollable */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {isOccurrence && (
            <p className="text-xs text-info-fg bg-info-bg rounded px-3 py-2">
              {t('dlg_ev_occ_hint')}
            </p>
          )}

          {/* Calendar picker (own or writable only) */}
          <div className="flex items-center gap-2">
            <span className="inline-block w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: currentCal?.color ?? '#006d77' }} />
            <select
              value={calendarId}
              onChange={(e) => setCalendarId(e.target.value)}
              disabled={isEdit || readOnly}
              aria-label={t('dlg_calendar')}
              className="text-xs bg-transparent border-0 text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg rounded-sm disabled:opacity-50"
            >
              {calendars.filter((c) => isEdit ? true : c.permission !== 'READ').map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}{c.shared ? fmt(t('dlg_shared_by'), { name: c.ownerDisplayName ?? c.ownerEmail ?? '?' }) : ''}
                </option>
              ))}
            </select>
          </div>

          {/* Title */}
          <div>
            <input
              type="text"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder={t('dlg_ev_title_ph')}
              aria-label={t('dlg_ev_title_label')}
              disabled={readOnly}
              className="w-full border-b-2 border-line-strong focus:border-accent-fg text-lg font-medium bg-transparent px-1 py-2 focus:outline-none placeholder:text-fg-subtle disabled:opacity-60"
            />
          </div>

          {/* Attendees */}
          {!isOccurrence && (
          <div>
            <div className="flex items-start gap-3">
              <Users size={18} className="text-fg-subtle mt-2 shrink-0" />
              <div className="flex-1 min-w-0">
                {attendees.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mb-2">
                    {attendees.map((a) => (
                      <AttendeeChip key={a.email} attendee={a} onRemove={readOnly ? null : () => removeAttendee(a.email)} />
                    ))}
                  </div>
                )}
                {!readOnly && (
                  <div className="relative">
                    <input
                      type="text"
                      value={attendeeInput}
                      onChange={(e) => onAttendeeInputChange(e.target.value)}
                      onKeyDown={onAttendeeKeyDown}
                      onBlur={() => setShowSug(false)}
                      aria-label={t('dlg_ev_invite')}
                      placeholder={t(attendees.length === 0 ? 'dlg_ev_invite_first' : 'dlg_ev_invite_more')}
                      className="w-full border-b border-line-strong focus:border-accent-fg bg-transparent px-1 py-1.5 text-sm focus:outline-none placeholder:text-fg-subtle"
                    />
                    {showSug && suggestions.length > 0 && (
                      <div className="absolute left-0 right-0 top-full mt-1 bg-surface border border-line rounded shadow-lg z-10 max-h-60 overflow-y-auto">
                        {suggestions.map((s, idx) => (
                          <button
                            key={s.id}
                            type="button"
                            onMouseDown={(e) => { e.preventDefault(); addAttendee(s.email, s.displayName); }}
                            onMouseEnter={() => setActiveIdx(idx)}
                            className={`w-full text-left px-3 py-2 text-sm ${idx === activeIdx ? 'bg-accent/10' : 'hover:bg-surface-2'}`}
                          >
                            <div className="font-medium text-fg truncate">{s.displayName}</div>
                            <div className="text-xs text-fg-subtle truncate">{s.email}</div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                {attendees.length > 0 && (
                  <p className="text-xs text-fg-subtle mt-1">
                    {fmt(t('dlg_ev_counts'), {
                      accepted: attendees.filter((a) => a.partstat === 'ACCEPTED').length,
                      declined: attendees.filter((a) => a.partstat === 'DECLINED').length,
                      tentative: attendees.filter((a) => a.partstat === 'TENTATIVE').length,
                      pending: attendees.filter((a) => !a.partstat || a.partstat === 'NEEDS-ACTION').length,
                    })}
                  </p>
                )}
              </div>
            </div>
          </div>
          )}

          {/* v3.18.28: Date + time — type=time with datalist allows dropdown
              AND manual typing ("HH:MM"). Better UX than a plain <select>. */}
          <div className="flex items-start gap-3">
            <Clock size={18} className="text-fg-subtle mt-2 shrink-0" />
            <div className="flex-1 grid grid-cols-1 sm:grid-cols-[1fr_auto_1fr_auto] gap-2 items-center">
              <input
                type="date"
                aria-label={t('dlg_ev_start_date')}
                value={startDate}
                onChange={(e) => {
                  setStartDate(e.target.value);
                  if (!endDate || endDate < e.target.value) setEndDate(e.target.value);
                }}
                disabled={readOnly}
                className={inputCls}
              />
              {!allDay && (
                <input
                  type="time"
                  aria-label={t('dlg_ev_start_time')}
                  list="cal-time-options"
                  step={900}
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                  disabled={readOnly}
                  className={`${inputCls} w-[7.8571rem]`}
                />
              )}
              {allDay && <span className="text-xs text-fg-subtle px-2">{t('dlg_ev_all_day_short')}</span>}
              <input
                type="date"
                aria-label={t('dlg_ev_end_date')}
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                disabled={readOnly}
                className={inputCls}
              />
              {!allDay && (
                <input
                  type="time"
                  aria-label={t('dlg_ev_end_time')}
                  list="cal-time-options"
                  step={900}
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                  disabled={readOnly}
                  className={`${inputCls} w-[7.8571rem]`}
                />
              )}
              {/* Datalist with 15-min suggestions — the browser shows them as a dropdown
                  on focus, but the user can also freely type "13:42" */}
              <datalist id="cal-time-options">
                {TIME_OPTIONS.map((o) => <option key={o} value={o} />)}
              </datalist>
              <label className="col-span-full inline-flex items-center gap-2 text-xs text-fg-subtle mt-1">
                <input type="checkbox" checked={allDay} onChange={(e) => setAllDay(e.target.checked)} disabled={readOnly} className="rounded" />
                {t('dlg_ev_all_day')}
              </label>
            </div>
          </div>

          {/* 9.4: recurrence (series only) */}
          {!isOccurrence && (
            <RecurrenceField date={startDate} rrule={rrule} onChange={setRrule} disabled={readOnly} />
          )}

          {/* Location */}
          <div className="flex items-center gap-3">
            <MapPin size={18} className="text-fg-subtle shrink-0" />
            <input
              type="text"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              placeholder={t('dlg_ev_location_ph')}
              aria-label={t('dlg_ev_location')}
              disabled={readOnly}
              className="flex-1 border-b border-line-strong focus:border-accent-fg bg-transparent px-1 py-1.5 text-sm focus:outline-none placeholder:text-fg-subtle"
            />
          </div>

          {/* 9.4: show as, reminder, classification */}
          <div className="flex items-start gap-3">
            <Eye size={18} className="text-fg-subtle mt-2 shrink-0" />
            <div className="flex flex-wrap gap-2 items-center">
              <label className="inline-flex items-center gap-1.5 text-xs text-fg-subtle">
                {t('dlg_ev_show_as')}
                <select value={showAs} onChange={(e) => setShowAs(e.target.value as ShowAs)} disabled={readOnly} className={inputCls}>
                  {SHOW_AS.map(([v, l]) => <option key={v} value={v}>{t(l)}</option>)}
                </select>
              </label>
              <select
                aria-label={t('dlg_ev_visibility')}
                value={classification}
                onChange={(e) => setClassification(e.target.value as 'PUBLIC' | 'PRIVATE' | 'CONFIDENTIAL')}
                disabled={readOnly}
                className={inputCls}
              >
                <option value="PUBLIC">{t('dlg_ev_public')}</option>
                <option value="PRIVATE">{t('dlg_ev_private')}</option>
                <option value="CONFIDENTIAL">{t('dlg_ev_confidential')}</option>
              </select>
            </div>
          </div>

          {!isOccurrence && (
            <div className="flex items-center gap-3">
              <Bell size={18} className="text-fg-subtle shrink-0" />
              <div className="flex flex-wrap gap-3 items-center">
                <select
                  aria-label={t('dlg_ev_reminder')}
                  value={reminderMinutes === null ? NO_REMINDER : String(reminderMinutes)}
                  onChange={(e) => setReminderMinutes(e.target.value === NO_REMINDER ? null : Number(e.target.value))}
                  disabled={readOnly}
                  className={inputCls}
                >
                  <option value={NO_REMINDER}>{t('dlg_rem_none')}</option>
                  {REMINDERS.map((v) => <option key={v} value={String(v)}>{reminderLabel(t, v)}</option>)}
                  {reminderMinutes !== null && !REMINDERS.includes(reminderMinutes) && (
                    <option value={String(reminderMinutes)}>{reminderLabel(t, reminderMinutes)}</option>
                  )}
                </select>
                <label className="inline-flex items-center gap-2 text-xs text-fg-subtle">
                  <input type="checkbox" checked={reminderByMail} onChange={(e) => setReminderByMail(e.target.checked)}
                    disabled={readOnly || reminderMinutes === null} className="rounded" />
                  {t('dlg_ev_reminder_mail')}
                </label>
              </div>
            </div>
          )}

          {/* Notes / Description */}
          <div className="flex items-start gap-3">
            <AlignLeft size={18} className="text-fg-subtle mt-2 shrink-0" />
            {notesFormatted ? (
              <div className="flex-1 min-w-0 pt-1.5">
                <EventNotes text={description} html={existing?.descriptionHtml} label={t('dlg_ev_notes')} />
                {!readOnly && (
                  <button type="button" className="mt-2 text-xs text-accent-fg hover:underline" onClick={() => setNotesFormatted(false)}>
                    {t('dlg_ev_notes_edit')}
                  </button>
                )}
              </div>
            ) : (
              <textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t('dlg_ev_notes_ph')}
                aria-label={t('dlg_ev_notes')}
                rows={6}
                disabled={readOnly}
                className="flex-1 border border-line-strong rounded p-2 text-sm bg-surface focus:outline-none focus:ring-1 focus:ring-accent-fg placeholder:text-fg-subtle resize-y"
              />
            )}
          </div>

          {/* Edit mode info box */}
          {isEdit && existing && (
            <div className="text-xs text-fg-subtle border-t border-line pt-3 flex items-center gap-3">
              <CalendarIcon size={12} />
              <span>
                {t('dlg_ev_organizer')} <strong className="text-fg-muted">{existing.organizer ?? '—'}</strong>
              </span>
              {(existing.sequence ?? 0) > 0 && <span>{fmt(t('dlg_ev_sequence'), { n: existing.sequence ?? 0 })}</span>}
            </div>
          )}
        </div>

        {/* v3.18.28: Footer with Save bottom-right + Delete left + Cancel */}
        <div className="px-5 py-3 border-t border-line bg-surface-2 flex items-center justify-between gap-2 flex-wrap">
          <div>
            {isEdit && !readOnly && (
              <button
                onClick={async () => {
                  const ok = await confirmDialog({
                    title: isOccurrence ? t('confirm_occurrence_delete_title') : fmt(t('confirm_event_delete_title'), { name: summary }),
                    message: deleteConfirmKeys(isOccurrence ? 'occurrence' : 'event', existing?.deleteInforms).map((k) => t(k)).join(' '),
                    confirmLabel: t('confirm_delete'),
                  });
                  if (ok) deleteMut.mutate();
                }}
                disabled={deleteMut.isPending}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm border border-line-strong text-danger-fg hover:bg-danger-bg rounded disabled:opacity-50"
              >
                <Trash2 size={14} />
                {t(isOccurrence ? 'dlg_ev_delete_occ' : 'delete')}
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button onClick={onClose} className="btn-secondary">
              {t('cancel')}
            </button>
            <button
              onClick={handleSave}
              disabled={!canSave || createMut.isPending || updateMut.isPending || readOnly}
              className="btn-primary"
            >
              <Save size={14} />
              {createMut.isPending || updateMut.isPending ? t('dlg_saving') : attendees.length > 0 && !isEdit ? t('dlg_send') : t('save')}
            </button>
          </div>
        </div>
    </Modal>
  );
}
