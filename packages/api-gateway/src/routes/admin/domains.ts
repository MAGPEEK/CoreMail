/**
 * Admin API: domain management
 *
 * GET    /api/v1/admin/domains                    — all domains (filtered, paginated)
 * GET    /api/v1/admin/domains/:id                — single domain
 * POST   /api/v1/admin/domains                    — create new domain (DKIM auto-generated)
 * PUT    /api/v1/admin/domains/:id                — edit domain (name, active, dkimSelector)
 * PATCH  /api/v1/admin/domains/:id/toggle         — toggle active
 * POST   /api/v1/admin/domains/:id/make-primary   — set primary domain
 * DELETE /api/v1/admin/domains/:id                — delete domain
 * GET    /api/v1/admin/domains/:id/dkim-record    — DNS TXT record for DKIM (+ pending rotated key)
 * POST   /api/v1/admin/domains/:id/regenerate-dkim — new key under a new selector, pending
 * POST   /api/v1/admin/domains/:id/activate-dkim  — sign with the pending key from now on
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { isIP } from 'node:net';
import { z } from 'zod';
import { promises as dnsPromises } from 'node:dns';
import { prisma, decryptPrivateKey } from '@coremail/storage';
import { requireArea } from '../../middleware/auth.js';
import { scopeOf, scopeParam } from '../../middleware/admin-scope.js';
import { domainRowWhere } from '../../lib/admin-scope.js';
import { createLogger } from '@coremail/core';
import { syncFromPrimaryDomain } from '../../lib/server-urls.js';
import { dkimDnsRecord, type DkimDnsRecord, generateStoredDkimKey, needsDkimKey, rotationSelector, publishedDkimKey, sameDkimKey } from '../../lib/dkim.js';

const log = createLogger('admin:domains');
export const adminDomainsRouter: RouterType = Router();
adminDomainsRouter.use(requireArea('domains'));
// 9.5: a domain outside the admin's management scope is "not found" on every /:id route
// (writes are ORGANIZATION_MANAGEMENT-only, which is never scoped).
adminDomainsRouter.param('id', scopeParam('domain'));

const SELECT = {
  id: true, name: true, active: true, primary: true,
  dkimSelector: true, createdAt: true,
  _count: { select: { users: true } },
} as const;

// ── GET / ─────────────────────────────────────────────────────────────────────
adminDomainsRouter.get('/', async (req: Request, res: Response) => {
  const search = String(req.query['search'] ?? '').trim();
  const page   = Math.max(1, parseInt(String(req.query['page']  ?? '1'),  10));
  const limit  = Math.min(200, Math.max(1, parseInt(String(req.query['limit'] ?? '50'), 10)));
  const skip   = (page - 1) * limit;

  const where = {
    ...domainRowWhere(scopeOf(req)), // 9.5: management scope
    ...(search ? { name: { contains: search, mode: 'insensitive' as const } } : {}),
  };

  const [domains, total] = await Promise.all([
    prisma.domain.findMany({ where, select: SELECT, orderBy: [{ primary: 'desc' }, { name: 'asc' }], skip, take: limit }),
    prisma.domain.count({ where }),
  ]);
  res.json({ domains, total, page, limit });
});

// ── GET /:id ──────────────────────────────────────────────────────────────────
adminDomainsRouter.get('/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const domain = await prisma.domain.findUnique({ where: { id }, select: SELECT });
  if (!domain) { res.status(404).json({ error: 'Domain not found' }); return; }
  res.json(domain);
});

// Host-name labels (letters, digits, hyphen; no leading/trailing hyphen), at least one dot.
const DOMAIN_RE = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// DKIM selector: one DNS label (what provider UIs and the record helpers expect).
const SELECTOR_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const domainNameSchema = z.string().trim().toLowerCase().regex(DOMAIN_RE, 'Invalid domain name');
const selectorSchema = z.string().trim().toLowerCase()
  .regex(SELECTOR_RE, 'Invalid DKIM selector (one DNS label: letters, digits, hyphen)');
/** 400 with the first zod issue as a readable `error` (the BCP shows it in a toast). */
function invalid(res: Response, issues: { message: string }[]): void {
  res.status(400).json({ error: issues[0]?.message ?? 'Invalid request', details: issues });
}

