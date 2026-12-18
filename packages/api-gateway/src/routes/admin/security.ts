import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { createConnection } from 'node:net';
import { z } from 'zod';
import { prisma } from '@coremail/storage';
import { requireArea } from '../../middleware/auth.js';
import { requireUnscoped } from '../../middleware/admin-scope.js';
import { rspamdControllerHeaders } from '../../lib/rspamd-controller.js';
import { getRedisClient, parseCidr, CHANNEL_SETTINGS_RELOAD } from '@coremail/core';
import { adminClamavRouter } from './security-clamav.js';
import { adminSecurityCapabilitiesRouter } from './security-capabilities.js';
import { adminSenderListsRouter } from './security-sender-lists.js';
import { adminSpoofingRouter } from './security-spoofing.js';

export const adminSecurityRouter: RouterType = Router();
adminSecurityRouter.use(requireArea('hygiene'));
// Sender block / allow lists (9.4) — 9.5: the only part of /security a scoped
// admin reaches (DOMAIN / USER entries of its domains, see the router).
adminSecurityRouter.use('/sender-lists', adminSenderListsRouter);
// 9.5: everything below is server-wide (filter engines, DNSBL, spoofing policy,
// rspamd) — organisation-wide admins only.
adminSecurityRouter.use(requireUnscoped);
// ClamAV policy, status and EICAR self-test (9.2)
adminSecurityRouter.use('/clamav', adminClamavRouter);
// rspamd / ClamAV deployment state for the BCP (9.3)
adminSecurityRouter.use('/capabilities', adminSecurityCapabilitiesRouter);
// Local-domain anti-spoofing (9.4)
adminSecurityRouter.use('/spoofing', adminSpoofingRouter);

const RSPAMD_URL  = process.env['RSPAMD_URL']  ?? 'http://rspamd:11334';
const CLAMAV_HOST = process.env['CLAMAV_HOST'] ?? 'clamav';
const CLAMAV_PORT = parseInt(process.env['CLAMAV_PORT'] ?? '3310', 10);

// ── helpers ──────────────────────────────────────────────────────────────────

const GREYLIST_DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/** An entry security-filter isGreylistExempt can match: IP, CIDR (IPv4 / IPv6), sender domain or full sender address. */
export function isGreylistWhitelistEntry(entry: string): boolean {
  if (parseCidr(entry)) return true;
  const at = entry.lastIndexOf('@');
  if (at === -1) return GREYLIST_DOMAIN_RE.test(entry);
  const local = entry.slice(0, at);
  return local.length >= 1 && local.length <= 64 && !/[\s@]/.test(local) && GREYLIST_DOMAIN_RE.test(entry.slice(at + 1));
}

/**
 * SmtpSettings.greylistWhitelist as both editors accept it (security PUT, hygiene area; SMTP
 * config PUT, servers area): at most 1000 entries of at most 253 characters each.
 */
export const greylistWhitelistSchema = z.array(
  z.string().trim().min(1).max(253).refine(isGreylistWhitelistEntry, 'Expected an IP address, a CIDR range, a domain or a sender address'),
).max(1000);

async function rspamdFetch<T>(path: string, opts?: RequestInit): Promise<T> {
  const r = await fetch(`${RSPAMD_URL}${path}`, {
    ...opts,
    signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json', ...rspamdControllerHeaders(), ...(opts?.headers ?? {}) },
  });
  if (!r.ok) throw new Error(`rspamd HTTP ${r.status}`);
  return r.json() as Promise<T>;
}

function checkClamAV(): Promise<{ version: string }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(CLAMAV_PORT, CLAMAV_HOST);
    let buf = '';
    const t = setTimeout(() => { socket.destroy(); reject(new Error('timeout')); }, 4000);
    socket.on('connect', () => socket.write('VERSION\n'));
    socket.on('data',    (c) => { buf += c.toString(); });
    socket.on('end',     () => { clearTimeout(t); resolve({ version: buf.trim() }); });
    socket.on('error',   (e) => { clearTimeout(t); reject(e); });
  });
}

async function getOrCreateSettings() {
  const sec = await prisma.securitySettings.upsert({
    where:  { id: 'singleton' },
    update: {},
    create: { id: 'singleton' },
  });
  return withSmtpGreylist(sec);
}

/**
 * Greylisting has a single source of truth: SmtpSettings. 10.12: edited only
 * on the Protection page (Schutzfilter → Greylisting, with the whitelist);
 * GET shows the SmtpSettings values, PUT writes through.
 */
