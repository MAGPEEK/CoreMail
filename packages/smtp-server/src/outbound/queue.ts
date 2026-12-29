import { inlineDataImages } from './inline-images.js';
import { Queue, Worker, UnrecoverableError, type Job } from 'bullmq';
import { Readable } from 'stream';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import { createBullMqConnection, createLogger } from '@coremail/core';
import {
  prisma, downloadBuffer, deleteOutboundAttachments, buildOutboundJobOptions, getOutboundJobOptions, loadQueueSettings, isExpiredInQueue,
  outboundRetryDelay, queueStartMs, receiptAddressOf, afterForeignSend, importanceMailOption, normalizeImportance,
  CRLF_STREAM_TRANSPORT, RULE_FORWARDED_HEADER,
  normalizeSensitivity, sensitivityHeaders, createTraceRecorder, traceStage, recordMailFlow, headerFromAddress,
  type TraceRecorder, type TraceStage,
} from '@coremail/storage';
import { relayMessage, type RecipientFailure, type RelayResult, type DkimOptions, type RelayOptions } from './relay.js';
import { relayStages } from '../handlers/trace-stages.js';
import { extractSmtpCode, sendDsnBounce, sendSuccessDsn, rawSubjectAndId, jobDeliveryKey, type DsnOptions } from './dsn.js';
import type { EnvelopeDsn } from '../core/dsn-params.js';
import { domainVariants } from '../core/idn.js';
import { BARE_POSTMASTER } from '../core/types.js';
import { signMessageForUser, encryptMessageForRecipient } from '../smime/index.js';
import { storeInboundMessage, type StoreResult } from '../handlers/message.js';
import { stripForLocalDelivery, unknownRecipientDsn, quotaExceededDsn, policyRefusedDsn } from '../handlers/local-delivery.js';
import { isRuleForwardedAlready } from '../handlers/rule-forward.js';
import type { SenderAuth } from '@coremail/storage';
import { expandRecipients } from '../handlers/expand.js';
import { resolveJobDkim } from './dkim.js';
import { notifyDeadLetter, startQueueMaintenance } from './dead-letter.js';
import { refuseRevokedSender, defaultSendTimeSenderDeps } from './send-time-sender.js';
// Journaling feature completely removed in v3.13.6

const log = createLogger('smtp:outbound-queue');

// ── Message format ────────────────────────────────────────────────────────────
//
// Since v3.17.30: api-gateway passes structured messages (no more base64 blob
// in the Redis job). The worker builds the RFC 5322 buffer with nodemailer.
// SMTP submission (ports 465/587) still uses rawMessage (base64) — email
// clients already deliver complete RFC 5322 messages.

export interface StructuredAttachment {
  filename:    string;
  minioPath:   string;   // key in MinIO (outbound-queue/{jobId}/{filename})
  contentType: string;
  size:        number;
  /** Content-ID without angle brackets (`cid:` references in the HTML body). Optional, validated. */
  cid?:        string;
  /** Inline part (Content-Disposition: inline), e.g. an image shown in the body. */
  inline?:     boolean;
}

/** RFC 2392 Content-ID (without "<>") as accepted from producers. */
const CONTENT_ID_RE = /^[A-Za-z0-9._@-]{1,200}$/;

/**
 * Pure: nodemailer attachment fields for one structured attachment. A valid
 * `cid` becomes the part's Content-ID (and inline unless `inline: false`), so
 * `<img src="cid:…">` in the body keeps working; an invalid one is ignored.
 */
export function attachmentMimeFields(att: Pick<StructuredAttachment, 'cid' | 'inline'>): { cid?: string; contentDisposition?: 'inline' | 'attachment' } {
  const cid = typeof att.cid === 'string' && CONTENT_ID_RE.test(att.cid) ? att.cid : undefined;
  const inline = att.inline === true || (cid !== undefined && att.inline !== false);
  return {
    ...(cid ? { cid } : {}),
    ...(inline ? { contentDisposition: 'inline' as const } : {}),
  };
}

export interface StructuredMessage {
  from:       string;    // sender email address
  fromName:   string;    // display name (empty → no quoted string)
  /** Optional RFC 5322 §3.6.2 Sender header for "on behalf of" (SEND_ON_BEHALF). */
  sender?:    string;
  to:         string[];
  cc:         string[];
  bcc:        string[];  // SMTP envelope only, NOT in the header
  subject:    string;
  html:       string;
  text:       string;
  messageId:  string;    // <uuid@domain>
  date:       string;    // ISO string
  inReplyTo?:  string;
  references?: string;
  /** 9.4: read receipt requested — Disposition-Notification-To header (an address). */
  dispositionNotificationTo?: string;
  /** 9.4: importance chosen in compose; anything but high / low writes no header. */
  importance?: string;
  /** 9.4: sensitivity chosen in compose; anything but personal / private / confidential writes no header. */
  sensitivity?: string;
  attachments: StructuredAttachment[];
}

