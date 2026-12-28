/**
 * Admin API: global server settings
 *
 * GET  /api/v1/admin/settings          — read all settings
 * PUT  /api/v1/admin/settings/org      — organisation section only
 * PUT  /api/v1/admin/settings/mail     — mail limits only
 * PUT  /api/v1/admin/settings/security — security policies only
 * PUT  /api/v1/admin/settings/maintenance — maintenance mode on/off
 * GET/PUT /api/v1/admin/settings/password-reset — 10.6 self-service password reset
 *
 * Every PUT is a partial update: fields left out keep their stored value
 * (no schema defaults that would silently reset them). After a save the
 * services are told via CHANNEL_SETTINGS_RELOAD (e.g. maxMessageSizeMb is
 * cached by IMAP/JMAP).
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  prisma, clearMessageSizeLimitCache, invalidateMailboxAccessAuditSettings, invalidateOwnerAuditSettings,
  validAuditRetentionDays, LOG_RETENTION_DEFAULTS, LOG_RETENTION_MAX_DAYS, AUDIT_MIN_RETENTION_DAYS, type LogRetentionSettings,
} from '@coremail/storage';
import {
  ADMIN_MFA_RULES, MFA_ADMIN_GRACE_MAX_DAYS, MFA_GRACE_DAYS_BOUNDS, MFA_POLICY_LEVELS, MFA_REMEMBER_DAYS_BOUNDS,
  MFA_SETTINGS_SELECT, invalidateMfaEnforcementCache, isAdminRoleName, legacySwitchesToPolicy, levelFromDb, mfaPolicyProblem,
  mfaPolicySettingsFromRow, mfaPolicyWriteData, mfaSettingsWeakened, resolveMfaPolicy,
  type AdminMfaRule, type MfaPolicyLevel, type MfaPolicySettings, type MfaSettingsRow,
  SSPR_SETTINGS_FIELDS, countVerifiedRecoveryEmails, ssprAvailable, ssprPolicyOf, type SsprPolicy, getAuthFactorsMany,
} from '@coremail/storage/auth';
import { requireArea } from '../../middleware/auth.js';
import { createLogger, getRedisClient, CHANNEL_SETTINGS_RELOAD } from '@coremail/core';
import { audit, auditContext, invalidateAuditCache } from '../../lib/audit.js';
import { publicServerSettings } from '../../lib/secrets.js';
import { API_RATE_LIMIT_BOUNDS, resolveApiRateLimit } from '../../lib/api-rate-limit.js';
import { reloadApiRateLimitConfig } from '../../lib/api-rate-limit-state.js';
import { refuseWithoutFactor } from './user-mfa.js';

/**
 * Settings view for the BCP: the public fields plus the API rate-limit fields an
 * API_RATE_LIMIT_* environment variable overrides (shown read-only).
 */
export function settingsView<T extends object>(cfg: T): Record<string, unknown> {
  return { ...publicServerSettings(cfg), apiRateLimitEnvOverrides: resolveApiRateLimit(cfg).envOverrides };
}

const log = createLogger('admin:global-settings');
export const adminGlobalSettingsRouter: RouterType = Router();

// ── GET /api/v1/admin/settings/public ─────────────────────────────────────────
// Public endpoint (no auth required) — returns only non-sensitive settings
// that the frontend apps (MWA + BCP) need before login.
adminGlobalSettingsRouter.get('/public', async (_req: Request, res: Response) => {
  try {
    const cfg = await prisma.serverSettings.findUnique({ where: { id: 'singleton' } });
    res.json({
      orgName:                  cfg?.orgName                 ?? 'CoreMail',
      logoUrl:                  cfg?.logoUrl                 ?? '',
      language:                 cfg?.language                ?? 'de',
      inactivityTimeoutMinutes: cfg?.inactivityTimeoutMinutes ?? 30,
      maintenanceMode:          cfg?.maintenanceMode         ?? false,
      maintenanceMessage:       cfg?.maintenanceMessage      ?? '',
      // 12.6: the password suggestion of the admin console (every admin role reads this route)
      minPasswordLength:        cfg?.minPasswordLength       ?? 8,
      // 10.6: true only when a reset is possible at all (switch + at least one method)
      selfServicePasswordReset: ssprAvailable(ssprPolicyOf(cfg)),
    });
  } catch {
    res.json({ orgName: 'CoreMail', logoUrl: '', language: 'de', inactivityTimeoutMinutes: 30, maintenanceMode: false, maintenanceMessage: '', minPasswordLength: 8, selfServicePasswordReset: true });
  }
});

