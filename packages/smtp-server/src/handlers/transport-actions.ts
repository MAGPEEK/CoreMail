/**
 * Applies the routing part of a TransportOutcome (packages/storage/src/transport-rules.ts)
 * for ONE envelope recipient inside storeInboundMessage():
 *
 *   reject     → DSN to the envelope sender if it is a LOCAL address (none for the
 *                null sender <> or forgeable external senders — no backscatter), no delivery
 *   quarantine → raw message + envelope into the quarantine store, no delivery
 *                (skipped for messages re-injected by a BCP quarantine release)
 *   redirect   → deliver ONLY to the redirect target(s), not to the original recipient
 *   addRecipient    → additionally deliver to the given address(es) (compliance BCC)
 *   removeRecipient → do not deliver to the original recipient if it is listed
 *
 * Transport rules match on message content only, so every recipient of the same
 * message produces the same outcome. Side effects that are per MESSAGE (DSN,
 * extra-recipient deliveries) are de-duplicated with a short-lived "once" claim
 * keyed on the SMTP transaction (StoreOptions.deliveryKey, raw message hash
 * without one), so a mail to N local recipients — or its 451 retry — does not
 * produce N DSNs or N compliance copies.
 *
 * Junk (10.15.1) never gets an EXTERNAL extra delivery: it would leave signed
 * with our DKIM key (forged local sender). Local copies stay; when an external
 * target is skipped the original is kept (in Junk), like the 10.9.6 forward rule.
 *
 * Extra deliveries are stored with `skipTransportRules` → no rule loops.
 */
import crypto from 'crypto';
import { createLogger, getRedisClient } from '@coremail/core';
import { prisma, applyOutcomeToBuffer, type SenderAuth, type TransportOutcome, type TraceStage } from '@coremail/storage';
import type { StoreResult } from './message.js';
import { PARTIAL_DELIVERY_TTL_SEC } from './delivery.js';

const log = createLogger('smtp:transport-actions');

export interface TransportActionContext {
  /** Original raw message as received (before per-recipient S/MIME decryption). */
  raw:        Buffer;
  fromAddr:   string;
  rcptTo:     string;
  subject:    string;
  messageId:  string | null;
  spamScore?: number;
  /** True when the message is re-injected by a quarantine release. */
  quarantineRelease?: boolean;
  /** 10.2: message-trace stages so far — the quarantine row carries them. */
  trace?: readonly TraceStage[];
  /** 10.13: correlation id — carried into the quarantine row and redirect copies. */
  traceId?: string;
  /** Same for a failed attempt and its retry (handlers/delivery.ts attemptKey); keys the once-claims. */
  deliveryKey?: string;
  /** The message is filed as Junk: no external extra deliveries. */
  forceJunk?: boolean;
  /** Sender authentication at receipt — kept in a quarantine row so a release can still apply an iTIP REPLY. */
  senderAuth?: SenderAuth | null;
}

export interface ExtraDeliveryOptions { skipTransportRules: true; traceId?: string; toJunk?: boolean }

export interface TransportActionDeps {
  sendDsn: (opts: {
    originalFrom: string; originalTo: string[]; originalSubject: string;
    originalMessageId: string | null; failureReason: string; smtpCode: number | null;
    serverHostname: string; deliverExternal?: boolean;
  }) => Promise<void>;
  quarantine: (input: {
    raw: Buffer; from: string; recipients: string[]; reason: 'POLICY';
    details: Record<string, unknown>; spamScore?: number; trace?: readonly TraceStage[]; traceId?: string;
  }) => Promise<string>;
  /** Local delivery of an extra recipient (storeInboundMessage). */
  /** Returns the store result: an over-quota or unknown target is bounced, never dropped silently. */
  storeLocal: (raw: Buffer, fromAddr: string, rcptTo: string, opts: ExtraDeliveryOptions) => Promise<void | StoreResult>;
  /** NDR (5.1.1) for rule-added local recipients that do not exist. Default: bounceUnknownLocal. */
  bounceUnknown?: (raw: Buffer, fromAddr: string, rcpts: string[]) => Promise<void>;
  /** NDR (5.2.2) for rule-added local recipients over their hard quota. Default: bounceQuotaLocal. */
  bounceQuota?: (raw: Buffer, fromAddr: string, rcpts: string[]) => Promise<void>;
  /** NDR (5.7.1) for rule-added local recipients refused by their mailbox restrictions. Default: bouncePolicyLocal. */
  bouncePolicy?: (raw: Buffer, fromAddr: string, rcpts: string[]) => Promise<void>;
  /** External delivery via the BullMQ 'smtp-outbound' queue (rawMessage). */
  enqueueExternal: (raw: Buffer, fromAddr: string, to: string[], traceId?: string) => Promise<void>;
  isLocalAddress: (addr: string) => Promise<boolean>;
  /** Alias expansion for local extra recipients. */
  expand: (addrs: string[]) => Promise<string[]>;
  /** Returns true exactly once per key (per-message de-duplication). */
  claimOnce: (key: string) => Promise<boolean>;
  /** Gives a claim back: a copy that failed is made again by the sender's retry. */
  releaseOnce: (key: string) => Promise<void>;
  serverHostname: () => Promise<string>;
}

