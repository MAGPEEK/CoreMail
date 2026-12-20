import { useState } from 'react';
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { AlertTriangle, CheckCircle2, ChevronRight, Info, StickyNote, type LucideIcon } from 'lucide-react';
import { useT } from '../../../i18n/useT.js';
import type { TranslationKey } from '../../../i18n/translations.js';
import { CALLOUT_KINDS, Callout, isKind, type CalloutKind } from './callout.ts';
import { Toggle } from './toggle.ts';
import { NoteCodeBlock, CODE_LANGUAGES } from './codeBlock.ts';

/** The note extensions with their React node views (the specs themselves are DOM- and React-free, so tests can load them). */

const ICON: Record<CalloutKind, LucideIcon> = { info: Info, warning: AlertTriangle, success: CheckCircle2, note: StickyNote };
const LABEL: Record<CalloutKind, TranslationKey> = { info: 'nt_callout_info', warning: 'nt_callout_warning', success: 'nt_callout_success', note: 'nt_callout_note' };

function CalloutView({ node, updateAttributes, editor }: NodeViewProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const kind = isKind(node.attrs['kind']) ? node.attrs['kind'] : 'info';
  const Icon = ICON[kind];
  return (
    <NodeViewWrapper className="note-callout" data-callout={kind}>
      <div className="note-callout-side" contentEditable={false}>
        <button type="button" aria-haspopup="menu" aria-expanded={open} disabled={!editor.isEditable}
          aria-label={`${t('nt_callout_kind')}: ${t(LABEL[kind])}`} title={t('nt_callout_kind')}
          onClick={() => setOpen((v) => !v)} onBlur={() => setOpen(false)}
          className="note-callout-icon">
          <Icon size={18} strokeWidth={1.5} aria-hidden="true" />
        </button>
        {open && (
          <div role="menu" className="note-callout-menu" onMouseDown={(e) => e.preventDefault()}>
            {CALLOUT_KINDS.map((k) => {
              const I = ICON[k];
              return (
                <button key={k} type="button" role="menuitemradio" aria-checked={k === kind}
                  onClick={() => { updateAttributes({ kind: k }); setOpen(false); }}>
                  <I size={16} strokeWidth={1.5} aria-hidden="true" />{t(LABEL[k])}
                </button>
              );
            })}
          </div>
        )}
      </div>
      <NodeViewContent className="note-callout-body" />
    </NodeViewWrapper>
  );
}

function ToggleView({ node, updateAttributes, editor }: NodeViewProps) {
  const t = useT();
  // a read-only note (trash) opens and closes blocks for reading only: nothing is written
  const [seen, setSeen] = useState<boolean | null>(null);
  const open = editor.isEditable ? node.attrs['open'] === true : (seen ?? node.attrs['open'] === true);
  return (
    <NodeViewWrapper className="note-toggle" data-open={open ? 'true' : 'false'}>
      <button type="button" contentEditable={false} className="note-toggle-chevron" aria-expanded={open}
        aria-label={t(open ? 'nt_toggle_close' : 'nt_toggle_open')} title={t(open ? 'nt_toggle_close' : 'nt_toggle_open')}
        onClick={() => { if (editor.isEditable) updateAttributes({ open: !open }); else setSeen(!open); }}>
        <ChevronRight size={16} strokeWidth={1.5} aria-hidden="true" />
      </button>
      <NodeViewContent className="note-toggle-content" />
    </NodeViewWrapper>
  );
}

function CodeBlockView({ node, updateAttributes, editor }: NodeViewProps) {
  const t = useT();
  return (
    <NodeViewWrapper className="note-code">
      <select contentEditable={false} aria-label={t('nt_code_language')} disabled={!editor.isEditable}
        value={(node.attrs['language'] as string | null) ?? ''}
        onChange={(e) => updateAttributes({ language: e.target.value || null })}>
        <option value="">{t('nt_code_plain')}</option>
        {CODE_LANGUAGES.map((l) => <option key={l} value={l}>{l}</option>)}
      </select>
      <pre><NodeViewContent as="code" /></pre>
    </NodeViewWrapper>
  );
}

export const CalloutNode = Callout.extend({ addNodeView() { return ReactNodeViewRenderer(CalloutView); } });
export const ToggleNode = Toggle.extend({ addNodeView() { return ReactNodeViewRenderer(ToggleView); } });
export const CodeBlockNode = NoteCodeBlock.extend({ addNodeView() { return ReactNodeViewRenderer(CodeBlockView); } });
