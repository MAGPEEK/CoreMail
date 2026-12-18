/**
 * 10.13: pre-queue rejections of the inbound SMTP listener (port 25) —
 * connect-time blocks (DNSBL, GeoIP), unknown recipients, greylisting,
 * sender-list / mail-flow refusals, SPF/DMARC and content rejects, size and
 * quota refusals — as compact SystemLog rows (category SMTP_REJECT).
 *
 * SystemLog, not a new table: the rows are short-lived evidence next to the
 * MAIL_FLOW rows, the existing (category, timestamp) index serves the log
 * viewer filter, and the SystemLog retention covers them; no schema change.
 *
 * Bounded so a flood never fills the database: at most
 * SMTP_REJECT_LOG_PER_IP_PER_MIN (20) rows per client IP and
 * SMTP_REJECT_LOG_PER_MIN (600) in total per minute and process; what the
 * budget suppresses is counted and written as one summary row per minute
 * ("N more rejections not stored"). The log forwarder gets the same: the rows
 * within budget and the summary (10.13 review — a flood must not flood the
 * SIEM either). Level INFO: rejections are
 * routine and must not crowd the dashboard's error list.
 */
import { createLogger } from '@coremail/core';
import { prisma } from './prisma/index.js';
import { emitLogEvent } from './log-forwarding/index.js';
import { createMinuteBudget, createSuppressedCounter, envPositiveInt, type SuppressedSummary } from './log-sampler.js';
import { validTraceId } from './mail-flow-log.js';

const log = createLogger('smtp-rejections');

export const SMTP_REJECT_CATEGORY = 'SMTP_REJECT';

export type SmtpRejectStage = 'connect' | 'mail' | 'rcpt' | 'data';
export type SmtpRejectReason =
  | 'connect-block' | 'unknown-recipient' | 'greylisting' | 'sender-refused' | 'sender-auth'
  | 'content' | 'size' | 'quota' | 'policy' | 'loop' | 'too-many-recipients' | 'temporary' | 'other';

export interface SmtpRejection {
  stage: SmtpRejectStage;
  /** Full SMTP reply sent (`550 5.1.1 User unknown`). */
  reply: string;
  ip: string;
  reason?: SmtpRejectReason | undefined;
  from?: string | undefined;
  recipients?: readonly string[] | undefined;
  helo?: string | undefined;
  traceId?: string | undefined;
}

/**
 * Pure: the reason class of a rejection from its stage and reply. Replies
 * carry an enhanced status code (RFC 3463); the class is a coarse filter for
 * the log viewer, the reply text itself is stored too.
 */
export function classifyRejection(stage: SmtpRejectStage, reply: string): SmtpRejectReason {
  const text = reply.toLowerCase();
  const code = /\b([245])\.(\d{1,3})\.(\d{1,3})\b/.exec(reply)?.[0] ?? '';
  if (stage === 'connect') return 'connect-block';
  if (/greylist/.test(text)) return 'greylisting';
  if (code === '5.1.1' || code === '5.1.10') return 'unknown-recipient';
  if (code === '4.5.3' || code === '5.5.3') return 'too-many-recipients';
  if (code === '5.4.6') return 'loop';
  if (/^[45]\.2\.2$/.test(code)) return 'quota';
  if (/^[45]\.(2\.3|3\.4)$/.test(code) || /\b552\b/.test(reply)) return 'size';
  if (/\b(spf|dmarc|dkim)\b|unauthenticated mail/.test(text)) return 'sender-auth';
  if (/sender|not accepted from|blocked|blocklist|blacklist/.test(text)) return 'sender-refused';
  if (stage === 'data' && code === '5.7.1') return 'content';
  if (/^5\.7\.\d+$/.test(code)) return 'policy';
  if (/^4\./.test(code) || /^4\d\d\b/.test(reply)) return 'temporary';
  return 'other';
}

/** Leading 3-digit reply code, if any. */
const replyCode = (reply: string): number | null => {
  const m = /^([245]\d\d)\b/.exec(reply.trim());
  return m ? Number(m[1]) : null;
};

const cap = (v: string, max: number): string => (v.length > max ? `${v.slice(0, max - 1)}…` : v);
const RCPT_CAP = 20;

export interface SmtpRejectionRow {
  level: 'INFO';
  service: string;
  category: string;
  message: string;
  metadata: Record<string, unknown>;
}

/** Pure: the SystemLog row of one rejection. */
export function rejectionRow(r: SmtpRejection): SmtpRejectionRow {
  const reason = r.reason ?? classifyRejection(r.stage, r.reply);
  const rcpts = (r.recipients ?? []).slice(0, RCPT_CAP).map((a) => cap(a, 320));
  const traceId = validTraceId(r.traceId);
  const reply = cap(r.reply.replace(/[\r\n]+/g, ' ').trim(), 300);
  const code = replyCode(reply);
  const who = [r.from !== undefined ? `${r.from || '<>'}` : '', rcpts.length ? `→ ${rcpts.join(', ')}` : ''].filter(Boolean).join(' ');
  return {
    level: 'INFO',
    service: 'smtp-server',
    category: SMTP_REJECT_CATEGORY,
    message: cap(`Rejected at ${r.stage.toUpperCase()} (${reason}) ${r.ip}${who ? ` ${who}` : ''}: ${reply}`, 500),
    metadata: {
      schema: 2,
      stage: r.stage,
      reason,
      reply,
      ...(code !== null ? { smtp: { code } } : {}),
      source: { ip: r.ip },
      ...(r.helo ? { helo: cap(r.helo, 255) } : {}),
      ...(r.from !== undefined ? { envelope: { from: cap(r.from, 320) } } : {}),
      ...(rcpts.length ? { email: { to: { address: rcpts } } } : {}),
      ...((r.recipients?.length ?? 0) > RCPT_CAP ? { rcptCount: r.recipients!.length } : {}),
      ...(traceId ? { trace: { id: traceId } } : {}),
    },
  };
}