export interface OutboundJob {
  messageId:      string;    // tracking ID (not the email Message-ID)
  /**
   * 10.13: correlation id of the message (SMTP DATA / REST / JMAP / MAPI / EAS
   * submit; a rule forward keeps the id of the mail it forwards). Stored in the
   * MAIL_FLOW rows as trace.id, never written into the message. Jobs queued
   * before 10.13 have none.
   */
  traceId?:       string;
  from:           string;    // SMTP-Envelope MAIL FROM
  to:             string[];  // SMTP envelope RCPT TO (all: To + CC + BCC)
  senderUserId?:  string;    // for S/MIME auto-sign
  /**
   * 12.7.1: an invitation / cancellation this server wrote for the organizer of an event (storage
   * calendar/imip.ts; `from` is that organizer). Counts as sender authentication like `senderUserId`,
   * without its S/MIME signing, so a local invitee's calendar follows a cancellation.
   */
  calendarOrganizer?: boolean;
  /**
   * Created by a user's redirect rule: the envelope sender is the ORIGINAL
   * (possibly forged) sender, so a failure is bounced only to a local sender —
   * never to an external one (no backscatter).
   */
  ruleRedirect?:  boolean;
  /**
   * 9.4: created by an inbox-rule or admin forward/redirect (handlers/rule-forward.ts).
   * Its local delivery keeps the genuine loop header; every other job's local
   * delivery strips all internal headers (storage INTERNAL_MAIL_HEADERS).
   */
  ruleForward?:   boolean;
  // 10.10.7: no DKIM fields any more — the worker looks the key up (outbound/dkim.ts).
  // Jobs queued by older versions may still carry them; they are ignored.
  // Exactly one of the following fields must be set:
  message?:    StructuredMessage;  // web client path (v3.17.30+)
  rawMessage?: string;             // base64, SMTP submission path (clients)
  /**
   * Set by the BCP quarantine release (api-gateway). Local recipients are then
   * stored with `quarantineRelease` so the transport-rule quarantine action does
   * not re-quarantine the message. Only internal producers can set job fields.
   */
  quarantineReleaseId?: string;
  /**
   * v8.1: DSN request of the SMTP transaction (RFC 3461 RET/ENVID and the
   * per-recipient NOTIFY/ORCPT). Honoured by the bounce/delay/success DSNs and
   * passed to a next hop that advertises DSN.
   */
  dsn?: EnvelopeDsn;
  /** A DSN of this server (outbound/dsn.ts): local delivery passes the mailbox's sender lists / size limit. */
  systemNotice?: boolean;
  // ── Delivery progress (written by the worker, survives retries) ──────────
  /** Recipients (after alias expansion) that were stored or accepted remotely. */
  deliveredRcpts?: string[];
  /** Recipients that failed permanently and were already bounced. */
  bouncedRcpts?:   string[];
  /** Last temporary failure per recipient still pending (final bounce text). */
  pendingFailures?: RecipientFailure[];
  /** A delay DSN (RFC 3464 Action: delayed) was sent — at most one per message. */
  delayNotified?: boolean;
  /** Recipients whose success DSN (delivered / relayed) was already sent. */
  successNotified?: string[];
  /**
   * Start of the retry window (ms). Unset = enqueue time + initial delay; an
   * admin "Retry" of a dead letter sets it to the retry time
   * (storage adminRetryJobData) so an expired message gets a fresh window.
   */
  expiryBaseMs?: number;
  /**
   * Recipients that already got a final NDR when the job gave up (dead
   * letter). An admin retry delivers to them again but never bounces them a
   * second time.
   */
  finalNdrRcpts?: string[];
  /**
   * 9.4: the client path a user's own submission came from (webmail, JMAP).
   * On the first processing the worker runs storage `afterForeignSend`: audit
   * of a send as / on behalf of a Shared Mailbox and its Sent copy — at the
   * real send time, so a cancelled scheduled / undone send leaves no trace.
   */
  foreignSendSource?: 'webmail' | 'jmap' | 'mapi';
  /**
   * The sent message is already stored in the Shared Mailbox (JMAP submission
   * from its account): audit only, no second Sent copy.
   */
  foreignSendAuditOnly?: boolean;
  /** Set once afterForeignSend ran for this job (retries do not repeat it). */
  foreignSendDone?: boolean;
}

// ── Build RFC 5322 buffer from structured message ─────────────────────────────

/** 9.4: validated Disposition-Notification-To address of a job, or null (never raw job text). */
export function receiptHeader(msg: Pick<StructuredMessage, 'dispositionNotificationTo'>): string | null {
  const value = msg.dispositionNotificationTo?.trim().toLowerCase();
  // producers set a bare address; anything else (display names, groups, folding) is dropped
  return value && receiptAddressOf(value) === value ? value : null;
}

export async function buildRawFromMessage(
  msg: StructuredMessage,
  download: (key: string) => Promise<Buffer> = downloadBuffer,
): Promise<Buffer> {
  // Load attachments from object storage (in parallel)
  const attachments: SendMailOptions['attachments'] = await Promise.all(
    msg.attachments.map(async (att) => ({
      filename:    att.filename,
      content:     await download(att.minioPath),
      contentType: att.contentType,
      ...attachmentMimeFields(att),
    }))
  );
  // 10.23: pasted images (data URIs) go out as inline parts with cid: references
  const inline = msg.html ? inlineDataImages(msg.html) : { html: msg.html, parts: [] };
  for (const p of inline.parts) {
    attachments.push({ filename: p.filename, content: p.content, contentType: p.contentType, cid: p.cid, contentDisposition: 'inline' });
  }

  // RFC 5321: SMTP requires CRLF (storage CRLF_STREAM_TRANSPORT, shared by every builder).
  const transport = nodemailer.createTransport(CRLF_STREAM_TRANSPORT);

  const fromField: SendMailOptions['from'] = msg.fromName
    ? { name: msg.fromName, address: msg.from }
    : msg.from;

  const receiptTo = receiptHeader(msg);
  const info = await transport.sendMail({
    messageId: msg.messageId,
    from:      fromField,
    // Sender: for SEND_ON_BEHALF — mail clients show "Stefan on behalf of info@firma.de"
    ...(msg.sender ? { sender: msg.sender } : {}),
    to:        msg.to,
    subject:   msg.subject,
    date:      new Date(msg.date),
    ...(msg.cc.length         ? { cc: msg.cc }                                : {}),
    // BCC: NEVER in the message headers — only in the SMTP envelope (job.to)
    ...(inline.html           ? { html: inline.html }                         : {}),
    ...(msg.text              ? { text: msg.text }                            : {}),
    ...(msg.inReplyTo         ? { inReplyTo:  msg.inReplyTo,
                                  references: msg.references ?? msg.inReplyTo } : {}),
    ...(attachments.length    ? { attachments }                               : {}),
    // 9.4: X-Priority / X-MSMail-Priority / Importance from a validated level only
    ...importanceMailOption(normalizeImportance(msg.importance)),
    headers: {
      ...(receiptTo ? { 'Disposition-Notification-To': receiptTo } : {}),
      // 9.4: Sensitivity from a validated level only
      ...sensitivityHeaders(normalizeSensitivity(msg.sensitivity)),
    },
  });

  const stream = info.message as Readable;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks);
}

/** Clean up a queue job's MinIO attachments after successful delivery. */
async function cleanupMinioAttachments(msg: StructuredMessage): Promise<void> {
  await deleteOutboundAttachments({ message: msg });
}

// ── BullMQ queue ──────────────────────────────────────────────────────────────

const QUEUE_NAME = 'smtp-outbound'; // BullMQ v5: no ':' allowed in queue names

let _queue: Queue<OutboundJob> | null = null;

export function getOutboundQueue(): Queue<OutboundJob> {
  if (!_queue) {
    _queue = new Queue<OutboundJob>(QUEUE_NAME, {
      connection: createBullMqConnection(),
      // fallback only — every job gets its options from QueueSettings (getOutboundJobOptions)
      defaultJobOptions: buildOutboundJobOptions(null),
    });
  }
  return _queue;
}

export async function enqueueOutbound(job: OutboundJob): Promise<string> {
  const queue = getOutboundQueue();
  // QueueSettings (retry + retention) — admin changes apply without restart (60 s cache)
  const opts = await getOutboundJobOptions();
  const result = await queue.add('send', job, {
    ...opts,
    jobId: `${job.messageId}-${Date.now()}`,
  });
  log.info({ jobId: result.id, to: job.to, attempts: opts.attempts, backoffDelay: opts.backoff.delay }, 'Message enqueued to outbound queue');
  return result.id ?? '';
}

// ── Delivery of one job (pure orchestration, injectable I/O) ─────────────────

/** The parts of a BullMQ job the delivery logic needs. */
export interface OutboundJobLike {
  id?: string | undefined;
  data: OutboundJob;
  attemptsMade: number;
  opts: { attempts?: number | undefined; delay?: number | undefined };
  /** Enqueue time (ms) — BullMQ `job.timestamp`; used for the delay DSN. */
  timestamp?: number | undefined;
  updateData(data: OutboundJob): Promise<void>;
}

