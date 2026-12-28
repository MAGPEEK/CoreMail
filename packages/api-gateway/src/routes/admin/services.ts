/**
 * Admin API: service listeners
 *
 * GET    /api/v1/admin/services/overview                          — overview of all services
 * GET    /api/v1/admin/services/listeners/:service                — listeners of a service
 * POST   /api/v1/admin/services/listeners/:service                — add listener
 * PUT    /api/v1/admin/services/listeners/:id                     — edit listener
 * PATCH  /api/v1/admin/services/listeners/:id/toggle              — enable/disable listener
 * DELETE /api/v1/admin/services/listeners/:id                     — delete listener
 * POST   /api/v1/admin/services/listeners/:service/restore-defaults — restore default ports
 * GET    /api/v1/admin/services/listening                         — 12.5: does every active port really listen?
 * GET    /api/v1/admin/services/https-tls                         — HTTPS proxy TLS policy
 * PUT    /api/v1/admin/services/https-tls                         — allow TLS 1.0/1.1 on HTTPS
 * GET    /api/v1/admin/services/imap-namespaces                   — 10.24: IMAP shared-namespace delimiter
 * PUT    /api/v1/admin/services/imap-namespaces                   — "." instead of "/" for shared mailboxes
 *
 * `allowLegacyTls` (listener) / `allowLegacyTls` (HTTPS) accept TLS 1.0/1.1 for
 * old clients; every change of it is audited with before/after.
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { isIP } from 'node:net';
import { z } from 'zod';
import { prisma } from '@coremail/storage';
import { requireArea } from '../../middleware/auth.js';
import { invalidInputMessage } from '../../lib/zod-message.js';
import { audit, auditContext } from '../../lib/audit.js';
import { checkListener, internalPorts } from '../../lib/listener-check.js';
import { httpsServerState } from '../../tls-proxy.js';
import { createLogger, getRedisClient, CHANNEL_SERVICE_LISTENERS_RELOAD, CHANNEL_SETTINGS_RELOAD } from '@coremail/core';

const log = createLogger('admin:services');
export const adminServicesRouter: RouterType = Router();
adminServicesRouter.use(requireArea('servers'));

// ── Valid service types ───────────────────────────────────────────────────────
const SERVICE_TYPES = ['SMTP_RECEIVE', 'SMTP_SEND', 'IMAP', 'POP3'] as const;
type SvcType = typeof SERVICE_TYPES[number];

/** Services that open a port of their own, all in one container (SMTP_SEND rows never listen). */
const LISTENING: SvcType[] = ['SMTP_RECEIVE', 'IMAP', 'POP3'];

