/**
 * Inbound SMTP Handlers — Port 25
 *
 * - onConnect: DNSBL / rate-limit check via security-filter
 * - onMailFrom: accept all senders (Port 25 — inter-MTA relay)
 * - onRcptTo: verify recipient exists (User / SharedMailbox / alias)
 * - onMessage: content scan → quarantine or store for each expanded recipient
 */

import { createLogger } from '@coremail/core';
import {
  prisma, stripHeaders, INTERNAL_MAIL_HEADERS, checkReceiveQuotaForAddress, recipientSenderRefusal, mailFlowForRecipient,
  deliveryRefusal, headerFromAddress, createTraceRecorder, recordMailFlow, recordSmtpRejection, newTraceId,
  type SenderAuth, type DeliveryFacts, type MailFlowSettings,
} from '@coremail/storage';
import { filterDecisionStage, sessionStages, contentFilterStages, aliasStage } from '../handlers/trace-stages.js';
import type { TraceNoteSink } from '../core/types.js';
import { notifyLocalOutcomes } from '../handlers/local-notify.js';
import crypto from 'crypto';
import { storeInboundMessage, toLocalOutcome } from '../handlers/message.js';
import { quarantineMessage } from '../handlers/quarantine.js';
import { virusScanHeaderLine } from './virus-scan-header.js';
import { spamHeaderLines, SPAM_HEADER_PATTERNS } from './spam-header.js';
import { expandRecipientsWithOrigins, isPostmasterAddress, canonicalRecipient, isLocalDomainAddress } from '../handlers/expand.js';
import { BARE_POSTMASTER, type SmtpHandlers, type AuthUser, type MessageMeta, type SmtpRejectInfo } from '../core/types.js';
import {
  buildReceivedHeader, countReceived, prependHeader, MAX_RECEIVED_HOPS, stripOwnAuthResults, sanitizeAuthHeaders,
} from '../handlers/trace.js';
import { deliverOnce, deliveryKey, redisDeliveryLedger } from '../handlers/delivery.js';
import {
  callConnectionFilter,
  connectionAllowed,
  dataStageGreylistReply,
  rcptReplyForDecision,
  callContentFilter,
  CONTENT_FILTER_MAX_BYTES,
  type ConnectionFilterDecision,
  type ContentFilterResult,
} from './connection-filter.js';

const log = createLogger('smtp:inbound');

/** Base URL of the security-filter (connection and content stages). */
export const SECURITY_FILTER_URL =
  process.env['SECURITY_FILTER_URL'] ?? 'http://security-filter:3002';

// ── RFC 822 lightweight header extraction (regex, no full parse) ──────────────
function extractRawHeaders(raw: Buffer): { subject: string; messageId: string } {
  const end = raw.indexOf('\r\n\r\n');
  // UTF-8 header fields (RFC 6532, SMTPUTF8 mail) are decoded as UTF-8.
  const text = raw.slice(0, end > 0 ? end : Math.min(raw.length, 8192)).toString('utf8');
  const subjectMatch = /^Subject:\s*(.+?)(?=\r?\n\S|\r?\n\r?\n|$)/im.exec(text);
  const msgIdMatch   = /^Message-ID:\s*([^\r\n]+)/im.exec(text);
  return {
    subject:   (subjectMatch?.[1] ?? '').replace(/\r?\n[ \t]/g, ' ').trim(),
    messageId: (msgIdMatch?.[1] ?? '').trim(),
  };
}

/** JSON with every non-ASCII character \u-escaped (safe as an HTTP header value). */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// ── onConnect ─────────────────────────────────────────────────────────────────

// At connect time only the client IP is known → IP-based checks only
// (DNSBL/DNSWL, GeoIP). Greylisting needs the full triple and runs at RCPT TO.
async function onConnect(ip: string, note?: TraceNoteSink): Promise<boolean> {
  const at = new Date();
  const decision = await callConnectionFilter(SECURITY_FILTER_URL, { stage: 'connect', senderIp: ip });
  note?.(filterDecisionStage('connection-check', decision, { at, ms: Date.now() - at.getTime() }));
  if (decision.kind === 'unavailable') {
    log.error({ ip, detail: decision.detail }, 'Security filter unavailable (connect stage) — failing open');
  } else if (decision.kind === 'block') {
    log.info({ ip, action: decision.action, reason: decision.reason }, 'Inbound connection blocked');
    // 10.13: pre-queue rejection log (the session answers 421 4.7.1 Access denied)
    recordSmtpRejection({ stage: 'connect', reason: 'connect-block', reply: `421 4.7.1 Access denied: ${decision.reason}`, ip });
  }
  return connectionAllowed(decision);
}