adminGlobalSettingsRouter.use(requireArea('organisation'));

// ── Load / create singleton ───────────────────────────────────────────────────
async function getOrCreate() {
  return prisma.serverSettings.upsert({
    where:  { id: 'singleton' },
    create: { id: 'singleton' },
    update: {},
  });
}

// ── Zod schemas per section ────────────────────────────────────────────────────

export const OrgSchema = z.object({
  orgName:        z.string().trim().min(1).max(100),
  orgDescription: z.string().max(500),
  adminEmail:     z.string().email().or(z.literal('')),
  language:       z.enum(['de', 'en']),
  timezone:       z.string().min(1).max(60),
  welcomeMessage: z.string().max(1000),
  logoUrl:        z.string().url().or(z.literal('')),
}).partial();

export const MailSchema = z.object({
  maxMessageSizeMb:    z.number().int().min(1).max(500),
  maxAttachmentSizeMb: z.number().int().min(1).max(500),
  trashRetentionDays:  z.number().int().min(1).max(3650),
}).partial();

export const SecuritySchema = z.object({
  // 8 = OWASP ASVS minimum for passwords without other factors
  minPasswordLength:          z.number().int().min(8).max(64),
  maxLoginAttempts:           z.number().int().min(1).max(100),
  sessionTimeoutMinutes:      z.number().int().min(5).max(10080),
  // 0 = disabled; 1–1440 = minutes until automatic logout on browser inactivity
  inactivityTimeoutMinutes:   z.number().int().min(0).max(1440),
  requireMfaForAdmins:        z.boolean(),
  // 10.5: "MFA für alle Benutzer erzwingen" (storage auth/mfa-enforcement.ts):
  // grace period in days (0 = at once) and the sub-option that blocks the
  // primary password on mail protocols after the grace period
  requireMfaForAllUsers:               z.boolean(),
  mfaEnforcementGraceDays:             z.number().int().min(MFA_GRACE_DAYS_BOUNDS[0]).max(MFA_GRACE_DAYS_BOUNDS[1]),
  mfaEnforcementBlocksPrimaryPassword: z.boolean(),
  allowSelfRegistration:      z.boolean(),
  selfServicePasswordReset:   z.boolean(),
  // v3.18.30: audit log globally on/off. The toggle is always logged as a
  // critical event regardless of its own value (see ALWAYS_AUDIT in audit.ts).
  auditLogEnabled:            z.boolean(),
  // 9.4: global API rate limit (lib/api-rate-limit.ts; API_RATE_LIMIT_* override)
  apiRateLimitEnabled:        z.boolean(),
  apiRateLimitWindowMin:      z.number().int().min(API_RATE_LIMIT_BOUNDS.windowMin[0]).max(API_RATE_LIMIT_BOUNDS.windowMin[1]),
  apiRateLimitPerIp:          z.number().int().min(API_RATE_LIMIT_BOUNDS.perIp[0]).max(API_RATE_LIMIT_BOUNDS.perIp[1]),
  apiRateLimitPerUser:        z.number().int().min(API_RATE_LIMIT_BOUNDS.perUser[0]).max(API_RATE_LIMIT_BOUNDS.perUser[1]),
  // 9.4: mailbox access audit (delegates / shared mailbox users) and the
  // retention of its entries in days (0 = keep)
  mailboxAccessAuditEnabled:       z.boolean(),
  mailboxAccessAuditRetentionDays: z.number().int().min(0).max(3650),
  // 10.13: log retention in days (storage log-retention.ts; 0 = keep forever).
  // The audit log: 0 or at least AUDIT_MIN_RETENTION_DAYS.
  systemLogRetentionDays:     z.number().int().min(0).max(LOG_RETENTION_MAX_DAYS),
  mailFlowRetentionDays:      z.number().int().min(0).max(LOG_RETENTION_MAX_DAYS),
  dnsblHitRetentionDays:      z.number().int().min(0).max(LOG_RETENTION_MAX_DAYS),
  auditLogRetentionDays:      z.number().int().refine(validAuditRetentionDays, {
    message: `0 (keep forever) or ${AUDIT_MIN_RETENTION_DAYS}–${LOG_RETENTION_MAX_DAYS} days`,
  }),
}).partial();

