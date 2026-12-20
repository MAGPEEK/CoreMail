/**
 * 10.22: block moves of the note editor (Alt+Shift+ArrowUp/Down) and the callout / toggle
 * insert rules. ProseMirror only, no DOM: unit-tested with a small schema.
 */
import { Fragment } from '@tiptap/pm/model';
import { TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';

/** Swaps the top-level block holding the cursor with its neighbour; null at the edge. The cursor moves with the block. */
export function moveTopLevelBlock(state: EditorState, dir: -1 | 1): Transaction | null {
  const { doc, selection } = state;
  const index = selection.$from.index(0);
  const other = index + dir;
  if (other < 0 || other >= doc.childCount) return null;
  const a = Math.min(index, other);
  const first = doc.child(a);
  const second = doc.child(a + 1);
  let start = 0;
  for (let i = 0; i < a; i++) start += doc.child(i).nodeSize;
  const tr = state.tr.replaceWith(start, start + first.nodeSize + second.nodeSize, Fragment.from([second, first]));
  // offset of the cursor inside its block stays the same
  const blockStart = (dir === -1 ? start : start + second.nodeSize);
  const inside = selection.from - (index === a ? start : start + first.nodeSize);
  tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(blockStart + Math.max(inside, 1), tr.doc.content.size))));
  return tr.scrollIntoView();
}
