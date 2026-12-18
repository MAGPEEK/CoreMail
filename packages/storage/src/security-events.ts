/**
 * 10.5: one recorder for the attack dashboard (table attack_events + the live
 * channel CHANNEL_ADMIN_ATTACK) — used by the shared lockout of every login
 * front door (SMTP, IMAP, POP3, web, JMAP, DAV, ActiveSync, MAPI, MCP,
 * Autodiscover), the connect-time block list refusals and the SMTP limiter.
 *
 * Bounded so a flood never floods the database:
 *  - per client IP at most SECURITY_EVENTS_PER_IP_PER_MIN (10) events per
 *    minute — in this process and, when Redis is up, across all processes
 *    (`secevt:<ip>:<minute>`); further events of that minute are dropped
 *    (sampled, the lockout counters themselves are not affected);
 *  - per process at most SECURITY_EVENTS_PER_MIN (300) events per minute in
 *    total (distributed attacks from many IPs);
 *  - `important` events (locks, automatic blocks) skip the per-IP budget AND
 *    the global one (10.5 review: a flood of ordinary events must never hide a
 *    lock); they still count towards the global budget and have their own,
 *    much higher ceiling (SECURITY_EVENTS_IMPORTANT_PER_MIN, default 10× the
 *    global value) — locks need ≥ 10 failures each, so this only bounds the
 *    database in an extreme distributed attack;
 *  - rows older than ATTACK_EVENT_RETENTION_DAYS (90) are purged
 *    (attack-protection.ts, api-gateway worker).
 *
 * 10.13: every stored event is also handed to the log forwarder (category
 * `security`); events the budget drops are counted per IP and summarised once
 * a minute (one SystemLog row, category SECURITY, + one forwarded event)
 * instead of vanishing silently.
 *
 * Never throws; recording is fire-and-forget.
 */
import { createLogger, peekRedisClient, CHANNEL_ADMIN_ATTACK } from '@coremail/core';
import { prisma } from './prisma/index.js';
import { isLoopbackIp, normalizeIp, safeAccountLabel } from './mail-auth-core.js';
import { emitLogEvent } from './log-forwarding/index.js';
import { createSuppressedCounter, type SuppressedSummary } from './log-sampler.js';

const log = createLogger('security-events');

export interface SecurityEventInput {
  /** AUTH_FAILURE | AUTH_BRUTE_FORCE (failure threshold tripped) | AUTH_LOCKOUT | AUTH_LOCKED | IP_BLOCKLIST | IP_AUTO_BLOCKED | IP_RATE_LIMIT | … */
  type: string;
  ip: string | null | undefined;
  /** smtp | imap | pop3 | web | jmap | caldav | activesync | mapi | autodiscover | mcp | http */
  protocol: string;
  /** Account (e-mail) the event is about — capped, attacker-supplied text. */
  target?: string | null | undefined;
  detail?: Record<string, unknown> | undefined;
  /** Locks / automatic blocks: skip the per-IP sampling budget. */
  important?: boolean | undefined;
}

export interface SecurityEventRow {
  type: string;
  ip: string;
  protocol: string;
  service: string;
  target: string | null;
  detail: Record<string, unknown>;
  timestamp: string;
}

export interface SecurityEventSink {
  write(row: SecurityEventRow): Promise<void>;
}

/** Shared (cross-process) per-IP counter; returns the count of this minute incl. this event. */
export type SharedSampler = (key: string) => Promise<number>;

export interface SecurityEventRecorderOptions {
  perIpPerMinute?: number;
  globalPerMinute?: number;
  /** 10.5 review: ceiling of `important` events per minute (default 10 × globalPerMinute). */
  importantPerMinute?: number;
  now?: () => number;
  sink: SecurityEventSink;
  /** Cross-process budget (Redis); null = in-process only. */
  shared?: (() => SharedSampler | null) | undefined;
  /** 10.13: stores the summary of dropped events (flushSuppressed). */
  summarySink?: ((sum: SuppressedSummary) => Promise<void>) | undefined;
}

export interface SecurityEventRecorder {
  /** Resolves true when the event was written, false when sampled away / failed. */
  record(e: SecurityEventInput): Promise<boolean>;
  stats(): { written: number; dropped: number };
  /** 10.13: forwards + stores the summary of events dropped since the last call (once a minute). */
  flushSuppressed?(): Promise<SuppressedSummary | null>;
}

/** Pure: the forwarded fields of a stored security event. */
export function securityEventFields(row: SecurityEventRow): Record<string, unknown> {
  return {
    source: { ip: row.ip },
    network: { protocol: row.protocol },
    ...(row.target ? { user: { name: row.target } } : {}),
    labels: { type: row.type },
    ...(Object.keys(row.detail).length ? { coremail: { detail: row.detail } } : {}),
  };
}

