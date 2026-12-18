import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '@coremail/storage';
import { requireArea } from '../../middleware/auth.js';
import { areaAccess } from '../../lib/rbac.js';
import { audit, auditContext } from '../../lib/audit.js';

export const adminLogsRouter: RouterType = Router();
adminLogsRouter.use(requireArea('servers'));

const LEVELS = ['ERROR', 'WARN', 'INFO', 'DEBUG'] as const;

/** An ISO date / date-time string that parses to a valid Date. */
const dateParam = z.string().refine((s) => !Number.isNaN(new Date(s).getTime()), 'Invalid date');

export const LogsQuerySchema = z.object({
  service: z.string().max(64).optional(),
  level: z.enum(LEVELS).optional(),
  category: z.string().max(64).optional(),
  q: z.string().max(200).optional(),
  from: dateParam.optional(),
  to: dateParam.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
  // 10.12: open = not acknowledged yet, acknowledged = acknowledged, all = both
  ack: z.enum(['open', 'acknowledged', 'all']).default('all'),
});

/**
 * Categories that name senders and recipients of mail (compliance area):
 * MAIL_FLOW (message trace) and, 10.13, SMTP_REJECT (pre-queue rejections).
 */
export const MAIL_DATA_CATEGORIES = ['MAIL_FLOW', 'SMTP_REJECT'] as const;
const HIDDEN_MAIL_DATA = { notIn: [...MAIL_DATA_CATEGORIES] };

/**
 * Prisma `where` for the log viewer. MAIL_FLOW entries name sender, recipient
 * and subject of every mail (the message trace data, compliance area): a role
 * without compliance access does not get them here either (nor SMTP_REJECT).
 */
export function buildLogsWhere(q: z.infer<typeof LogsQuerySchema>, canSeeMailFlow: boolean): Record<string, unknown> {
  const where: Record<string, unknown> = {};
  // the UI filter is free text: "smtp" finds "smtp-server"
  if (q.service) where['service'] = { contains: q.service, mode: 'insensitive' };
  if (q.level) where['level'] = q.level;
  if (q.category) where['category'] = q.category;
  if (!canSeeMailFlow) {
    if ((MAIL_DATA_CATEGORIES as readonly string[]).includes(q.category ?? '')) where['category'] = { in: [] };
    else if (!q.category) where['category'] = HIDDEN_MAIL_DATA;
  }
  if (q.q) where['message'] = { contains: q.q, mode: 'insensitive' };
  if (q.ack === 'open') where['acknowledgedAt'] = null;
  else if (q.ack === 'acknowledged') where['acknowledgedAt'] = { not: null };
  if (q.from || q.to) {
    where['timestamp'] = {
      ...(q.from ? { gte: new Date(q.from) } : {}),
      ...(q.to ? { lte: new Date(q.to) } : {}),
    };
  }
  return where;
}

// GET /api/v1/admin/logs
adminLogsRouter.get('/', async (req: Request, res: Response) => {
  const parsed = LogsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid query', details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    return;
  }
  const { limit, offset } = parsed.data;
  const where = buildLogsWhere(parsed.data, areaAccess(req.apiUser?.role, 'compliance') !== null);

  const [logs, total] = await Promise.all([
    prisma.systemLog.findMany({
      where,
      orderBy: { timestamp: 'desc' },
      take: limit,
      skip: offset,
    }),
    prisma.systemLog.count({ where }),
  ]);
  // "who acknowledged": the acknowledging admin's email (null once the account is gone)
  const ackIds = [...new Set(logs.map((l) => l.acknowledgedById).filter((id): id is string => !!id))];
  const emails = new Map<string, string>();
  if (ackIds.length > 0) {
    const users = await prisma.user.findMany({ where: { id: { in: ackIds } }, select: { id: true, email: true } });
    for (const u of users) emails.set(u.id, u.email);
  }
  res.json({
    logs: logs.map((l) => ({ ...l, acknowledgedBy: l.acknowledgedById ? emails.get(l.acknowledgedById) ?? null : null })),
    total, limit, offset,
  });
});

// ── 10.12: acknowledge ERROR/WARN entries (dashboard "Letzte Fehler") ─────────
// Write access to the servers area (router guard). An admin acknowledges only
// entries the log viewer shows them: MAIL_FLOW entries need compliance access.
// Idempotent: `acknowledgedAt: null` in every update keeps the first acknowledger.

const ACK_LEVELS: Array<'ERROR' | 'WARN'> = ['ERROR', 'WARN'];

export const AcknowledgeBodySchema = z.union([
  z.object({ ids: z.array(z.string().min(1).max(64)).min(1).max(100) }).strict(),
  z.object({ all: z.literal(true), before: dateParam }).strict(),
]);

/** Visibility of a log entry for the caller (same rule as the GET list). */
function visibleWhere(req: Request): Record<string, unknown> {
  return areaAccess(req.apiUser?.role, 'compliance') !== null ? {} : { category: HIDDEN_MAIL_DATA };
}

function ackData(req: Request): { acknowledgedAt: Date; acknowledgedById: string } {
  return { acknowledgedAt: new Date(), acknowledgedById: req.apiUser!.userId };
}

