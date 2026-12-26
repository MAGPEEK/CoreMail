import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Download, Loader2, Paperclip, Search } from 'lucide-react';
import { useT } from '../../i18n/useT.js';
import { nextRowIndex } from '../../lib/dataTable.js';
import { fill } from '../../lib/backupOverview.js';
import {
  downloadBody, isFiltered, pickMessages, sourceFields, MAX_ITEMS, NO_FILTER,
  type BrowseFolder, type BrowseFolders, type BrowseMessage, type RestoreFlow, type Selection,
} from '../../lib/backupItems.js';
import { Notice, useFmt } from './shared.js';
import { downloadMessages, fetchMessages, StepNav, useMessages, useRestoreErrorText, type UpdateFlow } from './restoreParts.js';

/** Number and size of the selected messages; the API knows the size of a folder or of everything. */
export function useSelectionSize(flow: RestoreFlow): { count: number | null; bytes: number | null } {
  const sel = flow.selection;
  const whole = sel !== null && !('items' in sel);
  const page = useMessages(sourceFields(flow), sel && 'folder' in sel ? sel.folder : null, NO_FILTER, whole).data?.pages[0];
  if (sel && 'items' in sel) return { count: sel.items.length, bytes: sel.items.reduce((n, m) => n + m.size, 0) };
  return whole && page?.status === 'ready' ? { count: page.total, bytes: page.totalBytes } : { count: null, bytes: null };
}

/** Step "Was?": folders on the left, the messages of the open folder on the right. */
export function MessageStep({ flow, update, browse, onBack, onNext }: {
  flow: RestoreFlow; update: UpdateFlow; browse: BrowseFolders; onBack: () => void; onNext: () => void;
}) {
  const t = useT();
  const fmt = useFmt();
  const errorText = useRestoreErrorText();
  const { selection } = flow;
  const open = browse.folders.find((f) => f.id === flow.folder) ?? null;
  const size = useSelectionSize(flow);
  const download = useMutation({ mutationFn: (sel: Selection) => downloadMessages(downloadBody(flow, sel)), onError: () => undefined });
  const wholeFolder = selection && 'folder' in selection ? browse.folders.find((f) => f.id === selection.folder) : undefined;

  return (
    <div className="space-y-4">
      {browse.skipped > 0 && <Notice tone="warn">{fill(t('bkr_skipped_list'), { n: browse.skipped })}</Notice>}
      <div className="grid gap-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
        <FolderList folders={browse.folders} total={browse.messages} active={open?.id ?? null} onOpen={(folder) => update({ folder })} />
        <MessageList flow={flow} update={update} browse={browse} open={open} />
      </div>
      <div className="sticky bottom-0 space-y-2 rounded border border-line bg-surface p-3">
        {download.isError && <Notice tone="error">{errorText(download.error)}</Notice>}
        {!!download.data && <Notice tone="warn">{fill(t('bkr_skipped_download'), { n: download.data })}</Notice>}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p role="status" className="text-sm tabular-nums text-fg">
            {selection ? (
              <>
                {!('items' in selection) && <strong className="mr-2 font-medium">{wholeFolder ? fill(t('bkr_sel_folder'), { name: wholeFolder.name }) : t('bkr_sel_all')}</strong>}
                {size.count !== null && fill(t('bkr_sel_messages'), { n: size.count, size: fmt.bytes(size.bytes) })}
              </>
            ) : t('bkr_sel_none')}
          </p>
          <StepNav onBack={onBack} onNext={onNext} problem={selection ? null : 'bkr_need_selection'}>
            {selection && (
              <>
                <button type="button" className="btn-secondary" onClick={() => update({ selection: null })}>{t('dt_clear_selection')}</button>
                <button type="button" className="btn-secondary" disabled={download.isPending} onClick={() => download.mutate(selection)}>
                  {download.isPending ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Download size={14} aria-hidden="true" />}
                  {t(download.isPending ? 'bkr_downloading' : 'bkr_download')}
                </button>
              </>
            )}
          </StepNav>
        </div>
      </div>
    </div>
  );
}

