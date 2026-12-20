/**
 * 10.19: quick-add line of the tasks page. "Zahnarzt morgen 9 Uhr !" → subject,
 * due date, reminder, priority; "Bericht jeden Montag #Arbeit" → repeat rule and
 * list. German and English. The recognised words leave the subject; a word that
 * means nothing here (an unknown #list, "morgen" alone) stays. Dates are calendar
 * days in the user's zone, sent like the task form does (UTC midnight).
 * Pure — unit-tested with `node --test`.
 */
import { instantToWallClock, wallClockToInstant } from './zonedTime.ts';

export interface QuickAddResult {
  subject: string;
  /** UTC midnight ISO of the calendar day. */
  dueDate?: string;
  /** Instant (ISO) of the reminder; set when the text names a time. */
  reminder?: string;
  rrule?: string;
  priority?: 'HIGH';
  /** Name of an existing list, as written in the list pane. */
  listName?: string;
}

export interface QuickAddContext {
  now: Date;
  timeZone: string;
  listNames: readonly string[];
}

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WEEKDAYS: Array<[string, number]> = [
  ['sonntag', 0], ['montag', 1], ['dienstag', 2], ['mittwoch', 3], ['donnerstag', 4], ['freitag', 5], ['samstag', 6], ['sonnabend', 6],
  ...DAYS.map((d, i): [string, number] => [d, i]),
];
const BYDAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const WD = WEEKDAYS.map(([n]) => n).join('|');

const B = '(?<![\\p{L}\\p{N}])';
const E = '(?![\\p{L}\\p{N}])';
const re = (src: string) => new RegExp(`${B}(?:${src})${E}`, 'iu');
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pad = (n: number) => String(n).padStart(2, '0');

function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
}
const weekdayOf = (date: string): number => new Date(`${date}T12:00:00Z`).getUTCDay();
const validDay = (y: number, m: number, d: number): boolean => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};
const weekdayIndex = (name: string): number => WEEKDAYS.find(([n]) => n === name.toLowerCase())![1];

/** Next date with that weekday: after `from`, or from `from` itself when `inclusive`. */
function nextWeekday(from: string, wd: number, inclusive: boolean): string {
  let delta = (wd - weekdayOf(from) + 7) % 7;
  if (delta === 0 && !inclusive) delta = 7;
  return addDays(from, delta);
}

