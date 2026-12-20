import { Mark, mergeAttributes } from '@tiptap/core';
import { isNoteId } from '../../../lib/noteLinks.ts';

/** Link to another note: `<span data-note-id="ID">title</span>`. The click is handled by the editor pane. */
export const NoteLink = Mark.create({
  name: 'noteLink',
  inclusive: false,
  excludes: 'link',
  addAttributes() {
    return {
      id: {
        default: null,
        parseHTML: (el) => { const v = el.getAttribute('data-note-id'); return isNoteId(v) ? v : null; },
        rendered: false,
      },
    };
  },
  parseHTML() { return [{ tag: 'span[data-note-id]', getAttrs: (el) => (isNoteId((el as HTMLElement).getAttribute('data-note-id')) ? {} : false) }]; },
  // no class: the server would drop it, and the stored HTML has to equal what the editor writes
  renderHTML({ mark, HTMLAttributes }) { return ['span', mergeAttributes(HTMLAttributes, { 'data-note-id': mark.attrs['id'] as string }), 0]; },
});
