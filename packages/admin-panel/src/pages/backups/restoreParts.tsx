/** State, queries and small parts shared by the steps of the guided restore. */
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useLocation, useSearchParams } from 'react-router-dom';
import { api, apiFetch, saveBlob } from '../../api/client.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { ApiError, apiErrorFromBody, errorMessage } from '../../lib/errors.js';
import { fill } from '../../lib/backupOverview.js';
import { contentDispositionName } from '../../lib/backupNames.js';
import {
  flowAddress, readFlow, restoreErrorKey, skippedCount, type BrowseFolders, type BrowseMessages, type Filter, type Preparing, type RestoreFlow,
} from '../../lib/backupItems.js';
import { ACTION_BTN, BACKUPS_KEY } from './shared.js';

export type UpdateFlow = (patch: Partial<RestoreFlow>, how?: 'push') => void;

/** The answers so far, kept in the address. `push` = a new entry for the back button. */
export function useRestoreFlow(): [RestoreFlow, UpdateFlow] {
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const flow = readFlow(params, state);
  // late callers (search delay, "select all" over several pages) build on the newest answers
  const latest = useRef({ flow, setParams });
  latest.current = { flow, setParams };
  const update = useCallback<UpdateFlow>((patch, how) => {
    const next = { ...latest.current.flow, ...patch };
    latest.current.flow = next;
    const to = flowAddress(next);
    latest.current.setParams(to.params, { replace: how !== 'push', state: to.state });
  }, []);
  return [flow, update];
}

// ─── API ────────────────────────────────────────────────────────────────────

const PREPARING_POLL_MS = 2_000;
const BROWSE = '/admin/backups/archives/browse';
/** Errors are shown in the step itself; a failed preparation is not repeated behind the admin's back. */
const INLINE = { retry: false, refetchOnWindowFocus: false, meta: { silentError: true } } as const;

/** `source` = { job } or { key }. */
export function useBrowseFolders(source: Record<string, string>, enabled: boolean) {
  return useQuery<BrowseFolders | Preparing>({
    queryKey: [BACKUPS_KEY, 'browse', source, 'folders'],
    queryFn: () => api.get<BrowseFolders | Preparing>(`${BROWSE}/folders?${new URLSearchParams(source).toString()}`),
    enabled, staleTime: 5 * 60_000, ...INLINE,
    // after an error the last answer is still "preparing": asking on would start the preparation again and again
    refetchInterval: (q) => (q.state.status !== 'error' && q.state.data?.status === 'preparing' ? PREPARING_POLL_MS : false),
  });
}

export function fetchMessages(source: Record<string, string>, folder: number | null, f: Filter, cursor: string | null): Promise<BrowseMessages | Preparing> {
  const q = new URLSearchParams({
    ...source, ...(folder !== null ? { folder: String(folder) } : {}), ...(f.q.trim() ? { q: f.q.trim() } : {}),
    ...(f.from ? { from: f.from } : {}), ...(f.to ? { to: f.to } : {}), ...(cursor ? { cursor } : {}),
  });
  return api.get<BrowseMessages | Preparing>(`${BROWSE}/messages?${q.toString()}`);
}

export function useMessages(source: Record<string, string>, folder: number | null, filter: Filter, enabled = true) {
  return useInfiniteQuery({
    queryKey: [BACKUPS_KEY, 'browse', source, 'messages', folder, filter.q.trim(), filter.from, filter.to],
    queryFn: ({ pageParam }) => fetchMessages(source, folder, filter, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => (last.status === 'ready' ? last.nextCursor : null),
    enabled, staleTime: Infinity, ...INLINE,
    refetchInterval: (q) => (q.state.status !== 'error' && q.state.data?.pages.some((p) => p.status === 'preparing') ? PREPARING_POLL_MS : false),
  });
}

/**
 * Saves the selected messages as .eml or ZIP. The selection goes in the body, the token in the header.
 * Returns the number of unreadable messages the selection may be missing.
 */
export async function downloadMessages(body: Record<string, unknown>): Promise<number> {
  const res = await apiFetch('/admin/backups/archives/download-items', { method: 'POST', body: JSON.stringify(body) });
  if (!res.ok) throw apiErrorFromBody(await res.json().catch(() => ({ error: res.statusText })), res.status);
  const blob = await res.blob();
  saveBlob(blob, contentDispositionName(res.headers.get('content-disposition')) ?? (blob.type.startsWith('message/') ? 'message.eml' : 'messages.zip'));
  return skippedCount(res.headers.get('x-backup-skipped'));
}

/** Readable text of a failed request of the flow. `boxes` = owner of the backup and mailbox a restore would go to. */
export function useRestoreErrorText(): (err: unknown, boxes?: { owner: string | null; target: string | null }) => string {
  const t = useT();
  return (err, boxes) => {
    const key = restoreErrorKey(err instanceof ApiError ? err.code : undefined);
    if (key) return fill(t(key), { owner: boxes?.owner ?? t('bkp_unknown'), target: boxes?.target ?? t('bkp_unknown') });
    return err instanceof TypeError ? t('bkr_err_connection') : errorMessage(err);
  };
}

// ─── Parts ──────────────────────────────────────────────────────────────────

/** One answer of a radio group. */
export function RadioCard(props: {
  name: string; checked: boolean; onSelect: () => void; disabled?: boolean; title: ReactNode; hint?: ReactNode;
}) {
  return (
    <label className={`flex items-start gap-3 rounded border px-3 py-2 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent-fg ${
      props.checked ? 'border-accent-fg bg-surface-2' : 'border-line'} ${props.disabled ? 'cursor-not-allowed' : 'cursor-pointer hover:bg-surface-2 active:bg-surface-3'}`}>
      <input type="radio" name={props.name} className="mt-1 accent-accent" checked={props.checked} disabled={props.disabled} onChange={props.onSelect} />
      <span className="min-w-0 flex-1">
        <span className={`block break-words text-sm font-medium ${props.disabled ? 'text-fg-muted' : 'text-fg'}`}>{props.title}</span>
        {props.hint && <span className="block text-sm text-fg-muted">{props.hint}</span>}
      </span>
    </label>
  );
}

/** Back and next. `problem` says why there is no next step yet; it appears when "next" is pressed. */
export function StepNav({ onBack, onNext, problem, children }: { onBack?: () => void; onNext: () => void; problem: TranslationKey | null; children?: ReactNode }) {
  const t = useT();
  const [asked, setAsked] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2">
      {onBack && <button type="button" className="btn-secondary" onClick={onBack}>{t('bkr_back')}</button>}
      {children}
      <button type="button" className={ACTION_BTN} onClick={() => { if (problem) setAsked(true); else onNext(); }}>{t('bkr_next')}</button>
      {asked && problem && <p role="alert" className="text-sm text-danger-fg">{t(problem)}</p>}
    </div>
  );
}
