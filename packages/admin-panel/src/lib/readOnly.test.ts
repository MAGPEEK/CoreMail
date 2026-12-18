import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedWriteTarget, READONLY_BLOCKED } from './readOnly.ts';

const el = (match: boolean) => ({ closest: (sel: string) => (sel === READONLY_BLOCKED && match ? {} : null) });

test('read-only guard blocks write buttons (and their children), not other controls', () => {
  assert.equal(isBlockedWriteTarget(el(true)), true);
  assert.equal(isBlockedWriteTarget(el(false)), false);
  assert.equal(isBlockedWriteTarget(null), false);
  assert.equal(isBlockedWriteTarget({}), false, 'text nodes / window have no closest()');
});

// Minimal DOM stand-in: matches the simple selectors READONLY_BLOCKED uses (`tag.class`, `[attr]`).
interface Node { tag: string; cls: string[]; attrs: string[]; parent: Node | null }
const node = (tag: string, cls: string[] = [], attrs: string[] = [], parent: Node | null = null): Node =>
  ({ tag, cls, attrs, parent });
const matches = (n: Node, sel: string): boolean => {
  const attr = /^\[([\w-]+)\]$/.exec(sel);
  if (attr) return n.attrs.includes(attr[1]!);
  const [tag, cls] = sel.split('.');
  return n.tag === tag && n.cls.includes(cls!);
};
const target = (n: Node) => ({
  closest: (selector: string) => {
    const sels = selector.split(',').map((s) => s.trim());
    for (let c: Node | null = n; c; c = c.parent) if (sels.some((s) => matches(c!, s))) return c;
    return null;
  },
});

test('read-only guard: a link styled as a primary button navigates; buttons are blocked', () => {
  const link = node('a', ['btn-primary']);
  assert.equal(isBlockedWriteTarget(target(link)), false, '<a class="btn-primary"> stays usable');
  assert.equal(isBlockedWriteTarget(target(node('svg', [], [], link))), false, 'icon inside the link');
  const button = node('button', ['btn-primary']);
  assert.equal(isBlockedWriteTarget(target(button)), true, '<button class="btn-primary"> is blocked');
  assert.equal(isBlockedWriteTarget(target(node('span', [], [], button))), true, 'child of the button');
  assert.equal(isBlockedWriteTarget(target(node('button', ['btn-danger']))), true);
  assert.equal(isBlockedWriteTarget(target(node('input', ['btn-primary']))), true);
  assert.equal(isBlockedWriteTarget(target(node('div', [], ['data-write-action']))), true);
  assert.equal(isBlockedWriteTarget(target(node('button', ['btn-secondary']))), false);
});