/** Pure: the summary row of rejections the budget did not store individually. */
export function suppressedRow(sum: SuppressedSummary): SmtpRejectionRow {
  return {
    level: 'INFO',
    service: 'smtp-server',
    category: SMTP_REJECT_CATEGORY,
    message: `${sum.total} more SMTP rejections not stored individually (rate limit) — top: ${sum.top.map((t) => `${t.key} (${t.count})`).join(', ')}`,
    metadata: { schema: 2, reason: 'suppressed', suppressed: sum.total, from: sum.from, to: sum.to, top: sum.top },
  };
}

export interface SmtpRejectionSink {
  write(row: SmtpRejectionRow): Promise<void>;
}

export interface SmtpRejectionRecorder {
  /** Forwards and stores the rejection when within budget; resolves true when stored. */
  record(r: SmtpRejection): Promise<boolean>;
  /** Writes the summary of suppressed rejections (if any); called once a minute. */
  flush(): Promise<void>;
}

export function createSmtpRejectionRecorder(opts: {
  sink: SmtpRejectionSink;
  perIpPerMinute?: number;
  globalPerMinute?: number;
  now?: () => number;
}): SmtpRejectionRecorder {
  const now = opts.now ?? Date.now;
  const budget = createMinuteBudget({ perKey: opts.perIpPerMinute ?? 20, global: opts.globalPerMinute ?? 600, now });
  const suppressed = createSuppressedCounter(now);
  return {
    async record(r) {
      try {
        // 10.13 review: over budget → only counted (the minute summary is forwarded instead)
        if (!budget.take(r.ip || '-')) { suppressed.add(r.ip || '-'); return false; }
        const row = rejectionRow(r);
        const meta = row.metadata;
        emitLogEvent({
          category: 'mailflow',
          action: `smtp.${r.stage}.rejected`,
          outcome: 'failure',
          at: new Date(now()),
          fields: {
            source: { ip: r.ip },
            event: { reason: meta['reason'] },
            smtp: { reply: meta['reply'], ...(meta['smtp'] ? { code: (meta['smtp'] as { code: number }).code } : {}), ...(r.from !== undefined ? { mail_from: r.from } : {}) },
            ...(r.recipients?.length ? { email: { to: { address: [...r.recipients] } } } : {}),
            ...(meta['trace'] ? { trace: meta['trace'] } : {}),
          },
        });
        await opts.sink.write(row);
        return true;
      } catch (err) {
        log.warn({ err, stage: r.stage }, 'SMTP rejection not recorded');
        return false;
      }
    },
    async flush() {
      const sum = suppressed.drain();
      if (!sum) return;
      emitLogEvent({ category: 'mailflow', action: 'smtp.rejections.suppressed', outcome: 'unknown', fields: { event: { count: sum.total, start: sum.from, end: sum.to }, labels: { top: sum.top.map((t) => `${t.key}=${t.count}`).join(',') } } });
      await opts.sink.write(suppressedRow(sum)).catch((err: unknown) => log.warn({ err }, 'SMTP rejection summary not recorded'));
    },
  };
}

type DbJson = Exclude<Parameters<typeof prisma.systemLog.create>[0]['data']['metadata'], undefined>;

const defaultSink: SmtpRejectionSink = {
  async write(row) {
    await prisma.systemLog.create({ data: { ...row, metadata: row.metadata as DbJson } });
  },
};

let recorder: SmtpRejectionRecorder | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

function getRecorder(): SmtpRejectionRecorder {
  if (!recorder) {
    recorder = createSmtpRejectionRecorder({
      sink: defaultSink,
      perIpPerMinute: envPositiveInt('SMTP_REJECT_LOG_PER_IP_PER_MIN', 20),
      globalPerMinute: envPositiveInt('SMTP_REJECT_LOG_PER_MIN', 600),
    });
    timer = setInterval(() => { void recorder?.flush(); }, 60_000);
    timer.unref();
  }
  return recorder;
}

/** Replaces the process-wide recorder (tests); null = rebuild from the environment. */
export function setSmtpRejectionRecorder(r: SmtpRejectionRecorder | null): void {
  if (timer) { clearInterval(timer); timer = null; }
  recorder = r;
}

/** Records one pre-queue rejection (forwarded + stored within budget, else summarised). Never throws. */
export function recordSmtpRejection(r: SmtpRejection): void {
  void getRecorder().record(r);
}
