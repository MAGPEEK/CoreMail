/**
 * 10.12: one promise-based confirmation for the whole BCP (replaces window.confirm).
 * `confirmDialog(opts)` resolves true (action) or false (cancel, Escape, backdrop,
 * host gone); requests asked while one is open wait in a queue. The host component
 * (components/ConfirmDialog.tsx) renders `currentConfirm()`; pages use `useConfirm()`.
 * No React — unit-tested with `node --test`. Same contract as the webmail's lib/confirm.ts.
 */

export interface ConfirmOptions {
  /** The question, e.g. "Domain löschen?" */
  title: string;
  /** One sentence on the consequence. */
  message?: string | undefined;
  /** Label of the action button. */
  confirmLabel: string;
  /** danger (default): a destructive action; primary: a harmless one. */
  tone?: 'danger' | 'primary' | undefined;
}

interface Pending { opts: ConfirmOptions; resolve: (ok: boolean) => void }

const queue: Pending[] = [];
const listeners = new Set<() => void>();
const notify = () => { for (const l of listeners) l(); };

/** Asks the user; resolves true when the action button was chosen. */
export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    queue.push({ opts, resolve });
    if (queue.length === 1) notify();
  });
}

/** The request shown now (null = none). */
export function currentConfirm(): ConfirmOptions | null {
  return queue[0]?.opts ?? null;
}

/** Answers the shown request and moves on to the next one. */
export function settleConfirm(ok: boolean): void {
  const head = queue.shift();
  if (!head) return;
  head.resolve(ok);
  notify();
}

/** Cancels every open request (the host unmounts). */
export function cancelAllConfirms(): void {
  while (queue.length) queue.shift()!.resolve(false);
  notify();
}

export function subscribeConfirm(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