/**
 * Hours a message may wait in the queue before the sender gets ONE delay
 * notification (RFC 3464 Action: delayed, status 4.4.7). Env
 * `OUTBOUND_DELAY_DSN_HOURS` (default 4, 0 = off).
 */
export function delayDsnHours(env: Record<string, string | undefined> = process.env): number {
  const raw = (env['OUTBOUND_DELAY_DSN_HOURS'] ?? '').trim();
  if (raw === '') return 4;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 4;
}

/** Pure: is a delay DSN due for this job (once, after `hours` since the planned send time)? */
export function delayDsnDue(job: Pick<OutboundJobLike, 'data' | 'timestamp' | 'opts'>, hours: number, now = Date.now()): boolean {
  if (hours <= 0 || job.data.delayNotified || job.timestamp === undefined) return false;
  if (!job.data.from) return false; // null sender (bounces) never get a DSN
  return now - queueStartMs(job) >= hours * 3_600_000;
}

export interface OutboundDeps {
  /** Is the address's domain a local (active) domain? Cached per domain within a job. */
  isLocalAddress(addr: string): Promise<boolean>;
  expand(addrs: string[]): Promise<string[]>;
  /** 'unknown' = no such local mailbox → bounced (5.1.1), never dropped silently. */
  storeLocal(raw: Buffer, from: string, rcpt: string, job: OutboundJob): Promise<void | StoreResult>;
  resolveDkim(job: OutboundJob, raw: Buffer): Promise<DkimOptions>;
  relay(raw: Buffer, from: string, to: string[], dkim: DkimOptions, opts?: RelayOptions): Promise<RelayResult>;
  bounce(opts: DsnOptions): Promise<void>;
  hostname(): Promise<string>;
  /** When the queue gives up on the job (Will-Retry-Until of a delay DSN). */
  retryUntil?(job: Pick<OutboundJobLike, 'timestamp' | 'opts' | 'data'>): Promise<Date>;
}

export interface DeliverySummary {
  local:     string[];
  external:  string[];
  delivered: string[];
  bounced:   string[];
}

/** Error thrown when recipients are still pending; carries the first remote reply code. */
class TemporaryDeliveryError extends Error {
  responseCode?: number;
}

/**
 * Delivers one queue job. Progress is stored in the job (`deliveredRcpts`,
 * `bouncedRcpts`) so a retry only handles the recipients that are still open:
 * local copies are never stored twice and domains that accepted the message
 * are not contacted again (RFC 5321 §6.1).
 *
 *  - permanent failures (5yz, null MX, NXDOMAIN) are bounced once, immediately
 *  - temporary failures are retried (throws), the last reply per recipient is
 *    kept for the final bounce
 *  - when every recipient failed permanently the job ends as a dead letter
 *    (UnrecoverableError) — the bounce has already been sent
 *
 * 10.2: `trace` (optional) records the local deliveries, the DKIM key, the
 * MX lookup and remote replies of this attempt, and every DSN sent.
 */
