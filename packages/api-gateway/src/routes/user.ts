import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { z } from 'zod';
import { patchSchema } from '../lib/zod-compat.js';
import { createLogger, hashPassword } from '@coremail/core';
import {
  prisma, countRegexConditions, MAX_REGEX_CONDITIONS_PER_USER, saveOofSettings, getQuotaStatus,
  reservedFolderPrefix, reservedFolderNameError, isRecoverableItemsName, RECOVERABLE_ITEMS_NAME_ERROR, effectiveProtocolAccess, MAILBOX_ACCESS_ACTION_PREFIX,
  profilePhotoInfo,
} from '@coremail/storage';
import { invalidRegexConditionMessage } from '../lib/rule-validation.js';
import { checkPasswordPolicy, getAuthFactors, reauthErrorBody, removeCredentialsOnPasswordChange, removeRecoveryEmail, revokeAllSessions, verifyReauth } from '@coremail/storage/auth';
import { audit, auditContext } from '../lib/audit.js';
import { protocolSubject, requireAuth } from '../middleware/auth.js';
import { announceUserSettings } from '../lib/realtime.js';
import { patchVEvent } from '@coremail/core/calendar';
import { announceFolderListChange, insertCalendarEvent, renewFolders, saveCalendarEvent } from '@coremail/storage';
import { allowedAreas, isAdminRole } from '../lib/rbac.js';
import { getReadableSharedMailbox, getWritableSharedMailbox, listForeignMailboxes, foreignMailboxRef, type SharedMailboxAccess } from '../lib/mailbox-access.js';
import { deleteFolder, folderDeleteFailure, folderDeleteOptions, folderDeleteRefusal } from '../lib/folder-delete.js';
import { auditForeignOpen, auditForeignWrite, type ForeignAuditAction } from '../lib/foreign-audit.js';
import { emptyFolder } from '../lib/empty-folder.js';
import { auditOwner, auditRuleChange } from '../lib/owner-audit.js';
import { parsePaging } from './mail.js';
import { MAX_SIGNATURE_HTML, saveLegacySignature } from '../lib/signatures.js';
import { clientMailHost, clientWebHost, mailboxDomain } from '../lib/client-mail-hosts.js';
import { withSmimeInfo } from '../lib/smime-info.js';

export const userRouter: RouterType = Router();
const log = createLogger('api:user');
userRouter.use(requireAuth);
// 9.4: settings writes reach the user's other tabs and devices
userRouter.use(announceUserSettings);

// GET /api/v1/user/client-config
// v3.18.40: returns ALL setup data for external mail/calendar/contacts
// clients (desktop clients + CalDAV plugin, Apple Calendar, Thunderbird, eM Client).
// Desktop clients without native CalDAV/CardDAV support need a sync plugin
// (e.g. the free, OSS „Outlook CalDav Synchronizer") for calendar + contacts.
// 9.4: only protocols switched on for the account — `protocols` lists them,
// the setup data of a protocol that is off is null.
userRouter.get('/client-config', async (req: Request, res: Response) => {
  const userId = req.apiUser!.userId;
  const access = await effectiveProtocolAccess(protocolSubject(req.apiUser!));
  const [settings, user, calendars, mfa] = await Promise.all([
    prisma.serverSettings.findUnique({
      where: { id: 'singleton' },
      select: {
        publicHostname: true, useHttps: true, httpPort: true,
        imapHost: true, imapPort: true, imapSsl: true,
        pop3Host: true, pop3Port: true, pop3Ssl: true,
        smtpHost: true, smtpPort: true, smtpTls: true,
      },
    }),
    prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, displayName: true, domain: { select: { name: true } } },
    }),
    access.dav ? prisma.calendar.findMany({
      where: { userId },
      select: { id: true, name: true, isDefault: true },
      orderBy: [{ isDefault: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
    }) : Promise.resolve([]),
    // 10.6: central factor helper (TOTP, passkeys, security keys)
    getAuthFactors(userId).catch(() => null),
  ]);

  const hostname = settings?.publicHostname ?? req.get('host') ?? 'mail.local';
  const proto = settings?.useHttps === false ? 'http' : 'https';
  const port = settings?.httpPort ?? 443;
  const isStandardPort = (proto === 'https' && port === 443) || (proto === 'http' && port === 80);
  const portSuffix = isStandardPort ? '' : `:${port}`;

  // MFA active → CalDAV/CardDAV/IMAP/SMTP clients need an app password
  // (bearer token does not work in the clients, the normal password is
  // blocked by MFA).
  // 10.6: same rule as the mail login (hasMfa) — a passkey counts as MFA
  const mfaEnabled = mfa?.enrolled === true;

  // 10.8.3: imap.<domain> / smtp.<domain> of the mailbox's domain when they
  // exist and point to this server (lib/client-mail-hosts.ts); 10.9.9: pop.<domain>,
  // and the host the user is logged in at under the mailbox's domain
  const mailDomain = mailboxDomain(user?.domain?.name, user?.email ?? '');
  const loginHost = req.get('host') ?? null;
  const [imapHost, smtpHost, pop3Host, webHost] = await Promise.all([
    access.imap ? clientMailHost('imap', mailDomain, settings?.imapHost ?? hostname, loginHost) : null,
    access.smtp ? clientMailHost('smtp', mailDomain, settings?.smtpHost ?? hostname, loginHost) : null,
    access.pop3 ? clientMailHost('pop3', mailDomain, settings?.pop3Host ?? hostname, loginHost) : null,
    access.dav ? clientWebHost(mailDomain, hostname, loginHost) : hostname,
  ]);
  const baseUrl = `${proto}://${webHost}${portSuffix}`;

  res.json({
    user: {
      email: user?.email ?? '',
      displayName: user?.displayName ?? '',
    },
    requiresAppPassword: mfaEnabled,
    protocols: {
      imap: access.imap, pop3: access.pop3, smtp: access.smtp, activesync: access.activesync, dav: access.dav,
      // 10.12: MAPI for desktop mail programs (webmail Devices & programs page)
      mapi: access.mapi,
    },
    mail: {
      imap: access.imap ? {
        host: imapHost ?? settings?.imapHost ?? hostname,
        port: settings?.imapPort ?? 993,
        ssl:  settings?.imapSsl ?? true,
      } : null,
      pop3: access.pop3 ? {
        host: pop3Host ?? settings?.pop3Host ?? hostname,
        port: settings?.pop3Port ?? 995,
        ssl:  settings?.pop3Ssl ?? true,
      } : null,
      smtp: access.smtp ? {
        host: smtpHost ?? settings?.smtpHost ?? hostname,
        port: settings?.smtpPort ?? 587,
        tls:  settings?.smtpTls ?? true,
      } : null,
    },
    caldav: access.dav ? {
      accountUrl: `${baseUrl}/dav/calendars/${userId}/`,
      calendars: calendars.map((c) => ({
        id: c.id,
        name: c.name,
        isDefault: c.isDefault,
        url: `${baseUrl}/dav/calendars/${userId}/${c.id}/`,
      })),
    } : null,
    carddav: access.dav ? {
      // Account URL for client auto-discovery (Apple Contacts, Thunderbird,
      // Outlook CalDav Synchronizer). CoreMail currently has ONE default
      // address book per user under the path „/default/".
      accountUrl: `${baseUrl}/dav/addressbooks/${userId}/`,
      defaultUrl: `${baseUrl}/dav/addressbooks/${userId}/default/`,
    } : null,
  });
});