export function parseQuickAdd(input: string, ctx: QuickAddContext): QuickAddResult {
  let text = ` ${input} `;
  const today = instantToWallClock(ctx.now.toISOString(), ctx.timeZone).date;
  const out: QuickAddResult = { subject: '' };

  /** Removes the first match of `pattern`; returns its groups. */
  const take = (pattern: RegExp): RegExpExecArray | null => {
    const m = pattern.exec(text);
    if (m) text = `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}`;
    return m;
  };

  // #list — longest name first, so "#Arbeit privat" beats "#Arbeit"
  for (const name of [...ctx.listNames].sort((a, b) => b.length - a.length)) {
    if (!name.trim()) continue;
    if (take(new RegExp(`(?<=\\s)#${esc(name)}${E}`, 'iu'))) { out.listName = name; break; }
  }
  if (take(/(?<=\s)!(?=\s)/u)) out.priority = 'HIGH';

  // repeat
  let date: string | null = null;
  let rrule: string | null = null;
  let m: RegExpExecArray | null;
  if ((m = take(re(`(?:jeden|every|each)\\s+(${WD})`)))) {
    const wd = weekdayIndex(m[1]!);
    rrule = `FREQ=WEEKLY;BYDAY=${BYDAY[wd]}`;
    date = nextWeekday(today, wd, true);
  } else if (take(re('täglich|jeden\\s+tag|daily|every\\s+day'))) rrule = 'FREQ=DAILY';
  else if (take(re('wöchentlich|jede\\s+woche|weekly|every\\s+week'))) rrule = 'WEEKLY';
  else if (take(re('monatlich|jeden\\s+monat|monthly|every\\s+month'))) rrule = 'MONTHLY';
  else if (take(re('jährlich|jedes\\s+jahr|yearly|annually|every\\s+year'))) rrule = 'YEARLY';

  // date
  if (!date) {
    if (take(re('übermorgen|day\\s+after\\s+tomorrow'))) date = addDays(today, 2);
    else if (take(re('heute|today'))) date = today;
    else if (take(re('morgen|tomorrow'))) date = addDays(today, 1);
    else if ((m = take(re(`(?:(?:am|on|bis|by|next|nächsten?)\\s+)?(${WD})`)))) date = nextWeekday(today, weekdayIndex(m[1]!), false);
    else if ((m = take(/(?<![\d.])(\d{4})-(\d{2})-(\d{2})(?![\d])/u))) {
      if (validDay(+m[1]!, +m[2]!, +m[3]!)) date = `${m[1]}-${m[2]}-${m[3]}`;
    } else if ((m = take(/(?<![\d.])(\d{1,2})\.(\d{1,2})\.(\d{4})?(?!\d)/u))) {
      const [d, mo] = [+m[1]!, +m[2]!];
      let y = m[3] ? +m[3] : +today.slice(0, 4);
      if (validDay(y, mo, d)) {
        if (!m[3] && `${y}-${pad(mo)}-${pad(d)}` < today) y += 1;
        date = `${y}-${pad(mo)}-${pad(d)}`;
      }
    }
  }

  // time of day
  let time: string | null = null;
  if ((m = take(/(?<![\p{L}\p{N}:.])(?:(?:at|um|@)\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?![\p{L}\p{N}])/iu))) {
    const h = +m[1]! % 12 + (m[3]!.toLowerCase() === 'pm' ? 12 : 0);
    if (+m[1]! >= 1 && +m[1]! <= 12) time = `${pad(h)}:${m[2] ?? '00'}`;
  } else if ((m = take(/(?<![\p{L}\p{N}:.])(?:(?:um|at|@)\s*)?(\d{1,2}):(\d{2})(?:\s*uhr)?(?![\p{L}\p{N}:])/iu))) {
    if (+m[1]! < 24 && +m[2]! < 60) time = `${pad(+m[1]!)}:${m[2]}`;
  } else if ((m = take(/(?<![\p{L}\p{N}:.])(?:(?:um|at|@)\s*)?(\d{1,2})\s*(?:uhr|h)(?![\p{L}\p{N}])/iu))) {
    if (+m[1]! < 24) time = `${pad(+m[1]!)}:00`;
  }

  // a bare time means today (tomorrow when it has passed); a repeat needs an anchor day
  if (time && !date) {
    const at = wallClockToInstant(today, time, ctx.timeZone);
    date = at && new Date(at).getTime() > ctx.now.getTime() ? today : addDays(today, 1);
  }
  if (rrule && !date) date = today;
  if (rrule === 'WEEKLY') rrule = `FREQ=WEEKLY;BYDAY=${BYDAY[weekdayOf(date!)]}`;
  else if (rrule === 'MONTHLY') rrule = `FREQ=MONTHLY;BYMONTHDAY=${+date!.slice(8)}`;
  else if (rrule === 'YEARLY') rrule = `FREQ=YEARLY;BYMONTH=${+date!.slice(5, 7)};BYMONTHDAY=${+date!.slice(8)}`;

  if (date) out.dueDate = `${date}T00:00:00.000Z`;
  if (date && time) out.reminder = wallClockToInstant(date, time, ctx.timeZone);
  if (rrule) out.rrule = rrule;

  const subject = text.replace(/\s+/g, ' ').trim();
  // nothing left to call the task: the words were the title after all
  if (!subject) return { subject: input.trim() };
  out.subject = subject;
  if (out.reminder === '') delete out.reminder;
  return out;
}
