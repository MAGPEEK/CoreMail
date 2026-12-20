import { useCallback, useEffect, useRef } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

const THRESHOLD_PX = 4;

/** True once the pointer moved far enough from the press point to count as a drag (not a click). */
export function exceedsThreshold(dx: number, dy: number, threshold = THRESHOLD_PX): boolean {
  return dx * dx + dy * dy >= threshold * threshold;
}

/** The drop key (`data-drop-key`) of the element under the pointer, or null. */
export function dropKeyOf(
  el: { closest(selector: string): { getAttribute(name: string): string | null } | null } | null,
): string | null {
  return el?.closest('[data-drop-key]')?.getAttribute('data-drop-key') ?? null;
}

interface Options {
  /** Element that follows the pointer 1:1 while dragging; omit to only track the target. */
  liftEl?:        (key: string) => HTMLElement | null;
  onActiveChange: (key: string | null) => void;
  /** Current drop target (never the dragged key itself), null outside any target. */
  onOverChange:   (key: string | null) => void;
  onDrop:         (from: string, to: string) => void;
}

interface Session {
  key: string; x: number; y: number; id: number;
  active: boolean; over: string | null; lift: HTMLElement | null;
}

/**
 * Pointer-event drag for a grip handle: capture on pointerdown, translate the lifted
 * element with the pointer, hit-test drop targets (`data-drop-key`) with
 * elementFromPoint, commit on pointerup, reset on pointercancel / Escape.
 */
export function usePointerDrag(opts: Options) {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const session = useRef<Session | null>(null);
  const onKey = useRef<((e: KeyboardEvent) => void) | null>(null);

  const reset = useCallback(() => {
    const s = session.current;
    session.current = null;
    if (onKey.current) { window.removeEventListener('keydown', onKey.current); onKey.current = null; }
    if (!s) return;
    if (s.lift) {
      const st = s.lift.style;
      st.transform = ''; st.zIndex = ''; st.pointerEvents = ''; st.boxShadow = ''; st.transition = '';
    }
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    if (s.active) { optsRef.current.onOverChange(null); optsRef.current.onActiveChange(null); }
  }, []);

  const handleProps = useCallback((key: string) => ({
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0 || session.current) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      session.current = { key, x: e.clientX, y: e.clientY, id: e.pointerId, active: false, over: null, lift: null };
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      const s = session.current;
      if (!s || e.pointerId !== s.id) return;
      const dx = e.clientX - s.x;
      const dy = e.clientY - s.y;
      if (!s.active) {
        if (!exceedsThreshold(dx, dy)) return;
        s.active = true;
        s.lift = optsRef.current.liftEl?.(key) ?? null;
        if (s.lift) {
          s.lift.style.zIndex = '50';
          s.lift.style.pointerEvents = 'none'; // hit-test the cards underneath
          s.lift.style.transition = 'none';
          s.lift.style.boxShadow = '0 8px 24px rgb(0 0 0 / 0.2)';
        }
        document.body.style.cursor = 'grabbing';
        document.body.style.userSelect = 'none';
        window.addEventListener('keydown', onKey.current = (ev) => { if (ev.key === 'Escape') reset(); });
        optsRef.current.onActiveChange(key);
      }
      if (s.lift) s.lift.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      const hit = dropKeyOf(document.elementFromPoint(e.clientX, e.clientY));
      const over = hit !== null && hit !== key ? hit : null;
      if (over !== s.over) { s.over = over; optsRef.current.onOverChange(over); }
    },
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
      const s = session.current;
      if (!s || e.pointerId !== s.id) return;
      const { over, active } = s;
      reset();
      if (active && over !== null) optsRef.current.onDrop(key, over);
    },
    onPointerCancel: () => reset(),
    onLostPointerCapture: () => reset(),
  }), [reset]);

  // unmounting mid-drag (e.g. the popover closes) must not leave the listener or the cursor behind
  useEffect(() => reset, [reset]);

  return handleProps;
}
