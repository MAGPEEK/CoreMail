import { Node, wrappingInputRule, mergeAttributes } from '@tiptap/core';

/** Kinds of `div[data-callout]`; the server keeps exactly these (storage note-html.ts CALLOUT_KINDS). */
export const CALLOUT_KINDS = ['info', 'warning', 'success', 'note'] as const;
export type CalloutKind = (typeof CALLOUT_KINDS)[number];
export const isKind = (v: unknown): v is CalloutKind => (CALLOUT_KINDS as readonly unknown[]).includes(v);

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    callout: { setCallout: (kind?: CalloutKind) => ReturnType };
  }
}

/** Highlighted block: `<div data-callout="info|warning|success|note">…</div>`; typing `>!` and a space starts one. */
export const Callout = Node.create({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,
  addAttributes() {
    return {
      kind: {
        default: 'info',
        parseHTML: (el) => { const v = el.getAttribute('data-callout'); return isKind(v) ? v : 'info'; },
        rendered: false,
      },
    };
  },
  parseHTML() { return [{ tag: 'div[data-callout]' }]; },
  // exactly the attributes the server keeps
  renderHTML({ node, HTMLAttributes }) { return ['div', mergeAttributes(HTMLAttributes, { 'data-callout': node.attrs['kind'] as string }), 0]; },
  addCommands() {
    return { setCallout: (kind = 'info') => ({ commands }) => commands.wrapIn(this.name, { kind }) };
  },
  addInputRules() {
    return [wrappingInputRule({ find: /^>!\s$/, type: this.type, getAttributes: { kind: 'info' } })];
  },
});