// ── POST / ────────────────────────────────────────────────────────────────────
adminDomainsRouter.post('/', async (req: Request, res: Response) => {
  const schema = z.object({
    name:         domainNameSchema,
    dkimSelector: selectorSchema.default('coremail'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { invalid(res, parsed.error.issues); return; }

  const existing = await prisma.domain.findUnique({ where: { name: parsed.data.name } });
  if (existing) { res.status(409).json({ error: 'Domain already exists' }); return; }

  // Generate DKIM key pair automatically (stored encrypted)
  const privateKey = generateStoredDkimKey();

  // The first domain automatically becomes primary
  const isPrimary = (await prisma.domain.count()) === 0;

  const domain = await prisma.domain.create({
    data: {
      name:          parsed.data.name,
      dkimSelector:  parsed.data.dkimSelector,
      dkimPrivateKey: privateKey,
      primary:       isPrimary,
    },
    select: SELECT,
  });
  log.info({ name: parsed.data.name, primary: isPrimary }, 'Domain created');

  // v3.18.36: if this is the FIRST domain (= automatically primary), derive
  // publicHostname + all derived URLs (webmail/EAS/Autodiscover base)
  // automatically. Guards against the old bug: the schema default was
  // `mail.local:8080`, which made Autodiscover unusable for 1000+
  // users because the URLs were not visible anywhere.
  if (isPrimary) {
    await syncFromPrimaryDomain(parsed.data.name).catch((err: unknown) =>
      log.warn({ err, domain: parsed.data.name }, 'Auto-derive of server URLs failed'),
    );
  }

  res.status(201).json(domain);
});

// ── PUT /:id ──────────────────────────────────────────────────────────────────
adminDomainsRouter.put('/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const schema = z.object({
    name:         domainNameSchema.optional(),
    active:       z.boolean().optional(),
    dkimSelector: selectorSchema.optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { invalid(res, parsed.error.issues); return; }

  const domain = await prisma.domain.findUnique({ where: { id } });
  if (!domain) { res.status(404).json({ error: 'Domain not found' }); return; }

  // v6: duplicate rename → 409 (was an unhandled P2002 crash)
  if (parsed.data.name !== undefined && parsed.data.name !== domain.name) {
    const clash = await prisma.domain.findUnique({ where: { name: parsed.data.name }, select: { id: true } });
    if (clash) { res.status(409).json({ error: 'Domain already exists' }); return; }
    // Addresses are stored in full (user@old-domain): a rename would leave every
    // mailbox, alias and shared mailbox on a domain that no longer exists.
    const [users, shared] = await Promise.all([
      prisma.user.count({ where: { domainId: id } }),
      prisma.sharedMailbox.count({ where: { domainId: id } }),
    ]);
    if (users + shared > 0) {
      res.status(409).json({
        error: 'The domain has mailboxes and cannot be renamed. Add the new domain and move the mailboxes instead.',
        code: 'DOMAIN_IN_USE',
      });
      return;
    }
  }

  const updated = await prisma.domain.update({
    where: { id },
    data: {
      ...(parsed.data.name         !== undefined ? { name: parsed.data.name }               : {}),
      ...(parsed.data.active       !== undefined ? { active: parsed.data.active }           : {}),
      ...(parsed.data.dkimSelector !== undefined ? { dkimSelector: parsed.data.dkimSelector } : {}),
    },
    select: SELECT,
  });
  log.info({ id }, 'Domain updated');
  // A renamed primary domain re-derives the public host name / client URLs.
  if (domain.primary && parsed.data.name !== undefined && parsed.data.name !== domain.name) {
    await syncFromPrimaryDomain(parsed.data.name).catch((err: unknown) =>
      log.warn({ err, domain: parsed.data.name }, 'Auto-derive of server URLs failed'),
    );
  }
  res.json(updated);
});

// ── PATCH /:id/toggle ─────────────────────────────────────────────────────────
adminDomainsRouter.patch('/:id/toggle', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const domain = await prisma.domain.findUnique({ where: { id } });
  if (!domain) { res.status(404).json({ error: 'Domain not found' }); return; }
  const updated = await prisma.domain.update({
    where: { id },
    data:  { active: !domain.active },
    select: SELECT,
  });
  log.info({ id, active: updated.active }, 'Domain toggled');
  res.json(updated);
});

// ── POST /:id/make-primary ────────────────────────────────────────────────────
adminDomainsRouter.post('/:id/make-primary', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const domain = await prisma.domain.findUnique({ where: { id } });
  if (!domain) { res.status(404).json({ error: 'Domain not found' }); return; }
  // An inactive domain receives no mail — it must not become the primary domain
  // (publicHostname / server URLs are derived from the primary domain).
  if (!domain.active) {
    res.status(409).json({ error: 'An inactive domain cannot be the primary domain — activate it first', code: 'DOMAIN_INACTIVE' });
    return;
  }

  // Mark all other domains as non-primary, this one as primary
  await prisma.$transaction([
    prisma.domain.updateMany({ where: { primary: true  }, data: { primary: false } }),
    prisma.domain.update({ where: { id }, data: { primary: true } }),
  ]);
  log.info({ id, name: domain.name }, 'Domain set as primary');

  // v3.18.36: if publicHostname is still the default, adapt it to the new
  // primary domain. If the admin has already set their own hostname, it is
  // kept — but we sync the URLs (in case only publicHostname was changed
  // without deriving the URLs).
  await syncFromPrimaryDomain(domain.name).catch((err: unknown) =>
    log.warn({ err, domain: domain.name }, 'Auto-derive of server URLs failed'),
  );

  const domains = await prisma.domain.findMany({
    select: SELECT,
    orderBy: [{ primary: 'desc' }, { name: 'asc' }],
  });
  res.json(domains);
});