export type TransportDecision = 'continue' | 'stop';

// ── Pure recipient-set math ───────────────────────────────────────────────────

const norm = (a: string): string => a.trim().toLowerCase();

/**
 * Computes the effective recipient set for a list of envelope recipients:
 *   1. redirect (non-empty) replaces all original recipients
 *   2. addRecipient adds addresses
 *   3. removeRecipient removes addresses (applied last, also to added ones)
 * Result is lower-cased and de-duplicated, order preserved.
 */
export function applyRecipientChanges(
  recipients: readonly string[],
  outcome: Pick<TransportOutcome, 'redirectedTo' | 'additionalRcpts' | 'removedRcpts'>,
): string[] {
  const base = outcome.redirectedTo.length > 0 ? outcome.redirectedTo : recipients;
  const removed = new Set(outcome.removedRcpts.map(norm));
  const out: string[] = [];
  for (const addr of [...base, ...outcome.additionalRcpts].map(norm)) {
    if (!addr || removed.has(addr) || out.includes(addr)) continue;
    out.push(addr);
  }
  return out;
}

/** Splits the per-recipient result into "keep the original" + "extra deliveries". */
export function planRecipient(
  rcptTo: string,
  outcome: Pick<TransportOutcome, 'redirectedTo' | 'additionalRcpts' | 'removedRcpts'>,
): { keepOriginal: boolean; extra: string[] } {
  const original = norm(rcptTo);
  const set = applyRecipientChanges([original], outcome);
  return { keepOriginal: set.includes(original), extra: set.filter((a) => a !== original) };
}

function hasRecipientChanges(o: TransportOutcome): boolean {
  return o.redirectedTo.length > 0 || o.additionalRcpts.length > 0 || o.removedRcpts.length > 0;
}

function isNullSender(from: string): boolean {
  const f = from.trim();
  return f === '' || f === '<>';
}

// ── Outcome handler ───────────────────────────────────────────────────────────

