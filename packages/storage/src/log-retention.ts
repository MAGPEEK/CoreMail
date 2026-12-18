/**
 * 10.13.0: configurable retention of the server's logs (BCP → Einstellungen →
 * Sicherheit → "Aufbewahrung der Protokolle"), ServerSettings columns:
 *
 *   systemLogRetentionDays  SystemLog rows except mail flow     default 0
 *   mailFlowRetentionDays   MAIL_FLOW + SMTP_REJECT rows        default 0
 *   dnsblHitRetentionDays   DnsblHit rows                       default 0
 *   auditLogRetentionDays   AuditLog rows                       default 0
 *
 * 0 = keep forever — every default, so an updated install deletes nothing until
 * an admin sets values (10.13 review). The audit log is kept at least AUDIT_MIN_RETENTION_DAYS
 * when a value is set (the API refuses less; the purger clamps a stored value).
 * Mailbox access audit rows (mailbox.foreign.*) keep their own retention
 * (mailboxAccessAuditRetentionDays, mailbox-access-audit.ts) and are never
 * touched here. Attack events keep ATTACK_EVENT_RETENTION_DAYS (attack-protection.ts).
 *
 * Purged once a day by {@link startLogRetentionPurger} (Redis lock, one
 * process), in batches; a run that deleted anything writes one SystemLog line.
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '@coremail/core';
import { prisma } from './prisma/index.js';
import { MAILBOX_ACCESS_ACTION_PREFIX } from './mailbox-access-audit.js';

const log = createLogger('storage:log-retention');

// SMTP_REJECT rows carry addresses like MAIL_FLOW rows, so they share its retention
const MAIL_FLOW_CATEGORIES = ['MAIL_FLOW', 'SMTP_REJECT'];

export const AUDIT_MIN_RETENTION_DAYS = 365;
export const LOG_RETENTION_MAX_DAYS = 3650;
export const LOG_PURGE_BATCH = 5000;
/** Batches per table and run — the rest follows the next day (bounded run time). */
export const LOG_PURGE_MAX_BATCHES = 200;
export const LOG_PURGE_LOCK_KEY = 'storage:log-retention-purge:lock';
export const LOG_PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface LogRetentionSettings {
  systemLogRetentionDays: number;
  mailFlowRetentionDays: number;
  dnsblHitRetentionDays: number;
  auditLogRetentionDays: number;
}

export const LOG_RETENTION_DEFAULTS: Readonly<LogRetentionSettings> = Object.freeze({
  systemLogRetentionDays: 0,
  mailFlowRetentionDays: 0,
  dnsblHitRetentionDays: 0,
  auditLogRetentionDays: 0,
});

/** Pure: is `days` a valid audit-log retention (0 = forever, else ≥ the minimum)? */
export function validAuditRetentionDays(days: number): boolean {
  return days === 0 || (days >= AUDIT_MIN_RETENTION_DAYS && days <= LOG_RETENTION_MAX_DAYS);
}

/** Pure: the cutoff for a retention, or null when rows are kept forever (≤ 0). */
export function logPurgeCutoff(now: Date, days: number, minDays = 0): Date | null {
  if (!Number.isFinite(days) || days <= 0) return null;
  return new Date(now.getTime() - Math.max(days, minDays) * 86_400_000);
}

export async function logRetentionSettings(): Promise<LogRetentionSettings> {
  const s = await prisma.serverSettings.findUnique({
    where: { id: 'singleton' },
    select: { systemLogRetentionDays: true, mailFlowRetentionDays: true, dnsblHitRetentionDays: true, auditLogRetentionDays: true },
  });
  return { ...LOG_RETENTION_DEFAULTS, ...(s ?? {}) };
}

/** One table's "ids older than the cutoff" and "delete these ids". */
interface PurgeTarget {
  findIds(cutoff: Date, take: number): Promise<string[]>;
  deleteIds(ids: string[]): Promise<number>;
}

export interface LogPurgeDb {
  systemLog: PurgeTarget & { findIdsMailFlow(cutoff: Date, take: number): Promise<string[]> };
  dnsblHit: PurgeTarget;
  auditLog: PurgeTarget;
}

const select = { id: true } as const;
const ids = (rows: Array<{ id: string }>): string[] => rows.map((r) => r.id);