/**
 * 10.13: messages whose content-filter rejection already wrote a MAIL_FLOW
 * REJECTED row (by correlation id) — the session's DATA report for them is not
 * recorded a second time. Bounded: an id the session never reports ages out.
 */
const mailFlowRejected = new Set<string>();
function markMailFlowRejected(traceId: string): void {
  if (mailFlowRejected.size >= 1000) mailFlowRejected.delete(mailFlowRejected.values().next().value as string);
  mailFlowRejected.add(traceId);
}

/** 10.13: every refused MAIL / RCPT / message of a port-25 session → pre-queue rejection log. */
function onReject(r: SmtpRejectInfo): void {
  if (r.stage === 'data' && r.traceId && mailFlowRejected.delete(r.traceId)) return;
  recordSmtpRejection({
    stage: r.stage, reply: r.reply, ip: r.ip, helo: r.helo,
    ...(r.from !== undefined ? { from: r.from } : {}),
    ...(r.recipients ? { recipients: r.recipients } : {}),
    ...(r.traceId ? { traceId: r.traceId } : {}),
  });
}

async function greylistDecision(ip: string, from: string, rcpt: string, note?: TraceNoteSink): Promise<ConnectionFilterDecision> {
  // Addresses keep the case of their local-part (RFC 5321 §2.4) — the greylist
  // triple is case-insensitive.
  const at = new Date();
  const decision = await callConnectionFilter(SECURITY_FILTER_URL, {
    stage: 'rcpt', senderIp: ip, mailFrom: from.toLowerCase(), rcptTo: rcpt.toLowerCase(),
  });
  note?.(filterDecisionStage('recipient-check', decision, { at, ms: Date.now() - at.getTime(), recipient: rcpt }));
  if (decision.kind === 'unavailable') {
    log.error({ ip, from, rcpt, detail: decision.detail }, 'Security filter unavailable (greylisting) — failing open');
  } else if (decision.kind === 'block') {
    log.info({ ip, from, rcpt, action: decision.action, reason: decision.reason }, 'Recipient deferred/rejected by connection filter');
  }
  return decision;
}

// ── onMailFrom ────────────────────────────────────────────────────────────────

async function onMailFrom(
  _from: string,
  _ip: string,
  _authUser: AuthUser | null,
): Promise<string | null> {
  // Port 25: accept all senders (inter-MTA relay)
  return null;
}

// ── onRcptTo ──────────────────────────────────────────────────────────────────

async function onRcptTo(
  to: string,
  from: string,
  authUser: AuthUser | null,
  ip?: string,
  note?: TraceNoteSink,
): Promise<string | null> {
  try {
    // Local delivery can be disabled globally via SmtpSettings.localDeliveryEnabled.
    // Reject with 5.7.1 (prohibited) so the external MTA stops delivering.
    const settings = await prisma.smtpSettings.findUnique({
      where: { id: 'singleton' }, select: { localDeliveryEnabled: true },
    });
    if (settings && settings.localDeliveryEnabled === false) {
      return '5.7.1 Local delivery is disabled by administrator';
    }
    // v8.1: an IDN domain matches the local domain in either spelling.
    const canonical = await canonicalRecipient(to);
    const exists = await verifyRecipient(canonical);
    if (!exists) return '5.1.1 User unknown';
    // v8.1: ProhibitSendReceiveQuota — refuse at RCPT TO (cached usage, no
    // mailbox scan): 552 5.2.2, or 452 4.2.2 per QUOTA_FULL_PERMANENT.
    const full = await checkReceiveQuotaForAddress(canonical);
    if (full) return full;
    // 9.4: accept-only-from / reject-from of the recipient's mailbox (envelope
    // sender; header From: and size are checked at DATA / delivery).
    const refused = await recipientSenderRefusal(canonical, from || null);
    if (refused) return refused;
  } catch (err) {
    log.error({ err, to }, 'verifyRecipient error');
    return '4.3.0 Temporary failure';
  }

  // Greylisting with the real (IP, MAIL FROM, RCPT TO) triple — only for
  // existing recipients, never for authenticated sessions.
  if (ip && !authUser) {
    return rcptReplyForDecision(await greylistDecision(ip, from, to, note));
  }
  return null;
}

// ── onMessage ─────────────────────────────────────────────────────────────────

/**
 * Pure: the stored copy of a scanned port-25 message — sender X-Spam-* / X-Rspamd-*
 * removed (after authentication, so DKIM saw the original), then our own verdict
 * headers prepended.
 */
