import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { prisma } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { requireArea } from '../../middleware/auth.js';
import { areaAccess } from '../../lib/rbac.js';
import { isTimeZone } from '../../lib/user-preferences.js';
import { withQueue, withTimeout } from './queues.js';
import { scopeOf } from '../../middleware/admin-scope.js';
import { domainIdWhere, domainRowWhere, isScoped } from '../../lib/admin-scope.js';
import os from 'node:os';
import v8 from 'node:v8';
import { readFile } from 'node:fs/promises';

// Determine boot time + CoreMail version once.
// Order: COREMAIL_VERSION env (runtime override) → root package.json → 'unknown'.
const PROCESS_STARTED_AT = new Date();
let _appVersion: string | null = null;
async function getAppVersion(): Promise<string> {
  if (_appVersion !== null) return _appVersion;
  const envVersion = process.env['COREMAIL_VERSION'];
  if (envVersion) { _appVersion = envVersion; return _appVersion; }
  try {
    const raw = await readFile(new URL('../../../../../package.json', import.meta.url), 'utf-8');
    _appVersion = (JSON.parse(raw) as { version?: string }).version ?? 'unknown';
  } catch {
    _appVersion = 'unknown';
  }
  return _appVersion;
}

/**
 * Which dashboard sections a role may see. The dashboard area is readable by
 * every admin role, but some widgets carry data of other areas: recent
 * errors/warnings (servers), the storage ranking with mailbox addresses
 * (recipients), audit events and sign-ins with IP addresses (compliance —
 * personal data, like the audit log itself) and the attack summary (hygiene,
 * which the page fetches from /security/attacks/summary).
 */
export interface DashboardSections {
  errors: boolean;
  storageUsers: boolean;
  audit: boolean;
  logins: boolean;
  /** MAIL_FLOW warnings name sender and recipient (message trace = compliance). */
  mailFlowErrors: boolean;
  attacks: boolean;
}

export function dashboardSections(role: string | undefined, scoped = false): DashboardSections {
  // 9.5: the audit, sign-in and attack widgets are organisation-wide views — not for scoped admins
  const compliance = !scoped && areaAccess(role, 'compliance') !== null;
  return {
    errors: areaAccess(role, 'servers', scoped) !== null,
    storageUsers: areaAccess(role, 'recipients', scoped) !== null,
    audit: compliance,
    logins: compliance,
    mailFlowErrors: compliance,
    attacks: !scoped && areaAccess(role, 'hygiene') !== null,
  };
}

export const adminDashboardRouter: RouterType = Router();
adminDashboardRouter.use(requireArea('dashboard'));

const log = createLogger('api:admin:dashboard');

// ── GET /api/v1/admin/dashboard/version — lightweight version endpoint ─────
// Used by the „System-Informationen" page so that the displayed version
// always matches the deployed container (without having to rebuild the
// frontend on every patch release).
adminDashboardRouter.get('/version', async (_req: Request, res: Response) => {
  res.json({
    version: await getAppVersion(),
    bootedAt: PROCESS_STARTED_AT.toISOString(),
  });
});

// ── Message statistics (10.9.6) ─────────────────────────────────────────────
// Counting the whole messages table on every 30 s dashboard refresh loads the
// database IMAP and delivery share: the figures are cached for 5 minutes.
export const MESSAGE_STATS_TTL_MS = 5 * 60 * 1000;
export interface MessageStats { total: number; week: number; day: number; chart: { day: string; count: number }[] }
let messageStatsCache: { at: number; value: Promise<MessageStats> } | null = null;

/** Days start at midnight in the time zone of the server settings; an unknown zone counts in UTC. */
async function readMessageStats(now: Date): Promise<MessageStats> {
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const settings = await prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: { timezone: true } });
  const zone = settings && isTimeZone(settings.timezone) ? settings.timezone : 'UTC';
  const [total, week, perDay] = await Promise.all([
    prisma.message.count({ where: { deletedAt: null } }),
    prisma.message.count({ where: { deletedAt: null, date: { gte: sevenDaysAgo } } }),
    prisma.$queryRaw<{ day: string; count: bigint }[]>`
      SELECT to_char(date AT TIME ZONE 'UTC' AT TIME ZONE ${zone}::text, 'YYYY-MM-DD') AS day, COUNT(*)::bigint AS count
      FROM "messages"
      WHERE "deletedAt" IS NULL AND date >= ${sevenDaysAgo}
      GROUP BY 1
    `,
  ]);
  const counts = new Map(perDay.map((r) => [r.day, Number(r.count)]));
  const today = Date.parse(new Intl.DateTimeFormat('sv-SE', { timeZone: zone }).format(now)); // YYYY-MM-DD
  const chart = [6, 5, 4, 3, 2, 1, 0].map((back) => {
    const day = new Date(today - back * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    return { day: day.slice(5), count: counts.get(day) ?? 0 }; // MM-DD
  });
  return { total, week, day: chart[6]!.count, chart };
}