// ── DELETE /:id ───────────────────────────────────────────────────────────────
const DOMAIN_SCOPES_ADMINS = {
  error: 'Admins are limited to this domain — change their management scope first', code: 'DOMAIN_SCOPES_ADMINS',
} as const;
/** Scope rows of these roles limit nobody (left over from an earlier role): they go with the domain. */
const UNSCOPED_ROLES = ['USER', 'ORGANIZATION_MANAGEMENT'] as const;
const countScopedAdmins = (db: Pick<typeof prisma, 'adminScope'>, domainId: string): Promise<number> =>
  db.adminScope.count({ where: { domainId, user: { role: { notIn: [...UNSCOPED_ROLES] } } } });

adminDomainsRouter.delete('/:id', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const domain = await prisma.domain.findUnique({ where: { id } });
  if (!domain) { res.status(404).json({ error: 'Domain not found' }); return; }
  if (domain.primary) { res.status(409).json({ error: 'Primary domain cannot be deleted' }); return; }
  // v6: every FK with onDelete Restrict is checked up front (shared
  // mailboxes used to crash the service with an unhandled Prisma P2003).
  const [userCount, sharedCount, ldapCount, oidcCount, scopeCount] = await Promise.all([
    prisma.user.count({ where: { domainId: id } }),
    prisma.sharedMailbox.count({ where: { domainId: id } }),
    prisma.ldapConfig.count({ where: { domainId: id } }),
    prisma.oidcProvider.count({ where: { domainId: id } }),
    countScopedAdmins(prisma, id),
  ]);
  // 9.5: an admin limited to this domain would otherwise lose its last scope row
  // and silently become organisation-wide (the FK is Restrict for that reason).
  if (scopeCount > 0) {
    res.status(409).json(DOMAIN_SCOPES_ADMINS);
    return;
  }
  if (userCount > 0) { res.status(409).json({ error: 'Domain has active mailboxes' }); return; }
  if (sharedCount > 0) { res.status(409).json({ error: 'Domain has shared mailboxes' }); return; }
  if (ldapCount > 0 || oidcCount > 0) {
    res.status(409).json({ error: 'Domain has an LDAP or SSO configuration — remove it first' }); return;
  }
  const deleted = await prisma.$transaction(async (tx) => {
    // a parallel role change of an account with a leftover row (lib/role-assignment.ts) goes first or waits
    await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" IN (SELECT "userId" FROM "admin_scopes" WHERE "domainId" = ${id}) ORDER BY "id" FOR NO KEY UPDATE`;
    if (await countScopedAdmins(tx, id) > 0) return false;
    await tx.adminScope.deleteMany({ where: { domainId: id, user: { role: { in: [...UNSCOPED_ROLES] } } } });
    await tx.domain.delete({ where: { id } });
    return true;
  });
  if (!deleted) { res.status(409).json(DOMAIN_SCOPES_ADMINS); return; }
  log.info({ id, name: domain.name }, 'Domain deleted');
  res.json({ ok: true });
});

