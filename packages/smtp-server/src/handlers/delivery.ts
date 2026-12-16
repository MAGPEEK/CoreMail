/**
 * Multi-recipient delivery after DATA (RFC 5321 §6.1).
 *
 * The transaction is answered 250 only when every local copy is stored and the
 * external part is in the outbound queue. When a step fails the session answers
 * 4yz and the client retries the whole transaction — the recipients that were
 * already stored are remembered (keyed by sender + message octets) and skipped
 * on the retry, so a partial failure produces neither lost mail nor duplicates.
 *
 * 10.9.4: the ledger exists only between a failed attempt and the retry that
 * completes it. The content key alone cannot tell a retry from a new message
 * with the same octets (repetitive device alerts without Date/Message-ID), so
 * completion deletes the ledger — a later identical message is delivered in
 * full. Per-attempt dedup outside the ledger (rule-forward claims) uses the
 * attempt key: content key + an id that is new for every transaction and
 * reused only by the retry of a failed one (the id is kept in the ledger).
 */
import { createHash, randomUUID } from 'node:crypto';
import { createLogger, getRedisClient } from '@coremail/core';

const log = createLogger('smtp:delivery');

/** Retry window of sending MTAs (RFC 5321 §4.5.4.1: give-up time 4–5 days). */
export const PARTIAL_DELIVERY_TTL_SEC = 5 * 24 * 3600;

export interface DeliveryLedger {
  /** Ledger entries of earlier, failed attempts (see `ledgerEntry`). */
  delivered(key: string): Promise<Set<string>>;
  /** Records the entries so far (only after a failed attempt). */
  remember(key: string, entries: string[]): Promise<void>;
  /** Drops the entries: the retry completed the transaction (10.9.4). */
  forget(key: string): Promise<void>;
}

/**
 * Result of one local store: stored, or not storable (mailbox over its hard
 * quota / recipient gone / refused by the recipient's mail flow policy, 9.4) —
 * the failures need an NDR to the sender.
 */
export type LocalOutcome = 'delivered' | 'quota' | 'unknown' | 'policy' | 'withheld';

export interface DeliveryDeps {
  /**
   * `void` counts as delivered (pre-8.1 callers). `attemptKey` is the dedup key
   * for side effects of the store (rule-forward claims): the same for a failed
   * attempt and its retry, new for every other transaction.
   */
  storeLocal(rcpt: string, attemptKey: string): Promise<LocalOutcome | void>;
  enqueueExternal(rcpts: string[]): Promise<void>;
  ledger: DeliveryLedger;
}

/** Key of one transaction: envelope sender + the octets as received from the client. */
export function deliveryKey(from: string, raw: Buffer): string {
  return createHash('sha256').update(from.toLowerCase()).update('\0').update(raw).digest('hex');
}

const EXTERNAL_MARK = 'external:';
/** Ledger entry carrying the attempt id of the failed attempt (never an address). */
const ATTEMPT_MARK = 'attempt:';

/** Pure: the attempt id recorded by an earlier, failed attempt — or null. */
export function ledgerAttemptId(entries: Set<string>): string | null {
  for (const e of entries) if (e.startsWith(ATTEMPT_MARK)) return e.slice(ATTEMPT_MARK.length);
  return null;
}

/**
 * Pure: ledger entry of a local outcome. A delivered recipient is stored as the
 * bare address (pre-8.1 ledgers), a failed one with its outcome as prefix — so
 * a retry still sends the NDR the failed attempt never got to send.
 */
export function ledgerEntry(rcpt: string, outcome: LocalOutcome): string {
  return outcome === 'delivered' ? rcpt : `${outcome}:${rcpt}`;
}

/** Pure: the outcome recorded for a local recipient, or null when it was not handled yet. */
export function ledgerOutcome(entries: Set<string>, rcpt: string): LocalOutcome | null {
  if (entries.has(rcpt)) return 'delivered';
  if (entries.has(`quota:${rcpt}`)) return 'quota';
  if (entries.has(`unknown:${rcpt}`)) return 'unknown';
  if (entries.has(`policy:${rcpt}`)) return 'policy';
  if (entries.has(`withheld:${rcpt}`)) return 'withheld';
  return null;
}

export interface DeliveryResult {
  stored: string[];
  skipped: string[];
  /** Outcome per local recipient — this attempt's or the one recorded by an earlier attempt. */
  outcomes: Map<string, LocalOutcome>;
}

/**
 * Stores every local recipient and enqueues the external ones. Throws when a
 * step fails (the caller answers 451); recipients handled before the failure
 * are recorded WITH their outcome, so a retry neither delivers them again nor
 * loses the NDR of a recipient that was over quota or unknown.
 */
