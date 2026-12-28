import { Fragment, type ReactNode } from 'react';
import toast from 'react-hot-toast';
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { localDay } from '../lib/logEntries.js';
import { copyToClipboard } from '../utils/clipboard.js';

/** The parts the system log and the audit log share (12.3): views, a line that opens, day names, paging. */

export interface Fact { label: string; value: string; mono?: boolean | undefined }

export function ViewButtons<V extends string>({ views, view, onPick }: { views: ReadonlyArray<{ id: V; label: TranslationKey }>; view: V; onPick: (v: V) => void }) {
  const t = useT();
  return (
    <div role="group" aria-label={t('slg_views')} className="flex flex-wrap gap-1">
      {views.map((v) => (
        <button key={v.id} type="button" aria-pressed={view === v.id} onClick={() => onPick(v.id)}
          className={`h-8 whitespace-nowrap rounded px-3 text-sm outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-accent-fg ${
            view === v.id ? 'bg-surface-3 font-medium text-fg' : 'text-fg-muted hover:bg-surface-2 hover:text-fg'}`}>
          {t(v.label)}
        </button>
      ))}
    </div>
  );
}

/** One line of the list; a click opens what is known about it. `before` / `after` = the cells around the main one. */
export function LogLine({ time, before, children, after, colSpan, detailClass, facts, open, onToggle, action }: {
  time: string; before?: ReactNode; children: ReactNode; after: ReactNode; colSpan: number; detailClass: string;
  facts: Fact[]; open: boolean; onToggle: () => void; action: ReactNode;
}) {
  return (
    <Fragment>
      <tr className={`h-10 cursor-pointer border-t border-line transition-colors duration-150 ${open ? 'bg-surface-2' : 'hover:bg-surface-2'}`}
        onClick={(e) => { if (!(e.target as HTMLElement).closest('button')) onToggle(); }}>
        <td className="whitespace-nowrap pl-4 pr-3 tabular-nums text-fg-subtle">{time}</td>
        {before}
        <td className="px-3">
          <button type="button" onClick={onToggle} aria-expanded={open}
            className="block w-full truncate rounded text-left text-fg outline-none focus-visible:ring-2 focus-visible:ring-accent-fg">{children}</button>
        </td>
        {after}
        <td className="pr-4"><ChevronDown size={16} aria-hidden="true" className={`text-fg-subtle transition-transform duration-150 ${open ? 'rotate-180' : ''}`} /></td>
      </tr>
      {open && (
        <tr className="bg-surface-2">
          <td className={`pb-4 pr-4 pt-1 ${detailClass}`} colSpan={colSpan}>
            <dl className="grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)] gap-x-4 gap-y-1">
              {facts.map((f, i) => (
                <Fragment key={i}>
                  <dt className="break-words text-fg-subtle">{f.label}</dt>
                  <dd className={`break-words text-fg ${f.mono ? 'font-mono text-xs leading-5' : ''}`}>{f.value}</dd>
                </Fragment>
              ))}
            </dl>
            <div className="mt-3 flex flex-wrap gap-2">{action}</div>
          </td>
        </tr>
      )}
    </Fragment>
  );
}

export function CopyFacts({ facts }: { facts: Fact[] }) {
  const t = useT();
  return (
    <button type="button" className="btn-secondary px-2 py-1 text-xs"
      onClick={() => { copyToClipboard(facts.map((f) => `${f.label}: ${f.value}`).join('\n')).then(() => toast.success(t('slg_copied')), () => toast.error(t('slg_copy_failed'))); }}>
      {t('slg_copy')}
    </button>
  );
}

export const longDay = (day: string, locale: string): string =>
  new Date(`${day}T12:00:00`).toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

/** "Heute", "Gestern" or the date. */
export function dayName(day: string, locale: string, t: ReturnType<typeof useT>): string {
  const now = new Date();
  if (day === localDay(now)) return t('slg_today');
  now.setDate(now.getDate() - 1);
  return day === localDay(now) ? t('slg_yesterday') : longDay(day, locale);
}

export function LogPager({ offset, pageSize, total, onGo }: { offset: number; pageSize: number; total: number; onGo: (offset: number) => void }) {
  const t = useT();
  if (total <= pageSize) return null;
  return (
    <nav className="flex items-center justify-end gap-2 text-xs text-fg-subtle" aria-label={t('dt_pagination')}>
      <button type="button" className="btn-secondary px-2 py-1" disabled={offset === 0} onClick={() => onGo(offset - pageSize)} aria-label={t('dt_prev_page')}><ChevronLeft size={16} aria-hidden="true" /></button>
      <span className="tabular-nums" aria-live="polite">{t('dt_page')} {offset / pageSize + 1} / {Math.ceil(total / pageSize)}</span>
      <button type="button" className="btn-secondary px-2 py-1" disabled={offset + pageSize >= total} onClick={() => onGo(offset + pageSize)} aria-label={t('dt_next_page')}><ChevronRight size={16} aria-hidden="true" /></button>
    </nav>
  );
}
