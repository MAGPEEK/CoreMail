/**
 * Process-wide budget for the message octets SMTP sessions hold in memory:
 * DATA / BDAT buffers while a message arrives and the message while its handler
 * runs. Each session buffers whole messages; without a shared cap many parallel
 * connections could exhaust the heap. Over the budget the transaction is
 * answered 452 4.3.1 (temporary: the client retries later).
 * Env SMTP_INBOUND_MEMORY_BUDGET_BYTES (default 512 MiB), read on first use;
 * never below twice the maximum message size (ensureInboundMemoryBudgetFor).
 */
import { createLogger } from '@coremail/core';

export const INBOUND_MEMORY_BUDGET_DEFAULT = 512 * 1024 * 1024;
export const INSUFFICIENT_RESOURCES_REPLY = '452 4.3.1 Insufficient system resources';

const log = createLogger('smtp:memory-budget');

let budget: number | null = null;
/** At least twice the largest message size (one message in its handler, one arriving). */
let floor = 0;
let used = 0;

function configured(): number {
  if (budget === null) {
    const value = Number(process.env['SMTP_INBOUND_MEMORY_BUDGET_BYTES']);
    budget = Number.isFinite(value) && value > 0 ? value : INBOUND_MEMORY_BUDGET_DEFAULT;
  }
  return budget;
}

function limit(): number {
  return Math.max(configured(), floor);
}

/**
 * Raises the effective budget to twice `maxMessageBytes` when it is smaller: a
 * budget below the message size would answer every large message 452 forever
 * (the client's retries could never pass). Logged once per raise.
 */
export function ensureInboundMemoryBudgetFor(maxMessageBytes: number): void {
  const need = 2 * maxMessageBytes;
  if (!(need > floor)) return;
  floor = need;
  const set = configured();
  if (set < need) {
    log.warn({ configured: set, effective: need, maxMessageBytes },
      'SMTP inbound memory budget (SMTP_INBOUND_MEMORY_BUDGET_BYTES) is below twice the maximum message size — raised');
  }
}

/** The budget in force (tests / diagnostics). */
export function inboundMemoryBudget(): number {
  return limit();
}

/** Octets reserved by all sessions of this process (tests / diagnostics). */
export function inboundMemoryUsed(): number {
  return used;
}

/** Tests: read the env variable again on the next reservation. */
export function resetInboundMemoryBudget(): void {
  budget = null;
}

/** The octets one holder (a transaction, a BDAT chunk) reserved. release() is idempotent. */
export class MemoryLease {
  private held = 0;

  get bytes(): number {
    return this.held;
  }

  /** Reserves `n` more octets; false (nothing reserved) when the process budget would be exceeded. */
  take(n: number): boolean {
    if (n <= 0) return true;
    if (used + n > limit()) return false;
    used += n;
    this.held += n;
    return true;
  }

  /** Hands the octets to another holder; the process total is unchanged. */
  moveTo(other: MemoryLease): void {
    other.held += this.held;
    this.held = 0;
  }

  /** Gives the octets back; a second call releases nothing. */
  release(): void {
    used -= this.held;
    this.held = 0;
  }
}
