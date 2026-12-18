/**
 * 10.13: the one writer and the one reader of MAIL_FLOW rows (SystemLog,
 * category MAIL_FLOW — the message trace data).
 *
 * Rows written since 10.13 carry an ECS-like metadata schema (`schema: 2`):
 *  - `envelope.from`        envelope sender (MAIL FROM), separate from
 *  - `email.from.address[]` the header From: address,
 *  - `email.to.address[]`   recipients as an array (never a comma string),
 *  - `email.message_id`     the RFC 5322 Message-ID — the only meaning of a
 *                           message id; the stored copy is `email.local_id`,
 *                           queue tracking ids are `queue.id` / `queue.ids`,
 *  - `size`, `spamScore`, `smtp.code` as numbers, outbound `tls.version` /
 *    `tls.cipher`, `trace` = the processing stages plus `trace.id`, the
 *    message's correlation id (internal; never written into a mail header).
 * Older rows (flat strings: sender, recipient "a, b", messageId that is
 * sometimes a queue id, size "123") stay as they are; mailFlowView() reads
 * both shapes into one flat view (message trace, log viewer, exports).
 *
 * Every row is also handed to the log forwarder (category `mailflow`).
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '@coremail/core';
import { prisma } from './prisma/index.js';
import { emitLogEvent } from './log-forwarding/index.js';
import { TRACE_ID_RE, type MessageTrace } from './message-trace.js';
import { findBodyStart, parseHeaderFields } from './mime/tree.js';
import { headerFromAddress } from './mail-flow.js';

const log = createLogger('mail-flow-log');

export const MAIL_FLOW_CATEGORY = 'MAIL_FLOW';
export const MAIL_FLOW_SCHEMA = 2;

/** Pure: Message-ID, Subject and header From of a raw message (for MAIL_FLOW rows of raw submissions). */
export function rawHeaderFacts(raw: Buffer): { messageId: string | null; subject: string; headerFrom: string | null } {
  const s = raw.subarray(0, Math.min(raw.length, 256 * 1024)).toString('utf8');
  const fields = parseHeaderFields(s, 0, findBodyStart(s, 0, s.length));
  const value = (name: string): string | undefined =>
    fields.find((f) => f.name.toLowerCase() === name)?.value.replace(/\r?\n[ \t]+/g, ' ').trim();
  return { messageId: value('message-id') || null, subject: value('subject') ?? '', headerFrom: headerFromAddress(raw) };
}

/** A new correlation id for one message (SMTP DATA, or a submit that enters the queue). */
export function newTraceId(): string {
  return randomUUID();
}

/** The id when it has the shape of a correlation id, else undefined. */
export function validTraceId(value: unknown): string | undefined {
  return typeof value === 'string' && TRACE_ID_RE.test(value) ? value : undefined;
}

export type MailFlowExtra = string | number | boolean | string[];

export interface MailFlowRecord {
  service: string;
  level?: 'INFO' | 'WARN' | 'ERROR' | undefined;
  /** One line for the log viewer. */
  message: string;
  direction: 'INBOUND' | 'OUTBOUND';
  /** ACCEPTED | DELIVERED | JUNK | QUARANTINE | REJECTED | DEFERRED */
  status: string;
  /** Envelope sender (MAIL FROM; '' = null sender). */
  envelopeFrom: string;
  /** Recipients this row is about. */
  recipients: readonly string[];
  /** Header From: address, when known. */
  headerFrom?: string | null | undefined;
  subject?: string | null | undefined;
  /** RFC 5322 Message-ID. */
  messageId?: string | null | undefined;
  /** Id of the stored copy (Message row). */
  storedMessageId?: string | undefined;
  /** Queue tracking id of this message / the ids a submission queued. */
  queueId?: string | undefined;
  queueIds?: readonly string[] | undefined;
  jobId?: string | undefined;
  attempt?: number | undefined;
  size?: number | undefined;
  spamScore?: number | undefined;
  reason?: string | undefined;
  smtpCode?: number | null | undefined;
  tls?: { version?: string | undefined; cipher?: string | undefined } | undefined;
  /** Submission protocol (JMAP, MAPI, EAS). */
  protocol?: string | undefined;
  clientIp?: string | undefined;
  traceId?: string | undefined;
  trace?: MessageTrace | undefined;
  userId?: string | undefined;
  /** Writer-specific flat facts (quarantineId, relay, counts …). */
  extra?: Record<string, MailFlowExtra | undefined> | undefined;
}

const addrList = (list: readonly string[] | undefined): string[] =>
  (list ?? []).map((a) => a.trim()).filter(Boolean);
const finite = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n);