// GET /api/v1/user/profile — 9.5: `photo` { userId, version, updatedAt } | null (routes/profile-photo.ts)
userRouter.get('/profile', async (req: Request, res: Response) => {
  const row = await prisma.user.findUnique({
    where: { id: req.apiUser!.userId },
    select: {
      id: true, email: true, displayName: true, role: true, quotaBytes: true, usedBytes: true, domainId: true, createdAt: true,
      photoKey: true, photoUpdatedAt: true,
    },
  });
  if (!row) { res.status(404).json({ error: 'User not found' }); return; }
  const { photoKey, photoUpdatedAt, ...user } = row;
  res.json({
    ...user, isAdmin: isAdminRole(user.role), adminAreas: allowedAreas(user.role),
    photo: profilePhotoInfo(user.id, photoKey, photoUpdatedAt),
  });
});

// GET /api/v1/user/me — v6: caller identity + admin RBAC areas (no DB hit).
// `adminAreas` maps each reachable admin area to 'write' | 'read'
// (see lib/rbac.ts AREA_MATRIX); the BCP hides pages for missing areas.
// Note: based on the role in the access token — a role change applies after
// the next token refresh.
userRouter.get('/me', (req: Request, res: Response) => {
  const u = req.apiUser!;
  res.json({
    userId: u.userId,
    email: u.email,
    role: u.role,
    isAdmin: isAdminRole(u.role),
    adminAreas: allowedAreas(u.role),
  });
});