export function messageStats(now: Date): Promise<MessageStats> {
  if (messageStatsCache && now.getTime() - messageStatsCache.at < MESSAGE_STATS_TTL_MS) return messageStatsCache.value;
  const value = readMessageStats(now);
  const entry = { at: now.getTime(), value };
  messageStatsCache = entry;
  // a failed read is not cached
  value.catch(() => { if (messageStatsCache === entry) messageStatsCache = null; });
  return value;
}

// ── GET /api/v1/admin/dashboard ───────────────────────────────────────────────
// Aggregates all dashboard metrics in a single call.
adminDashboardRouter.get('/', async (req: Request, res: Response) => {
  try {
    // 9.5: a scoped admin sees the recipient and domain figures of its domains
    // only; the anonymous server counters (messages, queue, sessions) stay.
    const scope = scopeOf(req);
    const sections = dashboardSections(req.apiUser?.role, isScoped(scope));
    const inDomains = domainIdWhere(scope);
    const now = new Date();
    const sevenDaysAgo  = new Date(now.getTime() - 7  * 24 * 60 * 60 * 1000);
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    // ── Fetch data in parallel ────────────────────────────────────────────────
    const [
      userTotal,
      userActive,
      userNewWeek,
      userStorageAgg,
      topStorageUsers,
      domainTotal,
      domainList,
      messages,
      groupTotal,
      sharedMailboxTotal,
      recentErrors,
      recentAuditEvents,
      queueCounts,
      activeSessions,
      recentLogins,
      securityHits24h,
      appVersion,
    ] = await Promise.all([
      // Users
      prisma.user.count({ where: inDomains }),
      prisma.user.count({ where: { ...inDomains, active: true } }),
      prisma.user.count({ where: { ...inDomains, createdAt: { gte: sevenDaysAgo } } }),
      prisma.user.aggregate({ where: inDomains, _sum: { usedBytes: true } }),

      // Top-10 users by storage usage (addresses: recipients area only)
      !sections.storageUsers ? Promise.resolve([]) : prisma.user.findMany({
        where: { ...inDomains, active: true },
        orderBy: { usedBytes: 'desc' },
        take: 10,
        select: {
          id: true, email: true, displayName: true,
          usedBytes: true, quotaBytes: true,
          domain: { select: { name: true } },
        },
      }),

      // Domains
      prisma.domain.count({ where: domainRowWhere(scope) }),
      prisma.domain.findMany({
        where: domainRowWhere(scope),
        select: {
          id: true, name: true, active: true,
          _count: { select: { users: true } },
        },
        orderBy: { name: 'asc' },
      }),

      // Messages (server-wide, cached — see messageStats)
      messageStats(now),

      // v5.6.1: distributionGroup.count removed → always returns 0
      Promise.resolve(0),
      prisma.sharedMailbox.count({ where: inDomains }).catch(() => 0),

      // Last 10 open (not acknowledged) error and warn logs (servers area; mail-flow entries only with compliance)
      !sections.errors ? Promise.resolve([]) : prisma.systemLog.findMany({
        where: {
          level: { in: ['ERROR', 'WARN'] }, timestamp: { gte: thirtyDaysAgo }, acknowledgedAt: null,
          ...(sections.mailFlowErrors ? {} : { category: { not: 'MAIL_FLOW' } }),
        },
        orderBy: { timestamp: 'desc' },
        take: 10,
        select: { id: true, timestamp: true, level: true, service: true, message: true },
      }).catch(() => [] as never[]),

      // Last 8 audit events (compliance area)
      !sections.audit ? Promise.resolve([]) : prisma.auditLog.findMany({
        orderBy: { timestamp: 'desc' },
        take: 8,
        select: {
          id: true, timestamp: true, actorEmail: true,
          action: true, targetType: true, targetName: true, success: true,
        },
      }).catch(() => [] as never[]),

      // BullMQ queue status
      withTimeout(withQueue((q) => q.getJobCounts('waiting', 'active', 'failed', 'delayed', 'completed'))).catch(() => null),

      // Active sessions (not expired)
      prisma.session.count({ where: { expiresAt: { gt: now } } }).catch(() => 0),

      // Last web/API sign-ins = the newest sessions (the audit log records no
      // logins). Compliance area — IP addresses are personal data.
      !sections.logins ? Promise.resolve([]) : prisma.session.findMany({
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { id: true, createdAt: true, ipAddress: true, userAgent: true, user: { select: { email: true } } },
      }).catch(() => [] as never[]),

      // DNSBL hits in the last 24h
      prisma.dnsblHit.count({ where: { hitAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) } } }).catch(() => 0),

      // CoreMail app version
      getAppVersion(),
    ]);

    // ── Total storage ─────────────────────────────────────────────────────────
    const totalUsedBytes  = Number(userStorageAgg._sum.usedBytes ?? 0);

    // ── Server metrics from the Node process ────────────────────────────────
    const mem = process.memoryUsage();
    const heapStats = v8.getHeapStatistics();
    const load = os.loadavg();
    const server = {
      version:        appVersion,
      hostname:       os.hostname(),
      platform:       os.platform(),
      arch:           os.arch(),
      nodeVersion:    process.version,
      pid:            process.pid,
      uptimeSeconds:  Math.floor(process.uptime()),
      startedAt:      PROCESS_STARTED_AT.toISOString(),
      memory: {
        heapUsed:    mem.heapUsed,
        heapTotal:   mem.heapTotal,
        // V8 heap_size_limit = --max-old-space-size; this is the real upper bound
        heapLimit:   heapStats.heap_size_limit,
        rss:         mem.rss,
        systemTotal: os.totalmem(),
        systemFree:  os.freemem(),
      },
      cpu: {
        cores:  os.cpus().length,
        model:  os.cpus()[0]?.model ?? 'unknown',
        load1:  Math.round(load[0]! * 100) / 100,
        load5:  Math.round(load[1]! * 100) / 100,
        load15: Math.round(load[2]! * 100) / 100,
      },
    };

    // ── Assemble response ─────────────────────────────────────────────────────
    res.json({
      users: {
        total:    userTotal,
        active:   userActive,
        inactive: userTotal - userActive,
        newWeek:  userNewWeek,
      },
      domains: {
        total: domainTotal,
        list:  domainList.map((d) => ({
          id:         d.id,
          name:       d.name,
          active:     d.active,
          userCount:  d._count.users,
        })),
      },
      messages: {
        total:      messages.total,
        newDay:     messages.day,
        newWeek:    messages.week,
        mailsChart: messages.chart,
      },
      storage: {
        totalUsedBytes,
        topUsers: topStorageUsers.map((u) => ({
          id:           u.id,
          email:        u.email,
          displayName:  u.displayName,
          domainName:   u.domain.name,
          usedBytes:    Number(u.usedBytes),
          quotaBytes:   Number(u.quotaBytes),
          usedPercent:  u.quotaBytes > 0n
            ? Math.round(Number(u.usedBytes) / Number(u.quotaBytes) * 100)
            : 0,
        })),
      },
      groups:        groupTotal,
      sharedMailboxes: sharedMailboxTotal,
      queues: {
        waiting:   queueCounts?.['waiting'] ?? 0,
        active:    queueCounts?.['active'] ?? 0,
        failed:    queueCounts?.['failed'] ?? 0,
        delayed:   queueCounts?.['delayed'] ?? 0,
        completed: queueCounts?.['completed'] ?? 0,
        // the zeros above are not real counts then
        ...(queueCounts ? {} : { unreadable: true }),
      },
      recentErrors,
      recentAuditEvents,
      server,
      activeSessions,
      recentLogins: recentLogins.map((l) => ({
        id:         l.id,
        timestamp:  l.createdAt.toISOString(),
        actorEmail: l.user.email,
        ipAddress:  l.ipAddress || null,
        userAgent:  l.userAgent,
      })),
      securityHits24h,
      sections,
      generatedAt: now.toISOString(),
    });
  } catch (err) {
    log.error({ err }, 'Dashboard error');
    res.status(500).json({ error: 'Dashboard nicht verfügbar' });
  }
});