export function deliveredCopy(raw: Buffer, filterResult: ContentFilterResult, hostname: string): Buffer {
  // RFC 8601: our verdict travels with the stored message.
  const ours = (filterResult.authHeaders ? sanitizeAuthHeaders(filterResult.authHeaders) : '')
    // Not scanned clean by ClamAV (infected+pass, suspicious, too large, scanner error).
    + (filterResult.virusScan ? virusScanHeaderLine(filterResult.virusScan, hostname) : '')
    // X-Spam-Status / X-Spam-Score (+ X-Rspamd-*) per rspamdAddSpamHeader / rspamdExtendedHeaders.
    + (filterResult.spamReport ? spamHeaderLines(filterResult.spamReport) : '');
  const clean = stripHeaders(raw, SPAM_HEADER_PATTERNS);
  return ours ? prependHeader(clean, ours) : clean;
}

async function onMessage(
  receivedRaw: Buffer,
  from: string,
  to: string[],
  authUser: AuthUser | null,
  ip: string,
  meta?: MessageMeta,
): Promise<void> {
  const hostname = meta?.hostname ?? (process.env['SMTP_HOSTNAME']?.trim() || 'mail.localhost');
  // 10.13: the message's correlation id (filter, store, rule forwards, MAIL_FLOW rows)
  const traceId = meta?.traceId ?? newTraceId();
  // Internal CoreMail headers (storage INTERNAL_MAIL_HEADERS: rule-forward loop,
  // virus-scan verdict, quarantine-release trace, …) are never accepted
  // from outside — strip them before filtering, quarantine or delivery. Same
  // for Authentication-Results fields carrying our authserv-id (RFC 8601 §5).
  // Sender X-Spam-* / X-Rspamd-* stay for the scan (a DKIM signature may cover
  // them) and are removed from the delivered copy only (deliveredCopy).
  const stripped = stripOwnAuthResults(stripHeaders(receivedRaw, INTERNAL_MAIL_HEADERS), hostname);

  // RFC 5321 §6.3: loop detection by hop count.
  if (countReceived(stripped) > MAX_RECEIVED_HOPS) {
    throw new Error('554 5.4.6 Too many hops - mail loop detected');
  }

  // 10.10.2: port 25 never relays. A recipient outside the active local domains is
  // a device-relay transaction whose approval expired (or was evicted), or a domain
  // deactivated since RCPT: 451, so the retry goes through RCPT (and its checks) again.
  for (const rcpt of to) {
    if (rcpt.includes('@') && !(await isLocalDomainAddress(rcpt))) throw new Error('451 4.7.1 Recipient not local any more - try again');
  }

  // 0. Greylisting fallback for callers that do not pass the session data
  //    (SmtpSession always passes `meta` and the client IP to onRcptTo, where
  //    greylisting runs).
  if (!meta && !authUser) {
    const decisions = await Promise.all(to.map((rcpt) => greylistDecision(ip, from, rcpt)));
    const reply = dataStageGreylistReply(decisions);
    if (reply) throw new Error(reply);
  }

  // RFC 5321 §4.4: every SMTP server that receives a message inserts a
  // Received: trace field (`for` only with a single recipient, §7.2).
  const raw = meta ? prependHeader(stripped, buildReceivedHeader({ ip, meta, recipients: to })) : stripped;

  // The content filter cannot inspect larger bodies — never deliver unscanned
  // and never defer forever (an over-limit 413 would repeat on every retry).
  if (raw.length > CONTENT_FILTER_MAX_BYTES) {
    throw new Error('552 5.3.4 Message too big for content inspection');
  }

  // 10.2 message trace: session facts + connect/RCPT verdicts, then every stage below.
  const trace = createTraceRecorder(sessionStages(ip, meta));

  // 1. Full content scan (SPF/DKIM/DMARC, blacklist, ClamAV, rspamd)
  // The real SMTP session: SPF/DMARC and rspamd evaluate MAIL FROM, HELO and IP.
  // ASCII-only JSON: an HTTP header value cannot carry raw UTF-8
  // (SMTPUTF8 addresses) — non-ASCII characters are \u-escaped.
  const filterStart = new Date();
  const verdict = await callContentFilter(SECURITY_FILTER_URL, '/check/content', raw, asciiJson(filterContext({
    senderIp: ip,
    mailFrom: from,
    rcpts: to,
    hostname,
    ...(meta?.helo ? { helo: meta.helo } : {}),
    ...(authUser ? { authUser: authUser.email } : {}),
    traceId,
  })));
  if (verdict.kind === 'unavailable') {
    log.error({ from, detail: verdict.detail }, 'Content filter answer invalid — message deferred');
    throw new Error('451 4.7.1 Content filter temporarily unavailable, try again later');
  }
  const filterResult = verdict.result;
  trace.push(...contentFilterStages(filterResult, { at: filterStart, ms: Date.now() - filterStart.getTime() }));

  log.info(
    { action: filterResult.action, from, score: filterResult.spamScore },
    'Content check result',
  );

  if (filterResult.action === 'reject') {
    const headers = extractRawHeaders(raw);
    trace.add('delivery', 'fail', { outcome: 'rejected', reply: `550 5.7.1 ${filterResult.reason ?? 'Message rejected'}` });
    void recordMailFlow({
      service: 'smtp-server', level: 'WARN', message: `Rejected: ${from} → ${to[0] ?? ''}`,
      direction: 'INBOUND', status: 'REJECTED', envelopeFrom: from, recipients: to,
      headerFrom: headerFromAddress(raw), subject: headers.subject, messageId: headers.messageId,
      size: raw.length, ...(filterResult.spamScore !== undefined ? { spamScore: filterResult.spamScore } : {}),
      reason: filterResult.reason ?? 'Message rejected', clientIp: ip, traceId, trace: trace.toJSON(),
    });
    markMailFlowRejected(traceId);
    throw new Error(`550 5.7.1 ${filterResult.reason ?? 'Message rejected'}`);
  }

  if (filterResult.action === 'defer') {
    // e.g. ClamAV unavailable with clamavBlockOnFailure — sender retries later
    throw new Error(`451 4.7.1 ${filterResult.reason ?? 'Temporary content filter failure'}`);
  }

  const delivered = deliveredCopy(raw, filterResult, hostname);
  const senderAuth: SenderAuth = authUser
    ? { authenticatedSender: from }
    : { verifiedDomains: filterResult.verifiedDomains ?? [] };

  if (filterResult.action === 'quarantine') {
    await quarantineMessage({
      raw: delivered,
      from,
      recipients: to,
      reason:     filterResult.virusName ? 'VIRUS' : 'SPAM',
      details:    {
        source: 'content-filter',
        ...(filterResult.virusName ? { virusName: filterResult.virusName } : {}),
        ...(filterResult.reason ? { filterReason: filterResult.reason } : {}),
      },
      ...(filterResult.spamScore !== undefined ? { spamScore: filterResult.spamScore } : {}),
      trace: trace.stages(),
      traceId,
    });
    return;
  }

  // 2. Expand distribution groups → individual delivery addresses
  //    (IDN domains are mapped onto the configured spelling — v8.1).
  const { targets: deliveryAddresses, origins } = await expandRecipientsWithOrigins(to);
  const aliases = aliasStage(origins);
  if (aliases) trace.push(aliases);

  // 3. Aliases only point at local mailboxes, so every target is local (10.10.2).
  const localDeliveries = deliveryAddresses;
  const externalDeliveries: string[] = [];
  const dsn = meta?.envelope?.dsn;

  // 9.4: when the mailbox restrictions (header From:, receive size) of EVERY
  // recipient refuse the message, the DATA reply refuses it (no NDR). Mixed
  // transactions are delivered; refused recipients get an NDR from the store.
  const dataRefusal = await refusalForAllRecipients(localDeliveries, externalDeliveries, {
    envelopeFrom: from || null, headerFrom: headerFromAddress(delivered), sizeBytes: delivered.length,
  });
  if (dataRefusal) throw new Error(dataRefusal);

  // 3. Local storage + external forwarding. 250 only when every part is done;
  //    a failure answers 451 and the retry skips what was already delivered
  //    (RFC 5321 §6.1 — neither lost nor duplicated mail).
  const txKey = deliveryKey(from, receivedRaw);
  const { outcomes } = await deliverOnce(txKey, localDeliveries, externalDeliveries, {
    ledger: redisDeliveryLedger,
    storeLocal: async (rcpt, attemptKey) => {
      const result = await storeInboundMessage(delivered, {
        fromAddr: from,
        rcptTo: rcpt,
        deliveryKey: attemptKey,
        toJunk: filterResult.junkFolder ?? false,
        senderAuth,
        ...(filterResult.spamScore !== undefined ? { spamScore: filterResult.spamScore } : {}),
        trace: trace.stages(),
        traceId,
      });
      return toLocalOutcome(result);
    },
    enqueueExternal: async () => { throw new Error('451 4.3.0 Port 25 does not relay'); },
  });

  // 4. RFC 3461 NOTIFY=SUCCESS: "delivered" DSN for the local recipients as
  //    addressed — only for an authenticated MAIL FROM domain and with RET=HDRS
  //    on port 25 (backscatter), never for mail filed as junk.
  // 5. NDRs for recipients gone (5.1.1) or over quota (5.2.2) at delivery time
  //    — including those an earlier, failed attempt recorded in the ledger.
  await notifyLocalOutcomes({
    from, originals: to, origins, outcomes, dsn, hostname,
    deliveredRaw: delivered, ndrRaw: raw,
    noSuccess: filterResult.junkFolder ?? false,
    ...(authUser ? {} : { unauthenticated: { senderAuth } }),
  });
}