const prismaDb: LogPurgeDb = {
  systemLog: {
    findIds: async (cutoff, take) => ids(await prisma.systemLog.findMany({ where: { timestamp: { lt: cutoff }, category: { notIn: MAIL_FLOW_CATEGORIES } }, select, take })),
    findIdsMailFlow: async (cutoff, take) => ids(await prisma.systemLog.findMany({ where: { timestamp: { lt: cutoff }, category: { in: MAIL_FLOW_CATEGORIES } }, select, take })),
    deleteIds: async (i) => (await prisma.systemLog.deleteMany({ where: { id: { in: i } } })).count,
  },
  dnsblHit: {
    findIds: async (cutoff, take) => ids(await prisma.dnsblHit.findMany({ where: { hitAt: { lt: cutoff } }, select, take })),
    deleteIds: async (i) => (await prisma.dnsblHit.deleteMany({ where: { id: { in: i } } })).count,
  },
  auditLog: {
    findIds: async (cutoff, take) => ids(await prisma.auditLog.findMany({
      where: { timestamp: { lt: cutoff }, NOT: { action: { startsWith: MAILBOX_ACCESS_ACTION_PREFIX } } }, select, take,
    })),
    deleteIds: async (i) => (await prisma.auditLog.deleteMany({ where: { id: { in: i } } })).count,
  },
};

async function purgeBatched(find: (cutoff: Date, take: number) => Promise<string[]>, del: (ids: string[]) => Promise<number>, cutoff: Date | null, batch: number): Promise<number> {
  if (!cutoff) return 0;
  let total = 0;
  for (let i = 0; i < LOG_PURGE_MAX_BATCHES; i++) {
    const found = await find(cutoff, batch);
    if (found.length === 0) break;
    total += await del(found);
    if (found.length < batch) break;
  }
  return total;
}

export interface LogPurgeResult { systemLog: number; mailFlow: number; dnsblHit: number; auditLog: number }

/** Deletes rows older than their retention, in batches. Returns the counts per kind. */
export async function purgeLogs(opts: { now?: Date; settings?: LogRetentionSettings; db?: LogPurgeDb; batch?: number } = {}): Promise<LogPurgeResult> {
  const s = opts.settings ?? (await logRetentionSettings());
  const now = opts.now ?? new Date();
  const db = opts.db ?? prismaDb;
  const batch = opts.batch ?? LOG_PURGE_BATCH;
  const sl = db.systemLog;
  return {
    systemLog: await purgeBatched((c, t) => sl.findIds(c, t), (i) => sl.deleteIds(i), logPurgeCutoff(now, s.systemLogRetentionDays), batch),
    mailFlow: await purgeBatched((c, t) => sl.findIdsMailFlow(c, t), (i) => sl.deleteIds(i), logPurgeCutoff(now, s.mailFlowRetentionDays), batch),
    dnsblHit: await purgeBatched((c, t) => db.dnsblHit.findIds(c, t), (i) => db.dnsblHit.deleteIds(i), logPurgeCutoff(now, s.dnsblHitRetentionDays), batch),
    // a stored audit value below the minimum (written around the API) is clamped up
    auditLog: await purgeBatched((c, t) => db.auditLog.findIds(c, t), (i) => db.auditLog.deleteIds(i), logPurgeCutoff(now, s.auditLogRetentionDays, AUDIT_MIN_RETENTION_DAYS), batch),
  };
}

/** One purge run: deletes, then writes one summary SystemLog line when anything went. */
export async function runLogRetentionPurge(): Promise<LogPurgeResult> {
  const settings = await logRetentionSettings();
  const r = await purgeLogs({ settings });
  const total = r.systemLog + r.mailFlow + r.dnsblHit + r.auditLog;
  if (total > 0) {
    log.info({ ...r, settings }, 'Expired log entries purged');
    await prisma.systemLog.create({
      data: {
        level: 'INFO', service: 'api-gateway', category: 'SYSTEM',
        message: `Log retention: ${total} expired entries removed`,
        metadata: { purged: { ...r }, retentionDays: { ...settings } },
      },
    });
  }
  return r;
}

export interface LogPurgeRedis {
  set(key: string, value: string, px: 'PX', ttl: number, nx: 'NX'): Promise<'OK' | null>;
}

/** Starts the daily purge (one process per day via a Redis lock). */
export function startLogRetentionPurger(redis: LogPurgeRedis, opts: { intervalMs?: number; initialDelayMs?: number } = {}): { stop(): void } {
  const interval = opts.intervalMs ?? LOG_PURGE_INTERVAL_MS;
  const tick = async (): Promise<void> => {
    try {
      const got = await redis.set(LOG_PURGE_LOCK_KEY, randomUUID(), 'PX', Math.max(60_000, interval - 60_000), 'NX');
      if (got === 'OK') await runLogRetentionPurge();
    } catch (err) {
      log.warn({ err }, 'Log retention purge failed');
    }
  };
  const first = setTimeout(() => void tick(), opts.initialDelayMs ?? 11 * 60_000);
  const timer = setInterval(() => void tick(), interval);
  first.unref?.();
  timer.unref?.();
  return { stop: () => { clearTimeout(first); clearInterval(timer); } };
}