export async function handleTransportOutcome(
  outcome: TransportOutcome,
  ctx: TransportActionContext,
  deps: TransportActionDeps = defaultDeps,
): Promise<TransportDecision> {
  // Not the raw hash when a transaction key exists: our Received header changes on every retry.
  const msgKey = ctx.deliveryKey ?? crypto.createHash('sha256').update(ctx.raw).digest('hex');

  // 1. reject — terminal. SMTP already answered 250 → bounce via DSN.
  if (outcome.rejected) {
    const reason = outcome.rejectReason ?? 'Message rejected by transport rule';
    log.warn({ rcptTo: ctx.rcptTo, from: ctx.fromAddr, reason }, 'Mail rejected by TransportRule — no delivery');
    if (isNullSender(ctx.fromAddr)) {
      log.info({ rcptTo: ctx.rcptTo }, 'No DSN for rejected mail: null sender (backscatter protection)');
    } else if (!(await deps.isLocalAddress(ctx.fromAddr))) {
      // The envelope sender of an inbound message can be forged; bouncing to it
      // would send backscatter to innocent third parties. Only local senders
      // (whose address we own) are notified.
      log.info({ rcptTo: ctx.rcptTo, from: ctx.fromAddr }, 'No DSN for rejected mail: external sender (backscatter protection)');
    } else if (await deps.claimOnce(`dsn:${msgKey}`)) {
      await deps.sendDsn({
        originalFrom:      ctx.fromAddr,
        originalTo:        [ctx.rcptTo],
        originalSubject:   ctx.subject,
        originalMessageId: ctx.messageId,
        failureReason:     reason,
        smtpCode:          550,
        serverHostname:    await deps.serverHostname(),
      }).catch((err: unknown) => log.error({ err }, 'DSN for transport-rule reject failed'));
    }
    return 'stop';
  }

  // 2. quarantine — no delivery; one record per envelope recipient.
  if (outcome.quarantined && !ctx.quarantineRelease) {
    const id = await deps.quarantine({
      raw:        ctx.raw,
      from:       ctx.fromAddr,
      recipients: [ctx.rcptTo],
      reason:     'POLICY',
      details:    { source: 'transport-rule', ruleIds: outcome.appliedRuleIds, ...(ctx.senderAuth ? { senderAuth: ctx.senderAuth } : {}) },
      ...(ctx.spamScore !== undefined ? { spamScore: ctx.spamScore } : {}),
      ...(ctx.trace ? { trace: ctx.trace } : {}),
      ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
    });
    log.info({ rcptTo: ctx.rcptTo, from: ctx.fromAddr, quarantineId: id, ruleIds: outcome.appliedRuleIds },
      'Mail moved to quarantine by TransportRule');
    return 'stop';
  }

  // 3. recipient changes
  if (!hasRecipientChanges(outcome)) return 'continue';
  const plan = planRecipient(ctx.rcptTo, outcome);

  if (plan.extra.length > 0) {
    // Same header/subject/disclaimer modifications as the original delivery.
    const extraRaw = applyOutcomeToBuffer(ctx.raw, outcome);
    const todo: string[] = [];
    const skippedJunk: string[] = [];
    for (const addr of plan.extra) {
      if (ctx.forceJunk && !(await deps.isLocalAddress(addr))) { skippedJunk.push(addr); continue; }
      if (await deps.claimOnce(`rcpt:${msgKey}:${addr}`)) todo.push(addr);
    }
    const local: string[] = [];
    const external: string[] = [];
    for (const addr of todo) {
      if (await deps.isLocalAddress(addr)) local.push(addr);
      else external.push(addr);
    }
    const unknown: string[] = [];
    const full: string[] = [];
    const refused: string[] = [];
    const failed: string[] = [];   // claims given back: the 4yz makes the sender retry these copies
    for (const rcpt of local) {
      try {
        // expanded per address: a failed target releases only the claim of its own address
        for (const addr of await deps.expand([rcpt])) {
          const result = await deps.storeLocal(extraRaw, ctx.fromAddr, addr, { skipTransportRules: true, ...(ctx.traceId ? { traceId: ctx.traceId } : {}), ...(ctx.forceJunk ? { toJunk: true } : {}) });
          if (result === 'unknown') unknown.push(addr);
          if (result === 'quota') full.push(addr);
          if (result === 'policy') refused.push(addr);
        }
      } catch (err) {
        log.error({ err, addr: rcpt }, 'TransportRule extra local delivery failed — deferring the message');
        failed.push(rcpt);
      }
    }
    // A redirect/add-recipient target that is gone or over quota is reported
    // to the sender (NDR) — the copy is never dropped silently.
    if (unknown.length > 0) {
      await (deps.bounceUnknown ?? defaultDeps.bounceUnknown!)(extraRaw, ctx.fromAddr, unknown)
        .catch((err: unknown) => log.error({ err, unknown }, 'NDR for unknown rule recipients failed'));
    }
    if (full.length > 0) {
      await (deps.bounceQuota ?? defaultDeps.bounceQuota!)(extraRaw, ctx.fromAddr, full)
        .catch((err: unknown) => log.error({ err, full }, 'NDR for over-quota rule recipients failed'));
    }
    if (refused.length > 0) {
      await (deps.bouncePolicy ?? defaultDeps.bouncePolicy!)(extraRaw, ctx.fromAddr, refused)
        .catch((err: unknown) => log.error({ err, refused }, 'NDR for refused rule recipients failed'));
    }
    if (external.length > 0) {
      try {
        await deps.enqueueExternal(extraRaw, ctx.fromAddr, external, ctx.traceId);
      } catch (err) {
        log.error({ err, external }, 'TransportRule extra external delivery failed — deferring the message');
        failed.push(...external);
      }
    }
    if (failed.length > 0) {
      // A redirect must not answer 250 while its copy is lost: give the claims back and defer.
      await Promise.all(failed.map((addr) => deps.releaseOnce(`rcpt:${msgKey}:${addr}`)))
        .catch((err: unknown) => log.error({ err, failed }, 'Releasing transport-rule claims failed — the retry skips these copies'));
      throw new Error('451 4.3.0 Transport rule delivery failed, try again later');
    }
    log.info({ rcptTo: ctx.rcptTo, local, external, keepOriginal: plan.keepOriginal },
      'TransportRule recipient changes applied');
    if (skippedJunk.length > 0) {
      log.info({ rcptTo: ctx.rcptTo, skipped: skippedJunk }, 'TransportRule external delivery skipped for junk — original kept in Junk');
      return 'continue';
    }
  }

  return plan.keepOriginal ? 'continue' : 'stop';
}

