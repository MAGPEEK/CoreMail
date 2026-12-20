import { useState } from 'react';
import { BubbleMenu, type Editor } from '@tiptap/react';
import { CellSelection } from '@tiptap/pm/tables';
import {
  BetweenHorizontalEnd, BetweenHorizontalStart, BetweenVerticalEnd, BetweenVerticalStart, Bold, Code2, Columns3, Highlighter, Italic, Link as LinkIcon, Palette, Rows3,
  Strikethrough, Trash2, Underline as UnderlineIcon,
} from 'lucide-react';
import { useT } from '../../i18n/useT.js';
import { HIGHLIGHT_COLORS, TEXT_COLORS } from './extensions/colors.js';

const BTN = 'inline-flex items-center justify-center w-8 h-8 rounded-md text-fg-muted hover:bg-surface-3 hover:text-fg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg';
const BAR = 'flex items-center gap-0.5 p-1 rounded-lg bg-surface border border-line shadow-lg';
const ic = (I: typeof Bold) => <I size={16} strokeWidth={1.5} aria-hidden="true" />;

/** Formatting bar over a text selection: bold, italic, underline, strike, colour, highlight, link, inline code. */
export function TextBubble({ editor, onLink }: { editor: Editor; onLink: () => void }) {
  const t = useT();
  const [panel, setPanel] = useState<'color' | 'highlight' | null>(null);
  const on = (name: string) => editor.isActive(name);
  const b = (label: string, icon: React.ReactNode, run: () => void, active = false) => (
    <button type="button" aria-label={label} title={label} aria-pressed={active} onClick={run} className={`${BTN} ${active ? 'bg-surface-3 text-fg' : ''}`}>{icon}</button>
  );
  const swatch = (value: string, label: string, run: () => void, current: boolean) => (
    <button key={value} type="button" aria-label={label} title={label} aria-pressed={current} onClick={() => { run(); setPanel(null); }}
      className={`w-6 h-6 rounded-full border border-line-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg ${current ? 'ring-2 ring-accent-fg' : ''}`} style={{ backgroundColor: value }} />
  );
  const color = editor.getAttributes('textStyle')['color'] as string | undefined;
  const mark = editor.getAttributes('highlight')['color'] as string | undefined;
  return (
    <BubbleMenu
      editor={editor}
      pluginKey="noteTextBubble"
      tippyOptions={{ duration: 100, placement: 'top', onHidden: () => setPanel(null), maxWidth: 'none' }}
      shouldShow={({ editor: e, state }) => e.isEditable && !state.selection.empty && !(state.selection instanceof CellSelection) && !e.isActive('codeBlock') && !e.isActive('image')}
    >
      <div role="toolbar" aria-label={t('nt_bubble_label')} className="flex flex-col items-start gap-1" onMouseDown={(e) => { if (!(e.target as HTMLElement).closest('input')) e.preventDefault(); }}>
        <div className={BAR}>
          {b(t('nt_t_bold'), ic(Bold), () => editor.chain().focus().toggleBold().run(), on('bold'))}
          {b(t('nt_t_italic'), ic(Italic), () => editor.chain().focus().toggleItalic().run(), on('italic'))}
          {b(t('nt_t_underline'), ic(UnderlineIcon), () => editor.chain().focus().toggleUnderline().run(), on('underline'))}
          {b(t('nt_t_strike'), ic(Strikethrough), () => editor.chain().focus().toggleStrike().run(), on('strike'))}
          {b(t('nt_t_color'), <Palette size={16} strokeWidth={1.5} aria-hidden="true" style={color ? { color } : undefined} />, () => setPanel(panel === 'color' ? null : 'color'), panel === 'color')}
          {b(t('nt_t_highlight'), ic(Highlighter), () => setPanel(panel === 'highlight' ? null : 'highlight'), panel === 'highlight' || on('highlight'))}
          {b(t('nt_t_link'), ic(LinkIcon), onLink, on('link'))}
          {b(t('nt_t_inline_code'), ic(Code2), () => editor.chain().focus().toggleCode().run(), on('code'))}
        </div>
        {panel && (
          <div className={`${BAR} gap-2 px-2`}>
            {panel === 'color'
              ? <>
                {TEXT_COLORS.map((c) => swatch(c.value, t(c.label), () => editor.chain().focus().setColor(c.value).run(), color === c.value))}
                <button type="button" className="h-6 px-2 rounded-md text-sm text-fg-muted hover:bg-surface-3" onClick={() => { editor.chain().focus().unsetColor().run(); setPanel(null); }}>{t('nt_color_reset')}</button>
              </>
              : <>
                {HIGHLIGHT_COLORS.map((c) => swatch(c.value, t(c.label), () => editor.chain().focus().setHighlight({ color: c.value }).run(), mark === c.value))}
                <button type="button" className="h-6 px-2 rounded-md text-sm text-fg-muted hover:bg-surface-3" onClick={() => { editor.chain().focus().unsetHighlight().run(); setPanel(null); }}>{t('nt_highlight_reset')}</button>
              </>}
          </div>
        )}
      </div>
    </BubbleMenu>
  );
}

/** Small bar over the cursor inside a table: rows, columns, delete. */
export function TableBubble({ editor }: { editor: Editor }) {
  const t = useT();
  const b = (label: string, icon: React.ReactNode, run: () => void, danger = false) => (
    <button type="button" aria-label={label} title={label} onClick={run} className={`${BTN} ${danger ? 'text-danger-fg hover:text-danger-fg' : ''}`}>{icon}</button>
  );
  const c = () => editor.chain().focus();
  return (
    <BubbleMenu
      editor={editor}
      pluginKey="noteTableBubble"
      tippyOptions={{ duration: 100, placement: 'top-start', maxWidth: 'none' }}
      shouldShow={({ editor: e, state }) => e.isEditable && e.isActive('table') && (state.selection.empty || state.selection instanceof CellSelection)}
    >
      <div role="toolbar" aria-label={t('nt_tbl_bar')} className={BAR} onMouseDown={(e) => e.preventDefault()}>
        {b(t('nt_row_above'), ic(BetweenHorizontalStart), () => c().addRowBefore().run())}
        {b(t('nt_row_below'), ic(BetweenHorizontalEnd), () => c().addRowAfter().run())}
        {b(t('nt_col_left'), ic(BetweenVerticalStart), () => c().addColumnBefore().run())}
        {b(t('nt_col_right'), ic(BetweenVerticalEnd), () => c().addColumnAfter().run())}
        <span className="w-px h-5 bg-line mx-0.5" aria-hidden="true" />
        {b(t('nt_row_delete'), ic(Rows3), () => c().deleteRow().run(), true)}
        {b(t('nt_col_delete'), ic(Columns3), () => c().deleteColumn().run(), true)}
        {b(t('nt_table_delete'), ic(Trash2), () => c().deleteTable().run(), true)}
      </div>
    </BubbleMenu>
  );
}