export const MaintenanceSchema = z.object({
  maintenanceMode:    z.boolean(),
  maintenanceMessage: z.string().max(500),
}).partial();

/** 400 body: the first problems with their field names (shown by the BCP). */
function invalid(res: Response, issues: z.ZodIssue[]): void {
  const fields = issues.slice(0, 5).map((i) => `${i.path.join('.') || 'body'}: ${i.message}`);
  res.status(400).json({ error: `Ungültige Eingabe — ${fields.join('; ')}`, details: issues });
}

/** The provided fields only (partial update; exactOptionalPropertyTypes-safe for Prisma). */
export function definedOnly<T extends Record<string, unknown>>(o: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };
}

/**
 * Only the columns that differ from the row that was read: sending an unchanged value
 * must not undo a change another admin saves at the same moment.
 */
function changedOnly(row: object | null, data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([k, v]) => (row as Record<string, unknown> | null)?.[k] !== v));
}

/** 10.5: the MFA policy fields of the security section (audited as `settings.mfa-policy.update`). */
export const MFA_POLICY_FIELDS = [
  'requireMfaForAdmins', 'requireMfaForAllUsers', 'mfaEnforcementGraceDays', 'mfaEnforcementBlocksPrimaryPassword',
] as const;
type MfaPolicyField = typeof MFA_POLICY_FIELDS[number];

/** Stored values when nothing was saved yet (schema defaults). */
const MFA_POLICY_DEFAULTS: Record<MfaPolicyField, boolean | number> = {
  requireMfaForAdmins: false, requireMfaForAllUsers: false, mfaEnforcementGraceDays: 7, mfaEnforcementBlocksPrimaryPassword: false,
};

/**
 * 10.5: what a security save changes in the MFA policy — the audit diff and,
 * when "MFA für alle Benutzer erzwingen" is switched ON, the new activation
 * time (mfaEnforcementSince: every account without MFA gets a new grace period).
 */
export function mfaPolicyChange(
  before: Partial<Record<MfaPolicyField, unknown>> | null,
  data: Partial<Record<MfaPolicyField, unknown>>,
  now: Date,
): { changes: Record<string, { from: string; to: string }>; since: Date | null } {
  const changes: Record<string, { from: string; to: string }> = {};
  for (const k of MFA_POLICY_FIELDS) {
    if (data[k] === undefined) continue;
    const from = before?.[k] ?? MFA_POLICY_DEFAULTS[k];
    if (from !== data[k]) changes[k] = { from: String(from), to: String(data[k]) };
  }
  const switchedOn = data.requireMfaForAllUsers === true && (before?.requireMfaForAllUsers ?? false) !== true;
  return { changes, since: switchedOn ? now : null };
}

/** 10.13: the log retention fields of the security section (audited as `settings.log-retention.update`). */
export const LOG_RETENTION_FIELDS = Object.keys(LOG_RETENTION_DEFAULTS) as Array<keyof LogRetentionSettings>;

/** 10.13: the audit diff of a security save's log retention fields (empty = unchanged). */
export function logRetentionChange(
  before: Partial<Record<keyof LogRetentionSettings, unknown>> | null,
  data: Partial<Record<keyof LogRetentionSettings, unknown>>,
): Record<string, { from: string; to: string }> {
  const changes: Record<string, { from: string; to: string }> = {};
  for (const k of LOG_RETENTION_FIELDS) {
    if (data[k] === undefined) continue;
    const from = before?.[k] ?? LOG_RETENTION_DEFAULTS[k];
    if (from !== data[k]) changes[k] = { from: String(from), to: String(data[k]) };
  }
  return changes;
}

/** Tell the other services (fire-and-forget; a missing Redis must not fail the save). */
function publishReload(section: string): void {
  try {
    void getRedisClient().publish(CHANNEL_SETTINGS_RELOAD, JSON.stringify({ type: 'global-settings', section })).catch(() => undefined);
  } catch { /* Redis unavailable */ }
}

// ── GET /api/v1/admin/settings ─────────────────────────────────────────────────
adminGlobalSettingsRouter.get('/', async (_req: Request, res: Response) => {
  try {
    const cfg = await getOrCreate();
    res.json(settingsView(cfg));
  } catch (err) {
    log.error({ err }, 'Failed to read global settings');
    res.status(500).json({ error: 'Einstellungen nicht verfügbar' });
  }
});