export async function deliverOutboundJob(job: OutboundJobLike, buffer: Buffer, depsIn: OutboundDeps, trace?: TraceRecorder): Promise<DeliverySummary> {
  const deps: OutboundDeps = trace
    ? {
      ...depsIn,
      bounce: async (o) => {
        await depsIn.bounce(o);
        trace.add('dsn', 'info', { action: o.action ?? 'failed', to: o.originalFrom ? [o.originalFrom] : [], about: o.originalTo });
      },
    }
    : depsIn;
  const data = job.data;
  const { from, to } = data;
  const delivered = new Set(data.deliveredRcpts ?? []);
  const bounced   = new Set(data.bouncedRcpts ?? []);
  const notified  = new Set(data.successNotified ?? []);
  const persist = (pending: RecipientFailure[]) => job.updateData({
    ...job.data,
    deliveredRcpts:  [...delivered],
    bouncedRcpts:    [...bounced],
    pendingFailures: pending,
    ...(notified.size > 0 ? { successNotified: [...notified] } : {}),
  });
  // v8.1: DSN request (RFC 3461) + the original for RET=HDRS/FULL.
  const original = rawSubjectAndId(buffer);
  const dsnExtra = { ...(data.dsn ? { dsn: data.dsn } : {}), originalRaw: buffer };
  const subject = data.message?.subject ?? original.subject;
  const messageIdHeader = data.message?.messageId ?? original.messageId;
  const notifySuccess = async (rcpts: string[], action: 'delivered' | 'relayed'): Promise<void> => {
    const open = rcpts.filter((r) => !notified.has(r));
    if (open.length === 0 || !data.dsn) return;
    const sent = await sendSuccessDsn({
      from, rcpts: open, action, dsn: data.dsn, hostname: await deps.hostname(), originalRaw: buffer,
      subject, messageId: messageIdHeader, deliverExternal: data.ruleRedirect !== true,
    }, deps.bounce);
    for (const r of sent) notified.add(r);
  };
  // isLocalAddress decides by domain only: one lookup per distinct domain per job, not per recipient.
  const localByDomain = new Map<string, Promise<boolean>>();
  const isLocal = async (addr: string) => {
    if (addr.toLowerCase() === BARE_POSTMASTER) return true;
    const at = addr.lastIndexOf('@');
    if (at < 0) return deps.isLocalAddress(addr); // a bare recipient is no domain key: never cached
    const domain = addr.slice(at + 1).toLowerCase();
    let local = localByDomain.get(domain);
    if (!local) { local = deps.isLocalAddress(addr); localByDomain.set(domain, local); }
    return local;
  };

  // Split → expand local recipients (aliases, postmaster) → split again.
  const localRcpts: string[] = [];
  const externalRcpts: string[] = [];
  for (const rcpt of to) (await isLocal(rcpt) ? localRcpts : externalRcpts).push(rcpt);
  // Expanded per original recipient: DSNs/NDRs name the address as given (alias),
  // not its target (RFC 3461 §4.2 — a full alias target must not get both a
  // "delivered" DSN under the alias and an NDR under the target).
  const finalLocalSet = new Set<string>();
  const finalExternal: string[] = [...externalRcpts];
  const localTargetsOf = new Map<string, string[]>();
  const originsOf = new Map<string, string[]>();
  for (const original of localRcpts) {
    const targets: string[] = [];
    for (const rcpt of await deps.expand([original])) {
      if (await isLocal(rcpt)) {
        finalLocalSet.add(rcpt);
        targets.push(rcpt);
        originsOf.set(rcpt, [...(originsOf.get(rcpt) ?? []), original]);
      } else {
        finalExternal.push(rcpt);
      }
    }
    localTargetsOf.set(original, targets);
  }
  const finalLocal = [...finalLocalSet];
  const external = [...new Set(finalExternal)];
  const asOriginals = (targets: string[]): string[] =>
    [...new Set(targets.flatMap((t) => originsOf.get(t) ?? [t]))];

  // ── Local delivery (write directly into the mailbox) ──────────────────────
  const unknownLocal: string[] = [];
  const fullLocal: string[] = [];
  const policyLocal: string[] = [];
  for (const rcpt of finalLocal) {
    if (delivered.has(rcpt) || bounced.has(rcpt)) continue;
    let result: void | StoreResult;
    try {
      result = await deps.storeLocal(buffer, from, rcpt, data);
    } catch (err) {
      await persist(data.pendingFailures ?? []);
      throw err;
    }
    if (result === 'unknown') {
      // no such mailbox (typo in a local domain, deleted user) → NDR below
      bounced.add(rcpt);
      unknownLocal.push(rcpt);
      continue;
    }
    if (result === 'quota') {
      // v8.1: mailbox over its ProhibitSendReceiveQuota → NDR 5.2.2 below
      bounced.add(rcpt);
      fullLocal.push(rcpt);
      continue;
    }
    if (result === 'policy') {
      // 9.4: refused by the recipient's mail flow policy → NDR 5.7.1 below
      bounced.add(rcpt);
      policyLocal.push(rcpt);
      continue;
    }
    if (result === 'withheld') {
      // transport rule reject/quarantine: done, not delivered (no success DSN); the rule told the sender
      bounced.add(rcpt);
      continue;
    }
    delivered.add(rcpt);
    log.info({ rcpt, jobId: job.id }, 'Local delivery (outbound → mailbox)');
  }
  // An address as given (alias, other case) is done once all its local targets
  // are: the final bounce of a later give-up never names it a second time.
  for (const [original, targets] of localTargetsOf) {
    if (targets.length > 0 && targets.every((t) => delivered.has(t) || bounced.has(t))) {
      (targets.every((t) => delivered.has(t)) ? delivered : bounced).add(original);
    }
  }
  // Recorded right after the local copies and before any NDR: a crash or a
  // database error later never stores a copy or sends an NDR twice.
  if (finalLocal.length > 0) await persist(data.pendingFailures ?? []);
  const newlyBounced: string[] = [];
  if (unknownLocal.length > 0) {
    const notify = asOriginals(unknownLocal.filter((r) => !(data.finalNdrRcpts ?? []).includes(r)))
      .filter((r) => !(data.finalNdrRcpts ?? []).includes(r));
    if (notify.length > 0) {
      await deps.bounce({
        ...unknownRecipientDsn(buffer, from, notify, await deps.hostname(), data.ruleRedirect !== true),
        ...(data.message ? { originalSubject: data.message.subject, originalMessageId: data.message.messageId } : {}),
      });
    }
    newlyBounced.push(...unknownLocal);
  }
  if (fullLocal.length > 0) {
    const notify = asOriginals(fullLocal.filter((r) => !(data.finalNdrRcpts ?? []).includes(r)))
      .filter((r) => !(data.finalNdrRcpts ?? []).includes(r));
    if (notify.length > 0 && from) {
      await deps.bounce({
        ...quotaExceededDsn(buffer, from, notify, await deps.hostname(), data.ruleRedirect !== true),
        ...(data.message ? { originalSubject: data.message.subject, originalMessageId: data.message.messageId } : {}),
      });
    }
    newlyBounced.push(...fullLocal);
  }
  if (policyLocal.length > 0) {
    const notify = asOriginals(policyLocal).filter((r) => !(data.finalNdrRcpts ?? []).includes(r));
    if (notify.length > 0 && from) {
      await deps.bounce({
        ...policyRefusedDsn(buffer, from, notify, await deps.hostname(), data.ruleRedirect !== true),
        ...(data.message ? { originalSubject: data.message.subject, originalMessageId: data.message.messageId } : {}),
      });
    }
    newlyBounced.push(...policyLocal);
  }
  if (trace && finalLocal.length > 0) {
    const refused = [...unknownLocal, ...fullLocal, ...policyLocal];
    trace.add('local-delivery', refused.length === 0 ? 'ok' : refused.length === finalLocal.length ? 'fail' : 'warn', {
      delivered: finalLocal.filter((r) => delivered.has(r) && !bounced.has(r)),
      ...(unknownLocal.length ? { unknown: unknownLocal } : {}),
      ...(fullLocal.length ? { overQuota: fullLocal } : {}),
      ...(policyLocal.length ? { refusedByPolicy: policyLocal } : {}),
    });
  }

  // NOTIFY=SUCCESS: "delivered" for the local recipients as addressed (aliases
  // included) — judged on the persisted sets, so a retry never confirms a
  // recipient an earlier attempt bounced: every local target of the address
  // must be delivered and none bounced.
  if (finalLocal.length > 0) {
    await notifySuccess(localRcpts.filter((r) => {
      const targets = localTargetsOf.get(r) ?? [];
      return targets.length > 0 && targets.every((t) => delivered.has(t) && !bounced.has(t));
    }), 'delivered');
  }

  // ── External delivery via MX / smarthost ──────────────────────────────────
  const pending = external.filter((r) => !delivered.has(r) && !bounced.has(r));
  let transient: RecipientFailure[] = [];
  if (pending.length > 0) {
    const dkim = await deps.resolveDkim(data, buffer);
    trace?.add('dkim', dkim.dkimDomain && dkim.dkimSelector && dkim.dkimPrivateKey ? 'ok' : 'warn',
      dkim.dkimDomain && dkim.dkimSelector && dkim.dkimPrivateKey ? { domain: dkim.dkimDomain, selector: dkim.dkimSelector } : { signed: false });
    const result = await deps.relay(buffer, from, pending, dkim, data.dsn ? { dsn: data.dsn } : {});
    if (trace) trace.push(...relayStages(result.hops ?? []));
    for (const r of result.delivered) delivered.add(r);
    const permanent = result.failures.filter((f) => f.permanent);
    transient = result.failures.filter((f) => !f.permanent);
    for (const f of permanent) { bounced.add(f.rcpt); newlyBounced.push(f.rcpt); }
    // Recorded right after the relay, before the DSNs: a retry never sends to these domains again.
    await persist(transient);
    // NOTIFY=SUCCESS to a next hop without DSN support → "relayed" (RFC 3461 §6.2.6.2).
    const passedOn = new Set(result.dsnPassedOn ?? []);
    await notifySuccess(result.delivered.filter((r) => !passedOn.has(r)), 'relayed');
    for (const r of passedOn) notified.add(r);
    // recipients that already got a final NDR (admin retry of a dead letter) are not bounced again
    const alreadyNotified = new Set(data.finalNdrRcpts ?? []);
    const toNotify = permanent.filter((f) => !alreadyNotified.has(f.rcpt));
    if (toNotify.length > 0) {
      await deps.bounce({
        ...dsnExtra,
        originalFrom:      from,
        originalTo:        toNotify.map((f) => f.rcpt),
        originalSubject:   subject,
        originalMessageId: messageIdHeader,
        failureReason:     toNotify[0]!.message,
        smtpCode:          toNotify[0]!.code,
        serverHostname:    await deps.hostname(),
        recipients:        toNotify.map((f) => ({ rcpt: f.rcpt, status: f.status, diagnostic: f.message, remote: f.code !== null })),
        deliverExternal:   data.ruleRedirect !== true, // redirect rule: no backscatter to a forged external sender
      });
    }
  }
  await persist(transient);

  // One delay notification once the message waited OUTBOUND_DELAY_DSN_HOURS.
  // Marked in the job BEFORE sending: at most one DSN even if sending fails.
  if (transient.length > 0 && delayDsnDue(job, delayDsnHours())) {
    await job.updateData({ ...job.data, delayNotified: true });
    try {
      await deps.bounce({
        ...dsnExtra,
        originalFrom:      from,
        originalTo:        transient.map((f) => f.rcpt),
        originalSubject:   subject,
        originalMessageId: messageIdHeader,
        failureReason:     transient[0]!.message,
        smtpCode:          transient[0]!.code,
        serverHostname:    await deps.hostname(),
        recipients:        transient.map((f) => ({ rcpt: f.rcpt, status: '4.4.7', diagnostic: f.message, remote: f.code !== null })),
        deliverExternal:   data.ruleRedirect !== true,
        action:            'delayed',
        ...(deps.retryUntil ? { willRetryUntil: await deps.retryUntil(job) } : {}),
      });
    } catch (err) {
      log.warn({ err, jobId: job.id }, 'Delay DSN failed');
    }
  }

  if (transient.length > 0) {
    const err = new TemporaryDeliveryError(
      `Temporary failure for ${transient.length} recipient(s): ${transient.map((f) => `<${f.rcpt}> ${f.message}`).join('; ')}`,
    );
    const code = transient.find((f) => f.code !== null)?.code;
    if (code) err.responseCode = code;
    throw err;
  }
  if (newlyBounced.length > 0 && delivered.size === 0) {
    throw new UnrecoverableError(`All recipients failed permanently: ${newlyBounced.join(', ')}`);
  }
  return { local: finalLocal, external, delivered: [...delivered], bounced: [...bounced] };
}

