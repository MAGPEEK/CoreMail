import { Node, mergeAttributes, InputRule } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    toggleBlock: { insertToggle: () => ReturnType };
  }
}

/** The always visible first line of a toggle block (`summary`). */
export const ToggleSummary = Node.create({
  name: 'toggleSummary',
  priority: 1000,
  content: 'inline*',
  defining: true,
  selectable: false,
  parseHTML() { return [{ tag: 'summary' }]; },
  renderHTML({ HTMLAttributes }) { return ['summary', mergeAttributes(HTMLAttributes), 0]; },
  addKeyboardShortcuts() {
    return {
      // Enter in the summary continues in the body (the body always has a block)
      Enter: ({ editor }) => {
        const { $from } = editor.state.selection;
        if ($from.parent.type.name !== this.name) return false;
        const toggle = $from.node($from.depth - 1);
        if (toggle.attrs['open'] !== true) editor.commands.command(({ tr }) => { tr.setNodeMarkup($from.before($from.depth - 1), undefined, { ...toggle.attrs, open: true }); return true; });
        return editor.commands.command(({ tr }) => { tr.setSelection(TextSelection.near(tr.doc.resolve($from.after() + 1))); return true; });
      },
    };
  },
});

/** Collapsible block: `<details data-toggle="true" [open]><summary>…</summary>…</details>`; typing `>>` and a space starts one. */
export const Toggle = Node.create({
  name: 'toggle',
  group: 'block',
  content: 'toggleSummary block+',
  defining: true,
  addAttributes() {
    return {
      open: {
        default: false,
        parseHTML: (el) => el.hasAttribute('open'),
        renderHTML: (attrs) => (attrs['open'] ? { open: '' } : {}),
      },
    };
  },
  parseHTML() { return [{ tag: 'details[data-toggle]' }]; },
  renderHTML({ HTMLAttributes }) { return ['details', mergeAttributes(HTMLAttributes, { 'data-toggle': 'true' }), 0]; },
  addCommands() {
    return {
      // replaces an empty paragraph, otherwise goes in after the block; the cursor lands in the summary
      insertToggle: () => ({ tr, state, dispatch }) => {
        const { $from } = tr.selection;
        const node = state.schema.nodes['toggle']!.create({ open: true }, [state.schema.nodes['toggleSummary']!.create(), state.schema.nodes['paragraph']!.create()]);
        const replace = $from.parent.type.name === 'paragraph' && $from.parent.content.size === 0 && $from.depth === 1;
        const at = replace ? $from.before() : $from.depth >= 1 ? $from.after(1) : $from.pos;
        if (dispatch) {
          if (replace) tr.replaceWith(at, $from.after(), node); else tr.insert(at, node);
          tr.setSelection(TextSelection.create(tr.doc, at + 2)).scrollIntoView();
        }
        return true;
      },
    };
  },
  addInputRules() {
    return [new InputRule({
      find: /^>>\s$/,
      handler: ({ range, chain }) => { chain().deleteRange(range).insertToggle().run(); },
    })];
  },
});