/**
 * The DATA-stage refusal when the mail flow policy of every local delivery
 * target refuses the message and there is no external target; null otherwise
 * (then each refused target is handled by the store → NDR). Targets without a
 * policy-bearing mailbox (postmaster) count as accepting.
 */
export async function refusalForAllRecipients(
  local: readonly string[],
  external: readonly string[],
  facts: DeliveryFacts,
  lookup: (rcpt: string) => Promise<{ policy: MailFlowSettings } | null> = mailFlowForRecipient,
): Promise<string | null> {
  if (local.length === 0 || external.length > 0) return null;
  let first: string | null = null;
  for (const rcpt of local) {
    const found = await lookup(rcpt);
    const refusal = found ? deliveryRefusal(found.policy, facts) : null;
    if (!refusal) return null;
    first ??= refusal;
  }
  return first;
}

/** Most recipients listed in X-Filter-Context (HTTP header size limit, 16 KB). */
export const FILTER_CONTEXT_MAX_RCPTS = 100;

/**
 * Pure: the content-filter context. At most FILTER_CONTEXT_MAX_RCPTS recipients
 * are listed (`rcptCount` carries the total) — a long list would exceed the
 * HTTP header limit (431) and defer the message forever.
 */
export function filterContext(c: {
  senderIp: string; mailFrom: string; rcpts: string[]; hostname: string; helo?: string; authUser?: string; traceId?: string;
}): Record<string, unknown> {
  const capped = c.rcpts.length > FILTER_CONTEXT_MAX_RCPTS;
  return {
    senderIp: c.senderIp,
    mailFrom: c.mailFrom,
    rcptTo: c.rcpts[0] ?? '',
    rcpts: capped ? c.rcpts.slice(0, FILTER_CONTEXT_MAX_RCPTS) : c.rcpts,
    ...(capped ? { rcptCount: c.rcpts.length } : {}),
    hostname: c.hostname,
    ...(c.helo ? { helo: c.helo } : {}),
    ...(c.authUser ? { authUser: c.authUser } : {}),
    // 10.13: correlation id, logged with the filter verdict
    ...(c.traceId ? { traceId: c.traceId } : {}),
  };
}