/**
 * Recipients of the final bounce when a job gives up (retries exhausted, expiry,
 * unrecoverable error): every recipient neither delivered nor bounced before,
 * with its last temporary failure when one is known.
 */
export function finalBounceRecipients(data: OutboundJob, err: unknown): RecipientFailure[] {
  const done = new Set([...(data.deliveredRcpts ?? []), ...(data.bouncedRcpts ?? []), ...(data.finalNdrRcpts ?? [])]);
  const known = (data.pendingFailures ?? []).filter((f) => !done.has(f.rcpt));
  // v8.1: the retry window ended → RFC 3463 5.4.7 "delivery time expired" (a
  // permanent failure now), the last remote reply stays the diagnostic.
  if (isQueueExpiredError(err)) {
    const reason = (err as Error).message.replace(/[\r\n]+/g, ' ');
    const list = known.length > 0
      ? known
      : data.to.filter((r) => !done.has(r)).map((rcpt) => ({ rcpt, code: null, status: '5.4.7', message: reason, permanent: true }));
    return list.map((f) => ({ ...f, status: '5.4.7', permanent: true }));
  }
  if (known.length > 0) return known;
  const { code } = extractSmtpCode(err);
  const message = (err instanceof Error ? err.message : String(err)).replace(/[\r\n]+/g, ' ');
  return data.to
    .filter((r) => !done.has(r))
    .map((rcpt) => ({ rcpt, code, status: code ? `${Math.floor(code / 100)}.0.0` : '4.4.7', message, permanent: false }));
}

/**
 * Pure: sender authentication for a locally delivered queue job. Only jobs of
 * an authenticated user (REST/JMAP/EAS/SMTP submission set `senderUserId`,
 * after their sender-identity check) or of the calendar (`calendarOrganizer`) count — not rule forwards/redirects
 * (they carry someone else's message) and not quarantine releases.
 */
export function senderAuthForJob(job: OutboundJob, raw: Buffer): { senderAuth: SenderAuth } | Record<string, never> {
  if (!(job.senderUserId || job.calendarOrganizer) || job.ruleRedirect || job.ruleForward || job.quarantineReleaseId) return {};
  if (isRuleForwardedAlready(raw)) return {};   // rule forwards queued before 9.4 carry no job flag
  return { senderAuth: { authenticatedSender: job.from } };
}

/**
 * A quarantine release: the sender authentication recorded when the transport rule quarantined
 * the message (handlers/transport-actions.ts), so an iTIP REPLY still updates the attendee.
 * Only the server writes the details; the shape is checked anyway. Unreadable → none.
 */
export async function releasedSenderAuth(quarantineId: string): Promise<{ senderAuth: SenderAuth } | Record<string, never>> {
  const row = await prisma.quarantine.findUnique({ where: { id: quarantineId }, select: { details: true } }).catch((err: unknown) => {
    log.warn({ err, quarantineId }, 'Quarantine row not readable — released message delivered without sender authentication');
    return null;
  });
  const details = row?.details as { source?: unknown; senderAuth?: unknown } | null | undefined;
  if (details?.source !== 'transport-rule') return {};   // only the transport-rule quarantine records it
  const raw = details.senderAuth;
  if (!raw || typeof raw !== 'object') return {};
  const { verifiedDomains, authenticatedSender } = raw as { verifiedDomains?: unknown; authenticatedSender?: unknown };
  const auth: SenderAuth = {
    ...(Array.isArray(verifiedDomains) && verifiedDomains.every((d) => typeof d === 'string') ? { verifiedDomains: verifiedDomains as string[] } : {}),
    ...(typeof authenticatedSender === 'string' ? { authenticatedSender } : {}),
  };
  return auth.verifiedDomains || auth.authenticatedSender ? { senderAuth: auth } : {};
}

/**
 * Pure (9.4 review): a user's held message — scheduled send, undo-send hold or
 * JMAP FUTURERELEASE (a delayed job) — whose sender rights are checked again
 * when it is sent. Rule forwards and quarantine releases carry someone else's
 * message and are never held.
 */
export function needsSendTimeSenderCheck(job: { data: OutboundJob; opts: { delay?: number | undefined } }): boolean {
  const d = job.data;
  return !!d.senderUserId && !isRuleForwardJob(d) && !d.quarantineReleaseId && (job.opts.delay ?? 0) > 0;
}

/** Pure: is this job a rule / admin forward or redirect (its loop header is genuine)? */
export function isRuleForwardJob(job: Pick<OutboundJob, 'ruleForward' | 'ruleRedirect'>): boolean {
  return job.ruleForward === true || job.ruleRedirect === true;
}

/**
 * The buffer a queue job stores locally. Authentication-Results fields with
 * our authserv-id are removed (RFC 8601 §5) for every producer — REST/MWA,
 * JMAP, EAS, SMTP submission and rule forwards — so a local user cannot hand a
 * colleague a forged `dmarc=pass`; so are all internal X-CoreMail-* headers
 * (a rule forward keeps its genuine loop header). Exception: a BCP quarantine
 * release re-injects a message that carries our own genuine inbound verdict.
 */