// ── PUT /api/v1/admin/settings/org ────────────────────────────────────────────
adminGlobalSettingsRouter.put('/org', async (req: Request, res: Response) => {
  const parsed = OrgSchema.safeParse(req.body);
  if (!parsed.success) { invalid(res, parsed.error.issues); return; }
  const cfg = await prisma.serverSettings.upsert({
    where:  { id: 'singleton' },
    create: { id: 'singleton', ...definedOnly(parsed.data) },
    update: definedOnly(parsed.data),
  });
  log.info({ orgName: parsed.data.orgName }, 'Organisation settings updated');
  publishReload('org');
  res.json(settingsView(cfg));
});

// ── PUT /api/v1/admin/settings/mail ───────────────────────────────────────────
adminGlobalSettingsRouter.put('/mail', async (req: Request, res: Response) => {
  const parsed = MailSchema.safeParse(req.body);
  if (!parsed.success) { invalid(res, parsed.error.issues); return; }
  // 10.12: the maximum message size is one value — written to SmtpSettings too
  // (edited in BCP → SMTP & Routing → Verbindung; this API path keeps them equal).
  const maxMessageSizeMb = parsed.data.maxMessageSizeMb;
  const cfg = await prisma.$transaction(async (tx) => {
    const row = await tx.serverSettings.upsert({
      where:  { id: 'singleton' },
      create: { id: 'singleton', ...definedOnly(parsed.data) },
      update: definedOnly(parsed.data),
    });
    if (maxMessageSizeMb !== undefined) {
      await tx.smtpSettings.upsert({
        where:  { id: 'singleton' },
        update: { maxMessageSizeMb },
        create: { id: 'singleton', maxMessageSizeMb },
      });
    }
    return row;
  });
  log.info(parsed.data, 'Mail settings updated');
  publishReload('mail');
  clearMessageSizeLimitCache(); // 9.4: REST /mail/send uses the new maximum message size at once
  res.json(settingsView(cfg));
});

// ── PUT /api/v1/admin/settings/security ───────────────────────────────────────
adminGlobalSettingsRouter.put('/security', async (req: Request, res: Response) => {
  const parsed = SecuritySchema.safeParse(req.body);
  if (!parsed.success) { invalid(res, parsed.error.issues); return; }

  // v3.18.30: log audit-toggle changes SPECIFICALLY, BEFORE the cache is invalidated.
  // Even if the admin is about to turn auditing off — this action is guaranteed to be
  // logged via ALWAYS_AUDIT („audit.*" + „settings.*").
  const before = await prisma.serverSettings.findUnique({
    where: { id: 'singleton' },
    select: {
      auditLogEnabled: true, ...MFA_SETTINGS_SELECT,
      systemLogRetentionDays: true, mailFlowRetentionDays: true, dnsblHitRetentionDays: true, auditLogRetentionDays: true,
    },
  });
  const auditFlagChanged = parsed.data.auditLogEnabled !== undefined
    && (before?.auditLogEnabled ?? true) !== parsed.data.auditLogEnabled;
  // 10.5: MFA policy diff; switching the enforcement on starts new grace periods
  const now = new Date();
  const mfa = mfaPolicyChange(before, parsed.data, now);
  // 10.6: the legacy switches also write the new policy columns (both forms stay in step)
  const beforePolicy = mfaPolicySettingsFromRow(before as MfaSettingsRow | null);
  const nextPolicy = legacySwitchesToPolicy(beforePolicy, parsed.data);
  if (mfaSettingsWeakened(beforePolicy, { ...beforePolicy, ...nextPolicy }) && refuseWithoutFactor(req, res)) return;
  const policyData = mfaPolicyWriteData(beforePolicy, nextPolicy, now);
  const data = changedOnly(before, { ...definedOnly(parsed.data), ...policyData, ...(mfa.since ? { mfaEnforcementSince: mfa.since } : {}) });

  const cfg = await prisma.serverSettings.upsert({
    where:  { id: 'singleton' },
    create: { id: 'singleton', ...data },
    update: data,
  });

  if (Object.keys(mfa.changes).length > 0) {
    const user = req.apiUser;
    audit({
      ...(user?.userId !== undefined ? { actorId: user.userId } : {}),
      ...(user?.email !== undefined ? { actorEmail: user.email } : {}),
      action: 'settings.mfa-policy.update',
      targetType: 'settings',
      targetId: 'mfa_policy',
      changes: mfa.changes,
      ...auditContext(req),
    });
  }
  invalidateMfaEnforcementCache(); // 10.5: this process at once; other services within 15 s

  // 10.13: log retention changes — always audited (ALWAYS_AUDIT `settings.`)
  const retention = logRetentionChange(before, parsed.data);
  if (Object.keys(retention).length > 0) {
    const user = req.apiUser;
    audit({
      ...(user?.userId !== undefined ? { actorId: user.userId } : {}),
      ...(user?.email !== undefined ? { actorEmail: user.email } : {}),
      action: 'settings.log-retention.update',
      targetType: 'settings',
      targetId: 'log_retention',
      changes: retention,
      ...auditContext(req),
    });
  }

  if (auditFlagChanged) {
    const user = (req as Request & { apiUser?: { userId: string; email: string } }).apiUser;
    audit({
      ...(user?.userId !== undefined ? { actorId: user.userId } : {}),
      ...(user?.email !== undefined ? { actorEmail: user.email } : {}),
      action: parsed.data.auditLogEnabled ? 'audit.enabled' : 'audit.disabled',
      targetType: 'settings',
      targetId: 'audit_log',
      changes: {
        auditLogEnabled: {
          from: String(before?.auditLogEnabled ?? true),
          to: String(parsed.data.auditLogEnabled),
        },
      },
      ...auditContext(req),
    });
  }

  // Invalidate the audit middleware cache so the toggle takes effect immediately.
  invalidateAuditCache();
  invalidateOwnerAuditSettings(); // 10.13: the owner action audit follows the toggle too
  // 9.4: the API rate limit applies at once (otherwise within the 60 s refresh)
  await reloadApiRateLimitConfig();
  invalidateMailboxAccessAuditSettings(); // 9.4: this process; other services re-read within 60 s

  log.info(parsed.data, 'Security policies updated');
  publishReload('security');
  res.json(settingsView(cfg));
});