/** Another listener, of any mail service, already uses this port (409). */
export async function portTaken(service: SvcType, port: number, exceptId?: string): Promise<boolean> {
  const other = await prisma.serviceListener.findFirst({
    where: { service: LISTENING.includes(service) ? { in: LISTENING } : service, port, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
    select: { id: true },
  });
  return other !== null;
}

/** Refuses a port that is in use on this server (409, answered = true). */
async function refuseTakenPort(res: Response, service: SvcType, port: number, exceptId?: string): Promise<boolean> {
  if (LISTENING.includes(service) && internalPorts(httpsServerState().port).has(port)) {
    res.status(409).json({ error: `Port ${port} nutzt der Server selbst` });
    return true;
  }
  if (await portTaken(service, port, exceptId)) {
    res.status(409).json({ error: `Port ${port} ist bereits vergeben` });
    return true;
  }
  return false;
}

// Slug → DB enum (URL uses hyphens, DB underscores)
function slugToEnum(slug: string): SvcType | null {
  const upper = slug.toUpperCase().replace(/-/g, '_');
  return (SERVICE_TYPES as readonly string[]).includes(upper) ? upper as SvcType : null;
}

const ServiceTypeSchema = z.enum(SERVICE_TYPES);

const ListenerSchema = z.object({
  // IPv4/IPv6 literal the listener binds to (0.0.0.0 = all interfaces)
  address: z.string().trim().max(64).refine((a) => isIP(a) !== 0, 'IP address required').default('0.0.0.0'),
  port:    z.number().int().min(1).max(65535),
  ssl:     z.boolean().default(false),
  active:  z.boolean().default(true),
  // TLS 1.0/1.1 for old clients. Absent on PUT = unchanged, on POST = off.
  allowLegacyTls: z.boolean().optional(),
});

/** PUT: an absent `active` keeps the state, so a stale form never opens a closed port. */
const ListenerUpdateSchema = ListenerSchema.extend({ active: z.boolean().optional() });

/** Redis channel of the HTTPS proxy (tls-proxy.ts) — rebuilds its TLS contexts. */
const TLS_PROXY_RELOAD_CHANNEL = 'coremail:tls:reload';

/** Pure: audit action for a legacy-TLS change (settings.* = always audited), or null when unchanged. */
export function legacyTlsAuditAction(before: boolean, after: boolean): string | null {
  if (before === after) return null;
  return after ? 'settings.legacy-tls.enabled' : 'settings.legacy-tls.disabled';
}

const listenerTarget = (l: { id: string; service: string; address: string; port: number }) =>
  ({ type: 'ServiceListener', id: l.id, name: `${l.service} ${l.address}:${l.port}` });

/** Records a changed legacy-TLS flag (listener or HTTPS proxy). */
function auditLegacyTls(req: Request, target: { type: string; id: string; name: string }, before: boolean, after: boolean): void {
  const action = legacyTlsAuditAction(before, after);
  if (!action) return;
  audit({
    ...(req.apiUser ? { actorId: req.apiUser.userId, actorEmail: req.apiUser.email } : {}),
    action,
    targetType: target.type,
    targetId: target.id,
    targetName: target.name,
    changes: { allowLegacyTls: { from: before, to: after } },
    ...auditContext(req),
  });
  log.warn({ target: target.name, allowLegacyTls: after }, after
    ? 'TLS 1.0/1.1 enabled for old clients'
    : 'TLS 1.0/1.1 disabled');
}

// ── Default listeners per service (seeded on first fetch) ──────────────────────
const DEFAULTS: { service: SvcType; address: string; port: number; ssl: boolean }[] = [
  { service: 'SMTP_RECEIVE', address: '0.0.0.0', port: 25,  ssl: false },
  { service: 'SMTP_RECEIVE', address: '0.0.0.0', port: 465, ssl: true  },
  // 587 = submission with STARTTLS (ssl:false); ssl:true would start implicit TLS
  // on 587 and break every client. Same seed as smtp-server/src/server.ts.
  { service: 'SMTP_RECEIVE', address: '0.0.0.0', port: 587, ssl: false },
  { service: 'SMTP_SEND',    address: '0.0.0.0', port: 587, ssl: true  },
  { service: 'IMAP',         address: '0.0.0.0', port: 143, ssl: false },
  { service: 'IMAP',         address: '0.0.0.0', port: 993, ssl: true  },
  { service: 'POP3',         address: '0.0.0.0', port: 110, ssl: false },
  { service: 'POP3',         address: '0.0.0.0', port: 995, ssl: true  },
];

async function ensureDefaults(service: SvcType) {
  const count = await prisma.serviceListener.count({ where: { service } });
  if (count === 0) {
    const defs = DEFAULTS.filter(d => d.service === service);
    if (defs.length > 0) {
      await prisma.serviceListener.createMany({ data: defs });
    }
  }
}

/** Publishes a Redis reload signal for the responsible service process. */
async function publishReload(service: SvcType): Promise<void> {
  try {
    const redis = getRedisClient();
    await redis.publish(CHANNEL_SERVICE_LISTENERS_RELOAD, JSON.stringify({ service }));
  } catch (err) {
    log.warn({ err }, 'Failed to publish listener reload signal — service will pick up changes on next poll');
  }
}

// ── GET /overview ─────────────────────────────────────────────────────────────
adminServicesRouter.get('/overview', async (_req: Request, res: Response) => {
  try {
    // Seed all services with defaults if empty
    for (const svc of SERVICE_TYPES) {
      await ensureDefaults(svc);
    }

    const result: Record<string, { total: number; active: number }> = {};
    for (const svc of SERVICE_TYPES) {
      const [total, active] = await Promise.all([
        prisma.serviceListener.count({ where: { service: svc } }),
        prisma.serviceListener.count({ where: { service: svc, active: true } }),
      ]);
      result[svc] = { total, active };
    }
    res.json(result);
  } catch (err) {
    log.error({ err }, 'Failed to get service overview');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── GET /listeners/:service ───────────────────────────────────────────────────
adminServicesRouter.get('/listeners/:service', async (req: Request, res: Response) => {
  const svc = slugToEnum(req.params['service'] ?? '');
  if (!svc) { res.status(400).json({ error: 'Invalid service type' }); return; }

  await ensureDefaults(svc);
  const listeners = await prisma.serviceListener.findMany({
    where:   { service: svc },
    orderBy: { port: 'asc' },
  });
  res.json(listeners);
});

// ── POST /listeners/:service ──────────────────────────────────────────────────
adminServicesRouter.post('/listeners/:service', async (req: Request, res: Response) => {
  const svc = slugToEnum(req.params['service'] ?? '');
  if (!svc) { res.status(400).json({ error: 'Invalid service type' }); return; }

  const parsed = ListenerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: invalidInputMessage(parsed.error), details: parsed.error.issues });
    return;
  }
  if (await refuseTakenPort(res, svc, parsed.data.port)) return;
  const { allowLegacyTls, ...fields } = parsed.data;
  const listener = await prisma.serviceListener.create({
    data: { service: svc, ...fields, allowLegacyTls: allowLegacyTls ?? false },
  });
  log.info({ service: svc, port: parsed.data.port }, 'Listener added');
  auditLegacyTls(req, listenerTarget(listener), false, listener.allowLegacyTls);
  await publishReload(svc);
  res.status(201).json(listener);
});

// ── PUT /listeners/:id ────────────────────────────────────────────────────────
adminServicesRouter.put('/listeners/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const parsed = ListenerUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: invalidInputMessage(parsed.error), details: parsed.error.issues });
    return;
  }
  const existing = await prisma.serviceListener.findUnique({ where: { id }, select: { service: true, port: true, allowLegacyTls: true } });
  if (!existing) { res.status(404).json({ error: 'Listener not found' }); return; }
  if (parsed.data.port !== existing.port && await refuseTakenPort(res, existing.service as SvcType, parsed.data.port, id)) return;
  const { allowLegacyTls, active, ...fields } = parsed.data;
  try {
    const listener = await prisma.serviceListener.update({
      where: { id },
      data:  { ...fields, ...(active !== undefined ? { active } : {}), ...(allowLegacyTls !== undefined ? { allowLegacyTls } : {}) },
    });
    log.info({ id }, 'Listener updated');
    auditLegacyTls(req, listenerTarget(listener), existing.allowLegacyTls === true, listener.allowLegacyTls === true);
    await publishReload(listener.service as SvcType);
    res.json(listener);
  } catch {
    res.status(404).json({ error: 'Listener not found' });
  }
});