export async function localDeliveryBuffer(
  raw: Buffer,
  job: Pick<OutboundJob, 'quarantineReleaseId' | 'ruleForward' | 'ruleRedirect'>,
  strip: (raw: Buffer, keepHeaders: readonly string[]) => Promise<Buffer> = (r, keep) => stripForLocalDelivery(r, [], keep),
): Promise<Buffer> {
  if (job.quarantineReleaseId) return raw;
  return strip(raw, isRuleForwardJob(job) ? [RULE_FORWARDED_HEADER] : []);
}

// ── Retry schedule + expiry ───────────────────────────────────────────────────

const QUEUE_EXPIRED_PREFIX = 'Message expired in queue';

/** The error the worker throws when a message outlived outboundRetentionHours. */
export function queueExpiredError(hours: number): UnrecoverableError {
  return new UnrecoverableError(`${QUEUE_EXPIRED_PREFIX} after ${hours} hours`);
}

export function isQueueExpiredError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith(QUEUE_EXPIRED_PREFIX);
}

/**
 * BullMQ backoff strategy for `smtp-outbound` (type OUTBOUND_BACKOFF_TYPE):
 * 1 min (retryBackoffDelaySec) → 5 → 15 → every 30 min, never past the
 * expiry. Jobs of other backoff types keep BullMQ's built-ins (not called here).
 */
export async function outboundBackoffStrategy(
  attemptsMade: number,
  _type?: string,
  _err?: Error,
  job?: { timestamp?: number; opts?: { delay?: number }; data?: { expiryBaseMs?: number } },
): Promise<number> {
  return outboundRetryDelay(attemptsMade, job ?? {}, await loadQueueSettings());
}

// ── Worker ────────────────────────────────────────────────────────────────────

async function publicHostname(): Promise<string> {
  const settings = await prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: { publicHostname: true } });
  return settings?.publicHostname ?? 'mail.local';
}

const defaultOutboundDeps: OutboundDeps = {
  isLocalAddress: async (addr) => {
    const domain = addr.slice(addr.lastIndexOf('@') + 1).toLowerCase();
    if (!addr.includes('@') || !domain) return false;
    // IDN: the domain may be stored as A-label or U-label (v8.1).
    return !!(await prisma.domain.findFirst({ where: { name: { in: domainVariants(domain) }, active: true }, select: { id: true } }));
  },
  expand: (addrs) => expandRecipients(addrs),
  storeLocal: async (raw, from, rcpt, job) => storeInboundMessage(await localDeliveryBuffer(raw, job), {
    fromAddr: from,
    rcptTo:   rcpt,
    toJunk:   false,
    ...senderAuthForJob(job, raw),
    ...(job.quarantineReleaseId ? await releasedSenderAuth(job.quarantineReleaseId) : {}),
    // Stable across the job's retries: rule forwards are not queued twice.
    deliveryKey: jobDeliveryKey(job.messageId),
    ...(job.quarantineReleaseId ? { quarantineRelease: true } : {}),
    ...(job.systemNotice ? { systemNotice: true } : {}),
    ...(job.traceId ? { traceId: job.traceId } : {}),
  }),
  // The key of the header-From (else envelope-from) domain — every local-domain mail is signed.
  resolveDkim: (job, raw) => resolveJobDkim(job, raw),
  relay: (raw, from, to, dkim, opts) => relayMessage(raw, from, to, dkim, undefined, opts),
  bounce: (opts) => sendDsnBounce(opts),
  hostname: publicHostname,
  retryUntil: async (job) => {
    const s = await loadQueueSettings();
    return new Date(queueStartMs(job) + s.outboundRetentionHours * 3_600_000);
  },
};

/**
 * Runs storage `afterForeignSend` once per job marked with `foreignSendSource`
 * (marked done in the job before it runs: at most once, even when a retry
 * follows). Never throws.
 */
export async function runForeignSendOnce(
  job: Pick<OutboundJobLike, 'data' | 'updateData'>,
  buffer: Buffer,
  run: typeof afterForeignSend = afterForeignSend,
): Promise<boolean> {
  const { senderUserId, foreignSendSource, foreignSendDone } = job.data;
  if (!senderUserId || !foreignSendSource || foreignSendDone) return false;
  try {
    await job.updateData({ ...job.data, foreignSendDone: true });
  } catch (err) {
    log.warn({ err }, 'Could not mark the foreign send step — skipped');
    return false;
  }
  await run({
    userId: senderUserId, raw: buffer, source: foreignSendSource,
    ...(job.data.foreignSendAuditOnly ? { sentCopy: false } : {}),
  });
  return true;
}

// ── 10.2 message trace of a queue attempt ────────────────────────────────────

/** Pure: the `queued` stage of an attempt (enqueue time, job id, attempt number, hold). */
export function queuedStage(job: Pick<OutboundJobLike, 'id' | 'attemptsMade' | 'timestamp' | 'opts' | 'data'>): TraceStage {
  return traceStage('queued', 'info', {
    jobId: String(job.id ?? ''),
    attempt: job.attemptsMade + 1,
    ...(job.opts.delay ? { heldMs: job.opts.delay } : {}),
    ...(job.data.ruleForward || job.data.ruleRedirect ? { ruleForward: true } : {}),
    ...(job.data.quarantineReleaseId ? { quarantineRelease: true } : {}),
  }, job.timestamp ? { at: new Date(job.timestamp) } : {});
}

/** The stages of a failed attempt, keyed by the error the processor threw (read by handleFailedJob). */
const attemptTraces = new WeakMap<object, { stages: TraceStage[]; headerMessageId?: string }>();

/** Remembers the attempt's trace on the error (BullMQ hands the same error to the `failed` event). */
export function withAttemptTrace<E>(err: E, trace: TraceRecorder, headerMessageId?: string | null): E {
  if (err && typeof err === 'object') attemptTraces.set(err, { stages: trace.stages(), ...(headerMessageId ? { headerMessageId } : {}) });
  return err;
}

/** The trace remembered for an error by withAttemptTrace, if any. */
export function attemptTraceOf(err: unknown): { stages: TraceStage[]; headerMessageId?: string } | undefined {
  return err && typeof err === 'object' ? attemptTraces.get(err) : undefined;
}

/** 10.13 pure: TLS protocol / cipher of the last remote connection of an attempt (trace stage `remote`). */
export function tlsOfStages(stages: readonly TraceStage[]): { version?: string; cipher?: string } | undefined {
  for (let i = stages.length - 1; i >= 0; i--) {
    const s = stages[i]!;
    if (s.stage !== 'remote') continue;
    const version = typeof s.detail?.['tlsVersion'] === 'string' ? s.detail['tlsVersion'] : undefined;
    const cipher = typeof s.detail?.['tlsCipher'] === 'string' ? s.detail['tlsCipher'] : undefined;
    if (version || cipher) return { ...(version ? { version } : {}), ...(cipher ? { cipher } : {}) };
  }
  return undefined;
}

