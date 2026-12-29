import { useState, useMemo } from 'react';
import {
  addMonths, startOfMonth, endOfMonth, startOfWeek, endOfWeek,
  eachDayOfInterval, isSameMonth, isSameDay, format, getISOWeek,
} from 'date-fns';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useUiPrefs } from '../store/ui.js';
import { useT } from '../i18n/useT.js';
import { useLanguageStore } from '../store/language.js';
import { usePreferences } from '../store/preferences.js';

/** Weekday initials, Sunday first (date-fns day index). */
const DAY_INITIALS = ['S', 'M', 'D', 'M', 'D', 'F', 'S'];

interface Props {
  /** day currently highlighted in the main calendar */
  selectedDate: Date;
  /** Click on a day — navigates the main calendar to the date */
  onSelectDate: (d: Date) => void;
}

export function MiniCalendar({ selectedDate, onSelectDate }: Props) {
  const [cursor, setCursor] = useState<Date>(selectedDate);
  const { calendarShowWeekNumbers } = useUiPrefs();
  // Settings → Kalender "Erster Tag der Woche", like the main grid
  const weekStartsOn = (usePreferences((s) => s.prefs.calendar.weekStart) % 7) as 0 | 1 | 2 | 3 | 4 | 5 | 6;

  const days = useMemo(() => {
    const start = startOfWeek(startOfMonth(cursor), { weekStartsOn });
    const end   = endOfWeek(endOfMonth(cursor),     { weekStartsOn });
    return eachDayOfInterval({ start, end });
  }, [cursor, weekStartsOn]);

  // 6 rows × 7 days = 42 cells; days may sometimes be 35
  const weeks = useMemo(() => {
    const out: Date[][] = [];
    for (let i = 0; i < days.length; i += 7) out.push(days.slice(i, i + 7));
    return out;
  }, [days]);

  const today = new Date();
  const t = useT();
  const lang = useLanguageStore((s) => s.lang);

  return (
    <div className="px-2 pb-3">
      {/* Header: month + navigation */}
      <div className="flex items-center justify-between px-1 mb-2">
        <button
          onClick={() => setCursor(new Date())}
          className="text-sm font-semibold text-fg hover:text-accent-fg transition-colors"
          title={t('dg_today')}
        >
          {new Intl.DateTimeFormat(lang, { month: 'long', year: 'numeric' }).format(cursor)}
        </button>
        <div className="flex items-center gap-0.5">
          <button
            onClick={() => setCursor(addMonths(cursor, -1))}
            className="p-1 rounded text-fg-muted hover:bg-surface-2 transition duration-150 active:scale-90"
            aria-label="Vorheriger Monat"
          >
            <ChevronUp size={14} />
          </button>
          <button
            onClick={() => setCursor(addMonths(cursor, 1))}
            className="p-1 rounded text-fg-muted hover:bg-surface-2 transition duration-150 active:scale-90"
            aria-label="Nächster Monat"
          >
            <ChevronDown size={14} />
          </button>
        </div>
      </div>

      {/* Day header */}
      <div
        className="grid gap-0 text-xs font-medium text-fg-subtle px-0.5"
        style={{ gridTemplateColumns: calendarShowWeekNumbers ? '0.7fr repeat(7, 1fr)' : 'repeat(7, 1fr)' }}
      >
        {calendarShowWeekNumbers && <div className="text-center" />}
        {DAY_INITIALS.map((_, i) => (
          <div key={i} className="text-center py-1">{DAY_INITIALS[(weekStartsOn + i) % 7]}</div>
        ))}
      </div>

      {/* Weeks */}
      <div
        className="grid gap-0 text-xs"
        style={{ gridTemplateColumns: calendarShowWeekNumbers ? '0.7fr repeat(7, 1fr)' : 'repeat(7, 1fr)' }}
      >
        {weeks.map((week, wi) => (
          <div key={wi} className="contents">
            {/* Week number column */}
            {calendarShowWeekNumbers && (
              <div className="flex items-center justify-center text-xs text-fg-subtle py-1">
                {getISOWeek(week[0]!)}
              </div>
            )}
            {/* 7 days */}
            {week.map((d) => {
              const inMonth = isSameMonth(d, cursor);
              const isToday = isSameDay(d, today);
              const isSelected = isSameDay(d, selectedDate);
              return (
                <button
                  key={d.toISOString()}
                  onClick={() => onSelectDate(d)}
                  className={`aspect-square flex items-center justify-center rounded-full text-xs transition duration-150 active:scale-90 ${
                    isSelected
                      ? 'bg-accent text-white font-semibold shadow-sm'
                      : isToday
                        ? 'ring-1 ring-accent-fg text-accent-fg font-semibold'
                        : inMonth
                          ? 'text-fg-muted hover:bg-surface-2'
                          : 'text-fg-subtle hover:bg-surface-2'
                  }`}
                >
                  {format(d, 'd')}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
