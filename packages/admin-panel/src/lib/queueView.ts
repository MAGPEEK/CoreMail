/** Pure logic of the queues page: filters, state text parts, times, reason shortening. */
import { relativeDay } from './backupOverview.ts';

export type QueueState = 'waiting' | 'active' | 'retry' | 'scheduled' | 'failed' | 'completed';

export interface QueueCounts {
  waiting: number; active: number; retry: number; scheduled: number; failed: number; completed: number;
}

export type FilterId = 'all' | 'moving' | 'retry' | 'scheduled' | 'failed';

const FILTERS: ReadonlyArray<{ id: FilterId; query: string; states: ReadonlyArray<keyof QueueCounts> }> = [
  { id: 'all', query: 'all', states: ['waiting', 'active', 'retry', 'scheduled', 'failed'] },
  { id: 'moving', query: 'waiting,active', states: ['waiting', 'active'] },
  { id: 'retry', query: 'retry', states: ['retry'] },
  { id: 'scheduled', query: 'scheduled', states: ['scheduled'] },
  { id: 'failed', query: 'failed', states: ['failed'] },
];

/** `?state=` of the jobs endpoint. */
export const stateQuery = (id: FilterId): string => FILTERS.find((f) => f.id === id)!.query;

/** The filters to show with their counts: empty ones are left out, the selected one stays. */
export function visibleFilters(counts: QueueCounts, selected: FilterId): Array<{ id: FilterId; count: number }> {
  return FILTERS
    .map((f) => ({ id: f.id, count: f.states.reduce((sum, s) => sum + counts[s], 0) }))
    .filter((f) => f.id === 'all' || f.id === selected || f.count > 0);
}

/** First meaningful line of a failure reason, cut to `max` characters. */
export function shortReason(reason: string | undefined, max = 100): string {
  const line = (reason ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

export interface DayWords { today: string; tomorrow: string; yesterday: string }

/** "heute" / "morgen" / a date, and the time of day. */
export function dayAndTime(iso: string, locale: string, words: DayWords, now: Date = new Date()): { day: string; time: string; today: boolean } {
  const at = new Date(iso);
  const rel = relativeDay(at, now);
  return {
    day: rel ? words[rel] : at.toLocaleDateString(locale, { day: '2-digit', month: '2-digit', year: 'numeric' }),
    time: at.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }),
    today: rel === 'today',
  };
}

export const capitalize = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** Text key of the delivered figure; completed jobs are kept for `hours`, and only a limited number of them. */
export function deliveredKey(hours: number, capped: boolean): 'queg_delivered' | 'queg_delivered_hour' | 'queg_delivered_capped' | 'queg_delivered_capped_hour' {
  if (hours === 1) return capped ? 'queg_delivered_capped_hour' : 'queg_delivered_hour';
  return capped ? 'queg_delivered_capped' : 'queg_delivered';
}

/** The retry schedule in seconds (storage queue-options.ts: base delay, 5 and 15 min, then every 30 min; never below the base). */
export const retrySteps = (baseSec: number): { first: number[]; every: number } =>
  ({ first: [baseSec, 300, 900].map((s) => Math.max(baseSec, s)), every: Math.max(baseSec, 1800) });

export const durationText = (sec: number): string =>
  sec >= 3600 ? `${Math.round(sec / 360) / 10} h` : sec >= 60 ? `${Math.round(sec / 60)} min` : `${sec} s`;