function FolderList({ folders, total, active, onOpen }: { folders: readonly BrowseFolder[]; total: number; active: number | null; onOpen: (id: number | null) => void }) {
  const t = useT();
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const rows = [{ id: null, name: t('bkr_all_folders'), messages: total }, ...folders];
  const onKey = (e: KeyboardEvent, i: number) => {
    const next = nextRowIndex(i, e.key, rows.length);
    if (next === null) return;
    e.preventDefault();
    buttons.current[next]?.focus();
  };
  return (
    <nav aria-label={t('bkr_folders')}>
      <ul className="max-h-[60vh] overflow-y-auto rounded border border-line p-1">
        {rows.map((f, i) => (
          <li key={f.id ?? 'all'}>
            <button type="button" ref={(el) => { buttons.current[i] = el; }} aria-current={f.id === active ? 'true' : undefined} tabIndex={f.id === active ? 0 : -1}
              onClick={() => onOpen(f.id)} onKeyDown={(e) => onKey(e, i)}
              className={`flex w-full items-baseline justify-between gap-2 rounded px-2 py-1.5 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-fg ${
                f.id === active ? 'bg-accent/10 font-medium text-accent-fg' : 'text-fg hover:bg-surface-2 active:bg-surface-3'}`}>
              <span className="min-w-0 break-words">{f.name}</span>
              <span className="shrink-0 text-xs tabular-nums text-fg-muted">{f.messages}</span>
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}

const SEARCH_DELAY_MS = 400;

function MessageList({ flow, update, browse, open }: { flow: RestoreFlow; update: UpdateFlow; browse: BrowseFolders; open: BrowseFolder | null }) {
  const t = useT();
  const errorText = useRestoreErrorText();
  const { filter, selection } = flow;
  const source = sourceFields(flow);
  const folder = open?.id ?? null;
  const [draft, setDraft] = useState(filter);
  const [tooMany, setTooMany] = useState(false);
  const typing = draft.q !== filter.q || draft.from !== filter.from || draft.to !== filter.to;
  useEffect(() => {
    if (!typing) return;
    const timer = setTimeout(() => update({ filter: draft }), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draft, typing, update]);

  const query = useMessages(source, folder, filter);
  const pages = query.data?.pages ?? [];
  const items = pages.flatMap((p) => (p.status === 'ready' ? p.items : []));
  const first = pages[0]?.status === 'ready' ? pages[0] : null;
  const whole = selection !== null && !('items' in selection);

  const pick = (messages: readonly BrowseMessage[], on: boolean) => {
    const next = pickMessages(selection, messages, on);
    setTooMany(next === null);
    if (next) update(next);
  };
  const latestPick = useRef(pick); // messages may be ticked while the other pages load
  latestPick.current = pick;
  useEffect(() => setTooMany(false), [folder, filter]);
  const collect = useMutation({
    mutationFn: async () => {
      const all = [...items];
      const last = pages.at(-1);
      let cursor = last?.status === 'ready' ? last.nextCursor : null;
      while (cursor) {
        const p = await fetchMessages(source, folder, filter, cursor);
        if (p.status !== 'ready') throw new Error(t('bkr_err_preparing'));
        all.push(...p.items);
        cursor = p.nextCursor;
      }
      return all;
    },
    onError: () => undefined,
  });
  const selectList = () => {
    if (!first) return;
    if (first.total > MAX_ITEMS) { setTooMany(true); return; }
    collect.mutate(undefined, { onSuccess: (all) => latestPick.current(all, true) });
  };
  const selectWhole = (sel: Selection) => { setTooMany(false); update({ selection: sel }); };

  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="relative min-w-[14rem] flex-1">
          <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-subtle" aria-hidden="true" />
          <input type="search" className="input pl-8" maxLength={200} value={draft.q} onChange={(e) => setDraft({ ...draft, q: e.target.value })}
            placeholder={t('bkr_filter_q')} aria-label={t('bkr_filter_q')} />
        </div>
        <label className="text-xs font-medium text-fg-muted">{t('bkr_filter_from')}
          <input type="date" className="input mt-1" value={draft.from} max={draft.to || undefined} onChange={(e) => setDraft({ ...draft, from: e.target.value })} />
        </label>
        <label className="text-xs font-medium text-fg-muted">{t('bkr_filter_to')}
          <input type="date" className="input mt-1" value={draft.to} min={draft.from || undefined} onChange={(e) => setDraft({ ...draft, to: e.target.value })} />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn-secondary" disabled={!first?.total || typing || collect.isPending || whole} onClick={selectList}>
          {collect.isPending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
          {fill(t('bkr_select_list'), { n: first?.total ?? 0 })}
        </button>
        {/* a folder or everything ignores the search, so they are offered without one only */}
        {open && <button type="button" className="btn-secondary" disabled={!open.messages || typing || isFiltered(filter) || collect.isPending} onClick={() => selectWhole({ folder: open.id })}>{t('bkr_select_folder')}</button>}
        <button type="button" className="btn-secondary" disabled={!browse.messages || typing || isFiltered(filter) || collect.isPending} onClick={() => selectWhole({ all: true })}>{t('bkr_select_all')}</button>
      </div>
      {tooMany && <Notice tone="warn">{fill(t('bkr_limit'), { max: MAX_ITEMS })}</Notice>}
      {collect.isError && <Notice tone="error">{errorText(collect.error)}</Notice>}
      {query.isError && (
        <Notice tone="error" action={<button type="button" className="underline hover:no-underline" onClick={() => void query.refetch()}>{t('bkp_retry_load')}</button>}>
          {errorText(query.error)}
        </Notice>
      )}
      {!first && !query.isError && <p role="status" className="flex items-center gap-2 py-8 text-sm text-fg-muted"><Loader2 size={16} className="animate-spin" aria-hidden="true" />{t('bkp_loading')}</p>}
      {first && (
        <>
          <MessageTable key={`${folder}|${filter.q}|${filter.from}|${filter.to}`} caption={open?.name ?? t('bkr_all_folders')} items={items} selection={selection}
            folderName={open ? null : (id) => browse.folders.find((f) => f.id === id)?.name ?? ''} onPick={pick} />
          <div className="flex flex-wrap items-center gap-3 text-sm text-fg-muted">
            <span role="status" className="tabular-nums">{fill(t('bkr_list_count'), { n: items.length, total: first.total })}</span>
            {query.hasNextPage && <button type="button" className="btn-secondary" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{t('bkr_list_more')}</button>}
          </div>
        </>
      )}
    </div>
  );
}

/** Arrow keys move between the checkboxes, Shift extends the selection. */
function MessageTable({ caption, items, selection, folderName, onPick }: {
  caption: string; items: readonly BrowseMessage[]; selection: Selection | null;
  /** Set while the messages of several folders are listed. */
  folderName: ((id: number) => string) | null;
  onPick: (messages: readonly BrowseMessage[], on: boolean) => void;
}) {
  const t = useT();
  const fmt = useFmt();
  const boxes = useRef<Array<HTMLInputElement | null>>([]);
  const [current, setCurrent] = useState(0);
  const whole = selection !== null && !('items' in selection);
  const picked = new Set(selection && 'items' in selection ? selection.items.map((m) => m.path) : []);
  const isPicked = (m: BrowseMessage) => picked.has(m.path) || (selection !== null && ('all' in selection || ('folder' in selection && selection.folder === m.folder)));
  const range = (i: number) => items.slice(Math.min(current, i), Math.max(current, i) + 1);

  const toggle = (i: number, extend: boolean) => {
    const m = items[i];
    if (whole || !m) return;
    onPick(extend ? range(i) : [m], !isPicked(m));
    setCurrent(i);
  };
  const onKey = (e: KeyboardEvent, i: number) => {
    const next = nextRowIndex(i, e.key, items.length);
    if (next === null) return;
    e.preventDefault();
    if (e.shiftKey) onPick(range(next), true);
    setCurrent(next);
    boxes.current[next]?.focus();
  };

  return (
    <div className="max-h-[60vh] overflow-auto rounded border border-line">
      <table className="w-full text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead className="sticky top-0 bg-surface-2 text-left text-xs text-fg-muted">
          <tr>
            <th scope="col" className="w-10 px-3 py-2"><span className="sr-only">{t('bkr_col_select')}</span></th>
            <th scope="col" className="px-3 py-2 font-medium">{t('bkr_col_received')}</th>
            <th scope="col" className="px-3 py-2 font-medium">{t('bkr_col_from')}</th>
            <th scope="col" className="px-3 py-2 font-medium">{t('bkr_col_subject')}</th>
            <th scope="col" className="px-3 py-2"><span className="sr-only">{t('bkr_col_attachment')}</span></th>
            <th scope="col" className="px-3 py-2 text-right font-medium">{t('bkr_col_size')}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {items.length === 0 && <tr><td colSpan={6} className="px-3 py-8 text-center text-fg-muted">{t('bkr_list_empty')}</td></tr>}
          {items.map((m, i) => {
            const subject = m.subject || t('bkr_no_subject');
            const from = m.from.name || m.from.address || t('bkp_unknown');
            const on = isPicked(m);
            return (
              // the click of the checkbox arrives here as well (mouse and Space)
              <tr key={m.path} onClick={(e) => toggle(i, e.shiftKey)} onMouseDown={(e) => { if (e.shiftKey) e.preventDefault(); }}
                className={`${on ? 'bg-accent/10' : whole ? '' : 'hover:bg-surface-2 active:bg-surface-3'} ${whole ? '' : 'cursor-pointer'}`}>
                <td className="px-3 py-2">
                  <input type="checkbox" ref={(el) => { boxes.current[i] = el; }} className="accent-accent" checked={on} disabled={whole} onChange={() => undefined}
                    tabIndex={i === current ? 0 : -1} onKeyDown={(e) => onKey(e, i)} aria-label={fill(t('bkr_row'), { subject, from, date: fmt.date(m.received) })} />
                </td>
                <td className="whitespace-nowrap px-3 py-2 tabular-nums text-fg-muted">{fmt.date(m.received)}</td>
                <td className="max-w-[14rem] truncate px-3 py-2 text-fg" title={m.from.address}>{from}</td>
                <td className="px-3 py-2 text-fg">
                  <span className="break-words">{subject}</span>
                  {folderName && <span className="block text-xs text-fg-muted">{folderName(m.folder)}</span>}
                </td>
                <td className="px-3 py-2 text-fg-muted">
                  {m.attachments && <><Paperclip size={14} aria-hidden="true" /><span className="sr-only">{t('bkr_col_attachment')}</span></>}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-fg-muted">{fmt.bytes(m.size)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
