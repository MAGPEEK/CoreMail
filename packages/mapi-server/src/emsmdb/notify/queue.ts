/**
 * The notifications waiting for one session (MS-OXCNOTIF 3.2.5): queued by
 * the change bus, announced by NotificationWait (EventPending), delivered as
 * RopNotify responses at the end of the next Execute response; what does not
 * fit stays queued and a RopPending tells the client to ask again.
 *
 * Entries are keyed (handle + event + object): a newer event with the same
 * key replaces the older one (folder counts, "table changed"), so a burst of
 * changes costs one entry per folder / table. The queue is bounded; beyond the
 * bound the oldest entries go — a TableChanged for the client's views is
 * queued with every change, so a dropped NewMail never leaves a stale view.
 * 10.16.4: a hierarchy table told row by row gets no TableChanged; a dropped
 * row event becomes a TableChanged for its table, so the client re-reads it.
 */
import { NOTIFY_HEADER_SIZE, PENDING_SIZE, ropNotify, ropPending, tableChangedData } from './data.js';

const ROW_EVENT_KEY = /:(row|add|del):/;

export const MAX_QUEUED_NOTIFICATIONS = 512;

export interface QueuedNotification {
  /** Coalescing key (same key → replaced). */
  key: string;
  /** Server object handle of the subscription or table the client registered. */
  handle: number;
  logonId: number;
  data: Buffer;
}

export class NotificationQueue {
  private readonly items = new Map<string, QueuedNotification>();
  private readonly waiters = new Set<() => void>();

  get size(): number { return this.items.size; }
  get pending(): boolean { return this.items.size > 0; }

  push(list: readonly QueuedNotification[]): void {
    if (list.length === 0) return;
    for (const n of list) {
      this.items.delete(n.key);
      this.items.set(n.key, n);
      while (this.items.size > MAX_QUEUED_NOTIFICATIONS) this.evictOldest();
    }
    for (const wake of [...this.waiters]) wake();
  }

  private evictOldest(): void {
    const [key, old] = this.items.entries().next().value!;
    this.items.delete(key);
    if (!ROW_EVENT_KEY.test(key)) return;
    const table = `${old.handle}:table`;
    this.items.delete(table);
    this.items.set(table, { key: table, handle: old.handle, logonId: old.logonId, data: tableChangedData() });
  }

  /** Calls `wake` once when something is queued; returns the cancel function. */
  onPending(wake: () => void): () => void {
    const once = (): void => { this.waiters.delete(once); wake(); };
    this.waiters.add(once);
    return () => { this.waiters.delete(once); };
  }

  /** Drops what was queued for a released handle or logon. */
  drop(match: { handle?: number; logonId?: number }): void {
    for (const [k, n] of this.items) {
      if (n.handle === match.handle || n.logonId === match.logonId) this.items.delete(k);
    }
  }

  /**
   * Removes and encodes the notifications that fit into `room` bytes, in
   * queue order; RopPending follows when some are left (and fits).
   */
  take(room: number): Buffer {
    const parts: Buffer[] = [];
    let used = 0;
    for (const [k, n] of this.items) {
      const size = NOTIFY_HEADER_SIZE + n.data.length;
      if (used + size + PENDING_SIZE > room) break;
      parts.push(ropNotify(n.handle, n.logonId, n.data));
      used += size;
      this.items.delete(k);
    }
    if (this.items.size > 0 && used + PENDING_SIZE <= room) parts.push(ropPending());
    return Buffer.concat(parts);
  }
}
