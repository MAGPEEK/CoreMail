/**
 * 10.5 — Admin: attack protection (BCP → Schutz → Angriffsschutz),
 * docs/attack-protection.md. Area hygiene (write HYGIENE_MANAGEMENT, read
 * VIEW_ONLY_ORG), organisation-wide only (requireUnscoped — client IPs and
 * locks are server-wide data).
 *
 * GET    /api/v1/admin/security/protection/locks          currently locked IPs + accounts (Redis)
 * POST   /api/v1/admin/security/protection/locks/release  { scope, id, resetStrikes? } — audit security.lock.release
 * GET    /api/v1/admin/security/protection/rules          block list + exceptions (+ the caller's IP)
 * POST   /api/v1/admin/security/protection/rules          { kind, cidr, note?, expiresInDays?, confirmOwnIp? } — audit security.ip-rule.create
 * DELETE /api/v1/admin/security/protection/rules/:id      audit security.ip-rule.delete
 * GET    /api/v1/admin/security/protection/settings       notifications + repeat-offender escalation
 * PUT    /api/v1/admin/security/protection/settings       audit security.protection.settings.update
 *
 * 10.14.0: lock and rule entries carry `country` (ISO 3166-1 alpha-2 or null) from the
 * local GeoIP database (storage geoip.ts); rules only when they cover one address
 * or one IPv6 /64.
 *
 * 12.6.0, additive: locks and block entries carry `exempt` (an exception covers them, they
 * have no effect); the release answer names the block entries that still cover the address
 * (`stillBlockedBy`), a block entry the others that hold all of it (`coveredBy`); the settings carry the limits in effect (`lockLimits`,
 * `autoBlockSteps`, `repeatWindowDays`, `failureWindowSec`).
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import { createLogger, getRedisClient } from '@coremail/core';
import {
  prisma, parseCidr, cidrContains, publishIpAccessReload,
  listActiveLocks, releaseLock, lockIdOf, resetRepeatCounter,
  loadAttackProtectionSettings, saveAttackProtectionSettings, settingsFromRow, attackNoticeRecipients,
  autoBlockEscalation, effectiveMailAuthLimits, FAILURE_WINDOW_SEC,
  invalidateAttackProtectionSettings, ATTACK_PROTECTION_LIMITS, MAX_IP_RULES_PER_KIND, REPEAT_LOCK_WINDOW_SEC,
  buildIpAccessMatcher, createExemptIpMatcher, isPrivateOrLoopbackIp, normalizeIp, siteCountry,
  type LockScanRedis, type AttackProtectionSettings,
} from '@coremail/storage';
import { requireArea } from '../../middleware/auth.js';
import { requireUnscoped } from '../../middleware/admin-scope.js';
import { audit, auditContext } from '../../lib/audit.js';

const log = createLogger('admin:security-protection');
export const adminSecurityProtectionRouter: RouterType = Router();
adminSecurityProtectionRouter.use(requireArea('hygiene'), requireUnscoped); // server-wide (client IPs, locks)

// ── Test seams ────────────────────────────────────────────────────────────────
let redisOverride: LockScanRedis | null = null;
/** Tests: an in-memory Redis for the lock view (null = the shared client). */
export function setProtectionRedisForTests(r: LockScanRedis | null): void { redisOverride = r; }
const lockRedis = (): LockScanRedis => redisOverride ?? (getRedisClient() as unknown as LockScanRedis);

/** Smallest accepted prefix per family — a list entry never covers a whole address family. */
export const MIN_PREFIX = { 4: 8, 6: 16 } as const;

const actorOf = (req: Request) => ({ actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email });
const callerIp = (req: Request): string => normalizeIp(req.ip ?? req.socket?.remoteAddress ?? '');

interface RuleRow {
  id: string; kind: 'BLOCK' | 'ALLOW'; cidr: string; note: string; auto: boolean;
  expiresAt: Date | null; createdBy: string | null; createdAt: Date;
}
const isExpired = (r: RuleRow, now = Date.now()): boolean => r.expiresAt !== null && r.expiresAt.getTime() <= now;
const loadRules = async (): Promise<RuleRow[]> => await prisma.ipAccessRule.findMany({ orderBy: [{ createdAt: 'desc' }] }) as RuleRow[];

/** Exemptions from the environment (read-only on the page). */
function envExemptions(): { isExempt: (ip: string) => boolean; list: string[] } {
  const raw = process.env['MAIL_AUTH_EXEMPT_CIDRS'] ?? '';
  const { isExempt, invalid } = createExemptIpMatcher(raw);
  return { isExempt, list: raw.split(/[\s,]+/).map((s) => s.trim()).filter((s) => s && !invalid.includes(s)) };
}