/** Pure: the `metadata` of a new MAIL_FLOW row (schema 2). */
export function buildMailFlowMetadata(r: MailFlowRecord): Record<string, unknown> {
  const extra: Record<string, MailFlowExtra> = {};
  for (const [k, v] of Object.entries(r.extra ?? {})) if (v !== undefined) extra[k] = v;
  const traceId = validTraceId(r.traceId) ?? validTraceId(r.trace?.id);
  const queueIds = addrList(r.queueIds);
  return {
    ...extra,
    schema: MAIL_FLOW_SCHEMA,
    direction: r.direction,
    status: r.status,
    ...(r.reason ? { reason: r.reason } : {}),
    envelope: { from: r.envelopeFrom },
    email: {
      ...(r.headerFrom ? { from: { address: [r.headerFrom] } } : {}),
      to: { address: addrList(r.recipients) },
      ...(typeof r.subject === 'string' ? { subject: r.subject } : {}),
      ...(r.messageId ? { message_id: r.messageId } : {}),
      ...(r.storedMessageId ? { local_id: r.storedMessageId } : {}),
    },
    ...(finite(r.size) ? { size: r.size } : {}),
    ...(finite(r.spamScore) ? { spamScore: r.spamScore } : {}),
    ...(finite(r.smtpCode) ? { smtp: { code: r.smtpCode } } : {}),
    ...(r.tls && (r.tls.version || r.tls.cipher)
      ? { tls: { ...(r.tls.version ? { version: r.tls.version } : {}), ...(r.tls.cipher ? { cipher: r.tls.cipher } : {}) } }
      : {}),
    ...(r.queueId || queueIds.length || r.jobId || finite(r.attempt)
      ? {
          queue: {
            ...(r.queueId ? { id: r.queueId } : {}),
            ...(queueIds.length ? { ids: queueIds } : {}),
            ...(r.jobId ? { jobId: r.jobId } : {}),
            ...(finite(r.attempt) ? { attempt: r.attempt } : {}),
          },
        }
      : {}),
    ...(r.protocol ? { protocol: r.protocol } : {}),
    ...(r.clientIp ? { client: { ip: r.clientIp } } : {}),
    ...(r.trace || traceId ? { trace: { v: 1, stages: r.trace?.stages ?? [], ...(traceId ? { id: traceId } : {}) } } : {}),
  };
}

const OUTCOME: Record<string, 'success' | 'failure' | 'unknown'> = {
  ACCEPTED: 'success', DELIVERED: 'success', JUNK: 'success',
  QUARANTINE: 'failure', REJECTED: 'failure', DEFERRED: 'unknown',
};

/** Pure: the forwarded (ECS-style) fields of a MAIL_FLOW row. */
export function mailFlowEventFields(r: MailFlowRecord): Record<string, unknown> {
  const traceId = validTraceId(r.traceId) ?? validTraceId(r.trace?.id);
  return {
    service: { name: r.service },
    email: {
      direction: r.direction === 'INBOUND' ? 'inbound' : 'outbound',
      ...(r.headerFrom ? { from: { address: [r.headerFrom] } } : {}),
      to: { address: addrList(r.recipients) },
      ...(typeof r.subject === 'string' ? { subject: r.subject } : {}),
      ...(r.messageId ? { message_id: r.messageId } : {}),
      ...(r.storedMessageId ? { local_id: r.storedMessageId } : {}),
    },
    smtp: { mail_from: r.envelopeFrom, ...(finite(r.smtpCode) ? { code: r.smtpCode } : {}) },
    event: { reason: r.reason ?? r.status, ...(finite(r.size) ? { size: r.size } : {}) },
    labels: { status: r.status, ...(r.queueId ? { queue_id: r.queueId } : {}), ...(r.protocol ? { protocol: r.protocol } : {}) },
    ...(r.tls && (r.tls.version || r.tls.cipher) ? { tls: { ...(r.tls.version ? { version: r.tls.version } : {}), ...(r.tls.cipher ? { cipher: r.tls.cipher } : {}) } } : {}),
    ...(r.clientIp ? { source: { ip: r.clientIp } } : {}),
    ...(r.userId ? { user: { id: r.userId } } : {}),
    ...(traceId ? { trace: { id: traceId } } : {}),
  };
}

type DbJson = Exclude<Parameters<typeof prisma.systemLog.create>[0]['data']['metadata'], undefined>;

/**
 * Writes one MAIL_FLOW row and forwards it. Fire-and-forget: never throws,
 * never blocks mail; the returned promise is for tests only.
 */
export function recordMailFlow(r: MailFlowRecord): Promise<void> {
  emitLogEvent({ category: 'mailflow', action: `email.${r.status.toLowerCase()}`, outcome: OUTCOME[r.status] ?? 'unknown', fields: mailFlowEventFields(r) });
  return prisma.systemLog.create({
    data: {
      level: r.level ?? 'INFO',
      service: r.service,
      category: MAIL_FLOW_CATEGORY,
      message: r.message,
      ...(r.userId ? { userId: r.userId } : {}),
      ...(r.messageId ? { messageId: r.messageId.slice(0, 998) } : {}),
      metadata: buildMailFlowMetadata(r) as DbJson,
    },
  }).then(() => undefined, (err: unknown) => { log.error({ err, service: r.service }, 'MAIL_FLOW log write failed'); });
}

