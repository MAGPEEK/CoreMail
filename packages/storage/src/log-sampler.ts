/**
 * 10.13: bounded logging helpers shared by the security-event recorder and the
 * SMTP rejection log — a per-key / global budget per minute and a counter of
 * what the budget suppressed, so a flood is summarised instead of silently
 * dropped (one summary per interval, see the callers).
 */

export interface SuppressedSummary {
  /** ISO start / end of the period the summary covers. */
  from: string;
  to: string;
  /** Events not stored individually. */
  total: number;
  /** Keys (client IPs) with the most suppressed events, highest first. */
  top: Array<{ key: string; count: number }>;
}

export interface SuppressedCounter {
  add(key: string): void;
  /** The summary since the last drain (null when nothing was suppressed), then starts over. */
  drain(): SuppressedSummary | null;
}

/** Keys tracked per period; beyond that the rest is counted under `other`. */
const MAX_KEYS = 1000;
const TOP_KEYS = 10;

export function createSuppressedCounter(now: () => number = Date.now): SuppressedCounter {
  let counts = new Map<string, number>();
  let total = 0;
  let since = now();
  return {
    add(key) {
      total++;
      const k = counts.has(key) || counts.size < MAX_KEYS ? key : 'other';
      counts.set(k, (counts.get(k) ?? 0) + 1);
    },
    drain() {
      const end = now();
      if (total === 0) { since = end; return null; }
      const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, TOP_KEYS).map(([key, count]) => ({ key, count }));
      const out = { from: new Date(since).toISOString(), to: new Date(end).toISOString(), total, top };
      counts = new Map();
      total = 0;
      since = end;
      return out;
    },
  };
}

export interface MinuteBudget {
  /** true = within budget (store it), false = over budget for this minute. */
  take(key: string): boolean;
}

/** At most `perKey` events per key and `global` in total per wall-clock minute (this process). */
export function createMinuteBudget(opts: { perKey: number; global: number; now?: () => number }): MinuteBudget {
  const now = opts.now ?? Date.now;
  const perKey = new Map<string, number>();
  let minute = -1;
  let global = 0;
  return {
    take(key) {
      const m = Math.floor(now() / 60_000);
      if (m !== minute) { minute = m; perKey.clear(); global = 0; }
      if (global >= opts.global) return false;
      const n = (perKey.get(key) ?? 0) + 1;
      perKey.set(key, n);
      if (n > opts.perKey) return false;
      global++;
      return true;
    },
  };
}

/** Positive integer from the environment, else the fallback. */
export function envPositiveInt(name: string, fallback: number): number {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