// ── GET / PUT /api/v1/admin/settings/mfa-policy (10.6) ─────────────────────────
// BCP → Authentifizierung → Mehrstufige Anmeldung (MFA). Area organisation
// (read: SERVER_MANAGEMENT / VIEW_ONLY_ORG; write: ORGANIZATION_MANAGEMENT),
// organisation-wide only (the area is UNSCOPED_ONLY). The answer also lists the
// admin accounts with their override and enrolment state, so the page can warn
// when an admin would end up without MFA, and counts the active accounts.
// Weakening any setting needs an MFA-verified session (403 MFA_NOT_VERIFIED). Per-user overrides: routes/admin/user-mfa.ts.

export const MfaPolicySchema = z.object({
  users:                 z.enum(MFA_POLICY_LEVELS as [MfaPolicyLevel, ...MfaPolicyLevel[]]),
  admins:                z.enum(ADMIN_MFA_RULES as [AdminMfaRule, ...AdminMfaRule[]]),
  graceDays:             z.number().int().min(MFA_GRACE_DAYS_BOUNDS[0]).max(MFA_GRACE_DAYS_BOUNDS[1]),
  blocksPrimaryPassword: z.boolean(),
  adminGraceDays:        z.number().int().min(0).max(MFA_ADMIN_GRACE_MAX_DAYS),
  rememberDays:          z.number().int().min(MFA_REMEMBER_DAYS_BOUNDS[0]).max(MFA_REMEMBER_DAYS_BOUNDS[1]),
  rememberDaysAdmins:    z.number().int().min(MFA_REMEMBER_DAYS_BOUNDS[0]).max(MFA_REMEMBER_DAYS_BOUNDS[1]),
}).partial().strict();

const POLICY_KEYS = ['users', 'admins', 'graceDays', 'blocksPrimaryPassword', 'adminGraceDays', 'rememberDays', 'rememberDaysAdmins'] as const;

function policyView(s: MfaPolicySettings): Record<string, unknown> {
  return Object.fromEntries(POLICY_KEYS.map((k) => [k, s[k]]));
}

/**
 * The active accounts: admins with override, enrolment and effective level (for
 * the "admin without MFA" warning), and per group how many there are, how many
 * enrolled a factor and how many are required by their own exception.
 */