// ── Helper: ensure DKIM key (auto-generate if empty) ──────────────────────────
async function ensureDkimKey(id: string): Promise<typeof import('@coremail/storage').prisma.domain extends never ? never : Awaited<ReturnType<typeof prisma.domain.findUnique>> & { dkimPrivateKey: string }> {
  let domain = await prisma.domain.findUnique({ where: { id } });
  if (!domain) return null as never;

  if (needsDkimKey(domain.dkimPrivateKey)) {
    // No key present (domains created before v5.9.x) — generate and store an RSA-2048 pair
    domain = await prisma.domain.update({
      where: { id },
      data:  { dkimPrivateKey: generateStoredDkimKey() },
    });
    log.info({ id, name: domain.name }, 'DKIM private key auto-generated (was empty)');
  }

  return domain as typeof domain & { dkimPrivateKey: string };
}

// ── GET /:id/dkim-record ──────────────────────────────────────────────────────
adminDomainsRouter.get('/:id/dkim-record', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const domain = await ensureDkimKey(id);
  if (!domain) { res.status(404).json({ error: 'Domain not found' }); return; }

  // An unreadable key answers 200 with keyUnreadable (empty value): the panel shows
  // the "regenerate" path, which needs the record view (a 500 left no way out).
  res.json(dkimRecordWithPending(domain));
});

type DkimRow = { id: string; name: string; dkimSelector: string; dkimPrivateKey: string; dkimPendingSelector: string | null; dkimPendingPrivateKey: string | null };

/** DNS record of a stored key, null when it cannot be decrypted or parsed (logged). */
function recordOf(stored: string, selector: string, d: DkimRow): DkimDnsRecord | null {
  try {
    return dkimDnsRecord(decryptPrivateKey(stored), selector, d.name);
  } catch (err) {
    log.error({ id: d.id, name: d.name, selector, reason: (err as Error).message }, 'DKIM key cannot be read — regenerate it');
    return null;
  }
}

/**
 * The active record (`keyUnreadable` + empty value when its key cannot be read), plus
 * `pending` (the rotated key's record to publish) when there is one. Never throws:
 * regenerate/activate must work to recover from an unreadable key.
 */
function dkimRecordWithPending(d: DkimRow): DkimDnsRecord & { keyUnreadable?: true; pending?: DkimDnsRecord } {
  const active = recordOf(d.dkimPrivateKey, d.dkimSelector, d);
  const pending = d.dkimPendingSelector && d.dkimPendingPrivateKey ? recordOf(d.dkimPendingPrivateKey, d.dkimPendingSelector, d) : null;
  return {
    ...(active ?? { selector: d.dkimSelector, dnsName: `${d.dkimSelector}._domainkey.${d.name}`, dnsValue: '', keyUnreadable: true as const }),
    ...(pending ? { pending } : {}),
  };
}

/** The DKIM TXT record published under `name` (first v=DKIM1 string), null when none / lookup failed. */
async function publishedDkim(dns: Pick<DnsResolverLike, 'resolveTxt'>, name: string): Promise<string | null> {
  try {
    return (await dns.resolveTxt(name)).map((c) => c.join('')).find((s) => s.startsWith('v=DKIM1')) ?? null;
  } catch {
    return null;
  }
}


// ── POST /:id/regenerate-dkim ─────────────────────────────────────────────────
// 10.10.7: the new key gets a NEW selector and stays pending — mail keeps being
// signed with the current key (whose DNS record receivers check) until the admin
// has published the new record and calls activate-dkim. Replacing the key under the
// same selector broke every signature at once (DMARC p=reject domains bounced).
adminDomainsRouter.post('/:id/regenerate-dkim', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const current = await ensureDkimKey(id);
  if (!current) { res.status(404).json({ error: 'Domain not found' }); return; }

  const domain = await prisma.domain.update({
    where: { id },
    data:  {
      // never the pending selector either: its record may already be published with the replaced key
      dkimPendingSelector: rotationSelector([current.dkimSelector, current.dkimPendingSelector]),
      dkimPendingPrivateKey: generateStoredDkimKey(),
    },
  });
  log.info({ id, name: domain.name, selector: domain.dkimPendingSelector }, 'DKIM key pair generated (pending until activated)');
  res.json(dkimRecordWithPending(domain));
});