export function startOutboundWorker(): Worker<OutboundJob> {
  const worker = new Worker<OutboundJob>(
    QUEUE_NAME,
    async (job: Job<OutboundJob>) => {
      const { from, to, senderUserId } = job.data;

      log.info({ jobId: job.id, from, to, attempt: job.attemptsMade + 1 }, 'Delivery started');
      // 10.2 message trace of this attempt (MAIL_FLOW row; failed attempts via handleFailedJob)
      const trace = createTraceRecorder([queuedStage(job)]);

      // QueueSettings.outboundRetentionHours: give up on messages that stayed
      // too long in the queue (→ dead letter + DSN, no further retries).
      const queueSettings = await loadQueueSettings();
      if (isExpiredInQueue(job, queueSettings)) {
        throw withAttemptTrace(queueExpiredError(queueSettings.outboundRetentionHours), trace);
      }

      // ── Schedule-send: cancellation check ────────────────────────────────
      // If the user cancelled the scheduled mail in the MWA via "cancel schedule",
      // the job was removed (BullMQ.remove()), but if it has already started,
      // the worker itself must check whether the message has meanwhile been
      // set to CANCELLED.
      if (job.id) {
        const scheduled = await prisma.message.findFirst({
          where: { scheduledJobId: job.id },
          select: { id: true, scheduledStatus: true },
        });
        if (scheduled && scheduled.scheduledStatus === 'CANCELLED') {
          log.info({ jobId: job.id, msgId: scheduled.id }, 'Scheduled send cancelled — worker stops');
          return; // mark job as successful without sending
        }
      }

      // ── Build RFC 5322 buffer ─────────────────────────────────────────────
      // Either from a structured message (web client path, v3.17.30+)
      // or from base64 raw data (SMTP submission path, clients).
      let buffer: Buffer;
      if (job.data.message) {
        buffer = await buildRawFromMessage(job.data.message);
        log.debug({ jobId: job.id }, 'RFC 5322 buffer built from structured message');
      } else if (job.data.rawMessage) {
        buffer = Buffer.from(job.data.rawMessage, 'base64');
        log.debug({ jobId: job.id }, 'RFC 5322 buffer decoded from base64 raw data');
      } else {
        throw new UnrecoverableError('OutboundJob without message and rawMessage — invalid job');
      }

      // 9.4 review: a held message (scheduled send, undo hold, FUTURERELEASE) is
      // sent only while its sender still has the rights it was queued with.
      if (needsSendTimeSenderCheck(job)) {
        const refused = await refuseRevokedSender(job, buffer, { ...defaultSendTimeSenderDeps, bounce: defaultOutboundDeps.bounce, hostname: defaultOutboundDeps.hostname });
        if (refused) {
          log.warn({ jobId: job.id, from, userId: senderUserId, reason: refused.message }, 'Held message not sent — sender rights revoked');
          throw withAttemptTrace(refused, trace, rawSubjectAndId(buffer).messageId);
        }
      }

      // 9.4: send as / on behalf of a Shared Mailbox → audit + its Sent copy
      // (the unsigned original, like the sender's own copy).
      await runForeignSendOnce(job, buffer);

      // ── Phase 9: S/MIME Auto-Sign / Auto-Encrypt ──────────────────────────
      if (senderUserId) {
        const settings = await prisma.smimeSettings.findUnique({
          where: { userId: senderUserId },
        });
        // 10.10.6: the trace reports what really happened — sign/encrypt return the
        // message unchanged when they cannot run (no key), which used to read "ok"
        let signed = false;
        let encrypted = false;
        if (settings?.autoSign) {
          const out = Buffer.from(await signMessageForUser(buffer, senderUserId));
          signed = !out.equals(buffer);
          buffer = out;
        }
        if (settings?.autoEncrypt) {
          const out = to.length === 1 ? Buffer.from(await encryptMessageForRecipient(buffer, to[0]!)) : buffer;
          encrypted = !out.equals(buffer);
          buffer = out;
        }
        if (settings?.autoSign || settings?.autoEncrypt) {
          const missed = (settings.autoSign && !signed) || (settings.autoEncrypt && !encrypted);
          trace.add('smime', missed ? 'warn' : 'ok', { signed, encrypted });
          if (missed) log.warn({ jobId: job.id, signed, encrypted }, 'S/MIME requested but not applied — sent as is');
        }
      }

      const headerMessageId = rawSubjectAndId(buffer).messageId ?? job.data.message?.messageId ?? undefined;
      let summary: DeliverySummary;
      try {
        summary = await deliverOutboundJob(job, buffer, defaultOutboundDeps, trace);
      } catch (err) {
        throw withAttemptTrace(err, trace, headerMessageId);
      }

      // ── MAIL_FLOW log ─────────────────────────────────────────────────────
      const subjectOf = job.data.message?.subject ?? rawSubjectAndId(buffer).subject;
      void recordMailFlow({
        service:      'smtp-server',
        message:      `Delivered: ${from} → ${summary.delivered.join(', ')}`,
        ...(job.data.senderUserId ? { userId: job.data.senderUserId } : {}),
        direction:    'OUTBOUND',
        status:       'DELIVERED',
        envelopeFrom: from,
        recipients:   summary.delivered,
        headerFrom:   headerFromAddress(buffer),
        subject:      subjectOf,
        messageId:    headerMessageId ?? null,
        size:         buffer.length,
        // 10.2 message trace: correlation keys + what this attempt did
        queueId:      job.data.messageId,
        ...(job.id ? { jobId: String(job.id) } : {}),
        attempt:      job.attemptsMade + 1,
        tls:          tlsOfStages(trace.stages()),
        traceId:      job.data.traceId,
        trace:        trace.toJSON(),
        extra: {
          localRcpts:    summary.local.join(', '),
          externalRcpts: summary.external.join(', '),
          bouncedRcpts:  summary.bounced.join(', '),
        },
      });

      log.info({ jobId: job.id, to }, 'Message delivered');

      // Schedule-send: set status to SENT so the banner in the MWA disappears
      if (job.id) {
        await prisma.message.updateMany({
          where: { scheduledJobId: job.id, scheduledStatus: 'PENDING' },
          data:  { scheduledStatus: 'SENT' },
        }).catch((e: unknown) => log.warn({ err: e }, 'scheduledStatus=SENT update failed'));
      }
    },
    {
      connection: createBullMqConnection(), // maxRetriesPerRequest: null (required by BullMQ)
      concurrency: 10,
      // v8.1: retries until outboundRetentionHours (1 / 5 / 15 / every 30 min, capped at the expiry)
      settings: { backoffStrategy: outboundBackoffStrategy },
    },
  );

  // ── MinIO cleanup after completion ────────────────────────────────────────
  worker.on('completed', (job) => {
    log.info({ jobId: job.id }, 'Delivery completed');
    if (job.data.message?.attachments.length) {
      void cleanupMinioAttachments(job.data.message).catch(
        (e: unknown) => log.warn({ err: e, jobId: job.id }, 'MinIO cleanup failed')
      );
    }
  });

  worker.on('failed', (job, err) => {
    if (!job?.data) {
      log.error({ jobId: job?.id, err }, 'Delivery failed (no job data)');
      return;
    }
    handleFailedJob(job, err, defaultOutboundDeps);
  });

  // QueueSettings retention: periodic cleaner (completed + auto-flushed dead letters)
  const stopMaintenance = startQueueMaintenance(getOutboundQueue());
  worker.on('closed', stopMaintenance);

  return worker;
}

