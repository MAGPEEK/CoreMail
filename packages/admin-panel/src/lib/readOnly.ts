/**
 * 10.12: read-only admin areas (adminAreas = 'read'). CSS only greyed the write
 * actions out (pointer-events: none) — a keyboard user could still trigger them.
 * The layout marks these controls aria-disabled and blocks their activation in
 * the capture phase (Enter / Space / implicit form submit all fire a click).
 * Only real controls (button / input) are blocked: a link styled as a button
 * only navigates and must keep working.
 */
export const READONLY_BLOCKED =
  'button.btn-primary, button.btn-danger, input.btn-primary, input.btn-danger, [data-write-action]';

interface ClosestTarget { closest(selector: string): unknown }

/** Pure: does an event on `target` activate a write action of a read-only area? */
export function isBlockedWriteTarget(target: unknown): boolean {
  if (!target || typeof (target as ClosestTarget).closest !== 'function') return false;
  return (target as ClosestTarget).closest(READONLY_BLOCKED) !== null;
}
