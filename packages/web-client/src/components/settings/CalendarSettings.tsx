/** 9.4: Settings → Kalender (work week and hours, week start, time grid, reminders, duration). */
import { usePreferences } from '../../store/preferences.js';
import { fmt, useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { useUiPrefs } from '../../store/ui.js';
import type { WeekStart } from '../../lib/preferences.js';
import { CheckField, Group, SectionHeader, SelectField } from './controls.js';

const DAYS: ReadonlyArray<{ value: number; label: TranslationKey }> = [
  { value: 1, label: 'stg_day_mon' }, { value: 2, label: 'stg_day_tue' }, { value: 3, label: 'stg_day_wed' }, { value: 4, label: 'stg_day_thu' },
  { value: 5, label: 'stg_day_fri' }, { value: 6, label: 'stg_day_sat' }, { value: 0, label: 'stg_day_sun' },
];
const WEEK_START: ReadonlyArray<{ value: WeekStart; label: TranslationKey }> = [
  { value: 1, label: 'stg_monday' }, { value: 0, label: 'stg_sunday' }, { value: 6, label: 'stg_saturday' },
];
const SLOT_MINUTES = [5, 10, 15, 30, 60] as const;
const REMINDER_MINUTES = [-1, 0, 5, 10, 15, 30, 60, 1440];
const DURATION_MINUTES = [15, 30, 45, 60, 90, 120];
const HOURS = Array.from({ length: 48 }, (_, i) => {
  const v = `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`;
  return { value: v, label: v };
});

function withCurrent<T extends string | number>(options: ReadonlyArray<{ value: T; label: string }>, current: T, label: string) {
  return options.some((o) => o.value === current) ? options : [...options, { value: current, label }];
}

export function CalendarSettings() {
  const t = useT();
  const minutes = (n: number) => fmt(t('stg_minutes'), { n });
  const reminderLabel = (m: number) => (m < 0 ? t('stg_reminder_none') : m === 0 ? t('stg_reminder_start')
    : m === 60 ? t('stg_hour_before') : m === 1440 ? t('stg_day_before') : fmt(t('stg_minutes_before'), { n: m }));
  const SLOTS = SLOT_MINUTES.map((m) => ({ value: m, label: minutes(m) }));
  const REMINDERS = REMINDER_MINUTES.map((m) => ({ value: m, label: reminderLabel(m) }));
  const DURATIONS = DURATION_MINUTES.map((m) => ({ value: m, label: m < 60 ? minutes(m) : fmt(t('stg_hours_short'), { n: m / 60 }) }));
  const cal = usePreferences((s) => s.prefs.calendar);
  const update = usePreferences((s) => s.update);
  // week numbers live in the older view store too (lib/preferences.ts bridge)
  const { calendarShowWeekNumbers, setCalendarShowWeekNumbers } = useUiPrefs();
  const toggleDay = (day: number) => {
    const next = cal.workDays.includes(day) ? cal.workDays.filter((d) => d !== day) : [...cal.workDays, day].sort();
    update({ calendar: { workDays: next } });
  };
  const reminder = cal.defaultReminderMinutes ?? -1;

  return (
    <section className="space-y-8">
      <SectionHeader title={t('calendar')} description={t('stg_cal_desc')} />

      <Group title={t('stg_cal_worktime')}>
        <div role="group" aria-label={t('stg_cal_workdays')} className="flex flex-wrap gap-2">
          {DAYS.map((d) => (
            <label key={d.value} className="flex items-center gap-1.5 text-sm text-fg cursor-pointer">
              <input type="checkbox" checked={cal.workDays.includes(d.value)} onChange={() => toggleDay(d.value)}
                className="rounded border-line-strong text-accent-fg focus:ring-accent-fg w-4 h-4" />
              {t(d.label)}
            </label>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <SelectField label={t('stg_cal_start')} value={cal.workStart} options={withCurrent(HOURS, cal.workStart, cal.workStart)}
            onChange={(workStart) => update({ calendar: { workStart } })} />
          <SelectField label={t('stg_cal_end')} value={cal.workEnd} options={withCurrent(HOURS, cal.workEnd, cal.workEnd)}
            onChange={(workEnd) => update({ calendar: { workEnd } })} />
        </div>
      </Group>

      <Group title={t('stg_display')}>
        <SelectField label={t('stg_cal_week_start')} value={cal.weekStart} options={WEEK_START.map((o) => ({ ...o, label: t(o.label) }))}
          onChange={(weekStart) => update({ calendar: { weekStart } })} />
        <SelectField label={t('stg_cal_slot')} value={cal.slotMinutes} options={SLOTS}
          onChange={(slotMinutes) => update({ calendar: { slotMinutes } })} />
        <CheckField label={t('stg_cal_week_numbers')} checked={calendarShowWeekNumbers} onChange={setCalendarShowWeekNumbers} />
      </Group>

      <Group title={t('stg_cal_new_events')}>
        <SelectField label={t('stg_cal_default_reminder')} value={reminder}
          options={withCurrent(REMINDERS, reminder, reminderLabel(reminder))}
          onChange={(v) => update({ calendar: { defaultReminderMinutes: v < 0 ? null : v } })}
          hint={t('stg_cal_default_reminder_hint')} />
        <SelectField label={t('stg_cal_default_duration')} value={cal.defaultEventMinutes}
          options={withCurrent(DURATIONS, cal.defaultEventMinutes, minutes(cal.defaultEventMinutes))}
          onChange={(defaultEventMinutes) => update({ calendar: { defaultEventMinutes } })} />
      </Group>
    </section>
  );
}