async function withSmtpGreylist<T extends object>(sec: T): Promise<T> {
  const smtp = await prisma.smtpSettings.findUnique({
    where:  { id: 'singleton' },
    select: { greylistingEnabled: true, greylistWaitSec: true, greylistTtlHours: true, greylistWhitelist: true },
  }).catch(() => null);
  if (!smtp) return sec;
  return {
    ...sec, greylistEnabled: smtp.greylistingEnabled, greylistWaitSec: smtp.greylistWaitSec, greylistTtlHours: smtp.greylistTtlHours,
    greylistWhitelist: Array.isArray(smtp.greylistWhitelist) ? smtp.greylistWhitelist : [],
  };
}

// ── GET /admin/security/settings ─────────────────────────────────────────────
adminSecurityRouter.get('/settings', async (_req: Request, res: Response) => {
  const settings = await getOrCreateSettings();
  res.json(settings);
});

// ── PUT /admin/security/settings ─────────────────────────────────────────────
adminSecurityRouter.put('/settings', async (req: Request, res: Response) => {
  const schema = z.object({
    greylistEnabled:      z.boolean().optional(),
    greylistWaitSec:      z.number().int().min(60).max(3600).optional(),
    greylistTtlHours:     z.number().int().min(1).max(168).optional(),
    greylistWhitelist:    greylistWhitelistSchema.optional(),
    dnsblEnabled:         z.boolean().optional(),
    dnsblZones:           z.array(z.string().min(3)).optional(),
    geoipMode:            z.enum(['DISABLED', 'WHITELIST', 'BLACKLIST']).optional(),
    geoipCountries:       z.array(z.string().length(2)).optional(),
    attachmentEnabled:    z.boolean().optional(),
    attachmentMaxSizeMb:  z.number().int().min(1).max(500).optional(),
    attachmentBlockedExt: z.array(z.string()).optional(),
    rspamdEnabled:             z.boolean().optional(),
    rspamdGreylistScore:       z.number().min(0).max(100).optional(),
    rspamdSpamScore:           z.number().min(0).max(100).optional(),
    rspamdRejectScore:         z.number().min(0).max(100).optional(),
    rspamdBlockOnFailure:      z.boolean().optional(),
    rspamdAutolearn:           z.boolean().optional(),
    rspamdAutolearnSpam:       z.number().min(0).max(100).optional(),
    rspamdAutolearnHam:        z.number().min(-10).max(0).optional(),
    rspamdAddSpamHeader:       z.boolean().optional(),
    rspamdExtendedHeaders:     z.boolean().optional(),
    rspamdRewriteSubject:      z.boolean().optional(),
    rspamdSubjectTag:          z.string().max(32).optional(),
    rspamdPhishingEnabled:     z.boolean().optional(),
    rspamdFuzzyEnabled:        z.boolean().optional(),
    rspamdUrlEnabled:          z.boolean().optional(),
    rspamdMxCheckEnabled:      z.boolean().optional(),
    clamavEnabled:             z.boolean().optional(),
    clamavAction:              z.enum(['quarantine', 'reject', 'pass']).optional(),
    clamavBlockOnFailure:      z.boolean().optional(),
    clamavScanArchives:        z.boolean().optional(),
    clamavScanHtml:            z.boolean().optional(),
    clamavBlockEncryptedArch:  z.boolean().optional(),
    clamavMaxFileSizeMb:       z.number().int().min(1).max(500).optional(),
    clamavMaxScanSizeMb:       z.number().int().min(1).max(2048).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }

  // 9.2: the spam (→ Junk) threshold must stay below the reject threshold — the
  // BCP checks it, the API did not (a reject score below the spam score rejects
  // everything that would have gone to Junk). Checked against the stored values
  // when only one of the two is sent.
  if (parsed.data.rspamdSpamScore !== undefined || parsed.data.rspamdRejectScore !== undefined) {
    const cur = await prisma.securitySettings.findUnique({
      where: { id: 'singleton' }, select: { rspamdSpamScore: true, rspamdRejectScore: true },
    });
    const spam   = parsed.data.rspamdSpamScore   ?? cur?.rspamdSpamScore   ?? 6;
    const reject = parsed.data.rspamdRejectScore ?? cur?.rspamdRejectScore ?? 15;
    if (spam >= reject) {
      res.status(400).json({ error: 'The spam score must be lower than the reject score', code: 'RSPAMD_THRESHOLDS' });
      return;
    }
  }

  // the whitelist lives only in SmtpSettings (written below)
  const { greylistWhitelist, ...securityData } = parsed.data;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const settings = await prisma.securitySettings.upsert({
    where:  { id: 'singleton' },
    update: securityData as any,
    create: { id: 'singleton', ...securityData } as any,
  });

  // Write greylisting through to SmtpSettings (single source of truth, see withSmtpGreylist)
  const grey = {
    ...(parsed.data.greylistEnabled  !== undefined ? { greylistingEnabled: parsed.data.greylistEnabled } : {}),
    ...(parsed.data.greylistWaitSec  !== undefined ? { greylistWaitSec:    parsed.data.greylistWaitSec } : {}),
    ...(parsed.data.greylistTtlHours !== undefined ? { greylistTtlHours:   parsed.data.greylistTtlHours } : {}),
    ...(greylistWhitelist !== undefined ? { greylistWhitelist } : {}),
  };
  if (Object.keys(grey).length > 0) {
    await prisma.smtpSettings.upsert({
      where:  { id: 'singleton' },
      update: grey,
      create: { id: 'singleton', ...grey },
    });
  }

  // Sync action thresholds to rspamd controller if score values changed
  if (
    parsed.data.rspamdGreylistScore !== undefined ||
    parsed.data.rspamdSpamScore     !== undefined ||
    parsed.data.rspamdRejectScore   !== undefined
  ) {
    try {
      await rspamdFetch('/saveactions', {
        method: 'POST',
        body: JSON.stringify([
          { reject:       settings.rspamdRejectScore },
          { 'add header': settings.rspamdSpamScore   },
          { greylist:     settings.rspamdGreylistScore },
        ]),
      });
    } catch {
      // non-fatal — rspamd may not be running yet
    }
  }

  // Sync autolearn thresholds to rspamd if changed
  if (
    parsed.data.rspamdAutolearn    !== undefined ||
    parsed.data.rspamdAutolearnSpam !== undefined ||
    parsed.data.rspamdAutolearnHam  !== undefined
  ) {
    try {
      await rspamdFetch('/config/set', {
        method: 'POST',
        body: JSON.stringify({
          'classifier-bayes': {
            autolearn:                settings.rspamdAutolearn,
            autolearn_spam_threshold: settings.rspamdAutolearnSpam,
            autolearn_ham_threshold:  settings.rspamdAutolearnHam,
          },
        }),
      });
    } catch {
      // non-fatal — rspamd config/set may not be available in all deployments
    }
  }

  // Notify security-filter to reload settings from DB (hot-reload)
  void getRedisClient().publish(CHANNEL_SETTINGS_RELOAD, '').catch(() => {});

  res.json(await withSmtpGreylist(settings));
});

// ── GET /admin/security/status ────────────────────────────────────────────────
adminSecurityRouter.get('/status', async (_req: Request, res: Response) => {
  // /ping needs no auth and always returns "pong"
  async function pingRspamd(): Promise<void> {
    const r = await fetch(`${RSPAMD_URL}/ping`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`rspamd HTTP ${r.status}`);
    const text = await r.text();
    if (!text.includes('pong')) throw new Error('unexpected response');
  }

  const [rspamdResult, clamavResult] = await Promise.allSettled([
    pingRspamd(),
    checkClamAV(),
  ]);

  res.json({
    rspamd: rspamdResult.status === 'fulfilled'
      ? { online: true }
      : { online: false, error: String((rspamdResult.reason as Error).message) },
    clamav: clamavResult.status === 'fulfilled'
      ? { online: true,  ...clamavResult.value }
      : { online: false, error: String((clamavResult.reason as Error).message) },
  });
});

// ── GET /admin/security/rspamd/stat ──────────────────────────────────────────
adminSecurityRouter.get('/rspamd/stat', async (_req: Request, res: Response) => {
  try {
    const data = await rspamdFetch<Record<string, unknown>>('/stat');
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: String((e as Error).message) });
  }
});