/**
 * Finds the entries whose range holds all of an address or a range, the widest first. Looks up the ranges around
 * the target instead of comparing every entry: the lists hold up to MAX_IP_RULES_PER_KIND entries each.
 */
export function coverage(cidrs: readonly string[]): (target: string) => string[] {
  const entries = new Map<string, string>();
  const prefixes = new Set<number>();
  for (const text of cidrs) {
    const c = parseCidr(text);
    if (c) { entries.set(c.cidr, text); prefixes.add(c.prefix); }
  }
  const widestFirst = [...prefixes].sort((a, b) => a - b);
  return (target) => {
    const t = parseCidr(target);
    if (!t) return [];
    return widestFirst.filter((p) => p <= t.prefix).flatMap((p) => entries.get(parseCidr(`${t.address}/${p}`)?.cidr ?? '') ?? []);
  };
}
const activeCidrs = (rows: readonly RuleRow[], kind: RuleRow['kind']): string[] => rows.filter((r) => r.kind === kind && !isExpired(r)).map((r) => r.cidr);
/** Tells whether an exception covers all of an address or range: exceptions win over locks and the block list. */
function exemptionOf(rows: readonly RuleRow[]): (target: string) => boolean {
  const env = envExemptions();
  const allowed = coverage([...env.list, ...activeCidrs(rows, 'ALLOW')]);
  // one address: also ask the matcher in effect, which lets an IPv6 entry like ::/0 hold IPv4 addresses
  return (target) => {
    if (allowed(target).length > 0) return true;
    const t = parseCidr(target);
    return !!t && t.prefix === (t.family === 4 ? 32 : 128) && env.isExempt(t.address);
  };
}

const ruleView = (r: RuleRow, now = Date.now()) => ({
  id: r.id, kind: r.kind, cidr: r.cidr, country: siteCountry(r.cidr), note: r.note, auto: r.auto,
  expiresAt: r.expiresAt?.toISOString() ?? null, createdBy: r.createdBy, createdAt: r.createdAt.toISOString(),
  expired: isExpired(r, now),
});

// ── Locks ─────────────────────────────────────────────────────────────────────

adminSecurityProtectionRouter.get('/locks', async (_req: Request, res: Response) => {
  const exempt = exemptionOf(await loadRules());
  try {
    const r = await listActiveLocks(lockRedis(), { max: 500 });
    const withCountry = (l: (typeof r.ips)[number]) => ({ ...l, country: siteCountry(l.ip) });
    res.json({ ...r, ips: r.ips.map((l) => ({ ...withCountry(l), exempt: exempt(l.id) })), accounts: r.accounts.map(withCountry), repeatWindowDays: REPEAT_LOCK_WINDOW_SEC / 86_400 });
  } catch (err) {
    log.warn({ err }, 'lock view failed — Redis unavailable?');
    res.status(503).json({ error: 'Sperren können nicht gelesen werden (Redis nicht erreichbar)', code: 'REDIS_UNAVAILABLE' });
  }
});

const ReleaseSchema = z.object({
  scope: z.enum(['ip', 'account']),
  id: z.string().trim().min(1).max(254),
  resetStrikes: z.boolean().optional(),
});

adminSecurityProtectionRouter.post('/locks/release', async (req: Request, res: Response) => {
  const parsed = ReleaseSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Ungültige Eingabe', code: 'VALIDATION' }); return; }
  const { scope, resetStrikes } = parsed.data;
  const id = lockIdOf(scope, parsed.data.id);
  if (!id) { res.status(400).json({ error: scope === 'ip' ? 'Ungültige IP-Adresse' : 'Ungültige Konto-Kennung', code: 'INVALID_ID' }); return; }
  // read before the release: a failure here must not hide that something was unlocked
  let stillBlockedBy: string[] = [];
  if (scope === 'ip') {
    const rows = await loadRules();
    if (!exemptionOf(rows)(parsed.data.id)) stillBlockedBy = coverage(activeCidrs(rows, 'BLOCK'))(parsed.data.id);
  }
  let result: Awaited<ReturnType<typeof releaseLock>>;
  try {
    result = await releaseLock(lockRedis(), scope, id, { resetStrikes: resetStrikes === true });
  } catch (err) {
    log.warn({ err }, 'lock release failed — Redis unavailable?');
    res.status(503).json({ error: 'Sperre kann nicht aufgehoben werden (Redis nicht erreichbar)', code: 'REDIS_UNAVAILABLE' });
    return;
  }
  const targetName = scope === 'ip' ? id : (result.info?.account ?? id);
  audit({
    ...actorOf(req),
    action: 'security.lock.release', targetType: scope === 'ip' ? 'ip' : 'account', targetId: id, targetName,
    changes: { scope, resetStrikes: resetStrikes === true, wasLocked: result.released, protocol: result.info?.protocol ?? null, strikes: result.info?.strikes ?? null },
    ...auditContext(req),
  });
  log.info({ scope, id: scope === 'ip' ? id : '(account)', released: result.released }, 'lock released by an admin');
  res.json({ released: result.released, scope, id, stillBlockedBy });
});