async function accountsView(s: MfaPolicySettings): Promise<Record<string, unknown>> {
  const accounts = await prisma.user.findMany({
    where: { active: true },
    select: { id: true, email: true, displayName: true, role: true, mfaPolicy: true },
  });
  // 10.6: the central factor rule (TOTP, passkeys, security keys — storage auth-factors.ts)
  const factors = await getAuthFactorsMany(accounts.map((a) => a.id));
  const enrolled = (a: { id: string }): boolean => factors.get(a.id)?.enrolled === true;
  const admins = accounts.filter((a) => isAdminRoleName(String(a.role)));
  const count = (list: typeof accounts) => ({
    total: list.length,
    enrolled: list.filter(enrolled).length,
    requiredByException: list.filter((a) => levelFromDb(a.mfaPolicy) === 'required').length,
  });
  return {
    admins: admins.map((a) => {
      const r = resolveMfaPolicy(s, { role: String(a.role), mfaPolicy: a.mfaPolicy ?? null });
      return {
        id: a.id, email: a.email, displayName: a.displayName, role: a.role,
        mfaPolicy: levelFromDb(a.mfaPolicy), enrolled: enrolled(a),
        effective: { level: r.level, source: r.source },
      };
    }),
    counts: { admins: count(admins), users: count(accounts.filter((a) => !isAdminRoleName(String(a.role)))) },
  };
}

async function mfaPolicyResponse(s: MfaPolicySettings): Promise<Record<string, unknown>> {
  return {
    policy: policyView(s),
    bounds: {
      graceDays: MFA_GRACE_DAYS_BOUNDS, adminGraceDays: [0, MFA_ADMIN_GRACE_MAX_DAYS], rememberDays: MFA_REMEMBER_DAYS_BOUNDS,
    },
    ...await accountsView(s),
  };
}

adminGlobalSettingsRouter.get('/mfa-policy', async (_req: Request, res: Response) => {
  try {
    const row = await prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: MFA_SETTINGS_SELECT });
    res.json(await mfaPolicyResponse(mfaPolicySettingsFromRow(row as MfaSettingsRow | null)));
  } catch (err) {
    log.error({ err }, 'Failed to read the MFA policy');
    res.status(500).json({ error: 'Einstellungen nicht verfügbar' });
  }
});

adminGlobalSettingsRouter.put('/mfa-policy', async (req: Request, res: Response) => {
  const parsed = MfaPolicySchema.safeParse(req.body ?? {});
  if (!parsed.success) { invalid(res, parsed.error.issues); return; }
  const row = await prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: MFA_SETTINGS_SELECT });
  const before = mfaPolicySettingsFromRow(row as MfaSettingsRow | null);
  const next = definedOnly(parsed.data) as Partial<MfaPolicySettings>;
  const merged: MfaPolicySettings = { ...before, ...next };
  const problem = mfaPolicyProblem(merged);
  if (problem) { res.status(400).json({ error: `Ungültige Eingabe — ${problem}` }); return; }
  if (mfaSettingsWeakened(before, merged) && refuseWithoutFactor(req, res)) return;

  const changes: Record<string, { from: string; to: string }> = {};
  for (const k of POLICY_KEYS) {
    if (next[k] !== undefined && next[k] !== before[k]) changes[k] = { from: String(before[k]), to: String(next[k]) };
  }
  const data = changedOnly(row, mfaPolicyWriteData(before, next, new Date()));
  const cfg = await prisma.serverSettings.upsert({
    where: { id: 'singleton' },
    create: { id: 'singleton', ...data },
    update: data,
    select: MFA_SETTINGS_SELECT,
  });
  invalidateMfaEnforcementCache(); // this process at once; other services within 15 s
  if (Object.keys(changes).length > 0) {
    const user = req.apiUser;
    audit({
      ...(user?.userId !== undefined ? { actorId: user.userId } : {}),
      ...(user?.email !== undefined ? { actorEmail: user.email } : {}),
      action: 'settings.mfa-policy.update',
      targetType: 'settings',
      targetId: 'mfa_policy',
      changes,
      ...auditContext(req),
    });
  }
  log.info({ changes }, 'MFA policy updated');
  publishReload('security');
  res.json(await mfaPolicyResponse(mfaPolicySettingsFromRow(cfg as MfaSettingsRow)));
});