// PUT /api/v1/user/profile
userRouter.put('/profile', async (req: Request, res: Response) => {
  const schema = z.object({ displayName: z.string().min(1).optional() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }

  
  const updated = await prisma.user.update({
    where: { id: req.apiUser!.userId },
    data: {
      ...(parsed.data.displayName !== undefined ? { displayName: parsed.data.displayName } : {}),
    },
    select: { id: true, email: true, displayName: true, role: true },
  });
  res.json(updated);
});

// GET /api/v1/user/signature
userRouter.get('/signature', async (req: Request, res: Response) => {
  const settings = await prisma.userSettings.findUnique({ where: { userId: req.apiUser!.userId } });
  res.json({
    signature: settings?.signature ?? '',
    autoNew:   settings?.signatureAutoNew  ?? true,
    autoReply: settings?.signatureAutoReply ?? false,
  });
});

// PUT /api/v1/user/signature — pre-9.4 single signature: edits the primary named
// signature (lib/signatures.ts); the 9.4 webmail uses /user/signatures.
userRouter.put('/signature', async (req: Request, res: Response) => {
  const schema = z.object({
    signature: z.string().max(MAX_SIGNATURE_HTML),
    autoNew:   z.boolean().optional(),
    autoReply: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }

  await saveLegacySignature(req.apiUser!.userId, parsed.data.signature, parsed.data.autoNew, parsed.data.autoReply);
  res.json({ ok: true });
});

// GET /api/v1/user/oof — Out Of Office
userRouter.get('/oof', async (req: Request, res: Response) => {
  const settings = await prisma.userSettings.findUnique({ where: { userId: req.apiUser!.userId } });
  res.json({
    enabled:              settings?.oofEnabled              ?? false,
    internalMessage:      settings?.oofInternal             ?? '',
    externalMessage:      settings?.oofExternal             ?? '',
    externalEnabled:      settings?.oofExternalEnabled      ?? true,
    externalOnlyContacts: settings?.oofExternalOnlyContacts ?? false,
    useTimeRange:         settings?.oofUseTimeRange         ?? false,
    startDate:            settings?.oofStart                ?? null,
    endDate:              settings?.oofEnd                  ?? null,
  });
});

// PUT /api/v1/user/oof
userRouter.put('/oof', async (req: Request, res: Response) => {
  const schema = z.object({
    enabled:              z.boolean(),
    internalMessage:      z.string().optional().default(''),
    externalMessage:      z.string().optional().default(''),
    externalEnabled:      z.boolean().optional().default(true),
    externalOnlyContacts: z.boolean().optional().default(false),
    useTimeRange:         z.boolean().optional().default(false),
    startDate:            z.string().optional(),
    endDate:              z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }

  const d = parsed.data;
  const oofStart = d.startDate ? new Date(d.startDate) : null;
  const oofEnd   = d.endDate   ? new Date(d.endDate)   : null;
  if ((oofStart && isNaN(oofStart.getTime())) || (oofEnd && isNaN(oofEnd.getTime()))) {
    res.status(400).json({ error: 'Invalid date' }); return;
  }
  if (d.useTimeRange && oofStart && oofEnd && oofEnd.getTime() <= oofStart.getTime()) {
    res.status(400).json({ error: 'End must be after start' }); return;
  }

  // v8.1: one writer for MWA/JMAP/EAS — maintains the OOF period id
  // (one auto-reply per sender per period).
  await saveOofSettings(req.apiUser!.userId, {
    oofEnabled:              d.enabled,
    oofInternal:             d.internalMessage,
    oofExternal:             d.externalMessage,
    oofExternalEnabled:      d.externalEnabled,
    oofExternalOnlyContacts: d.externalOnlyContacts,
    oofUseTimeRange:         d.useTimeRange,
    oofStart,
    oofEnd,
  });

  // Create/update the out-of-office calendar event when a period is set
  if (d.enabled && d.useTimeRange && oofStart && oofEnd) {
    const mailbox = await prisma.mailbox.findUnique({ where: { userId: req.apiUser!.userId } });
    if (mailbox) {
      const calendar = await prisma.calendar.findFirst({ where: { userId: req.apiUser!.userId } });
      if (calendar) {
        const uid = `oof-${req.apiUser!.userId}`;
        const ical = [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'BEGIN:VEVENT',
          `UID:${uid}`,
          `DTSTART:${oofStart.toISOString().replace(/[-:]/g, '').split('.')[0]}Z`,
          `DTEND:${oofEnd.toISOString().replace(/[-:]/g, '').split('.')[0]}Z`,
          'SUMMARY:Abwesenheit',
          'TRANSP:TRANSPARENT',
          'CLASS:PUBLIC',
          'END:VEVENT',
          'END:VCALENDAR',
        ].join('\r\n');

        // the columns (summary, period, TRANSP:TRANSPARENT as show-as free) come from the object
        const existing = await prisma.calendarEvent.findFirst({
          where: { calendarId: calendar.id, uid },
          select: { id: true, calendarId: true, classification: true, description: true, location: true },
        });
        if (existing) {
          // a new period keeps the privacy, notes and location the user set on the event
          const { classification, description, location } = existing;
          const kept = { classification, description, location };
          await saveCalendarEvent({ event: existing, icalData: patchVEvent(ical, kept) ?? ical, overrides: kept });
        }
        else await insertCalendarEvent({ calendarId: calendar.id, uid, icalData: ical });
      }
    }
  }

  res.json({ ok: true });
});

// GET /api/v1/user/storage — storage usage per folder
userRouter.get('/storage', async (req: Request, res: Response) => {
  const userId = req.apiUser!.userId;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { quotaBytes: true } });
  const mailbox = await prisma.mailbox.findUnique({ where: { userId }, include: { folders: { select: { id: true, name: true, displayName: true } } } });

  if (!mailbox) { res.json({ quotaBytes: user?.quotaBytes ?? 0, usedBytes: 0, folders: [] }); return; }

  // Aggregate size per folder
  const sizes = await prisma.message.groupBy({
    by: ['folderId'],
    where: { folder: { mailboxId: mailbox.id }, deletedAt: null },
    _sum: { rawSize: true },
    _count: { id: true },
  });

  const sizeMap = new Map(sizes.map(s => [s.folderId, { size: s._sum.rawSize ?? 0, count: s._count.id }]));
  const totalUsed = sizes.reduce((acc, s) => acc + (s._sum.rawSize ?? 0), 0);

  const folders = mailbox.folders.map(f => ({
    id:           f.id,
    name:         f.name,
    displayName:  f.displayName,
    sizeBytes:    sizeMap.get(f.id)?.size  ?? 0,
    messageCount: sizeMap.get(f.id)?.count ?? 0,
  })).filter(f => f.messageCount > 0).sort((a, b) => b.sizeBytes - a.sizeBytes);

  const status = await getQuotaStatus({ kind: 'user', id: userId }).catch(() => null);
  res.json({
    quotaBytes: user?.quotaBytes ?? 0, usedBytes: totalUsed, folders,
    ...(status ? { limits: status.limits, level: status.level } : {}),
  });
});

// GET /api/v1/user/quota — v8.1: mailbox usage + quota levels
// (cached usage, cheap enough for the sidebar). level: ok | warning |
// prohibitSend | prohibitSendReceive; limits in bytes, 0 = unlimited.
userRouter.get('/quota', async (req: Request, res: Response) => {
  const status = await getQuotaStatus({ kind: 'user', id: req.apiUser!.userId });
  if (!status) { res.status(404).json({ error: 'User not found' }); return; }
  res.json({ usedBytes: status.usedBytes, level: status.level, ...status.limits });
});

// DELETE /api/v1/user/folders/:id/empty — empty folder (soft-delete all messages)
userRouter.delete('/folders/:id/empty', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const userId  = req.apiUser!.userId;

  const mailbox = await prisma.mailbox.findUnique({ where: { userId } });
  if (!mailbox) { res.status(404).json({ error: 'Mailbox not found' }); return; }

  const folder = await prisma.folder.findFirst({ where: { id, mailboxId: mailbox.id } });
  if (!folder) { res.status(404).json({ error: 'Folder not found' }); return; }

  const deleted = await emptyFolder(mailbox.id, id);
  auditOwner(req, 'mailbox.owner.delete-permanent', { source: 'empty-folder', folder: folder.name, count: deleted });
  res.json({ ok: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// Mail Rules (server-side inbox rules, v3.18.0)
// ─────────────────────────────────────────────────────────────────────────────

const RuleConditionSchema = z.object({
  field: z.enum([
    'from', 'to', 'cc', 'bcc', 'subject', 'body', 'recipient',
    'hasAttachment', 'size', 'importance', 'sentOnlyToMe',
  ]),
  operator: z.enum([
    'contains', 'notContains', 'equals', 'notEquals',
    'startsWith', 'endsWith', 'regex',
    'greaterThan', 'lessThan', 'is',
  ]),
  value: z.union([z.string(), z.number(), z.boolean()]),
});

const RuleActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('moveTo'),        folderId: z.string().min(1) }),
  z.object({ type: z.literal('copyTo'),        folderId: z.string().min(1) }),
  z.object({ type: z.literal('delete') }),
  z.object({ type: z.literal('hardDelete') }),
  z.object({ type: z.literal('markRead') }),
  z.object({ type: z.literal('markFlagged') }),
  z.object({ type: z.literal('pin') }),
  z.object({ type: z.literal('categorize'),    categoryId: z.string().min(1) }),
  z.object({ type: z.literal('forward'),       address: z.string().email() }),
  z.object({ type: z.literal('redirect'),      address: z.string().email() }),
  z.object({ type: z.literal('markJunk') }),
  z.object({ type: z.literal('setImportance'), value: z.enum(['high', 'normal', 'low']) }),
]);

const RuleSchema = z.object({
  name: z.string().min(1).max(120),
  enabled: z.boolean().default(true),
  priority: z.number().int().default(0),
  conditions: z.array(RuleConditionSchema).default([]),
  exceptions: z.array(RuleConditionSchema).default([]),
  actions:    z.array(RuleActionSchema).min(1, 'Mindestens eine Aktion erforderlich'),
  stopProcessing: z.boolean().default(false),
  matchAll: z.boolean().default(true),
});

/**
 * Returns a 400 message when a `regex` condition/exception carries a pattern the
 * linear-time rule matcher refuses (ReDoS-safe subset, see storage rule-pattern.ts),
 * otherwise null.
 */
export function invalidRulePatternMessage(
  lists: Array<Array<{ operator: string; value: unknown }> | undefined>,
): string | null {
  for (const list of lists) {
    const msg = invalidRegexConditionMessage(list);
    if (msg) return msg;
  }
  return null;
}

/**
 * v8.1: at most MAX_REGEX_CONDITIONS_PER_USER `regex` conditions/exceptions
 * over all of a user's rules (each one runs on every delivered message).
 * Returns a 400 message when saving `next` (replacing `replacingId`) would
 * exceed it, otherwise null.
 */
export function regexConditionLimitMessage(
  existing: ReadonlyArray<{ id: string; conditions: unknown; exceptions: unknown }>,
  next: ReadonlyArray<ReadonlyArray<unknown> | undefined>,
  replacingId?: string,
): string | null {
  const others = existing.filter((r) => r.id !== replacingId);
  const total = countRegexConditions(others.flatMap((r) => [r.conditions as unknown[], r.exceptions as unknown[]]))
    + countRegexConditions(next);
  return total > MAX_REGEX_CONDITIONS_PER_USER
    ? `Too many regular-expression conditions: at most ${MAX_REGEX_CONDITIONS_PER_USER} per user (all rules together)`
    : null;
}