// ── Block list / exceptions ───────────────────────────────────────────────────

adminSecurityProtectionRouter.get('/rules', async (req: Request, res: Response) => {
  const rows = await loadRules();
  const now = Date.now();
  const ip = callerIp(req);
  const env = envExemptions();
  const exempt = exemptionOf(rows);
  const blocking = coverage(activeCidrs(rows, 'BLOCK'));
  res.json({
    // coveredBy: what still blocks all of it when this entry goes
    block: rows.filter((r) => r.kind === 'BLOCK').map((r) => ({ ...ruleView(r, now), exempt: exempt(r.cidr), coveredBy: blocking(r.cidr).filter((c) => c !== r.cidr) })),
    allow: rows.filter((r) => r.kind === 'ALLOW').map((r) => ruleView(r, now)),
    callerIp: ip,
    // from the rows just read: the in-memory list may lag behind a change
    callerVerdict: env.isExempt(ip) ? 'allow' : buildIpAccessMatcher(rows, now).verdict(ip),
    callerPrivate: isPrivateOrLoopbackIp(ip),
    envExempt: env.list,
    maxEntries: MAX_IP_RULES_PER_KIND,
    minPrefix: MIN_PREFIX,
  });
});

const RuleSchema = z.object({
  kind: z.enum(['BLOCK', 'ALLOW']),
  cidr: z.string().trim().min(1).max(64),
  note: z.string().trim().max(200).optional(),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
  confirmOwnIp: z.boolean().optional(),
});

adminSecurityProtectionRouter.post('/rules', async (req: Request, res: Response) => {
  const parsed = RuleSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Ungültige Eingabe', code: 'VALIDATION' }); return; }
  const { kind, note, expiresInDays, confirmOwnIp } = parsed.data;
  const c = parseCidr(parsed.data.cidr);
  if (!c) { res.status(400).json({ error: 'Keine gültige IP-Adresse oder CIDR (z. B. 203.0.113.7 oder 203.0.113.0/24)', code: 'INVALID_CIDR' }); return; }
  if (c.prefix < MIN_PREFIX[c.family]) {
    res.status(400).json({ error: `Bereich zu groß — mindestens /${MIN_PREFIX[c.family]} (${c.family === 4 ? 'IPv4' : 'IPv6'})`, code: 'TOO_BROAD' });
    return;
  }
  if (kind === 'BLOCK' && (cidrContains(c, '127.0.0.1') || cidrContains(c, '::1'))) {
    res.status(400).json({ error: 'Loopback-Adressen können nicht gesperrt werden', code: 'LOOPBACK' });
    return;
  }
  const ip = callerIp(req);
  if (kind === 'BLOCK' && ip && cidrContains(c, ip) && confirmOwnIp !== true) {
    res.status(409).json({ error: `Dieser Eintrag sperrt Ihre eigene IP-Adresse (${ip}) — Sie verlieren sofort den Zugang zum BCP.`, code: 'BLOCKS_OWN_IP', callerIp: ip });
    return;
  }
  const exists = await prisma.ipAccessRule.findUnique({ where: { kind_cidr: { kind, cidr: c.cidr } } }) as RuleRow | null;
  if (exists && !isExpired(exists)) { res.status(409).json({ error: `${c.cidr} steht bereits in der Liste`, code: 'DUPLICATE' }); return; }
  // expired entries stay until the hourly purge and must not stand in the way (P2025: purged meanwhile)
  if (exists) await prisma.ipAccessRule.delete({ where: { id: exists.id } }).catch((err: unknown) => { if ((err as { code?: string }).code !== 'P2025') throw err; });
  const count = await prisma.ipAccessRule.count({ where: { kind } });
  if (count >= MAX_IP_RULES_PER_KIND) {
    res.status(409).json({ error: `Höchstens ${MAX_IP_RULES_PER_KIND} Einträge je Liste`, code: 'LIMIT' });
    return;
  }
  const expiresAt = expiresInDays ? new Date(Date.now() + expiresInDays * 86_400_000) : null;
  const row = await prisma.ipAccessRule.create({
    data: { kind, cidr: c.cidr, note: note ?? '', auto: false, expiresAt, createdBy: req.apiUser!.email },
  }) as RuleRow;
  await publishIpAccessReload();
  audit({
    ...actorOf(req),
    action: 'security.ip-rule.create', targetType: 'ip-rule', targetId: row.id, targetName: `${kind} ${c.cidr}`,
    changes: { kind, cidr: c.cidr, note: row.note, expiresAt: row.expiresAt?.toISOString() ?? null, ownIp: kind === 'BLOCK' && cidrContains(c, ip) },
    ...auditContext(req),
  });
  res.status(201).json(ruleView(row));
});

