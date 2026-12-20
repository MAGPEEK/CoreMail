import { Extension } from '@tiptap/core';
import { NodeSelection, Plugin, PluginKey } from '@tiptap/pm/state';
import { moveTopLevelBlock } from '../../../lib/noteBlocks.js';

const key = new PluginKey('noteGrip');

/**
 * Moving blocks: a grip left of the top-level block under the pointer (drag it to move the
 * block; ProseMirror performs the drop) and Alt+Shift+ArrowUp/Down for the keyboard.
 * No dependency: the grip is one element that follows the pointer.
 */
export const BlockMoves = Extension.create({
  name: 'blockMoves',
  addKeyboardShortcuts() {
    const move = (dir: -1 | 1) => () => {
      const tr = moveTopLevelBlock(this.editor.state, dir);
      if (!tr) return true;
      this.editor.view.dispatch(tr);
      return true;
    };
    return { 'Alt-Shift-ArrowUp': move(-1), 'Alt-Shift-ArrowDown': move(1) };
  },
  addProseMirrorPlugins() {
    const label = () => this.options.label as string;
    return [new Plugin({
      key,
      view: (view) => {
        const host = view.dom.parentElement;
        if (!host) return {};
        host.style.position = 'relative';
        const grip = document.createElement('div');
        grip.className = 'note-grip';
        grip.draggable = true;
        grip.setAttribute('aria-hidden', 'true');
        grip.title = label();
        grip.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor"><circle cx="4.5" cy="3" r="1.2"/><circle cx="9.5" cy="3" r="1.2"/><circle cx="4.5" cy="7" r="1.2"/><circle cx="9.5" cy="7" r="1.2"/><circle cx="4.5" cy="11" r="1.2"/><circle cx="9.5" cy="11" r="1.2"/></svg>';
        host.appendChild(grip);
        let blockPos = -1;

        const blockAt = (clientY: number): number => {
          const box = view.dom.getBoundingClientRect();
          const hit = view.posAtCoords({ left: box.left + 40, top: clientY });
          if (!hit) return -1;
          if (hit.inside >= 0) {
            const $i = view.state.doc.resolve(hit.inside);
            return $i.depth === 0 ? hit.inside : $i.before(1);
          }
          const $p = view.state.doc.resolve(hit.pos);
          return $p.depth >= 1 ? $p.before(1) : -1;
        };
        const show = (pos: number) => {
          const dom = view.nodeDOM(pos);
          if (!(dom instanceof HTMLElement)) { grip.style.display = 'none'; return; }
          blockPos = pos;
          const h = host.getBoundingClientRect();
          const b = dom.getBoundingClientRect();
          grip.style.display = 'flex';
          grip.style.top = `${b.top - h.top + 4}px`;
          grip.style.left = `${Math.max(0, b.left - h.left - 26)}px`;
        };
        const onMove = (e: MouseEvent) => {
          if (!view.editable || e.target === grip || grip.contains(e.target as Node)) return;
          const pos = blockAt(e.clientY);
          if (pos >= 0) show(pos); else grip.style.display = 'none';
        };
        const onLeave = (e: MouseEvent) => { if (e.relatedTarget !== grip) grip.style.display = 'none'; };
        const onDragStart = (e: DragEvent) => {
          if (blockPos < 0 || !e.dataTransfer) return;
          const sel = NodeSelection.create(view.state.doc, blockPos);
          view.dispatch(view.state.tr.setSelection(sel));
          // the workspace holds two prosemirror-model copies (view vs state); the slice is the same shape
          view.dragging = { slice: sel.content() as unknown as NonNullable<typeof view.dragging>['slice'], move: true };
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', ' ');
          const dom = view.nodeDOM(blockPos);
          if (dom instanceof HTMLElement) e.dataTransfer.setDragImage(dom, 0, 0);
        };
        const onDragEnd = () => { view.dragging = null; grip.style.display = 'none'; };
        host.addEventListener('mousemove', onMove);
        host.addEventListener('mouseleave', onLeave);
        grip.addEventListener('dragstart', onDragStart);
        grip.addEventListener('dragend', onDragEnd);
        return {
          update: () => { if (blockPos >= view.state.doc.content.size) grip.style.display = 'none'; },
          destroy: () => {
            host.removeEventListener('mousemove', onMove);
            host.removeEventListener('mouseleave', onLeave);
            grip.remove();
          },
        };
      },
    })];
  },
  addOptions() { return { label: 'Move block' }; },
});