// ── GET/PUT /api/v1/admin/settings/password-reset ─────────────────────────────
// 10.6: self-service password reset (BCP → Authentifizierung → Passwort-
// Zurücksetzung, docs/password-reset.md). Area organisation (read
// SERVER_MANAGEMENT / VIEW_ONLY_ORG, write ORGANIZATION_MANAGEMENT),
// organisation-wide only. Every change is audited as
// `settings.password-reset.update` with a from/to diff (always logged).
export const PasswordResetSchema = z.object({
  enabled:       z.boolean(),
  recoveryEmail: z.boolean(),
  ownMailbox:    z.boolean(),
  allowAdmins:   z.boolean(),
}).partial().strict();

/** Pure: the ServerSettings columns of a partial policy update. */
export function passwordResetColumns(data: Partial<SsprPolicy>): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const k of Object.keys(SSPR_SETTINGS_FIELDS) as (keyof SsprPolicy)[]) {
    const v = data[k];
    if (v !== undefined) out[SSPR_SETTINGS_FIELDS[k]] = v;
  }
  return out;
}

async function passwordResetView(cfg: Parameters<typeof ssprPolicyOf>[0]): Promise<Record<string, unknown>> {
  const policy = ssprPolicyOf(cfg);
  const [usersWithRecoveryEmail, localUsers, adminAccounts] = await Promise.all([
    countVerifiedRecoveryEmails().catch(() => null),
    prisma.user.count({ where: { active: true, authSource: 'LOCAL' } }).catch(() => null),
    prisma.user.count({ where: { active: true, authSource: 'LOCAL', NOT: { role: 'USER' } } }).catch(() => null),
  ]);
  return { ...policy, available: ssprAvailable(policy), stats: { usersWithRecoveryEmail, localUsers, adminAccounts } };
}

adminGlobalSettingsRouter.get('/password-reset', async (_req: Request, res: Response) => {
  try {
    const cfg = await prisma.serverSettings.findUnique({ where: { id: 'singleton' } });
    res.json(await passwordResetView(cfg));
  } catch (err) {
    log.error({ err }, 'Failed to read the password reset settings');
    res.status(500).json({ error: 'Einstellungen nicht verfügbar' });
  }
});

adminGlobalSettingsRouter.put('/password-reset', async (req: Request, res: Response) => {
  const parsed = PasswordResetSchema.safeParse(req.body);
  if (!parsed.success) { invalid(res, parsed.error.issues); return; }
  const data = definedOnly(parsed.data);
  const before = ssprPolicyOf(await prisma.serverSettings.findUnique({ where: { id: 'singleton' } }));
  const columns = passwordResetColumns(data);
  const cfg = await prisma.serverSettings.upsert({
    where:  { id: 'singleton' },
    create: { id: 'singleton', ...columns },
    update: columns,
  });
  const changes: Record<string, { from: string; to: string }> = {};
  for (const k of Object.keys(data) as (keyof SsprPolicy)[]) {
    if (data[k] !== undefined && before[k] !== data[k]) changes[k] = { from: String(before[k]), to: String(data[k]) };
  }
  if (Object.keys(changes).length > 0) {
    const user = req.apiUser;
    audit({
      ...(user?.userId !== undefined ? { actorId: user.userId } : {}),
      ...(user?.email !== undefined ? { actorEmail: user.email } : {}),
      action: 'settings.password-reset.update',
      targetType: 'settings',
      targetId: 'password_reset',
      changes,
      ...auditContext(req),
    });
  }
  log.info(data, 'Password reset settings updated');
  publishReload('password-reset');
  res.json(await passwordResetView(cfg));
});

// ── PUT /api/v1/admin/settings/maintenance ────────────────────────────────────
adminGlobalSettingsRouter.put('/maintenance', async (req: Request, res: Response) => {
  const parsed = MaintenanceSchema.safeParse(req.body);
  if (!parsed.success) { invalid(res, parsed.error.issues); return; }
  const cfg = await prisma.serverSettings.upsert({
    where:  { id: 'singleton' },
    create: { id: 'singleton', ...definedOnly(parsed.data) },
    update: definedOnly(parsed.data),
  });
  log.info({ maintenanceMode: parsed.data.maintenanceMode }, 'Maintenance mode changed');
  publishReload('maintenance');
  res.json(settingsView(cfg));
});