async function regexLimitError(
  userId: string,
  next: ReadonlyArray<ReadonlyArray<unknown> | undefined>,
  replacingId?: string,
): Promise<string | null> {
  if (countRegexConditions(next) === 0) return null;
  const existing = await prisma.mailRule.findMany({
    where: { userId },
    select: { id: true, conditions: true, exceptions: true },
  });
  return regexConditionLimitMessage(existing, next, replacingId);
}

// GET /api/v1/user/rules
userRouter.get('/rules', async (req: Request, res: Response) => {
  const rules = await prisma.mailRule.findMany({
    where: { userId: req.apiUser!.userId },
    orderBy: { priority: 'asc' },
  });
  res.json(rules);
});

// POST /api/v1/user/rules
userRouter.post('/rules', async (req: Request, res: Response) => {
  const parsed = RuleSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid request', details: parsed.error.issues });
    return;
  }
  const patternError = invalidRulePatternMessage([parsed.data.conditions, parsed.data.exceptions]);
  if (patternError) { res.status(400).json({ error: patternError, code: 'INVALID_RULE_PATTERN' }); return; }
  const limitError = await regexLimitError(req.apiUser!.userId, [parsed.data.conditions, parsed.data.exceptions]);
  if (limitError) { res.status(400).json({ error: limitError, code: 'TOO_MANY_REGEX_CONDITIONS' }); return; }
  // Auto priority: append at the end if not set explicitly
  let priority = parsed.data.priority;
  if (priority === 0) {
    const maxRule = await prisma.mailRule.findFirst({
      where: { userId: req.apiUser!.userId },
      orderBy: { priority: 'desc' },
      select: { priority: true },
    });
    priority = (maxRule?.priority ?? 0) + 1;
  }
  const rule = await prisma.mailRule.create({
    data: {
      userId: req.apiUser!.userId,
      name: parsed.data.name,
      enabled: parsed.data.enabled,
      priority,
      conditions: parsed.data.conditions,
      exceptions: parsed.data.exceptions,
      actions: parsed.data.actions,
      stopProcessing: parsed.data.stopProcessing,
      matchAll: parsed.data.matchAll,
    },
  });
  auditRuleChange(req, 'mailbox.owner.rule.create', null, rule, rule.id);
  res.status(201).json(rule);
});

// PUT /api/v1/user/rules/:id
userRouter.put('/rules/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const parsed = patchSchema(RuleSchema).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid request', details: parsed.error.issues });
    return;
  }
  const patternError = invalidRulePatternMessage([parsed.data.conditions, parsed.data.exceptions]);
  if (patternError) { res.status(400).json({ error: patternError, code: 'INVALID_RULE_PATTERN' }); return; }
  const rule = await prisma.mailRule.findFirst({ where: { id, userId: req.apiUser!.userId } });
  if (!rule) { res.status(404).json({ error: 'Rule not found' }); return; }
  const limitError = await regexLimitError(req.apiUser!.userId, [
    parsed.data.conditions ?? (rule.conditions as unknown[]),
    parsed.data.exceptions ?? (rule.exceptions as unknown[]),
  ], id);
  if (limitError) { res.status(400).json({ error: limitError, code: 'TOO_MANY_REGEX_CONDITIONS' }); return; }

  const updated = await prisma.mailRule.update({
    where: { id },
    data: parsed.data as Parameters<typeof prisma.mailRule.update>[0]['data'],
  });
  auditRuleChange(req, 'mailbox.owner.rule.update', rule, updated, id);
  res.json(updated);
});

// PATCH /api/v1/user/rules/:id/toggle — quick enable/disable
userRouter.patch('/rules/:id/toggle', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const rule = await prisma.mailRule.findFirst({ where: { id, userId: req.apiUser!.userId } });
  if (!rule) { res.status(404).json({ error: 'Rule not found' }); return; }
  const updated = await prisma.mailRule.update({
    where: { id },
    data: { enabled: !rule.enabled },
  });
  auditRuleChange(req, 'mailbox.owner.rule.update', rule, updated, id);
  res.json(updated);
});

// POST /api/v1/user/rules/reorder — body { ids: string[] } — new order
userRouter.post('/rules/reorder', async (req: Request, res: Response) => {
  const schema = z.object({ ids: z.array(z.string()).min(1) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }

  // Verify that all IDs belong to the user
  const userRules = await prisma.mailRule.findMany({
    where: { userId: req.apiUser!.userId },
    select: { id: true },
  });
  const userRuleIds = new Set(userRules.map((r) => r.id));
  for (const id of parsed.data.ids) {
    if (!userRuleIds.has(id)) { res.status(403).json({ error: 'Rule not owned by user' }); return; }
  }

  await prisma.$transaction(
    parsed.data.ids.map((id, idx) =>
      prisma.mailRule.update({ where: { id }, data: { priority: idx + 1 } }),
    ),
  );
  res.json({ ok: true });
});

// POST /api/v1/user/rules/:id/run-now — body { folderIds?: string[], limit?: number }
userRouter.post('/rules/:id/run-now', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const rule = await prisma.mailRule.findFirst({ where: { id, userId: req.apiUser!.userId } });
  if (!rule) { res.status(404).json({ error: 'Rule not found' }); return; }

  const user = await prisma.user.findUnique({
    where: { id: req.apiUser!.userId },
    select: { email: true },
  });
  if (!user) { res.status(404).json({ error: 'User not found' }); return; }

  const optsSchema = z.object({
    folderIds: z.array(z.string()).optional(),
    limit:     z.number().int().min(1).max(5000).optional(),
  });
  const opts = optsSchema.safeParse(req.body ?? {});
  if (!opts.success) { res.status(400).json({ error: 'Invalid request' }); return; }

  try {
    const { runRuleOnExisting } = await import('@coremail/storage');
    const passOpts: { folderIds?: string[]; limit?: number } = {};
    if (opts.data.folderIds) passOpts.folderIds = opts.data.folderIds;
    if (opts.data.limit !== undefined) passOpts.limit = opts.data.limit;
    const result = await runRuleOnExisting(id, req.apiUser!.userId, user.email, passOpts);
    res.json(result);
  } catch (err) {
    log.error({ err, ruleId: id }, 'Rule run-now failed');
    res.status(500).json({ error: 'Run-now failed' });
  }
});

// DELETE /api/v1/user/rules/:id
userRouter.delete('/rules/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const rule = await prisma.mailRule.findFirst({ where: { id, userId: req.apiUser!.userId } });
  if (!rule) { res.status(404).json({ error: 'Rule not found' }); return; }
  await prisma.mailRule.delete({ where: { id } });
  auditRuleChange(req, 'mailbox.owner.rule.delete', rule, null, id);
  res.json({ ok: true });
});

