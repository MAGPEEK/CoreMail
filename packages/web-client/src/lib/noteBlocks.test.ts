import test from 'node:test';
import assert from 'node:assert/strict';
import { Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { moveTopLevelBlock } from './noteBlocks.ts';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    para: { group: 'block', content: 'text*', toDOM: () => ['p', 0] },
    text: { group: 'inline' },
  },
});
const doc = (...t: string[]) => schema.node('doc', null, t.map((x) => schema.node('para', null, x ? [schema.text(x)] : [])));
const texts = (s: EditorState) => s.doc.children.map((n) => n.textContent);

test('Alt+Shift+Down/Up swaps the block with its neighbour and the cursor stays in the block', () => {
  let state = EditorState.create({ doc: doc('eins', 'zwei', 'drei') });
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 9))); // "zw|ei"
  const down = moveTopLevelBlock(state, 1)!;
  const moved = state.apply(down);
  assert.deepEqual(texts(moved), ['eins', 'drei', 'zwei']);
  assert.equal(moved.selection.$from.parent.textContent, 'zwei');
  assert.equal(moved.selection.$from.parentOffset, 2);
  const up = moved.apply(moveTopLevelBlock(moved, -1)!);
  assert.deepEqual(texts(up), ['eins', 'zwei', 'drei']);
  assert.equal(up.selection.$from.parent.textContent, 'zwei');
});

test('no move past the first or last block', () => {
  const state = EditorState.create({ doc: doc('a', 'b') });
  assert.equal(moveTopLevelBlock(state, -1), null);
  const end = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 5)));
  assert.equal(moveTopLevelBlock(end, 1), null);
});

test('an empty block moves too', () => {
  let state = EditorState.create({ doc: doc('a', '', 'c') });
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 4)));
  const moved = state.apply(moveTopLevelBlock(state, -1)!);
  assert.deepEqual(texts(moved), ['', 'a', 'c']);
});