// ── POST /:id/activate-dkim ───────────────────────────────────────────────────
adminDomainsRouter.post('/:id/activate-dkim', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';
  const domain = await prisma.domain.findUnique({ where: { id } });
  if (!domain) { res.status(404).json({ error: 'Domain not found' }); return; }
  if (!domain.dkimPendingSelector || !domain.dkimPendingPrivateKey) {
    res.status(409).json({ error: 'No new DKIM key is waiting — generate one first', code: 'DKIM_NO_PENDING_KEY' });
    return;
  }
  const pending = dkimRecordWithPending(domain).pending;
  if (!pending) {
    res.status(409).json({ error: 'The new DKIM key cannot be read — generate a new one', code: 'DKIM_PENDING_KEY_INVALID' });
    return;
  }
  // Activating before the record is published makes every signature fail (DMARC p=reject → bounces).
  if ((req.body as { force?: unknown } | undefined)?.force !== true) {
    const found = await publishedDkim(dnsResolver, pending.dnsName);
    // a record in the old PKCS#1 form is the same key but unreadable for common verifiers
    const legacy = found !== null && publishedDkimKey(found)?.legacy === true;
    if (found === null || legacy || !sameDkimKey(found, pending.dnsValue)) {
      res.status(409).json({
        error: found === null
          ? `No DKIM record found at ${pending.dnsName} — publish it first`
          : legacy
            ? `The DKIM record at ${pending.dnsName} uses an older key format many receivers cannot read — replace its value first`
            : `The DKIM record at ${pending.dnsName} does not match the new key — update it first`,
        code: 'DKIM_DNS_NOT_PUBLISHED', dnsName: pending.dnsName, expected: pending.dnsValue, found,
      });
      return;
    }
  }
  const updated = await prisma.domain.update({
    where: { id },
    data: {
      dkimSelector: domain.dkimPendingSelector, dkimPrivateKey: domain.dkimPendingPrivateKey,
      dkimPendingSelector: null, dkimPendingPrivateKey: null,
    },
  });
  log.info({ id, name: updated.name, selector: updated.dkimSelector }, 'DKIM key rotated');
  res.json(dkimRecordWithPending(updated));
});

// ── DNS resolver (injectable for tests) ──────────────────────────────────────
export interface DnsResolverLike {
  resolve4(name: string): Promise<string[]>;
  resolveMx(name: string): Promise<{ priority: number; exchange: string }[]>;
  resolveTxt(name: string): Promise<string[][]>;
  resolveCname(name: string): Promise<string[]>;
  resolveSrv(name: string): Promise<{ priority: number; weight: number; port: number; name: string }[]>;
  reverse(ip: string): Promise<string[]>;
}
let dnsResolver: DnsResolverLike = dnsPromises;
/** Test seam: replace the resolver used by the dns-check (null restores node:dns). */
export function setDnsResolverForTests(r: DnsResolverLike | null): void {
  dnsResolver = r ?? dnsPromises;
}

// ── MX target validation (9.3) ───────────────────────────────────────────────
/**
 * An MX record must name a host with an address record: an IP literal is not a
 * host name (RFC 5321 §5.1) and a CNAME must not be the target (RFC 2181 §10.3,
 * RFC 5321 §5.1). Both break delivery from strict senders and TLS name checks.
 * Returns a readable error with the suggested target, or null.
 */
export async function mxTargetProblem(
  dns: Pick<DnsResolverLike, 'resolveCname'>,
  records: { priority: number; exchange: string }[],
  domainName: string,
): Promise<{ error: string; suggestion: string } | null> {
  const suggestion = `mail.${domainName}`;
  for (const r of records) {
    const target = r.exchange.replace(/\.$/, '');
    if (isIP(target.replace(/^\[|\]$/g, '')) !== 0) {
      return { suggestion, error: `MX ${target} is an IP address — an MX record must name a host with an A record. Create an A record ${suggestion} → ${target} and set the MX to ${suggestion}.` };
    }
    let cname: string | undefined;
    try { cname = (await dns.resolveCname(target))[0]; } catch { cname = undefined; }
    if (cname) {
      return { suggestion, error: `MX ${target} is a CNAME (→ ${cname.replace(/\.$/, '')}) — MX targets must not be aliases. Point the MX to ${suggestion} with an A record.` };
    }
  }
  return null;
}

// ── Client auto-setup records (v8.1) ─────────────────────────────────────────
// RFC 6186 / RFC 8314 SRV records for mail clients, RFC 6764 SRV + TXT for CalDAV/
// CardDAV, the Autodiscover _autodiscover._tcp SRV and the Thunderbird autoconfig host.
// All of them are RECOMMENDED: missing → shown yellow in the BCP, never red, and not
// counted with the required records (VISIBLE_DNS_KEYS in the BCP).
export interface ClientSetupRecord {
  type: 'SRV' | 'TXT' | 'CNAME';
  /** Name relative to the domain (as DNS providers expect it). */
  name: string;
  expected: string;
  ok: boolean;
  found: string | null;
  warning?: string;
  recommended: true;
  /** Plain-text protocols (IMAP 143, POP3 110): optional, not counted as recommended. */
  optional?: true;
  /**
   * SRV only: the record split into its fields, for DNS providers with separate
   * priority / weight / port / target inputs (e.g. netcup). `target` has no trailing
   * dot; `expected` keeps the zone-file form "priority weight port target.".
   */
  srv?: { priority: number; weight: number; port: number; target: string };
}