// POST /api/v1/user/change-password
userRouter.post('/change-password', async (req: Request, res: Response) => {
  const schema = z.object({
    currentPassword: z.string().min(1),
    newPassword:     z.string().min(1).max(128),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    const msg = parsed.error.issues[0]?.message ?? 'Ungültige Eingabe';
    res.status(400).json({ error: msg });
    return;
  }

  const user = await prisma.user.findUnique({
    where:  { id: req.apiUser!.userId },
    select: { id: true, passwordHash: true },
  });
  if (!user || !user.passwordHash) { res.status(404).json({ error: 'Benutzer nicht gefunden' }); return; }

  // 10.9.4: the shared re-authentication check — failures count towards the
  // per-user lockout (REAUTH_MAX_FAILURES / 15 min → 429 REAUTH_LOCKED), and a
  // passkey-only account (passwordLoginDisabled) cannot confirm with a password.
  const re = await verifyReauth(user.id, { currentPassword: parsed.data.currentPassword });
  if (re !== 'ok') { const e = reauthErrorBody(re); res.status(e.status).json(e.body); return; }

  // v7.0.0: minimum length from ServerSettings.minPasswordLength
  const policyError = await checkPasswordPolicy(parsed.data.newPassword);
  if (policyError) { res.status(400).json({ error: policyError }); return; }

  const newHash = await hashPassword(parsed.data.newPassword);
  await prisma.user.update({
    where: { id: req.apiUser!.userId },
    data:  { passwordHash: newHash },
  });
  // v7.0.0: all OTHER sessions are revoked, this session stays. 10.9.6: app passwords
  // and the recovery address go too — an intruder's own app password (mail without
  // MFA) or recovery address (reset back) must not survive the password change.
  const revoked = await revokeAllSessions(req.apiUser!.userId, {
    ...(req.apiUser!.sessionId ? { exceptSessionId: req.apiUser!.sessionId } : {}),
    appPasswords: true,
    reason: 'password-change',
  });
  const recovery = await removeRecoveryEmail(user.id);
  // an intruder's passkey signs in without any password — this route re-authenticates with the password only
  const passkeysRemoved = await removeCredentialsOnPasswordChange(user.id);
  audit({
    actorId: user.id, actorEmail: req.apiUser!.email, action: 'auth.password-change', targetType: 'user', targetId: user.id,
    changes: { appPasswordsRevoked: revoked.appPasswords, recoveryEmailRemoved: recovery.removed, passkeysRemoved },
    ...auditContext(req),
  });
  res.json({ ok: true, appPasswordsRevoked: revoked.appPasswords, recoveryEmailRemoved: recovery.removed });
});

// GET /api/v1/user/shared-mailboxes
// Lists all shared mailboxes the user has access to.
// Aggregates multiple permissions per mailbox into a `permissions[]` array.
userRouter.get('/shared-mailboxes', async (req: Request, res: Response) => {
  const perms = await prisma.sharedMailboxPerm.findMany({
    where: { userId: req.apiUser!.userId },
    include: { sharedMailbox: { select: { id: true, email: true, displayName: true, active: true } } },
  });
  // Aggregate: one entry per shared mailbox with all perms
  const map = new Map<string, { id: string; email: string; displayName: string; active: boolean; permissions: string[] }>();
  for (const p of perms) {
    if (!p.sharedMailbox.active) continue;
    const existing = map.get(p.sharedMailbox.id);
    if (existing) {
      existing.permissions.push(p.permission);
    } else {
      map.set(p.sharedMailbox.id, {
        id:          p.sharedMailbox.id,
        email:       p.sharedMailbox.email,
        displayName: p.sharedMailbox.displayName,
        active:      p.sharedMailbox.active,
        permissions: [p.permission],
      });
    }
  }
  res.json([...map.values()].sort((a, b) => a.email.localeCompare(b.email)));
});

// Read/full-access checks: lib/mailbox-access.ts (shared with recover deleted items + quota)

// GET /api/v1/user/shared-mailboxes/:id — detail (incl. permissions[])
userRouter.get('/shared-mailboxes/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const perms = await prisma.sharedMailboxPerm.findMany({
    where: { userId: req.apiUser!.userId, sharedMailboxId: id },
    include: { sharedMailbox: { select: { id: true, email: true, displayName: true, active: true } } },
  });
  if (perms.length === 0 || !perms[0]!.sharedMailbox.active) {
    res.status(404).json({ error: 'Nicht gefunden oder kein Zugriff' });
    return;
  }
  const sm = perms[0]!.sharedMailbox;
  res.json({
    id: sm.id, email: sm.email, displayName: sm.displayName, active: sm.active,
    permissions: perms.map((p) => p.permission),
  });
});

// GET /api/v1/user/shared-mailboxes/:id/quota — 9.1: quota of a shared mailbox
// (same shape as GET /user/quota). Read access (FULL_ACCESS or READ_ONLY) required.
userRouter.get('/shared-mailboxes/:id/quota', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const access = await getReadableSharedMailbox(req.apiUser!.userId, id);
  if (!access) { res.status(403).json({ error: 'Kein Lese-Zugriff auf diese Mailbox' }); return; }
  const status = await getQuotaStatus({ kind: 'shared', id: access.shared.id });
  if (!status) { res.status(404).json({ error: 'Mailbox not found' }); return; }
  res.json({ usedBytes: status.usedBytes, level: status.level, ...status.limits });
});

// ── 9.3: shared / delegated mailboxes in the webmail folder pane ─────────────
// GET   /api/v1/user/accessible-mailboxes          every mailbox the user may read
//       (listAccessibleMailboxes — FULL_ACCESS / READ_ONLY), with its permissions and
//       whether the user hid it from the folder pane
// PATCH /api/v1/user/accessible-mailboxes/:ref  {hidden}   ref = shared:<id> | delegated:<mailboxId>
// Hiding is a display preference only (UserSettings.hiddenSharedMailboxes); it never
// changes access. Entries of mailboxes the user lost access to are pruned on write.
const MAILBOX_REF_RE = /^(shared|delegated):[A-Za-z0-9_-]{1,64}$/;
const MAX_HIDDEN_MAILBOXES = 500;
/** w3: `permissions` value of a mailbox reached only through folder permissions. */
export const FOLDER_PERMISSIONS_GRANT = 'FOLDER_PERMISSIONS';

