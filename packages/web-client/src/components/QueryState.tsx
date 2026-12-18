import { AlertCircle, RefreshCw } from 'lucide-react';
import type { ReactNode } from 'react';
import { useT } from '../i18n/useT.js';
import type { QueryView } from '../lib/queryView.js';
import { SkeletonBar } from './Skeleton.js';

/** Skeleton rows like the mail list (loading state of every list). */
export function SkeletonRows({ rows = 6, label }: { rows?: number; label: string }) {
  return (
    <div role="status" aria-busy="true" aria-label={label} className="flex-1 overflow-hidden">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="px-3 py-2.5 border-b border-line space-y-2">
          <SkeletonBar width={110 + (i % 4) * 28} height={10} />
          <SkeletonBar width={`${55 + (i * 7) % 35}%`} height={9} />
        </div>
      ))}
    </div>
  );
}

interface QueryStateProps {
  view: Exclude<QueryView, 'data'>;
  /** Refetch of the failed query. */
  onRetry: () => void;
  /** One sentence for the empty list. */
  emptyText: string;
  /** Primary action of the empty list (e.g. "Neue Aufgabe"). */
  emptyAction?: { label: string; onClick: () => void; icon?: ReactNode } | undefined;
  /** One sentence for the error (default: generic). */
  errorText?: string | undefined;
  rows?: number | undefined;
}

/**
 * 10.12: loading / error / empty state of a data list — the same three looks in
 * mail, contacts, tasks, notes and the calendar (lib/queryView.ts decides).
 */
export function QueryState({ view, onRetry, emptyText, emptyAction, errorText, rows }: QueryStateProps) {
  const t = useT();
  if (view === 'loading') return <SkeletonRows rows={rows ?? 6} label={t('state_loading')} />;
  if (view === 'error') {
    return (
      <div role="alert" className="flex-1 flex flex-col items-center justify-center text-center px-6 py-10">
        <AlertCircle size={28} className="text-danger-fg mb-2" aria-hidden="true" />
        <p className="text-sm text-fg">{errorText ?? t('state_error')}</p>
        <button type="button" onClick={onRetry} className="btn-secondary text-xs mt-3">
          <RefreshCw size={13} aria-hidden="true" /> {t('state_retry')}
        </button>
      </div>
    );
  }
  return (
    <div role="status" className="flex-1 flex flex-col items-center justify-center text-center px-6 py-10">
      <p className="text-sm text-fg-subtle">{emptyText}</p>
      {emptyAction && (
        <button type="button" onClick={emptyAction.onClick} className="btn-primary text-xs mt-3">
          {emptyAction.icon}{emptyAction.label}
        </button>
      )}
    </div>
  );
}