adminSecurityProtectionRouter.delete('/rules/:id', async (req: Request, res: Response) => {
  const id = String(req.params['id'] ?? '');
  const row = await prisma.ipAccessRule.findUnique({ where: { id } }) as RuleRow | null;
  if (!row) { res.status(404).json({ error: 'Eintrag nicht gefunden' }); return; }
  await prisma.ipAccessRule.delete({ where: { id } });
  await publishIpAccessReload();
  // An automatic entry removed by an admin: the repeat-offender count starts again.
  if (row.auto) {
    const ipOnly = row.cidr.replace(/\/(32|128)$/, '');
    await resetRepeatCounter(lockRedis(), ipOnly).catch(() => undefined);
  }
  audit({
    ...actorOf(req),
    action: 'security.ip-rule.delete', targetType: 'ip-rule', targetId: row.id, targetName: `${row.kind} ${row.cidr}`,
    changes: { kind: row.kind, cidr: row.cidr, note: row.note, auto: row.auto },
    ...auditContext(req),
  });
  res.status(204).end();
});

// ── Settings ──────────────────────────────────────────────────────────────────

function settingsView(s: AttackProtectionSettings, effectiveRecipients: string[]) {
  const m = effectiveMailAuthLimits();
  return {
    ...s, effectiveRecipients, limits: ATTACK_PROTECTION_LIMITS,
    lockLimits: {
      ip: { maxFailures: m.ipMaxFailures, windowSec: m.ipWindowSec },
      account: { maxFailures: m.accountMaxFailures, windowSec: m.accountWindowSec },
    },
    autoBlockSteps: autoBlockEscalation(s.autoBlockDays),
    repeatWindowDays: REPEAT_LOCK_WINDOW_SEC / 86_400,
    failureWindowSec: FAILURE_WINDOW_SEC,
  };
}

adminSecurityProtectionRouter.get('/settings', async (_req: Request, res: Response) => {
  // read directly: a database error must fail here, not look like the defaults or "no recipient"
  const s = settingsFromRow(await prisma.attackProtectionSettings.findUnique({ where: { id: 'singleton' } }));
  res.json(settingsView(s, await attackNoticeRecipients(s)));
});

const L = ATTACK_PROTECTION_LIMITS;
const SettingsSchema = z.object({
  notifyEnabled: z.boolean().optional(),
  notifyRecipient: z.union([z.string().trim().email().max(254), z.literal('')]).optional(),
  failureAlertThreshold: z.number().int().min(L.failureAlertThreshold.min).max(L.failureAlertThreshold.max).optional(),
  autoBlockEnabled: z.boolean().optional(),
  autoBlockThreshold: z.number().int().min(L.autoBlockThreshold.min).max(L.autoBlockThreshold.max).optional(),
  autoBlockDays: z.number().int().min(L.autoBlockDays.min).max(L.autoBlockDays.max).optional(),
}).strict();

adminSecurityProtectionRouter.put('/settings', async (req: Request, res: Response) => {
  const parsed = SettingsSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Ungültige Einstellungen', code: 'VALIDATION' }); return; }
  invalidateAttackProtectionSettings();
  const before = await loadAttackProtectionSettings();
  const patch: Partial<AttackProtectionSettings> = {};
  for (const [k, v] of Object.entries(parsed.data)) if (v !== undefined) (patch as Record<string, unknown>)[k] = v;
  const after = await saveAttackProtectionSettings(patch);
  audit({
    ...actorOf(req),
    action: 'security.protection.settings.update', targetType: 'settings', targetId: 'singleton', targetName: 'attack-protection',
    changes: { before, after },
    ...auditContext(req),
  });
  const effectiveRecipients = await attackNoticeRecipients(after).catch(() => [] as string[]);
  res.json(settingsView(after, effectiveRecipients));
});