async function accessibleMailboxView(userId: string) {
  const [list, settings] = await Promise.all([
    listForeignMailboxes(userId),
    prisma.userSettings.findUnique({ where: { userId }, select: { hiddenSharedMailboxes: true, addedSharedMailboxes: true } }),
  ]);
  const sharedIds = list.filter((a) => a.kind === 'shared' && a.sharedMailboxId).map((a) => a.sharedMailboxId as string);
  // Shared mailboxes: every permission row (FULL_ACCESS/READ_ONLY + SEND_AS/SEND_ON_BEHALF)
  const perms = sharedIds.length
    ? await prisma.sharedMailboxPerm.findMany({
      where: { userId, sharedMailboxId: { in: sharedIds } },
      select: { sharedMailboxId: true, permission: true },
    })
    : [];
  const hidden = new Set(settings?.hiddenSharedMailboxes ?? []);
  const added = new Set(settings?.addedSharedMailboxes ?? []);
  return list.map((a) => {
    const ref = foreignMailboxRef(a);
    // w3: a mailbox reached only through folder permissions — rights are per folder
    const permissions = a.folderScoped
      ? [FOLDER_PERMISSIONS_GRANT]
      : a.kind === 'shared'
        ? [...new Set(perms.filter((p) => p.sharedMailboxId === a.sharedMailboxId).map((p) => String(p.permission)))].sort()
        : [a.readOnly ? 'READ_ONLY' : 'FULL_ACCESS'];
    return {
      ref,
      kind: a.kind,
      id: a.kind === 'shared' ? (a.sharedMailboxId ?? '') : a.mailboxId,
      email: a.email,
      displayName: a.displayName,
      readOnly: a.readOnly,
      folderScoped: a.folderScoped === true,
      permissions,
      // 9.4: a grant without auto-mapping stays hidden until the user adds it
      autoMap: a.autoMap,
      hidden: folderPaneHidden(ref, a.autoMap, hidden, added),
    };
  });
}

/** Pure (9.4): is a foreign mailbox hidden from the folder pane? */
export function folderPaneHidden(ref: string, autoMap: boolean, hidden: ReadonlySet<string>, added: ReadonlySet<string>): boolean {
  return hidden.has(ref) || (!autoMap && !added.has(ref));
}

/**
 * Pure (9.4): the stored hide / add lists after the user hides or shows a
 * mailbox. Showing removes it from `hidden` and, without auto-mapping, puts it
 * on `added`; hiding does the reverse. Refs of mailboxes no longer accessible
 * (`current` = refs of the user's accessible mailboxes) are pruned.
 */
export function nextFolderPaneLists(
  lists: { hidden: readonly string[]; added: readonly string[] },
  current: ReadonlySet<string>,
  ref: string,
  hide: boolean,
  autoMap: boolean,
  max: number,
): { hidden: string[]; added: string[] } {
  const keep = (r: string): boolean => current.has(r) && r !== ref;
  const hiddenNext = lists.hidden.filter(keep);
  const addedNext = lists.added.filter(keep);
  if (hide) hiddenNext.push(ref);
  else if (!autoMap) addedNext.push(ref);
  return { hidden: hiddenNext.slice(0, max), added: addedNext.slice(0, max) };
}

userRouter.get('/accessible-mailboxes', async (req: Request, res: Response) => {
  res.json(await accessibleMailboxView(req.apiUser!.userId));
});

userRouter.patch('/accessible-mailboxes/:ref', async (req: Request, res: Response) => {
  const ref = String((req.params as { ref?: string }).ref ?? '');
  const body = z.object({ hidden: z.boolean() }).safeParse(req.body ?? {});
  if (!MAILBOX_REF_RE.test(ref) || !body.success) { res.status(400).json({ error: 'Ungültige Eingabe' }); return; }
  const userId = req.apiUser!.userId;
  const view = await accessibleMailboxView(userId);
  const entry = view.find((v) => v.ref === ref);
  // Hiding needs access (no oracle beyond the user's own list); un-hiding always works.
  if (!entry && body.data.hidden) { res.status(404).json({ error: 'Postfach nicht gefunden' }); return; }

  // Only refs of accessible mailboxes are kept → stale entries are pruned here
  const stored = await prisma.userSettings.findUnique({ where: { userId }, select: { hiddenSharedMailboxes: true, addedSharedMailboxes: true } });
  const next = nextFolderPaneLists(
    { hidden: stored?.hiddenSharedMailboxes ?? [], added: stored?.addedSharedMailboxes ?? [] },
    new Set(view.map((v) => v.ref)), ref, body.data.hidden, entry?.autoMap ?? true, MAX_HIDDEN_MAILBOXES,
  );
  const data = { hiddenSharedMailboxes: next.hidden, addedSharedMailboxes: next.added };
  await prisma.userSettings.upsert({
    where: { userId },
    create: { userId, ...data },
    update: data,
  });
  res.json(entry ? { ...entry, hidden: body.data.hidden } : { ref, hidden: false });
});

// ── 9.4: who accessed my mailbox (Settings → Sicherheit) ─────────────────────
// GET /api/v1/user/mailbox-access-log?limit=  — the mailbox access audit entries
// (mailbox.foreign.*) of the caller's own mailbox, newest first: who (delegate),
// when, what, from which client. IP addresses stay in the admin audit log.
const ACCESS_LOG_MAX = 200;

/** Pure: the owner's view of one audit row. */
export function ownerAccessEntry(row: { id: string; timestamp: Date; actorEmail: string | null; action: string; changes: unknown }) {
  const c = (row.changes && typeof row.changes === 'object' ? row.changes : {}) as Record<string, unknown>;
  return {
    id: row.id,
    at: row.timestamp.toISOString(),
    actor: row.actorEmail ?? '',
    action: row.action.startsWith(MAILBOX_ACCESS_ACTION_PREFIX) ? row.action.slice(MAILBOX_ACCESS_ACTION_PREFIX.length) : row.action,
    source: typeof c['source'] === 'string' ? c['source'] : null,
    ...(typeof c['count'] === 'number' ? { count: c['count'] } : {}),
    ...(typeof c['folder'] === 'string' ? { folder: c['folder'] } : {}),
  };
}

userRouter.get('/mailbox-access-log', async (req: Request, res: Response) => {
  const limit = Math.min(ACCESS_LOG_MAX, Math.max(1, parseInt(String(req.query['limit'] ?? '50'), 10) || 50));
  const mailbox = await prisma.mailbox.findUnique({ where: { userId: req.apiUser!.userId }, select: { id: true } });
  if (!mailbox) { res.json({ entries: [] }); return; }
  const rows = await prisma.auditLog.findMany({
    where: { targetType: 'mailbox', targetId: mailbox.id, action: { startsWith: MAILBOX_ACCESS_ACTION_PREFIX } },
    orderBy: { timestamp: 'desc' },
    take: limit,
    select: { id: true, timestamp: true, actorEmail: true, action: true, changes: true },
  });
  res.json({ entries: rows.map(ownerAccessEntry) });
});

// ── Pre-9.3 shared-mailbox content API (compat) ───────────────────────────────
// /api/v1/user/shared-mailboxes/:id/{folders,messages} keep their 9.2 request /
// response shapes and status codes (SemVer: no breaking change in a MINOR release).
// The 9.3 webmail uses /api/v1/mail/shared-mailboxes/:id/… (routes/foreign-mailbox.ts).
// Deviations from 9.2, both safety fixes: DELETE of a non-empty folder moves its
// messages to Trash instead of removing them (409 when there is no Trash), and writes
// are audited (mailbox.foreign.*).