// ─── Reader ─────────────────────────────────────────────────────────────────

/** One MAIL_FLOW row's metadata in a single flat shape — old and new rows alike. */
export interface MailFlowView {
  schema: 1 | 2;
  direction: string;
  status: string;
  reason: string;
  /** Envelope sender. */
  sender: string;
  /** Header From: ('' for rows written before 10.13). */
  headerFrom: string;
  recipients: string[];
  /** Recipients joined with ", " (display, CSV). */
  recipient: string;
  subject: string;
  /** RFC 5322 Message-ID ('' when unknown). */
  messageId: string;
  storedMessageId: string;
  queueId: string;
  queueIds: string[];
  jobId: string;
  attempt: number | null;
  size: number | null;
  spamScore: number | null;
  smtpCode: number | null;
  tlsVersion: string;
  tlsCipher: string;
  protocol: string;
  traceId: string;
  /** Writer-specific facts (quarantineId, relay, ip, counts …). */
  [extra: string]: unknown;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const s = (v: unknown): string => (typeof v === 'string' ? v : '');
const n = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || v.trim() === '') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};
const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean)
    : typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : [];
const scalar = (v: unknown): boolean =>
  typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))
  || (Array.isArray(v) && v.every((x) => typeof x === 'string'));

const V1_KNOWN = new Set(['sender', 'recipient', 'subject', 'status', 'messageId', 'headerMessageId', 'queueTrackingIds', 'jobId', 'attempt', 'size', 'spamScore', 'smtpCode', 'storedMessageId', 'protocol', 'reason', 'direction', 'trace']);
const V2_KNOWN = new Set(['schema', 'direction', 'status', 'reason', 'envelope', 'email', 'size', 'spamScore', 'smtp', 'tls', 'queue', 'protocol', 'client', 'trace']);

function extrasOf(m: Record<string, unknown>, known: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(m)) if (!known.has(k) && scalar(v)) out[k] = v;
  return out;
}

/** Pure: the flat view of a MAIL_FLOW row's metadata (any schema; garbage → empty fields). */
export function mailFlowView(metadata: unknown): MailFlowView {
  const m = obj(metadata);
  const traceId = validTraceId(obj(m['trace'])['id']) ?? '';
  if (m['schema'] === MAIL_FLOW_SCHEMA) {
    const email = obj(m['email']);
    const queue = obj(m['queue']);
    const tls = obj(m['tls']);
    const recipients = list(obj(email['to'])['address']);
    const clientIp = s(obj(m['client'])['ip']);
    return {
      ...extrasOf(m, V2_KNOWN),
      ...(clientIp ? { ip: clientIp } : {}),
      schema: 2,
      direction: s(m['direction']),
      status: s(m['status']),
      reason: s(m['reason']),
      sender: s(obj(m['envelope'])['from']),
      headerFrom: list(obj(email['from'])['address'])[0] ?? '',
      recipients,
      recipient: recipients.join(', '),
      subject: s(email['subject']),
      messageId: s(email['message_id']),
      storedMessageId: s(email['local_id']),
      queueId: s(queue['id']),
      queueIds: list(queue['ids']),
      jobId: s(queue['jobId']),
      attempt: n(queue['attempt']),
      size: n(m['size']),
      spamScore: n(m['spamScore']),
      smtpCode: n(obj(m['smtp'])['code']),
      tlsVersion: s(tls['version']),
      tlsCipher: s(tls['cipher']),
      protocol: s(m['protocol']),
      traceId,
    };
  }
  // Before 10.13: `messageId` was the Message-ID header on inbound / SMTP rows
  // but the queue tracking id on queue and REST/JMAP/MAPI/EAS rows; a header
  // value has an "@", a tracking id never has.
  const legacyId = s(m['messageId']);
  const recipients = list(m['recipient']);
  return {
    ...extrasOf(m, V1_KNOWN),
    schema: 1,
    direction: s(m['direction']),
    status: s(m['status']),
    reason: s(m['reason']),
    sender: s(m['sender']),
    headerFrom: '',
    recipients,
    recipient: recipients.join(', '),
    subject: s(m['subject']),
    messageId: s(m['headerMessageId']) || (legacyId.includes('@') ? legacyId : ''),
    storedMessageId: s(m['storedMessageId']),
    queueId: legacyId && !legacyId.includes('@') ? legacyId : '',
    queueIds: list(m['queueTrackingIds']),
    jobId: s(m['jobId']),
    attempt: n(m['attempt']),
    size: n(m['size']),
    spamScore: n(m['spamScore']),
    smtpCode: n(m['smtpCode']),
    tlsVersion: '',
    tlsCipher: '',
    protocol: s(m['protocol']),
    traceId,
  };
}