// ── GET /admin/security/rspamd/symbols ───────────────────────────────────────
adminSecurityRouter.get('/rspamd/symbols', async (_req: Request, res: Response) => {
  try {
    const data = await rspamdFetch<Record<string, unknown>>('/symbols');
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: String((e as Error).message) });
  }
});

// ── GET /admin/security/rspamd/history ───────────────────────────────────────
adminSecurityRouter.get('/rspamd/history', async (_req: Request, res: Response) => {
  try {
    const data = await rspamdFetch<Record<string, unknown>>('/history');
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: String((e as Error).message) });
  }
});

// POST /admin/security/rspamd/learn/:type is deprecated (9.2): it forwarded a JSON
// body instead of a message, so rspamd never learned anything. Bayes training
// happens through the users' Junk/Not-junk actions (security-filter /learn/*).
// The route stays (410 with an explanation) so API clients get a clear answer;
// removing it is a MAJOR change.
adminSecurityRouter.post('/rspamd/learn/:type', (_req: Request, res: Response) => {
  res.status(410).json({
    error: 'Deprecated: this endpoint never trained rspamd. Use the webmail Junk / Not junk actions, which send the message to rspamd.',
    code: 'DEPRECATED',
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// DNSBL Zone Management
// ═════════════════════════════════════════════════════════════════════════════
import { promises as dns } from 'node:dns';

const HOST_RE = /^[a-z0-9.-]+\.[a-z]{2,}$/i;
const DnsblActionEnum = z.enum(['REJECT', 'TAG', 'SCORE_ONLY']);

const CreateDnsblZoneSchema = z.object({
  host:        z.string().min(3).max(253).regex(HOST_RE, 'Ungültiger Hostname'),
  name:        z.string().min(1).max(80),
  description: z.string().max(500).optional(),
  enabled:     z.boolean().optional(),
  action:      DnsblActionEnum.optional(),
  weight:      z.number().int().min(0).max(100).optional(),
  isWhitelist: z.boolean().optional(),
  sortOrder:   z.number().int().optional(),
});

const PatchDnsblZoneSchema = CreateDnsblZoneSchema.partial();

// ── GET /admin/security/dnsbl ─────────────────────────────────────────────────
adminSecurityRouter.get('/dnsbl', async (_req: Request, res: Response) => {
  const zones = await prisma.dnsblZone.findMany({
    orderBy: { sortOrder: 'asc' },
  });
  res.json(zones);
});

// ── POST /admin/security/dnsbl ────────────────────────────────────────────────
adminSecurityRouter.post('/dnsbl', async (req: Request, res: Response) => {
  const parsed = CreateDnsblZoneSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' }); return; }
  const exists = await prisma.dnsblZone.findUnique({ where: { host: parsed.data.host.toLowerCase() } });
  if (exists) { res.status(409).json({ error: 'Zone existiert bereits' }); return; }
  const data: Record<string, unknown> = {
    host: parsed.data.host.toLowerCase(),
    name: parsed.data.name,
    isBuiltin: false,
  };
  if (parsed.data.description !== undefined) data['description'] = parsed.data.description;
  if (parsed.data.enabled !== undefined)     data['enabled']     = parsed.data.enabled;
  if (parsed.data.action !== undefined)      data['action']      = parsed.data.action;
  if (parsed.data.weight !== undefined)      data['weight']      = parsed.data.weight;
  if (parsed.data.isWhitelist !== undefined) data['isWhitelist'] = parsed.data.isWhitelist;
  if (parsed.data.sortOrder !== undefined)   data['sortOrder']   = parsed.data.sortOrder;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const zone = await prisma.dnsblZone.create({ data: data as any });
  res.status(201).json(zone);
});

// ── PATCH /admin/security/dnsbl/:id ───────────────────────────────────────────
adminSecurityRouter.patch('/dnsbl/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const parsed = PatchDnsblZoneSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }
  const zone = await prisma.dnsblZone.findUnique({ where: { id } });
  if (!zone) { res.status(404).json({ error: 'Zone nicht gefunden' }); return; }
  // Built-in: only enabled/action/weight/sortOrder may be changed
  if (zone.isBuiltin) {
    const allowed = ['enabled', 'action', 'weight', 'sortOrder'] as const;
    for (const k of Object.keys(parsed.data)) {
      if (!allowed.includes(k as typeof allowed[number])) {
        res.status(400).json({ error: `Built-in Zonen: nur ${allowed.join(', ')} änderbar` }); return;
      }
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const updated = await prisma.dnsblZone.update({ where: { id }, data: parsed.data as any });
  res.json(updated);
});

// ── DELETE /admin/security/dnsbl/:id ──────────────────────────────────────────
adminSecurityRouter.delete('/dnsbl/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const zone = await prisma.dnsblZone.findUnique({ where: { id } });
  if (!zone) { res.status(404).json({ error: 'Zone nicht gefunden' }); return; }
  if (zone.isBuiltin) { res.status(400).json({ error: 'Built-in Zonen können nur deaktiviert, nicht gelöscht werden' }); return; }
  await prisma.dnsblZone.delete({ where: { id } });
  res.json({ ok: true });
});

// ── POST /admin/security/dnsbl/test ───────────────────────────────────────────
// Body: { ip: "1.2.3.4" } → tests the IP against ALL zones (including disabled ones)
const TestSchema = z.object({ ip: z.string().min(7).max(45) });
adminSecurityRouter.post('/dnsbl/test', async (req: Request, res: Response) => {
  const parsed = TestSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'IP erforderlich' }); return; }
  const ip = parsed.data.ip.trim();

  // IPv4 reverse for DNSBL lookup
  const isIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(ip);
  const isIpv6 = ip.includes(':');
  if (!isIpv4 && !isIpv6) { res.status(400).json({ error: 'Keine gültige IPv4/IPv6' }); return; }

  let reversed = '';
  if (isIpv4) {
    reversed = ip.split('.').reverse().join('.');
  } else {
    // Simplified IPv6 expansion
    const expand = (s: string): string => {
      if (!s.includes('::')) return s.split(':').map((p) => p.padStart(4, '0')).join('');
      const [l, r] = s.split('::');
      const lp = l ? l.split(':') : [];
      const rp = r ? r.split(':') : [];
      const m  = 8 - lp.length - rp.length;
      return [...lp, ...Array.from({ length: m }, () => '0'), ...rp].map((p) => p.padStart(4, '0')).join('');
    };
    reversed = expand(ip).split('').reverse().join('.');
  }

  const zones = await prisma.dnsblZone.findMany({ orderBy: { sortOrder: 'asc' } });

  const results = await Promise.all(zones.map(async (z) => {
    const fqdn = `${reversed}.${z.host}`;
    try {
      const addresses = await Promise.race([
        dns.resolve4(fqdn),
        new Promise<string[]>((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000)),
      ]);
      return { zoneId: z.id, host: z.host, name: z.name, enabled: z.enabled, isWhitelist: z.isWhitelist, listed: true, response: addresses[0] ?? null };
    } catch {
      return { zoneId: z.id, host: z.host, name: z.name, enabled: z.enabled, isWhitelist: z.isWhitelist, listed: false, response: null };
    }
  }));

  res.json({ ip, results });
});

// ── GET /admin/security/dnsbl/stats?days=7 ────────────────────────────────────
// Aggregates hits per zone over the last N days
adminSecurityRouter.get('/dnsbl/stats', async (req: Request, res: Response) => {
  const days = Math.min(Math.max(parseInt(String(req.query['days'] ?? '7'), 10), 1), 90);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  const rows = await prisma.dnsblHit.groupBy({
    by: ['zoneId'],
    where: { hitAt: { gte: since } },
    _count: { _all: true },
  });

  const zones = await prisma.dnsblZone.findMany({
    where: { id: { in: rows.map((r) => r.zoneId) } },
    select: { id: true, host: true, name: true },
  });

  const total = rows.reduce((s, r) => s + r._count._all, 0);
  const perZone = rows
    .map((r) => {
      const z = zones.find((x) => x.id === r.zoneId);
      return { zoneId: r.zoneId, host: z?.host ?? '?', name: z?.name ?? '?', hits: r._count._all };
    })
    .sort((a, b) => b.hits - a.hits);

  const recent = await prisma.dnsblHit.findMany({
    where: { hitAt: { gte: since } },
    orderBy: { hitAt: 'desc' },
    take: 50,
    include: { zone: { select: { host: true, name: true } } },
  });

  res.json({
    days,
    total,
    perZone,
    recent: recent.map((h) => ({
      id: h.id,
      ip: h.ip,
      hitAt: h.hitAt,
      response: h.response,
      zoneHost: h.zone.host,
      zoneName: h.zone.name,
    })),
  });
});

// ── GET /admin/security/dns-check ─────────────────────────────────────────────
// Runs a DNS-poisoning integrity check and returns the results.
// Proxied to the security-filter service (localhost:3002/dns-integrity).
adminSecurityRouter.get('/dns-check', async (_req: Request, res: Response) => {
  const SECURITY_FILTER_URL = process.env['SECURITY_FILTER_URL'] ?? 'http://localhost:3002';
  try {
    const r = await fetch(`${SECURITY_FILTER_URL}/dns-integrity`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (r.ok) {
      const data = await r.json();
      res.json(data);
    } else {
      res.status(502).json({ error: `security-filter HTTP ${r.status}` });
    }
  } catch (err) {
    res.status(503).json({ error: 'DNS check service unavailable', detail: String(err) });
  }
});