const norm = (h: string): string => h.trim().toLowerCase().replace(/\.$/, '');

export async function checkClientSetupRecords(
  dns: Pick<DnsResolverLike, 'resolveSrv' | 'resolveTxt' | 'resolveCname' | 'resolve4'>,
  domainName: string, hostname: string, httpsPort = 443,
): Promise<Record<string, ClientSetupRecord>> {
  const target = norm(hostname);

  async function srv(service: string, port: number, priority = 0, weight = 1, optional = false): Promise<ClientSetupRecord> {
    const expected = `${priority} ${weight} ${port} ${target}.`;
    const base = {
      type: 'SRV' as const, name: `${service}._tcp`, expected, recommended: true as const,
      ...(optional ? { optional: true as const } : {}),
      srv: { priority, weight, port, target },
    };
    let recs: { priority: number; weight: number; port: number; name: string }[];
    try {
      recs = await dns.resolveSrv(`${service}._tcp.${domainName}`);
    } catch {
      return { ...base, ok: false, found: null };
    }
    if (!recs.length) return { ...base, ok: false, found: null };
    const found = recs.map((r) => `${r.priority} ${r.weight} ${r.port} ${norm(r.name) || '.'}.`).join(', ');
    // "." target = service explicitly not offered (RFC 2782 / RFC 6186). For the
    // optional plain-text protocols that is a deliberate, valid answer.
    if (optional && recs.every((r) => norm(r.name) === '')) return { ...base, ok: true, found };
    const ok = recs.some((r) => r.port === port && norm(r.name) === target);
    return ok
      ? { ...base, ok, found }
      : { ...base, ok, found, warning: `SRV record exists but does not point to ${target}:${port}` };
  }

  async function davPath(service: string): Promise<ClientSetupRecord> {
    const base = { type: 'TXT' as const, name: `${service}._tcp`, expected: 'path=/dav/', recommended: true as const };
    try {
      const flat = (await dns.resolveTxt(`${service}._tcp.${domainName}`)).map((c) => c.join(''));
      const path = flat.find((s) => s.startsWith('path='));
      if (!path) return { ...base, ok: false, found: null };
      const ok = /^path=\/dav\/?$/.test(path);
      return ok ? { ...base, ok, found: path } : { ...base, ok, found: path, warning: 'TXT path does not point to /dav/' };
    } catch {
      return { ...base, ok: false, found: null };
    }
  }

  async function autoconfigHost(): Promise<ClientSetupRecord> {
    const base = { type: 'CNAME' as const, name: 'autoconfig', expected: target, recommended: true as const };
    try {
      const cnames = await dns.resolveCname(`autoconfig.${domainName}`);
      const c = cnames[0] ? norm(cnames[0]) : null;
      if (!c) return { ...base, ok: false, found: null };
      return c === target ? { ...base, ok: true, found: c } : { ...base, ok: false, found: c, warning: `CNAME points to ${c}, expected ${target}` };
    } catch {
      // an A record pointing at the server is fine as well
      try {
        const [as, server] = await Promise.all([
          dns.resolve4(`autoconfig.${domainName}`),
          dns.resolve4(target).catch(() => [] as string[]),
        ]);
        if (!as.length) return { ...base, ok: false, found: null };
        const ok = server.length === 0 || as.some((ip) => server.includes(ip));
        return ok
          ? { ...base, ok: true, found: as.join(', ') }
          : { ...base, ok: false, found: as.join(', '), warning: `A record does not match ${target} (${server.join(', ')})` };
      } catch {
        return { ...base, ok: false, found: null };
      }
    }
  }

  const [submissions, submission, imaps, imap, pop3s, pop3, autodiscoverSrv, autoconfig, caldavs, caldavsPath, carddavs, carddavsPath] =
    await Promise.all([
      srv('_submissions', 465),
      srv('_submission', 587),
      srv('_imaps', 993),
      srv('_imap', 143, 0, 1, true),
      srv('_pop3s', 995),
      srv('_pop3', 110, 0, 1, true),
      srv('_autodiscover', httpsPort, 0, 0),
      autoconfigHost(),
      srv('_caldavs', httpsPort),
      davPath('_caldavs'),
      srv('_carddavs', httpsPort),
      davPath('_carddavs'),
    ]);
  return { submissions, submission, imaps, imap, pop3s, pop3, autodiscoverSrv, autoconfig, caldavs, caldavsPath, carddavs, carddavsPath };
}