// ── Exported handler object ───────────────────────────────────────────────────

export const inboundHandlers: SmtpHandlers = {
  onConnect,
  onMailFrom,
  onRcptTo,
  onMessage,
  onReject,
};

// ── Helper: verifyRecipient ───────────────────────────────────────────────────

export async function verifyRecipient(rcptTo: string): Promise<boolean> {
  const email = rcptTo.toLowerCase();
  // RFC 5321 §4.5.1: <Postmaster> MUST be accepted.
  if (email === BARE_POSTMASTER) return true;
  const domain = email.slice(email.lastIndexOf('@') + 1);
  if (!email.includes('@') || !domain) return false;

  // postmaster@<local domain> MUST be accepted even without a mailbox of that
  // name — expandRecipients delivers it to an administrator.
  // 10.10.2: only active local domains receive (a deactivated domain's users stay active)
  if (!(await isLocalDomainAddress(email))) return false;
  // postmaster@<local domain> MUST be accepted even without a mailbox of that name
  if (isPostmasterAddress(email)) return true;

  const [user, sharedMailbox, alias] = await Promise.all([
    prisma.user.findFirst({ where: { email, active: true }, select: { id: true } }),
    prisma.sharedMailbox.findFirst({ where: { email, active: true }, select: { id: true } }),
    // v5.6.1: distributionGroup lookup removed; 10.0: resource (room) mailbox lookup
    // removed — mail to a former room address is refused with 550 5.1.1
    // Alias must be active and the target must be active as well
    prisma.emailAlias.findFirst({
      where: {
        address: email,
        active: true,
        OR: [
          { targetUser:   { active: true } },
          { targetShared: { active: true } },
        ],
      },
      select: { id: true },
    }),
  ]);

  return !!(user ?? sharedMailbox ?? alias);
}

// The expandRecipients helper was moved to handlers/expand.ts so it can also be
// used by the outbound queue worker and the submission handler
// (local delivery needs alias resolution BEFORE storeInboundMessage).