function envInt(name: string, fallback: number): number {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function createSecurityEventRecorder(opts: SecurityEventRecorderOptions): SecurityEventRecorder {
  const perIp = opts.perIpPerMinute ?? 10;
  const global = opts.globalPerMinute ?? 300;
  const importantCap = opts.importantPerMinute ?? global * 10;
  const now = opts.now ?? Date.now;
  const perIpCounts = new Map<string, number>();
  let minute = -1;
  let globalCount = 0;
  let importantCount = 0;
  let written = 0;
  let dropped = 0;
  const suppressed = createSuppressedCounter(now);
  const drop = (ip: string): false => { dropped++; suppressed.add(ip); return false; };

  const roll = (m: number): void => {
    if (m !== minute) { minute = m; perIpCounts.clear(); globalCount = 0; importantCount = 0; }
  };

  return {
    async record(e) {
      try {
        const ip = normalizeIp(e.ip ?? '') || '-';
        if (ip !== '-' && isLoopbackIp(ip)) return false; // internal hops are no attack
        const m = Math.floor(now() / 60_000);
        roll(m);
        if (e.important) {
          // 10.5 review: the important flag first — locks are never sampled away by a flood
          if (importantCount >= importantCap) return drop(ip);
          importantCount++;
        } else {
          if (globalCount >= global) return drop(ip);
          const n = (perIpCounts.get(ip) ?? 0) + 1;
          perIpCounts.set(ip, n);
          if (n > perIp) return drop(ip);
          const sampler = opts.shared?.() ?? null;
          if (sampler) {
            const shared = await sampler(`secevt:${ip}:${m}`).catch(() => 0);
            if (shared > perIp) return drop(ip);
          }
        }
        globalCount++;
        const row: SecurityEventRow = {
          type: e.type,
          ip,
          protocol: e.protocol,
          service: e.protocol,
          // 10.5 review: an account label, never raw login text (non-addresses are masked)
          target: safeAccountLabel(e.target ?? null),
          detail: e.detail ?? {},
          timestamp: new Date(now()).toISOString(),
        };
        await opts.sink.write(row);
        written++;
        emitLogEvent({ category: 'security', action: `security.${e.type.toLowerCase()}`, outcome: 'failure', at: new Date(now()), fields: securityEventFields(row) });
        return true;
      } catch (err) {
        log.warn({ err, type: e.type }, 'security event not recorded');
        return false;
      }
    },
    stats: () => ({ written, dropped }),
    async flushSuppressed() {
      const sum = suppressed.drain();
      if (!sum) return null;
      emitLogEvent({
        category: 'security', action: 'security.events.suppressed', outcome: 'unknown',
        fields: { event: { count: sum.total, start: sum.from, end: sum.to }, labels: { top: sum.top.map((t) => `${t.key}=${t.count}`).join(',') } },
      });
      await opts.summarySink?.(sum).catch((err: unknown) => log.warn({ err }, 'security event summary not recorded'));
      return sum;
    },
  };
}

/** Production summary sink: one SystemLog row (category SECURITY) per minute with drops. */
async function writeSuppressedSummary(sum: SuppressedSummary): Promise<void> {
  await prisma.systemLog.create({
    data: {
      level: 'INFO',
      service: 'security-events',
      category: 'SECURITY',
      message: `${sum.total} security events not stored individually (rate limit) — top: ${sum.top.map((t) => `${t.key} (${t.count})`).join(', ')}`,
      metadata: { suppressed: sum.total, from: sum.from, to: sum.to, top: sum.top },
    },
  });
}

/** Production sink: attack_events row + live event for the BCP dashboard. */
const defaultSink: SecurityEventSink = {
  async write(row) {
    type DbDetail = Exclude<Parameters<typeof prisma.attackEvent.create>[0]['data']['detail'], undefined>;
    await prisma.attackEvent.create({
      data: {
        type: row.type, ip: row.ip, service: row.service, protocol: row.protocol,
        ...(row.target ? { target: row.target } : {}),
        detail: row.detail as DbDetail,
      },
    });
    const redis = peekRedisClient();
    if (redis) await redis.publish(CHANNEL_ADMIN_ATTACK, JSON.stringify(row)).catch(() => undefined);
  },
};

const redisSampler = (): SharedSampler | null => {
  const redis = peekRedisClient();
  if (!redis) return null;
  return async (key) => {
    const n = await redis.incr(key);
    await redis.expire(key, 120, 'NX'); // 10.10.5: NX on every call — a lost TTL heals
    return n;
  };
};

declare global {
  // eslint-disable-next-line no-var
  var __securityEventSink: SecurityEventSink | undefined;
}

let recorder: SecurityEventRecorder | null = null;
let summaryTimer: ReturnType<typeof setInterval> | null = null;

function getRecorder(): SecurityEventRecorder {
  if (!recorder) {
    recorder = createSecurityEventRecorder({
      perIpPerMinute: envInt('SECURITY_EVENTS_PER_IP_PER_MIN', 10),
      globalPerMinute: envInt('SECURITY_EVENTS_PER_MIN', 300),
      importantPerMinute: envInt('SECURITY_EVENTS_IMPORTANT_PER_MIN', envInt('SECURITY_EVENTS_PER_MIN', 300) * 10),
      // Test seam: globalThis.__securityEventSink (checked per write).
      sink: { write: (row) => (globalThis.__securityEventSink ?? defaultSink).write(row) },
      shared: () => (globalThis.__securityEventSink ? null : redisSampler()),
      summarySink: (sum) => (globalThis.__securityEventSink ? Promise.resolve() : writeSuppressedSummary(sum)),
    });
    // 10.13: the drop summary also comes when a flood has stopped (unref: never keeps a process alive)
    summaryTimer = setInterval(() => { void recorder?.flushSuppressed?.(); }, 60_000);
    summaryTimer.unref();
  }
  return recorder;
}

/** Replaces the process-wide recorder (tests). null = rebuild from the environment. */
export function setSecurityEventRecorder(r: SecurityEventRecorder | null): void {
  if (summaryTimer) { clearInterval(summaryTimer); summaryTimer = null; }
  recorder = r;
}

/** Records one security event (sampled, bounded, fire-and-forget safe). */
export function recordSecurityEvent(e: SecurityEventInput): void {
  void getRecorder().record(e);
}