/** Audit a write through the compat routes (targetType sharedMailbox). */
function auditCompat(req: Request, sharedMailboxId: string, mailboxId: string, action: ForeignAuditAction, changes: Record<string, unknown>): void {
  auditForeignWrite(req, { kind: 'shared', id: sharedMailboxId, mailboxId }, action, changes);
}

/** Readable shared mailbox for a compat read route; audits the open like the 9.3 router (aggregated per hour). */
async function readableCompat(req: Request, res: Response, id: string): Promise<SharedMailboxAccess | null> {
  const access = await getReadableSharedMailbox(req.apiUser!.userId, id);
  if (!access) { res.status(403).json({ error: 'Kein Lese-Zugriff auf diese Mailbox' }); return null; }
  auditForeignOpen(req, { kind: 'shared', id, mailboxId: access.mailboxId, email: access.shared.email });
  return access;
}

// GET /api/v1/user/shared-mailboxes/:id/folders
userRouter.get('/shared-mailboxes/:id/folders', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const access = await readableCompat(req, res, id);
  if (!access) return;

  const folders = await prisma.folder.findMany({
    where: { mailboxId: access.mailboxId },
    select: {
      id: true, name: true, displayName: true, parentId: true,
      totalCount: true, unreadCount: true, isFavorite: true, sortOrder: true, color: true,
    },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  });
  res.json(folders);
});

// GET /api/v1/user/shared-mailboxes/:id/folders/:folderId/messages?limit&offset
userRouter.get('/shared-mailboxes/:id/folders/:folderId/messages', async (req: Request, res: Response) => {
  const { id, folderId } = req.params as { id: string; folderId: string };
  const { limit, offset } = parsePaging(req.query);

  const access = await readableCompat(req, res, id);
  if (!access) return;

  // Folder must belong to the shared mailbox
  const folder = await prisma.folder.findFirst({
    where: { id: folderId, mailboxId: access.mailboxId },
    select: { id: true },
  });
  if (!folder) { res.status(404).json({ error: 'Ordner nicht gefunden' }); return; }

  const [total, messages] = await Promise.all([
    prisma.message.count({ where: { folderId, deletedAt: null } }),
    prisma.message.findMany({
      where: { folderId, deletedAt: null },
      select: {
        id: true, subject: true, fromAddr: true, fromName: true,
        toAddrs: true, date: true, flags: true, rawSize: true,
        bodyText: true,
      },
      orderBy: { date: 'desc' },
      skip: offset, take: limit,
    }),
  ]);
  res.json({ total, messages });
});

// GET /api/v1/user/shared-mailboxes/:id/messages/:messageId — full message
userRouter.get('/shared-mailboxes/:id/messages/:messageId', async (req: Request, res: Response) => {
  const { id, messageId } = req.params as { id: string; messageId: string };
  const access = await readableCompat(req, res, id);
  if (!access) return;

  const message = await prisma.message.findFirst({
    where: { id: messageId, folder: { mailboxId: access.mailboxId }, deletedAt: null },
    include: {
      folder:      { select: { id: true, name: true, displayName: true } },
      // contentId + inline: the shared reader resolves cid: images like the own reader
      attachments: { select: { id: true, filename: true, mimeType: true, size: true, contentId: true, inline: true } },
    },
  });
  if (!message) { res.status(404).json({ error: 'Nachricht nicht gefunden' }); return; }
  const detail = await withSmimeInfo(message, req.apiUser!.userId);
  if (detail.smime?.encrypted) res.setHeader('Cache-Control', 'no-store');
  res.json(detail.smime?.encrypted ? { ...detail, externalImages: 'never' } : detail);
});

// ── Folder CRUD for shared mailboxes (FULL_ACCESS only) ──────────────────────

// Protected system folders that must not be renamed/deleted
const PROTECTED_FOLDER_NAMES = new Set(['INBOX', 'Drafts', 'Sent', 'Trash', 'Junk', 'Outbox']);

// POST /api/v1/user/shared-mailboxes/:id/folders — create folder
userRouter.post('/shared-mailboxes/:id/folders', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const access = await getWritableSharedMailbox(req.apiUser!.userId, id);
  if (!access) { res.status(403).json({ error: 'Vollzugriff erforderlich' }); return; }

  const { displayName, parentId, color } = req.body as { displayName?: string; parentId?: string; color?: string };
  if (!displayName || displayName.trim().length === 0) {
    res.status(400).json({ error: 'displayName erforderlich' }); return;
  }
  // 9.1: no names under an IMAP namespace prefix ("Shared/", "Other Users/").
  if (isRecoverableItemsName(displayName)) { res.status(400).json({ error: RECOVERABLE_ITEMS_NAME_ERROR, code: 'RESERVED_FOLDER_NAME' }); return; }
  const reserved = reservedFolderPrefix(displayName);
  if (reserved) { res.status(400).json({ error: reservedFolderNameError(reserved), code: 'RESERVED_FOLDER_NAME' }); return; }
  // `name` is the internal IMAP name — we use the displayName and replace problematic characters
  const safeName = displayName.trim().replace(/[/\\\0]/g, '_').slice(0, 100);

  // Parent must belong to the same mailbox
  if (parentId) {
    const parent = await prisma.folder.findFirst({
      where: { id: parentId, mailboxId: access.mailboxId },
      select: { id: true },
    });
    if (!parent) { res.status(400).json({ error: 'Übergeordneter Ordner gehört nicht zu dieser Mailbox' }); return; }
  }

  try {
    const folder = await prisma.folder.create({
      data: {
        mailboxId: access.mailboxId,
        name: safeName,
        displayName: displayName.trim(),
        ...(parentId ? { parentId } : {}),
        ...(color ? { color } : {}),
      },
      select: {
        id: true, name: true, displayName: true, parentId: true,
        totalCount: true, unreadCount: true, isFavorite: true, sortOrder: true, color: true,
      },
    });
    auditCompat(req, id, access.mailboxId, 'mailbox.foreign.folder.create', { folderId: folder.id, name: folder.name, parentId: parentId ?? null });
    announceFolderListChange(access.mailboxId);
    res.status(201).json(folder);
  } catch (err) {
    if (String(err).includes('Unique constraint')) {
      res.status(409).json({ error: 'Ordner mit diesem Namen existiert bereits' });
      return;
    }
    throw err;
  }
});