export async function deliverOnce(
  key: string,
  local: string[],
  external: string[],
  deps: DeliveryDeps,
): Promise<DeliveryResult> {
  let done: Set<string>;
  try {
    done = await deps.ledger.delivered(key);
  } catch (err) {
    log.warn({ err }, 'Delivery ledger not readable — delivering to all recipients');
    done = new Set();
  }
  // A retry reuses the id of the failed attempt; anything else gets a new one.
  const earlierId = ledgerAttemptId(done);
  const attemptId = earlierId ?? randomUUID();
  const attemptKey = `${key}:${attemptId}`;
  const progress: string[] = [...done];
  if (!earlierId) progress.push(ATTEMPT_MARK + attemptId);
  const stored: string[] = [];
  const skipped: string[] = [];
  const outcomes = new Map<string, LocalOutcome>();
  try {
    for (const rcpt of local) {
      const earlier = ledgerOutcome(done, rcpt);
      if (earlier) { skipped.push(rcpt); outcomes.set(rcpt, earlier); continue; }
      const outcome = (await deps.storeLocal(rcpt, attemptKey)) ?? 'delivered';
      outcomes.set(rcpt, outcome);
      if (outcome === 'delivered') stored.push(rcpt);
      progress.push(ledgerEntry(rcpt, outcome));
    }
    const pendingExternal = external.filter((r) => !done.has(EXTERNAL_MARK + r));
    skipped.push(...external.filter((r) => done.has(EXTERNAL_MARK + r)));
    if (pendingExternal.length > 0) {
      await deps.enqueueExternal(pendingExternal);
      progress.push(...pendingExternal.map((r) => EXTERNAL_MARK + r));
    }
  } catch (err) {
    // Always recorded (also with nothing stored yet): the attempt id lets the
    // retry find the rule forwards this attempt may already have queued.
    await deps.ledger.remember(key, progress).catch((e: unknown) =>
      log.error({ err: e, key }, 'Delivery ledger not writable — a retry may deliver duplicates'));
    throw err;
  }
  // 10.9.4: the retry completed the transaction — the ledger is dropped. Kept,
  // it would make every later message with the same sender and octets skip
  // these recipients for the whole TTL (silent loss after 250). A lost 250 now
  // yields a duplicate on the client's next retry, as after any first attempt
  // (RFC 5321 §6.1: duplicates rather than loss).
  if (done.size > 0) {
    await deps.ledger.forget(key).catch((e: unknown) =>
      log.warn({ err: e, key }, 'Delivery ledger not clearable — an identical later message may skip recipients until it expires'));
  }
  return { stored, skipped, outcomes };
}

/**
 * Pure: maps the per-target outcomes back onto the recipients as the client
 * addressed them (aliases → their targets). A recipient counts as delivered
 * only when every local target it expanded to was delivered; a failed target
 * is reported under the original address(es) — the NDR names what the sender
 * typed, and a full alias target never gets both a "delivered" DSN and an NDR.
 */
export function outcomesByOriginal(
  origins: ReadonlyMap<string, readonly string[]>,
  outcomes: ReadonlyMap<string, LocalOutcome>,
): { delivered: string[]; quota: string[]; unknown: string[]; policy: string[] } {
  const state = new Map<string, LocalOutcome>();
  // 'withheld' (transport rule) is neither a delivery nor an NDR: it only blocks the success DSN.
  const rank: Record<LocalOutcome, number> = { delivered: 0, withheld: 1, quota: 2, policy: 3, unknown: 4 };
  for (const [target, outcome] of outcomes) {
    for (const original of origins.get(target) ?? [target]) {
      const prev = state.get(original);
      if (!prev || rank[outcome] > rank[prev]) state.set(original, outcome);
    }
  }
  const pick = (o: LocalOutcome): string[] => [...state].filter(([, v]) => v === o).map(([k]) => k);
  return { delivered: pick('delivered'), quota: pick('quota'), unknown: pick('unknown'), policy: pick('policy') };
}
/** Redis ledger: a set per failed transaction, kept for the sender's retry window. */
export const redisDeliveryLedger: DeliveryLedger = {
  async delivered(key) {
    return new Set(await getRedisClient().smembers(`smtp:partial:${key}`));
  },
  async remember(key, recipients) {
    const redis = getRedisClient();
    await redis.sadd(`smtp:partial:${key}`, ...recipients);
    await redis.expire(`smtp:partial:${key}`, PARTIAL_DELIVERY_TTL_SEC);
  },
  async forget(key) {
    await getRedisClient().del(`smtp:partial:${key}`);
  },
};
