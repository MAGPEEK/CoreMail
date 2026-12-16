/**
 * Calendar → Print: the "ready to print" sequence (CalendarPage.printCalendar).
 *
 * FullCalendar 6 has a print layout (height auto, no scroller clipping) but never switches to it
 * by itself — it waits for its internal `_beforeprint` event. So the page switches it on, lets the
 * grid re-measure and repaint, waits for fonts and pending event fetches, and only then prints.
 */
export interface PrintSteps {
  /** Print class on <html>, FullCalendar print layout on, updateSize(). */
  begin(): void;
  /** Undo begin(). */
  end(): void;
  nextFrame(): Promise<void>;
  fontsReady(): Promise<unknown>;
  /** true while an event/task fetch is still running */
  pending(): boolean;
  print(): void;
  /** Subscribes to `afterprint`; returns the unsubscribe function. */
  onAfterPrint(cb: () => void): () => void;
  setTimer(cb: () => void, ms: number): void;
  now(): number;
}

export const PRINT_FETCH_WAIT_MS = 5000;
export const PRINT_CLEANUP_FALLBACK_MS = 2000;

/** `signal` aborts the wait (the page unmounted): no print(), the layout is restored. */
export async function printWhenReady(s: PrintSteps, signal?: AbortSignal): Promise<void> {
  s.begin();
  let ended = false;
  let off = () => {};
  const finish = () => {
    if (ended) return;
    ended = true;
    off();
    s.end();
  };
  try {
    await s.fontsReady();
    const until = s.now() + PRINT_FETCH_WAIT_MS;
    while (s.pending() && s.now() < until && !signal?.aborted) await s.nextFrame();
    // two frames: the first runs layout for the print width, the second is painted
    await s.nextFrame();
    await s.nextFrame();
    if (signal?.aborted) {
      finish();
      return;
    }
    off = s.onAfterPrint(finish);
    s.print();
  } catch (e) {
    finish();
    throw e;
  }
  // browsers without afterprint (or a non-blocking print()) still get their layout back
  s.setTimer(finish, PRINT_CLEANUP_FALLBACK_MS);
}