// ── GET /:id/dns-check ────────────────────────────────────────────────────────
// Checks all relevant DNS records via the server's local DNS resolver.
adminDomainsRouter.get('/:id/dns-check', async (req: Request, res: Response) => {
  const id = req.params['id'] ?? '';

  const [rawDomain, settings] = await Promise.all([
    ensureDkimKey(id),
    prisma.serverSettings.findUnique({ where: { id: 'singleton' } }),
  ]);
  if (!rawDomain) { res.status(404).json({ error: 'Domain not found' }); return; }
  const domain = rawDomain;

  const { createPublicKey } = await import('crypto');
  const dns = dnsResolver;

  const hostname   = settings?.publicHostname ?? 'mail.local';
  const domainName = domain.name;
  const dkimName   = `${domain.dkimSelector}._domainkey.${domainName}`;

  // Safely derive the expected DKIM value
  let dkimExpected = '';
  try {
    const pubKey    = createPublicKey(decryptPrivateKey(domain.dkimPrivateKey));
    const pubKeyDer = pubKey.export({ type: 'spki', format: 'der' });
    const pubKeyB64 = (pubKeyDer as Buffer).toString('base64');
    dkimExpected = `v=DKIM1; k=rsa; p=${pubKeyB64}`;
  } catch { dkimExpected = ''; }

  interface DnsEntry { ok: boolean; found: string | null; warning?: string }

  async function check(fn: () => Promise<string | null>): Promise<DnsEntry> {
    try {
      const found = await fn();
      return { ok: found !== null, found };
    } catch {
      return { ok: false, found: null };
    }
  }

  // ── Resolve server IP (for SPF record + PTR check) ───────────────────────────
  let serverIp = '';
  try {
    const ips = await dns.resolve4(hostname);
    serverIp = ips[0] ?? '';
  } catch { /* A record not set yet — serverIp stays empty */ }

  // ── MX ──────────────────────────────────────────────────────────────────────
  let mxRecords: { priority: number; exchange: string }[] = [];
  const mxBase = await check(async () => {
    const recs = await dns.resolveMx(domainName);
    if (!recs.length) return null;
    mxRecords = recs;
    return recs.sort((a, b) => a.priority - b.priority).map(r => `${r.priority} ${r.exchange}`).join(', ');
  });
  // 9.3: an IP literal or a CNAME as MX target is an error (with the fix)
  const mxIssue = mxBase.ok ? await mxTargetProblem(dns, mxRecords, domainName) : null;
  const mx: DnsEntry & { error?: string; suggestion?: string } = mxIssue
    ? { ...mxBase, ok: false, error: mxIssue.error, suggestion: mxIssue.suggestion }
    : mxBase;

  // ── SPF — with multiple-record detection (RFC 7208 §3.2 violation) ─────────
  const spfRaw = await check(async () => {
    const recs = await dns.resolveTxt(domainName);
    const flat = recs.map(c => c.join(''));
    const spfs = flat.filter(s => s.startsWith('v=spf1'));
    if (spfs.length === 0) return null;
    if (spfs.length === 1) return spfs[0]!;
    return `__MULTI__${spfs.join('\n')}`;
  });
  const spfIsMulti = spfRaw.ok && (spfRaw.found ?? '').startsWith('__MULTI__');
  const spf: DnsEntry = spfIsMulti
    ? { ok: false, found: (spfRaw.found ?? '').replace('__MULTI__', ''),
        warning: 'Multiple SPF TXT records (receivers treat this as a permanent error). Keep exactly one SPF record.' }
    : spfRaw;

  // ── DKIM ────────────────────────────────────────────────────────────────────
  const dkim = await check(() => publishedDkim(dns, dkimName));

  // ── DMARC ───────────────────────────────────────────────────────────────────
  const dmarc = await check(async () => {
    const recs = await dns.resolveTxt(`_dmarc.${domainName}`);
    const flat = recs.map(c => c.join(''));
    return flat.find(s => s.startsWith('v=DMARC1')) ?? null;
  });

  // ── Autodiscover ─────────────────────────────────────────────────────────────
  const autodiscover = await check(async () => {
    try {
      const cnames = await dns.resolveCname(`autodiscover.${domainName}`);
      return cnames[0]?.replace(/\.$/, '') ?? null;
    } catch {
      try {
        const as = await dns.resolve4(`autodiscover.${domainName}`);
        return as[0] ?? null;
      } catch { return null; }
    }
  });

  // ── PTR / FCrDNS ─────────────────────────────────────────────────────────────
  // Uses the already resolved serverIp — forward-confirmed reverse DNS.
  const ptr = await check(async () => {
    if (!serverIp) return null;
    const ptrs    = await dns.reverse(serverIp);
    const cleaned = ptrs.map(p => p.replace(/\.$/, ''));
    const matched = cleaned.find(p => p === hostname || hostname.endsWith(`.${p}`));
    if (!matched) throw new Error(`PTR ${cleaned.join(', ')} ≠ ${hostname}`);
    return `${serverIp} → ${cleaned.join(', ')}`;
  });
  if (!ptr.ok) ptr.warning = 'PTR record is missing or does not match. Set it in the control panel of your server provider (Contabo, Hetzner, …).';

  // ── Expected values ──────────────────────────────────────────────────────────
  // SPF: real server IP if already known, otherwise hostname-based
  const spfExpected   = serverIp
    ? `v=spf1 ip4:${serverIp} ~all`
    : `v=spf1 a:${hostname} mx ~all`;
  const dmarcExpected = `v=DMARC1; p=quarantine; rua=mailto:dmarc@${domainName}; adkim=r; aspf=r`;

  // DKIM: same key; one published in the bare PKCS#1 form (BCP 3.17.46–10.23.1) is flagged,
  // because common verifiers cannot read it
  const dkimSameKey = dkimExpected !== '' && dkim.found !== null && sameDkimKey(dkim.found, dkimExpected);
  const dkimLegacy  = dkimSameKey && publishedDkimKey(dkim.found ?? '')?.legacy === true;
  const dkimKeyOk   = dkimSameKey && !dkimLegacy;
  if (dkimLegacy) dkim.warning = 'The DKIM record uses an older key format many receivers cannot read. Replace its value with the one shown here.';

  // v5.2.5: relative DNS names as the provider expects them
  // (`_dmarc` instead of `_dmarc.example.com`, `@` for root, `mail` instead
  // of `mail.example.com`). Prevents a double suffix when the user
  // accidentally copies the FQDN from the UI into the provider field.
  const relativeName = (fqdn: string): string => {
    if (fqdn === domainName) return '@';
    const suffix = `.${domainName}`;
    return fqdn.endsWith(suffix) ? fqdn.slice(0, -suffix.length) : fqdn;
  };

  // Hostname relative as well (e.g. "mail.example.com" → "mail")
  const aName = relativeName(hostname);
  const dkimNameRel = relativeName(dkimName);

  // v8.1: client auto-setup records (recommended, not required). HTTPS SRV targets use
  // the public HTTPS port (443 unless an HTTPS port is configured).
  const httpsPort = settings?.useHttps && settings.httpPort && settings.httpPort !== 80 ? settings.httpPort : 443;
  const clientSetup = await checkClientSetupRecords(dns, domainName, hostname, httpsPort);

  res.json({
    domain:   domainName,
    hostname,
    serverIp,
    // Names the HTTPS certificate should cover (SANs) so autodiscover/autoconfig
    // lookups over HTTPS do not fail with a hostname mismatch.
    certificateHostnames: [hostname, `autodiscover.${domainName}`, `autoconfig.${domainName}`]
      .filter((h, i, a) => a.indexOf(h) === i),
    clientSetup,
    records: {
      a:            { type: 'A',     name: aName,                              expected: serverIp,           ok: !!serverIp,  found: serverIp || null },
      mx:           { type: 'MX',    name: '@',                                expected: `10 ${hostname}`,   ...mx },
      spf:          { type: 'TXT',   name: '@',                                expected: spfExpected,        ...spf },
      dkim:         { type: 'TXT',   name: dkimNameRel,                        expected: dkimExpected,       ...dkim, ok: dkimKeyOk },
      dmarc:        { type: 'TXT',   name: '_dmarc',                           expected: dmarcExpected,      ...dmarc },
      autodiscover: { type: 'CNAME', name: 'autodiscover',                     expected: hostname,           ...autodiscover },
      ptr:          { type: 'PTR',   name: hostname,                           expected: hostname,           ...ptr },
    },
  });
});