// ── PATCH /listeners/:id/toggle ───────────────────────────────────────────────
adminServicesRouter.patch('/listeners/:id/toggle', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const body = z.object({ active: z.boolean().optional() }).safeParse(req.body ?? {});
  if (!body.success) { res.status(400).json({ error: invalidInputMessage(body.error) }); return; }
  try {
    const existing = await prisma.serviceListener.findUniqueOrThrow({ where: { id } });
    const listener = await prisma.serviceListener.update({
      where: { id },
      data:  { active: body.data.active ?? !existing.active }, // without a wanted state: the other one
    });
    log.info({ id, active: listener.active }, 'Listener toggled');

    // Signal the responsible service to reload its listeners
    try {
      const redis = getRedisClient();
      await redis.publish(
        CHANNEL_SERVICE_LISTENERS_RELOAD,
        JSON.stringify({ service: listener.service, port: listener.port, active: listener.active }),
      );
    } catch (err) {
      log.warn({ err }, 'Failed to publish listener reload signal — service must be restarted manually');
    }

    res.json(listener);
  } catch {
    res.status(404).json({ error: 'Listener not found' });
  }
});

// ── DELETE /listeners/:id ─────────────────────────────────────────────────────
adminServicesRouter.delete('/listeners/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  try {
    // Read first (for the service type), then delete, then reload signal
    const existing = await prisma.serviceListener.findUniqueOrThrow({ where: { id } });
    await prisma.serviceListener.delete({ where: { id } });
    log.info({ id, service: existing.service, port: existing.port }, 'Listener deleted');
    await publishReload(existing.service as SvcType);
    res.status(204).end();
  } catch {
    res.status(404).json({ error: 'Listener not found' });
  }
});