// PATCH /api/v1/user/shared-mailboxes/:id/folders/:folderId — rename/move/color
userRouter.patch('/shared-mailboxes/:id/folders/:folderId', async (req: Request, res: Response) => {
  const { id, folderId } = req.params as { id: string; folderId: string };
  const access = await getWritableSharedMailbox(req.apiUser!.userId, id);
  if (!access) { res.status(403).json({ error: 'Vollzugriff erforderlich' }); return; }

  const folder = await prisma.folder.findFirst({
    where: { id: folderId, mailboxId: access.mailboxId },
  });
  if (!folder) { res.status(404).json({ error: 'Ordner nicht gefunden' }); return; }

  const { displayName, parentId, color, isFavorite, sortOrder } = req.body as {
    displayName?: string; parentId?: string | null; color?: string | null;
    isFavorite?: boolean; sortOrder?: number;
  };

  // 9.1: a new name must not start with an IMAP namespace prefix (renaming away is fine).
  if (typeof displayName === 'string') {
    if (isRecoverableItemsName(displayName)) { res.status(400).json({ error: RECOVERABLE_ITEMS_NAME_ERROR, code: 'RESERVED_FOLDER_NAME' }); return; }
    const reserved = reservedFolderPrefix(displayName);
    if (reserved) { res.status(400).json({ error: reservedFolderNameError(reserved), code: 'RESERVED_FOLDER_NAME' }); return; }
  }

  // System folders must not be renamed or reparented
  if (PROTECTED_FOLDER_NAMES.has(folder.name)) {
    if (displayName !== undefined || parentId !== undefined) {
      res.status(403).json({ error: `Standard-Ordner „${folder.name}" kann nicht umbenannt oder verschoben werden` });
      return;
    }
  }

  // Cycle check: parentId must not be within its own subtree
  if (parentId) {
    if (parentId === folderId) { res.status(400).json({ error: 'Ordner kann sich nicht selbst sein' }); return; }
    let cursor: string | null = parentId;
    const visited = new Set<string>([folderId]);
    while (cursor) {
      if (visited.has(cursor)) { res.status(400).json({ error: 'Cycle in Ordner-Hierarchie' }); return; }
      visited.add(cursor);
      const next: { parentId: string | null; mailboxId: string } | null = await prisma.folder.findUnique({
        where: { id: cursor }, select: { parentId: true, mailboxId: true },
      });
      if (!next) break;
      if (next.mailboxId !== access.mailboxId) {
        res.status(400).json({ error: 'Übergeordneter Ordner gehört nicht zu dieser Mailbox' });
        return;
      }
      cursor = next.parentId;
    }
  }

  // 10.10.4: a new name may be one an IMAP client still caches for another folder
  if (displayName !== undefined || parentId !== undefined) await prisma.$transaction((tx) => renewFolders(tx, access.mailboxId, [folderId]));
  const updated = await prisma.folder.update({
    where: { id: folderId },
    data: {
      ...(displayName !== undefined ? { displayName, name: displayName.trim().replace(/[/\\\0]/g, '_').slice(0, 100) } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(color !== undefined ? { color } : {}),
      ...(isFavorite !== undefined ? { isFavorite } : {}),
      ...(sortOrder !== undefined ? { sortOrder } : {}),
    },
    select: {
      id: true, name: true, displayName: true, parentId: true,
      totalCount: true, unreadCount: true, isFavorite: true, sortOrder: true, color: true,
    },
  });
  if (displayName !== undefined || parentId !== undefined) {
    auditCompat(req, id, access.mailboxId, 'mailbox.foreign.folder.update', {
      folderId, from: { name: folder.name, parentId: folder.parentId }, to: { name: updated.name, parentId: updated.parentId },
    });
  }
  announceFolderListChange(access.mailboxId);
  res.json(updated);
});

// DELETE /api/v1/user/shared-mailboxes/:id/folders/:folderId
userRouter.delete('/shared-mailboxes/:id/folders/:folderId', async (req: Request, res: Response) => {
  const { id, folderId } = req.params as { id: string; folderId: string };
  const access = await getWritableSharedMailbox(req.apiUser!.userId, id);
  if (!access) { res.status(403).json({ error: 'Vollzugriff erforderlich' }); return; }

  const folder = await prisma.folder.findFirst({
    where: { id: folderId, mailboxId: access.mailboxId },
  });
  if (!folder) { res.status(404).json({ error: 'Ordner nicht gefunden' }); return; }
  if (PROTECTED_FOLDER_NAMES.has(folder.name)) {
    res.status(403).json({ error: `Standard-Ordner „${folder.name}" kann nicht gelöscht werden` });
    return;
  }
  // Without ?recursive=true the direct subfolders move up to the folder's parent;
  // with it the whole subtree is deleted. A non-empty folder never needed ?force on
  // this pre-9.3 route, so force stays implied.
  const opts = { recursive: folderDeleteOptions(req.query).recursive, force: true };
  const refusal = await folderDeleteRefusal(folder, opts, PROTECTED_FOLDER_NAMES, 'reparent');
  if (refusal) { res.status(409).json(refusal); return; }

  // 9.3 (A1): the messages go to the mailbox Trash through the message store before
  // the folder rows are deleted — pre-9.3 the Message→Folder cascade removed them
  // without tombstone. The contract (204) is unchanged; without a Trash folder a
  // non-empty folder is refused (409) instead of losing its mail.
  const done = await deleteFolder(folder, opts);
  if (!done.ok) { const f = folderDeleteFailure(done); res.status(f.status).json({ error: f.error }); return; }
  auditCompat(req, id, access.mailboxId, 'mailbox.foreign.folder.delete', {
    folderId, name: folder.name, movedToTrash: done.moved, live: done.live, folders: done.folders, reparented: done.reparented,
  });
  res.status(204).end();
});

// POST /api/v1/user/shared-mailboxes/:id/folders/:folderId/empty — delete all messages
userRouter.post('/shared-mailboxes/:id/folders/:folderId/empty', async (req: Request, res: Response) => {
  const { id, folderId } = req.params as { id: string; folderId: string };
  const access = await getWritableSharedMailbox(req.apiUser!.userId, id);
  if (!access) { res.status(403).json({ error: 'Vollzugriff erforderlich' }); return; }

  const folder = await prisma.folder.findFirst({
    where: { id: folderId, mailboxId: access.mailboxId }, select: { id: true, name: true },
  });
  if (!folder) { res.status(404).json({ error: 'Ordner nicht gefunden' }); return; }

  // v8.1: expunge tombstones (recoverable for DELETED_ITEM_RETENTION_DAYS); batched, counters recounted
  const deleted = await emptyFolder(access.mailboxId, folderId);
  auditCompat(req, id, access.mailboxId, 'mailbox.foreign.folder.empty', { folderId, name: folder.name, expunged: deleted });
  res.json({ deleted });
});

// Folder + message operations of the 9.3 webmail (shared + delegated):
// routes/foreign-mailbox.ts, mounted on /api/v1/mail/shared-mailboxes/:id and
// /api/v1/mail/delegated-mailboxes/:id in server.ts.

// GET/PUT/PATCH /preferences and /signatures: routes/user-settings.ts (9.4).
