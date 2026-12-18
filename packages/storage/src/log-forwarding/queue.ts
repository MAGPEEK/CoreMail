/**
 * 10.13.0: the bounded in-process queue of one forwarding target. Items are sent
 * in batches by the injected sender; a failed batch goes back to the front and is
 * retried with exponential backoff (1 s doubling up to 5 min, ±50 % jitter). When
 * the queue is full the OLDEST items are dropped and counted — forwarding never
 * grows without bound and never blocks the writer.
 */
import { errorClass } from './transports.js';

export interface QueueStats {
  queued: number;
  sent: number;
  dropped: number;
  /** failed send attempts (each is retried) */
  failed: number;
  lastError: string | null;
  lastErrorAt: string | null;
  lastSuccessAt: string | null;
}

export interface TargetQueueOptions {
  max?: number;
  batchSize?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
}

export type BatchSender<T> = (batch: T[]) => Promise<void>;

/** Pure: retry delay after `attempt` consecutive failures (attempt ≥ 1). */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.min(attempt - 1, 30));
  return Math.round(exp * (0.5 + random() / 2));
}

export class TargetQueue<T> {
  private items: T[] = [];
  private sending = false;
  private timer: NodeJS.Timeout | null = null;
  private attempt = 0;
  private readonly max: number;
  private readonly batchSize: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly random: () => number;
  private readonly stats = { sent: 0, dropped: 0, failed: 0, lastError: null as string | null, lastErrorAt: null as string | null, lastSuccessAt: null as string | null };

  constructor(private sender: BatchSender<T> | null, o: TargetQueueOptions = {}) {
    this.max = o.max ?? 10_000;
    this.batchSize = o.batchSize ?? 100;
    this.baseDelayMs = o.baseDelayMs ?? 1000;
    this.maxDelayMs = o.maxDelayMs ?? 300_000;
    this.random = o.random ?? Math.random;
  }

  /** Replaces the sender (settings changed); null pauses sending. */
  setSender(sender: BatchSender<T> | null): void {
    this.sender = sender;
    if (sender && this.items.length > 0 && !this.sending) {
      this.attempt = 0;
      this.schedule(0);
    }
  }

  push(item: T): void {
    this.items.push(item);
    this.trim();
    if (this.sender && !this.sending && !this.timer) this.schedule(0);
  }

  /** Drops everything queued (target switched off) — not counted as dropped. */
  clear(): void {
    this.items = [];
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.attempt = 0;
  }

  snapshot(): QueueStats {
    return { queued: this.items.length, ...this.stats };
  }

  /** Sends until the queue is empty or a batch fails (then a retry is scheduled). */
  async flush(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.items.length > 0 && this.sender) {
        const batch = this.items.splice(0, this.batchSize);
        try {
          await this.sender(batch);
        } catch (err) {
          this.items.unshift(...batch);
          this.trim();
          this.stats.failed += 1;
          this.stats.lastError = errorClass(err);
          this.stats.lastErrorAt = new Date().toISOString();
          this.attempt += 1;
          this.schedule(backoffDelay(this.attempt, this.baseDelayMs, this.maxDelayMs, this.random));
          return;
        }
        this.attempt = 0;
        this.stats.sent += batch.length;
        this.stats.lastSuccessAt = new Date().toISOString();
      }
    } finally {
      this.sending = false;
    }
  }

  private trim(): void {
    const over = this.items.length - this.max;
    if (over > 0) {
      this.items.splice(0, over);
      this.stats.dropped += over;
    }
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, ms);
    this.timer.unref();
  }
}