// ── POST /listeners/:service/restore-defaults ────────────────────────────────
adminServicesRouter.post('/listeners/:service/restore-defaults', async (req: Request, res: Response) => {
  const svc = slugToEnum(req.params['service'] ?? '');
  if (!svc) { res.status(400).json({ error: 'Invalid service type' }); return; }

  try {
    const defs = DEFAULTS.filter(d => d.service === svc);
    if (defs.length === 0) {
      res.status(400).json({ error: 'No defaults defined for this service' });
      return;
    }

    const foreign = LISTENING.includes(svc) && await prisma.serviceListener.findFirst({
      where: { service: { in: LISTENING.filter((s) => s !== svc) }, port: { in: defs.map((d) => d.port) } }, select: { port: true },
    });
    if (foreign) { res.status(409).json({ error: `Port ${foreign.port} ist bereits vergeben` }); return; }

    // Delete all existing listeners, then create defaults with active=true
    await prisma.serviceListener.deleteMany({ where: { service: svc } });
    await prisma.serviceListener.createMany({
      data: defs.map(d => ({ ...d, active: true })),
    });
    log.info({ service: svc, count: defs.length }, 'Listener defaults restored');

    // Send reload signal so ports are restarted immediately
    await publishReload(svc);

    const listeners = await prisma.serviceListener.findMany({
      where:   { service: svc },
      orderBy: { port: 'asc' },
    });
    res.json(listeners);
  } catch (err) {
    log.error({ err, service: svc }, 'Failed to restore listener defaults');
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ── GET /listening ────────────────────────────────────────────────────────────
/** { [listenerId]: 'ok' | 'closed' | 'fallback' } for every active mail port. */
adminServicesRouter.get('/listening', async (_req: Request, res: Response) => {
  const rows = await prisma.serviceListener.findMany({
    where: { active: true, service: { in: LISTENING } }, select: { id: true, address: true, port: true },
  });
  const states = await Promise.all(rows.map(async (l) => [l.id, await checkListener(l)] as const));
  res.set('Cache-Control', 'no-store').json(Object.fromEntries(states));
});

// ── HTTPS proxy TLS policy ────────────────────────────────────────────────────
adminServicesRouter.get('/https-tls', async (_req: Request, res: Response) => {
  const s = await prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: { httpsAllowLegacyTls: true } });
  res.json({ allowLegacyTls: s?.httpsAllowLegacyTls === true });
});

const HttpsTlsSchema = z.object({ allowLegacyTls: z.boolean() });

adminServicesRouter.put('/https-tls', async (req: Request, res: Response) => {
  const parsed = HttpsTlsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: invalidInputMessage(parsed.error), details: parsed.error.issues });
    return;
  }
  const before = await prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: { httpsAllowLegacyTls: true } });
  const after = parsed.data.allowLegacyTls;
  await prisma.serverSettings.upsert({
    where:  { id: 'singleton' },
    update: { httpsAllowLegacyTls: after },
    create: { id: 'singleton', httpsAllowLegacyTls: after },
  });
  auditLegacyTls(req, { type: 'ServerSettings', id: 'singleton', name: 'HTTPS' }, before?.httpsAllowLegacyTls === true, after);
  try {
    await getRedisClient().publish(TLS_PROXY_RELOAD_CHANNEL, JSON.stringify({ reason: 'https-tls' }));
  } catch (err) {
    log.warn({ err }, 'Failed to publish TLS proxy reload — applies on the next certificate reload');
  }
  res.json({ allowLegacyTls: after });
});

// ── IMAP: delimiter of the shared / delegated namespaces (10.24) ─────────────
adminServicesRouter.get('/imap-namespaces', async (_req: Request, res: Response) => {
  const s = await prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: { imapSharedDotDelimiter: true } });
  res.json({ sharedDotDelimiter: s?.imapSharedDotDelimiter === true });
});

const ImapNamespacesSchema = z.object({ sharedDotDelimiter: z.boolean() });

adminServicesRouter.put('/imap-namespaces', async (req: Request, res: Response) => {
  const parsed = ImapNamespacesSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: invalidInputMessage(parsed.error), details: parsed.error.issues });
    return;
  }
  const before = (await prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: { imapSharedDotDelimiter: true } }))?.imapSharedDotDelimiter === true;
  const after = parsed.data.sharedDotDelimiter;
  await prisma.serverSettings.upsert({
    where:  { id: 'singleton' },
    update: { imapSharedDotDelimiter: after },
    create: { id: 'singleton', imapSharedDotDelimiter: after },
  });
  if (before !== after) {
    audit({
      ...(req.apiUser ? { actorId: req.apiUser.userId, actorEmail: req.apiUser.email } : {}),
      action: 'settings.imap-shared-delimiter.update', targetType: 'ServerSettings', targetId: 'singleton', targetName: 'IMAP',
      changes: { sharedDotDelimiter: { from: before, to: after } }, ...auditContext(req),
    });
  }
  try {
    await getRedisClient().publish(CHANNEL_SETTINGS_RELOAD, JSON.stringify({ type: 'imap-namespaces' }));
  } catch (err) {
    log.warn({ err }, 'Failed to publish settings reload — IMAP applies the change at its next settings reload');
  }
  res.json({ sharedDotDelimiter: after });
});

// ── Re-export Zod schema for type inference ───────────────────────────────────
export { ServiceTypeSchema };