/**
 * BullMQ `failed` event — emitted after EVERY failed attempt (after
 * moveToFailed, so retry decisions are already made: a `job.discard()` here
 * would be too late). Permanent per-recipient failures were bounced inside the
 * processor; here only the final give-up bounces the still-open recipients.
 */
export function handleFailedJob(
  job: Pick<OutboundJobLike, 'id' | 'data' | 'attemptsMade' | 'opts'> & { updateData?: OutboundJobLike['updateData'] },
  err: Error,
  deps: Pick<OutboundDeps, 'bounce' | 'hostname'> & { deadLetter?: typeof notifyDeadLetter },
): { final: boolean; bounced: string[] } {
  const deadLetter = deps.deadLetter ?? notifyDeadLetter;
  const attemptsMax = job.opts.attempts ?? 10;
  const { code: smtpCode } = extractSmtpCode(err);
  const unrecoverable = err instanceof UnrecoverableError || err?.name === 'UnrecoverableError';
  const final = unrecoverable || job.attemptsMade >= attemptsMax;

  log.error(
    { jobId: job.id, err, smtpCode, final, attempt: job.attemptsMade },
    final ? 'Delivery permanently failed' : 'Delivery temporarily failed (will be retried)',
  );

  let bounceList: RecipientFailure[] = [];
  if (final) {
    // The sent copy leaves "PENDING" (undo hold / schedule-send), else the webmail shows it as still scheduled
    if (job.id) {
      const jobId = String(job.id);
      void (async () => {
        await prisma.message.updateMany({ where: { scheduledJobId: jobId, scheduledStatus: 'PENDING' }, data: { scheduledStatus: 'FAILED' } });
      })().catch((e: unknown) => log.warn({ err: e, jobId }, 'scheduledStatus=FAILED update failed'));
    }
    // Attachments stay: the admin "Retry" of a dead letter needs them. Deleted when the
    // dead letter is removed (admin delete/flush, dead-letter cleaner), else the expiry rule.
    // QueueSettings.notifyOnDeadLetter → notice to the admins (throttled)
    void deadLetter({
      jobId:    String(job.id ?? ''),
      from:     job.data.from,
      to:       job.data.to,
      subject:  job.data.message?.subject ?? '',
      reason:   err.message,
      smtpCode,
      attempts: job.attemptsMade,
    }).catch((e: unknown) => log.warn({ err: e, jobId: job.id }, 'Dead-letter notification failed'));

    // RFC 5321 §6.1: the message was accepted (250) → the sender MUST be
    // notified, also when it is external. Exactly once: only on give-up and
    // only for recipients that were not delivered or bounced before.
    bounceList = finalBounceRecipients(job.data, err);
    if (bounceList.length > 0) {
      const list = bounceList;
      // v8.1: RET/ENVID/NOTIFY/ORCPT honoured; SMTP-path jobs return the original (headers by default).
      const originalRaw = job.data.rawMessage ? Buffer.from(job.data.rawMessage, 'base64') : undefined;
      const original = originalRaw ? rawSubjectAndId(originalRaw) : { subject: '', messageId: null };
      // Recorded BEFORE the NDR is sent (at most once): an admin "Retry" of
      // this dead letter tries these recipients again, but never sends them
      // a second final NDR.
      const data: OutboundJob = {
        ...job.data,
        finalNdrRcpts: [...new Set([...(job.data.finalNdrRcpts ?? []), ...list.map((f) => f.rcpt)])],
      };
      job.data = data;
      void (async () => {
        try {
          if (job.updateData) await job.updateData(data);
        } catch (e) {
          log.warn({ err: e, jobId: job.id }, 'Recording bounced recipients failed');
        }
        try {
          await deps.bounce({
            ...(job.data.dsn ? { dsn: job.data.dsn } : {}),
            ...(originalRaw ? { originalRaw } : {}),
            originalFrom:      job.data.from,
            originalTo:        list.map((f) => f.rcpt),
            originalSubject:   job.data.message?.subject ?? original.subject,
            originalMessageId: job.data.message?.messageId ?? original.messageId,
            failureReason:     err.message,
            smtpCode,
            serverHostname:    await deps.hostname(),
            recipients:        list.map((f) => ({ rcpt: f.rcpt, status: f.status, diagnostic: f.message, remote: f.code !== null })),
            deliverExternal:   job.data.ruleRedirect !== true, // redirect rule: no backscatter
          });
        } catch (dsnErr) {
          log.error({ err: dsnErr, jobId: job.id }, 'DSN generation failed');
        }
      })();
    }
  }

  // 10.2 message trace: what this attempt did (remembered by the processor) + the outcome.
  const attempt = attemptTraceOf(err);
  const trace = createTraceRecorder(attempt?.stages ?? []);
  if (final && bounceList.length > 0) {
    trace.add('dsn', 'info', { action: 'failed', to: job.data.from ? [job.data.from] : [], about: bounceList.map((f) => f.rcpt) });
  }
  trace.add('queue-result', final ? 'fail' : 'warn', {
    final,
    reason: err.message,
    ...(smtpCode !== null ? { code: smtpCode } : {}),
    attempts: job.attemptsMade,
    maxAttempts: attemptsMax,
  });

  void recordMailFlow({
    service:      'smtp-server',
    level:        final ? 'ERROR' : 'WARN',
    message:      `${final ? 'Failed' : 'Deferred'}: ${job.data.from} → ${job.data.to.join(', ')}${smtpCode ? ` [${smtpCode}]` : ''}`,
    ...(job.data.senderUserId ? { userId: job.data.senderUserId } : {}),
    direction:    'OUTBOUND',
    status:       final ? 'REJECTED' : 'DEFERRED',
    envelopeFrom: job.data.from,
    recipients:   job.data.to,
    subject:      job.data.message?.subject ?? '',
    messageId:    attempt?.headerMessageId ?? job.data.message?.messageId ?? null,
    reason:       err.message,
    smtpCode,
    queueId:      job.data.messageId,
    ...(job.id ? { jobId: String(job.id) } : {}),
    attempt:      job.attemptsMade,
    tls:          tlsOfStages(trace.stages()),
    traceId:      job.data.traceId,
    trace:        trace.toJSON(),
  });

  return { final, bounced: bounceList.map((f) => f.rcpt) };
}