// ── Default (production) dependencies ─────────────────────────────────────────

const defaultDeps: TransportActionDeps = {
  sendDsn: async (opts) => {
    const { sendDsnBounce } = await import('../outbound/dsn.js');
    await sendDsnBounce(opts);
  },
  quarantine: async (input) => {
    const { quarantineMessage } = await import('./quarantine.js');
    return quarantineMessage(input);
  },
  storeLocal: async (raw, fromAddr, rcptTo, opts) => {
    const { storeInboundMessage } = await import('./message.js');
    return storeInboundMessage(raw, { fromAddr, rcptTo, toJunk: false, ...opts });
  },
  bounceUnknown: async (raw, fromAddr, rcpts) => {
    const { bounceUnknownLocal } = await import('./local-delivery.js');
    await bounceUnknownLocal(raw, fromAddr, rcpts);
  },
  bounceQuota: async (raw, fromAddr, rcpts) => {
    const { bounceQuotaLocal } = await import('./local-delivery.js');
    await bounceQuotaLocal(raw, fromAddr, rcpts);
  },
  bouncePolicy: async (raw, fromAddr, rcpts) => {
    const { bouncePolicyLocal } = await import('./local-delivery.js');
    await bouncePolicyLocal(raw, fromAddr, rcpts);
  },
  enqueueExternal: async (raw, fromAddr, to, traceId) => {
    const { enqueueOutbound } = await import('../outbound/queue.js');
    await enqueueOutbound({
      messageId:  crypto.randomUUID(),
      ...(traceId ? { traceId } : {}),
      from:       fromAddr,
      to,
      rawMessage: raw.toString('base64'),
      ruleRedirect: true, // the envelope sender may be forged: no bounce to an external sender (backscatter)
    });
  },
  isLocalAddress: async (addr) => {
    const domain = addr.split('@')[1]?.toLowerCase();
    if (!domain) return false;
    const d = await prisma.domain.findFirst({ where: { name: domain, active: true }, select: { id: true } });
    return !!d;
  },
  expand: async (addrs) => {
    const { expandRecipients } = await import('./expand.js');
    return expandRecipients(addrs);
  },
  claimOnce: async (key) => {
    try {
      const res = await getRedisClient().set(`transport:once:${key}`, '1', 'EX', PARTIAL_DELIVERY_TTL_SEC, 'NX'); // 10.9.6 review: as long as a 451 retry may come
      return res === 'OK';
    } catch {
      return true; // fail open: duplicate copies are better than lost mail
    }
  },
  releaseOnce: async (key) => {
    await getRedisClient().del(`transport:once:${key}`);
  },
  serverHostname: async () => {
    const s = await prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: { publicHostname: true } })
      .catch(() => null);
    return s?.publicHostname ?? 'mail.local';
  },
};