function auditAck(req: Request, count: number, extra: { targetId?: string; before?: string }): void {
  audit({
    actorId: req.apiUser!.userId,
    actorEmail: req.apiUser!.email,
    action: 'logs.acknowledge',
    targetType: 'system_log',
    ...(extra.targetId ? { targetId: extra.targetId } : {}),
    changes: { count, ...(extra.before ? { before: extra.before } : {}) },
    ...auditContext(req),
  });
}

// POST /api/v1/admin/logs/acknowledge — { ids: string[] } (max 100) | { all: true, before: ISO }
adminLogsRouter.post('/acknowledge', async (req: Request, res: Response) => {
  const parsed = AcknowledgeBodySchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }
  const body = parsed.data;
  const base = { ...visibleWhere(req), level: { in: ACK_LEVELS }, acknowledgedAt: null };
  let where: Record<string, unknown>;
  let before: string | undefined;
  if ('ids' in body) {
    where = { ...base, id: { in: body.ids } };
  } else {
    // never later than now: a future time would acknowledge errors nobody has seen yet
    const at = new Date(Math.min(new Date(body.before).getTime(), Date.now()));
    before = at.toISOString();
    where = { ...base, timestamp: { lte: at } };
  }
  const { count } = await prisma.systemLog.updateMany({ where, data: ackData(req) });
  auditAck(req, count, before ? { before } : {});
  res.json({ acknowledged: count });
});

// POST /api/v1/admin/logs/:id/acknowledge
adminLogsRouter.post('/:id/acknowledge', async (req: Request, res: Response) => {
  const id = String(req.params['id']);
  // unknown id, a level that is never acknowledged, or not visible to the caller → 404 alike
  const entry = await prisma.systemLog.findFirst({
    where: { id, level: { in: ACK_LEVELS }, ...visibleWhere(req) },
    select: { id: true },
  });
  if (!entry) { res.status(404).json({ error: 'Log entry not found' }); return; }
  const { count } = await prisma.systemLog.updateMany({ where: { id, acknowledgedAt: null }, data: ackData(req) });
  auditAck(req, count, { targetId: id });
  res.json({ acknowledged: count });
});

// GET /api/v1/admin/logs/levels — stored per-service overrides
adminLogsRouter.get('/levels', async (_req: Request, res: Response) => {
  const { getRedisClient, LOG_LEVELS_HASH } = await import('@coremail/core');
  res.json(await getRedisClient().hgetall(LOG_LEVELS_HASH));
});

const serviceKey = z.string().min(1).max(64).regex(/^[a-z0-9*:-]+$/i);

// PUT /api/v1/admin/logs/levels
// Body: { "<service>": "ERROR"|"WARN"|"INFO"|"DEBUG" } — service = package name
// (e.g. "smtp-server"), a short alias ("smtp") or "*" for all services.
// Every service applies it at runtime via initRuntimeLogLevel() (@coremail/core).
adminLogsRouter.put('/levels', async (req: Request, res: Response) => {
  const schema = z.record(serviceKey, z.enum(LEVELS));
  const parsed = schema.safeParse(req.body);
  if (!parsed.success || Object.keys(parsed.data).length === 0) { res.status(400).json({ error: 'Invalid request' }); return; }

  // Store log level overrides in Redis for services to pick up dynamically
  const { getRedisClient, LOG_LEVELS_HASH, CHANNEL_LOG_LEVELS } = await import('@coremail/core');
  const redis = getRedisClient();
  for (const [svc, lvl] of Object.entries(parsed.data)) {
    await redis.hset(LOG_LEVELS_HASH, svc.toLowerCase(), lvl);
  }
  // Publish so services can apply immediately
  await redis.publish(CHANNEL_LOG_LEVELS, JSON.stringify(parsed.data));
  res.json({ ok: true });
});

// DELETE /api/v1/admin/logs/levels/:service — remove an override. Running
// services re-resolve the remaining map (e.g. the "*" level); without another
// matching key they keep their current level until restart (env LOG_LEVEL).
adminLogsRouter.delete('/levels/:service', async (req: Request, res: Response) => {
  const parsed = serviceKey.safeParse(req.params['service']);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid service' }); return; }
  const { getRedisClient, LOG_LEVELS_HASH, CHANNEL_LOG_LEVELS } = await import('@coremail/core');
  const redis = getRedisClient();
  const removed = await redis.hdel(LOG_LEVELS_HASH, parsed.data.toLowerCase());
  if (!removed) { res.status(404).json({ error: 'No override for this service' }); return; }
  await redis.publish(CHANNEL_LOG_LEVELS, JSON.stringify(await redis.hgetall(LOG_LEVELS_HASH)));
  res.json({ ok: true });
});

// DELETE /api/v1/admin/logs/purge?before=<ISO date>
adminLogsRouter.delete('/purge', async (req: Request, res: Response) => {
  const before = dateParam.safeParse(req.query['before']);
  if (!before.success) { res.status(400).json({ error: 'before parameter (ISO date) required' }); return; }

  const { count } = await prisma.systemLog.deleteMany({
    where: { timestamp: { lt: new Date(before.data) } },
  });
  res.json({ deleted: count });
});
