/**
 * The production MailStore: Prisma rows, the message store (UID + modSeq for
 * every write), raw-always storage, the object store and the outbound queue.
 * Same rules as the other protocol servers:
 *  - deleting messages tombstones them (recoverable, IMAP EXPUNGE semantics);
 *  - sending: the submission limits shared with REST, JMAP and ActiveSync
 *    (storage submissionLimitsForUser: global size / recipients, per-mailbox
 *    MailFlowPolicy values), send quota, sender identity (own address, aliases,
 *    shared mailboxes with Send As / Full Access), queue, Sent copy; a send as /
 *    on behalf of a Shared Mailbox gets the worker's afterForeignSend step;
 *  - realtime: every message write goes through the message store (mailbox:changes
 *    after the commit), folder list changes are announced; units that finish
 *    rows after the message transaction run in deferMailboxChanges;
 *  - mailbox access audit for logons to shared / delegated mailboxes (open,
 *    folder create / delete, message move / delete), source `mapi`;
 *  - drafts are stored as raw MIME with \Draft (visible to every client).
 */
import { randomUUID } from 'node:crypto';
import { createLogger, getRedisClient } from '@coremail/core';
import { granteeMayWrite } from '@coremail/core/calendar';
import {
  prisma, listAccessibleMailboxes, ensureMailboxProvisioned, directoryIdFromLegacyDn, reservedFolderPrefix, isRecoverableItemsName, RECOVERABLE_ITEMS_TARGET_ERROR,
  DEFAULT_FOLDERS, deleteFolderMovingMail, loadRawMessage, parseRawMessage, downloadBuffer, storeRawInFolder,
  expunge, modifyFlags, moveMessages, copyMessages, isMailboxWriteBlocked, checkSendQuota,
  listAllowedSenderAddresses, isSenderAddressAllowed, normalizeSenderAddress, buildRfc822FromFields, submissionLimitsForUser,
  announceFolderListChange, deferMailboxChanges, recordMailboxAccess, consumeSendRate, renewFolders, isWebmailFeatureEnabled,
  freshMapiProps, createCalendarEvent, updateCalendarEvent, deleteCalendarEvents, moveCalendarEvent, createOwnCalendar, renameOwnCalendar,
  deleteOwnCalendar, eventChangeNumbers, allocateModSeqs, highestChangeNumberOf, extractCalendarParts, findVCalendar, eventForViewer,
  eventHiddenFromGrantees, davCalendarCollection, davContactCollection, recordMailFlow, newTraceId, rawHeaderFacts, createContactRow, updateContactRow, deleteContactRow,
  contactChangeNumbers, announceUserEvent, type EventVersion, type EventChange, type RawSourceMessage, type MailboxAccessEvent, type MailboxAccessAction, type SendRateDecision,
} from '@coremail/storage';
import { enqueueRawOutbound, type RawOutboundJob } from './outbound.js';
import { createRedisLocalIdStore, type LocalIdRedis, type LocalIdStore } from './local-ids.js';
import { createRedisFolderPointerStore, type FolderPointerRedis, type FolderPointerStore } from './folder-pointers.js';
import { isServerMessageId, LOCAL_ID_BASE } from '../ics/keys.js';
import { contains, normalize } from '../ics/globset.js';
import { Ec, RopError } from '../rop/codes.js';
import { keyOf, NameKind } from '../props/named.js';
import {
  MailboxFullError, MAX_ASSOCIATED_PER_FOLDER, DELETED_APPOINTMENT_FLAG,
  type CalendarAccess, type CalendarEventWrite, type ComposedMessage, type FolderRecord, type FolderTarget, type MailboxRef, type MailStore, type MapiUser,
  type MessageContent, type MessageSummary, type SubmissionLimits, type SubmitResult,
} from './types.js';

const log = createLogger('mapi:store');

const FOLDER_SELECT = {
  id: true, name: true, displayName: true, parentId: true, totalCount: true, unreadCount: true, createdAt: true, clientHidden: true,
} as const;

const SUMMARY_SELECT = {
  id: true, folderId: true, uid: true, flags: true, subject: true, fromAddr: true, fromName: true,
  toAddrs: true, ccAddrs: true, messageId: true, inReplyTo: true, date: true, createdAt: true,
  rawSize: true, modSeq: true, createdModSeq: true,
} as const;

const ASSOCIATED_SELECT = { counter: true, folderCounter: true, props: true, createdAt: true, updatedAt: true, changeNumber: true, pcl: true } as const;
const associatedOf = <T extends { pcl: Uint8Array | null }>(r: T): T & { pcl: Buffer | null } => ({ ...r, pcl: r.pcl ? Buffer.from(r.pcl) : null });
/** The MapiObject columns a client ID binds to (one of them is set, the others null). */
const UNBOUND = { messageId: null, folderId: null, calendarId: null, calendarEventId: null, contactId: null } as const;

const SEEN = '\\Seen';
const DRAFT = '\\Draft';
const TOP_LEVEL_DEFAULTS = new Set(DEFAULT_FOLDERS.map((f) => f.name.toLowerCase()));
/** Upper bound of the client IDs one download looks up (assignedClientIds). */
const MAX_ASSIGNED_LOOKUP = 200_000;

interface SummaryRow {
  id: string; folderId: string; uid: number; flags: string[]; subject: string; fromAddr: string; fromName: string;
  toAddrs: string[]; ccAddrs: string[]; messageId: string | null; inReplyTo: string | null; date: Date;
  createdAt: Date; rawSize: number; modSeq: bigint; createdModSeq: bigint | null;
}

/** Cached-mode data of a row (MapiObject). */
interface MapiInfo { clientId: bigint | null; pcl: Buffer | null }

function toSummary(row: SummaryRow, withAttachments: ReadonlySet<string>, mapi?: MapiInfo): MessageSummary {
  return {
    id: row.id, folderId: row.folderId, uid: row.uid, flags: row.flags, subject: row.subject,
    fromAddr: row.fromAddr, fromName: row.fromName, toAddrs: row.toAddrs, ccAddrs: row.ccAddrs,
    messageIdHeader: row.messageId, inReplyTo: row.inReplyTo, date: row.date, createdAt: row.createdAt,
    rawSize: row.rawSize, hasAttachments: withAttachments.has(row.id), modSeq: row.modSeq,
    createdModSeq: row.createdModSeq ?? 0n, clientId: mapi?.clientId ?? null, pcl: mapi?.pcl ?? null,
  };
}

async function attachmentOwners(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await prisma.attachment.findMany({ where: { messageId: { in: ids } }, select: { messageId: true } });
  return new Set(rows.map((r) => r.messageId));
}

/**
 * MapiObject data of message rows — only while a row lies in the mailbox its
 * client ID belongs to (a row moved to another mailbox shows its UID there).
 */
async function mapiInfoOf(rows: ReadonlyArray<{ id: string; folderId: string }>): Promise<Map<string, MapiInfo>> {
  const out = new Map<string, MapiInfo>();
  if (rows.length === 0) return out;
  const objects = await prisma.mapiObject.findMany({
    where: { messageId: { in: rows.map((r) => r.id) } }, select: { messageId: true, mailboxId: true, clientId: true, pcl: true },
  });
  if (objects.length === 0) return out;
  const folders = await prisma.folder.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.folderId))] } }, select: { id: true, mailboxId: true } });
  const mailboxOfFolder = new Map(folders.map((f) => [f.id, f.mailboxId]));
  const folderOfRow = new Map(rows.map((r) => [r.id, r.folderId]));
  for (const o of objects) {
    if (!o.messageId || mailboxOfFolder.get(folderOfRow.get(o.messageId) ?? '') !== o.mailboxId) continue;
    out.set(o.messageId, { clientId: o.clientId, pcl: o.pcl ? Buffer.from(o.pcl) : null });
  }
  return out;
}

async function summariesOf(rows: SummaryRow[]): Promise<MessageSummary[]> {
  const [withAttachments, mapi] = await Promise.all([attachmentOwners(rows.map((r) => r.id)), mapiInfoOf(rows)]);
  return rows.map((r) => toSummary(r, withAttachments, mapi.get(r.id)));
}

type FolderRow = Omit<FolderRecord, 'clientId'>;

async function withClientIds(rows: FolderRow[]): Promise<FolderRecord[]> {
  const objects = rows.length === 0 ? [] : await prisma.mapiObject.findMany({
    where: { folderId: { in: rows.map((r) => r.id) } }, select: { folderId: true, clientId: true },
  });
  const byFolder = new Map(objects.map((o) => [o.folderId, o.clientId]));
  return rows.map((r) => ({ ...r, clientId: byFolder.get(r.id) ?? null }));
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1) || 'localhost';
}

/** RFC 5322 octets of a composed message. Bcc never goes into the header; 10.16.0: its Message-ID kept (sanitized by the builder). */
export function buildMime(m: ComposedMessage, from: { address: string; name: string }, date: Date): Buffer {
  return buildRfc822FromFields({
    subject: m.subject, fromAddr: from.address, fromName: from.name, toAddrs: m.to, ccAddrs: m.cc,
    replyTo: null, messageId: m.messageId ?? `<${randomUUID()}@${domainOf(from.address)}>`, inReplyTo: m.inReplyTo,
    date, bodyText: m.bodyText, bodyHtml: m.bodyHtml, ...(m.calendar ? { calendar: m.calendar } : {}),
  }, m.attachments);
}

/** 10.12: the calendar object a deleted appointment's message carries (objects/deleted-appointment.ts), null: none. */
function deletedAppointmentPart(raw: Buffer): string | null {
  for (const part of extractCalendarParts(raw.toString('utf8'))) {
    const vcal = findVCalendar(part);
    if (vcal) return vcal;
  }
  return null;
}

/** 10.11: the first iMIP calendar object (a VCALENDAR with METHOD) of a raw message, null: none. */
export function imipPart(raw: Buffer): string | null {
  // most mail has none: no full-size string for it (a byte pre-filter; the parts are matched case-insensitively below)
  if (!['alendar', 'ALENDAR', '/ics', '/ICS', '/Ics'].some((k) => raw.includes(k))) return null;
  const text = raw.toString('utf8');
  if (!/text\/calendar|application\/ics/i.test(text)) return null;
  for (const part of extractCalendarParts(text)) {
    const vcal = findVCalendar(part);
    if (vcal && /^METHOD:/im.test(vcal)) return vcal;
  }
  return null;
}

/** Quota and retention skip "Recoverable Items…": no client move, copy or save puts mail there. */
async function refuseRecoverableTarget(folderId: string): Promise<void> {
  const folder = await prisma.folder.findUnique({ where: { id: folderId }, select: { name: true } });
  if (folder && isRecoverableItemsName(folder.name)) throw new RopError(Ec.AccessDenied, RECOVERABLE_ITEMS_TARGET_ERROR);
}

function unique(addresses: readonly string[]): string[] {
  return [...new Set(addresses.map((a) => normalizeSenderAddress(a)).filter((a) => a.includes('@')))];
}

export interface PrismaStoreDeps {
  enqueue: (job: RawOutboundJob) => Promise<void>;
  now: () => Date;
  /** ProhibitSendQuota check (storage checkSendQuota). */
  sendAllowed: (userId: string) => Promise<boolean>;
  /** Addresses the user may send as (storage sender identity). */
  allowedSenders: (userId: string) => Promise<string[]>;
  /** Hard quota reached: nothing may be added to the mailbox. */
  writeBlocked: (mailboxId: string, incomingBytes?: number) => Promise<boolean>;
  /** Submission limits of a user (storage submissionLimitsForUser: global + per mailbox). */
  limits: (userId: string) => Promise<SubmissionLimits>;
  /** Mailbox access audit entry (storage recordMailboxAccess; never throws). */
  audit: (event: MailboxAccessEvent) => Promise<unknown>;
  /** Client-assigned IDs of cached mode (Redis, shared by every instance). */
  localIds: LocalIdStore;
  /** 10.10.18: folder pointers a desktop client stores (Redis). */
  pointers?: FolderPointerStore;
  /** 10.5: hourly send rate of the user (counts when allowed). Default: storage consumeSendRate. */
  sendRate?: (userId: string, recipients: number) => Promise<SendRateDecision>;
}

const defaultSendRate = (userId: string, recipients: number): Promise<SendRateDecision> =>
  consumeSendRate({ userId, recipients, protocol: 'mapi' });

export const defaultStoreDeps: PrismaStoreDeps = {
  enqueue: enqueueRawOutbound,
  now: () => new Date(),
  sendAllowed: async (userId) => (await checkSendQuota(userId)).allowed,
  allowedSenders: listAllowedSenderAddresses,
  writeBlocked: isMailboxWriteBlocked,
  limits: async (userId) => {
    const l = await submissionLimitsForUser(userId);
    return { maxMessageBytes: l.maxBytes, maxRecipients: l.maxRecipients };
  },
  audit: recordMailboxAccess,
  localIds: createRedisLocalIdStore(() => getRedisClient() as unknown as LocalIdRedis),
  pointers: createRedisFolderPointerStore(() => getRedisClient() as unknown as FolderPointerRedis),
};

/**
 * 10.12: a calendar a logon shows, with what it may do there: own logon = the user's calendars
 * ('owner') and those shared with the user (CalendarShare: 'write' / 'read', `viewer`: its change
 * numbers come from this mailbox's counter, MapiEventView); delegated logon = the delegator's
 * calendars ('write' with full access, else 'read'); shared mailbox = none (no calendars). Who is
 * not the owner sees PRIVATE events masked and no CONFIDENTIAL ones (`masked`, the CalDAV rule).
 */
interface CalendarGrant { id: string; ownerUserId: string; access: CalendarAccess; masked: boolean; viewer: boolean }

/**
 * 10.16.0: whose address book a logon shows (the calendar rule above): the mailbox user's own on an
 * own or delegated logon ('write' unless the delegation is read-only), none on a shared mailbox or
 * while the user's contacts module is off.
 */
async function contactOwner(mailbox: MailboxRef): Promise<{ userId: string; access: 'write' | 'read' } | null> {
  if (mailbox.kind === 'shared' || !(await isWebmailFeatureEnabled(mailbox.directoryId, 'contacts'))) return null;
  return { userId: mailbox.directoryId, access: mailbox.readOnly ? 'read' : 'write' };
}

async function calendarGrants(mailbox: MailboxRef): Promise<Map<string, CalendarGrant>> {
  const out = new Map<string, CalendarGrant>();
  const owner = mailbox.directoryId;
  // Same rule as the ActiveSync calendar class: while the webmail module of the mailbox's user is on.
  if (mailbox.kind === 'shared' || !(await isWebmailFeatureEnabled(owner, 'calendar'))) return out;
  const own = mailbox.kind === 'own';
  const access: CalendarAccess = own ? 'owner' : mailbox.readOnly ? 'read' : 'write';
  for (const c of await prisma.calendar.findMany({ where: { userId: owner }, select: { id: true } })) {
    out.set(c.id, { id: c.id, ownerUserId: owner, access, masked: !own, viewer: false });
  }
  if (!own) return out;
  const shares = await prisma.calendarShare.findMany({
    where: { granteeId: owner }, select: { calendarId: true, permission: true, calendar: { select: { userId: true } } },
  });
  for (const s of shares) {
    if (s.calendar.userId === owner || out.has(s.calendarId)) continue;
    out.set(s.calendarId, { id: s.calendarId, ownerUserId: s.calendar.userId, access: s.permission === 'WRITE' ? 'write' : 'read', masked: true, viewer: true });
  }
  return out;
}

/** Events a grantee never sees: the CONFIDENTIAL column (GRANTEE_VISIBLE), or CLASS:CONFIDENTIAL in the object (as CalDAV). */
const GRANTEE_VISIBLE = { classification: { not: 'CONFIDENTIAL' } } as const;

async function hiddenEvents(calendarIds: readonly string[]): Promise<Set<string>> {
  if (calendarIds.length === 0) return new Set();
  const suspects = await prisma.calendarEvent.findMany({
    where: { calendarId: { in: [...calendarIds] }, ...GRANTEE_VISIBLE, icalData: { contains: 'CONFIDENTIAL', mode: 'insensitive' } },
    select: { id: true, icalData: true, classification: true },
  });
  return new Set(suspects.filter((s) => eventHiddenFromGrantees(s.icalData, s.classification)).map((s) => s.id));
}

/** 10.16.2: newest deletion and number of deletions per DAV collection (storage dav-tombstones; hidden ones only `withHidden`). */
async function tombstoneFacts(collections: readonly string[], withHidden: boolean): Promise<Map<string, { at: Date | null; count: number }>> {
  if (collections.length === 0) return new Map();
  const rows = await prisma.davTombstone.groupBy({
    by: ['collection'], where: { collection: { in: [...collections] }, ...(withHidden ? {} : { hidden: false }) },
    _max: { deletedAt: true }, _count: { _all: true },
  });
  return new Map(rows.map((r) => [r.collection, { at: r._max.deletedAt, count: r._count._all }]));
}

function newest(...dates: Array<Date | null | undefined>): Date | null {
  return dates.reduce<Date | null>((a, d) => (d && (!a || d > a) ? d : a), null);
}

/** Change numbers of events in the logon mailbox's CN space (the owner's MapiEventChange or this mailbox's MapiEventView). */
async function changeNumbersOf(mailbox: MailboxRef, events: Array<{ event: EventVersion; viewer: boolean }>): Promise<Map<string, EventChange>> {
  const of = (viewer: boolean) => eventChangeNumbers(mailbox.mailboxId, events.filter((e) => e.viewer === viewer).map((e) => e.event), viewer);
  const [plain, viewed] = await Promise.all([of(false), of(true)]);
  return new Map([...plain, ...viewed]);
}

/** A calendar the logon may write events in (null: none, or read-only). */
async function writableCalendar(mailbox: MailboxRef, calendarId: string): Promise<CalendarGrant | null> {
  if (mailbox.readOnly || mailbox.kind === 'shared') return null;
  const g = (await calendarGrants(mailbox)).get(calendarId);
  return g && g.access !== 'read' ? g : null;
}

/** The grant of an event the logon may change or delete (never one it sees masked). */
async function writableEvent(mailbox: MailboxRef, eventId: string): Promise<CalendarGrant | null> {
  if (mailbox.readOnly || mailbox.kind === 'shared') return null;
  const row = await prisma.calendarEvent.findUnique({ where: { id: eventId }, select: { calendarId: true, icalData: true, classification: true } });
  const g = row ? await writableCalendar(mailbox, row.calendarId) : null;
  return g && (!g.masked || granteeMayWrite(row!.icalData, row!.classification)) ? g : null;
}

/** The storage writer's result as the MailStore reports it. */
function eventWrite(r: { ok: true; id: string } | { ok: false; reason: 'not-found' | 'invalid' | 'uid-clash' }): CalendarEventWrite {
  return r.ok ? { ok: true, id: r.id } : r;
}

export function createPrismaStore(deps: PrismaStoreDeps = defaultStoreDeps): MailStore {
  /** Mailbox access audit of an open / write in a shared or delegated mailbox (fire-and-forget). */
  function audit(mailbox: MailboxRef, action: MailboxAccessAction, changes?: Record<string, unknown>): void {
    if (mailbox.kind === 'own' || !mailbox.actor) return;
    void Promise.resolve()
      .then(() => deps.audit({
        actorId: mailbox.actor!.userId,
        actorEmail: mailbox.actor!.email,
        target: {
          kind: mailbox.kind === 'shared' ? 'shared' : 'delegated',
          sharedMailboxId: mailbox.kind === 'shared' ? mailbox.directoryId : null,
          mailboxId: mailbox.mailboxId,
          email: mailbox.email,
        },
        action,
        source: 'mapi',
        ...(changes ? { changes } : {}),
      }))
      .catch((err: unknown) => log.warn({ err }, 'Mailbox access audit failed'));
  }

  async function ownMailboxId(user: MapiUser): Promise<string> {
    const row = await prisma.mailbox.findUnique({ where: { userId: user.userId }, select: { id: true } });
    if (row) return row.id;
    await ensureMailboxProvisioned(user.userId);
    const created = await prisma.mailbox.findUnique({ where: { userId: user.userId }, select: { id: true } });
    if (!created) throw new Error('mailbox provisioning failed');
    return created.id;
  }

  async function tombstone(mailbox: MailboxRef, folderId: string, rows: Array<{ id: string; flags: string[] }>): Promise<void> {
    if (rows.length === 0) return;
    const unread = rows.filter((r) => !r.flags.includes(SEEN)).length;
    await prisma.$transaction(async (tx) => {
      await expunge(tx, rows.map((r) => r.id), { mailboxId: mailbox.mailboxId, where: { folderId, deletedAt: null } });
      await tx.folder.update({
        where: { id: folderId },
        data: { totalCount: { decrement: rows.length }, ...(unread ? { unreadCount: { decrement: unread } } : {}) },
      });
    });
  }

  async function liveRows(folderId: string, uids: number[]): Promise<Array<{ id: string; flags: string[]; rawSize: number }>> {
    if (uids.length === 0) return [];
    return prisma.message.findMany({ where: { folderId, uid: { in: uids }, deletedAt: null }, select: { id: true, flags: true, rawSize: true } });
  }

  async function sentFolderId(mailboxId: string): Promise<string | null> {
    const f = await prisma.folder.findFirst({ where: { mailboxId, name: 'Sent' }, select: { id: true } });
    return f?.id ?? null;
  }

  return {
    async resolveLogon(user, essdn) {
      const directoryId = essdn.trim() === '' ? user.userId : directoryIdFromLegacyDn(essdn);
      if (!directoryId) return null;
      if (directoryId === user.userId) {
        return {
          mailboxId: await ownMailboxId(user), kind: 'own', email: user.email.toLowerCase(),
          displayName: user.displayName || user.email, readOnly: false, directoryId: user.userId,
        };
      }
      const accessible = await listAccessibleMailboxes(prisma, user.userId);
      const hit = accessible.find((a) => a.ownerUserId === directoryId || a.sharedMailboxId === directoryId);
      if (!hit) return null;
      const mailbox: MailboxRef = {
        mailboxId: hit.mailboxId, kind: hit.kind, email: hit.email, displayName: hit.displayName,
        readOnly: hit.readOnly, directoryId, actor: { userId: user.userId, email: user.email },
      };
      audit(mailbox, 'mailbox.foreign.open');
      return mailbox;
    },

    async resolveLegacyDn(dn) {
      const id = directoryIdFromLegacyDn(dn);
      if (!id) return null;
      const user = await prisma.user.findFirst({ where: { id, active: true }, select: { email: true } });
      if (user) return user.email;
      const shared = await prisma.sharedMailbox.findFirst({ where: { id, active: true }, select: { email: true } });
      return shared?.email ?? null;
    },

    async listFolders(mailboxId) {
      const rows = await prisma.folder.findMany({ where: { mailboxId }, select: FOLDER_SELECT, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] });
      // 10.16.4: the newest write per folder; every message write goes through the message store.
      // shortcut: reads the (folderId, modSeq) index entries of every message of the mailbox on each folder
      // list load, reuse the result while Mailbox.highestModSeq stands when large mailboxes make it slow.
      const [folders, newest] = await Promise.all([
        withClientIds(rows),
        rows.length === 0 ? [] : prisma.message.groupBy({ by: ['folderId'], where: { folderId: { in: rows.map((r) => r.id) } }, _max: { modSeq: true } }),
      ]);
      const modSeq = new Map(newest.map((r) => [r.folderId, r._max.modSeq ?? 0n]));
      return folders.map((f) => ({ ...f, modSeq: modSeq.get(f.id) ?? 0n }));
    },

    async createFolder(mailbox, parent, displayName) {
      const name = parent ? `${parent.name}.${displayName}` : displayName;
      if (reservedFolderPrefix(name) || isRecoverableItemsName(name)) return 'invalid-name';
      if (!parent && TOP_LEVEL_DEFAULTS.has(name.toLowerCase())) return 'exists';
      const dup = await prisma.folder.findFirst({ where: { mailboxId: mailbox.mailboxId, name }, select: { id: true } });
      if (dup) return 'exists';
      const created: FolderRow = await prisma.folder.create({
        data: { mailboxId: mailbox.mailboxId, name, displayName, ...(parent ? { parentId: parent.id } : {}) },
        select: FOLDER_SELECT,
      });
      announceFolderListChange(mailbox.mailboxId);
      audit(mailbox, 'mailbox.foreign.folder.create', { count: 1 });
      return { ...created, clientId: null };
    },

    async deleteFolder(mailbox, folderId, recursive) {
      const r = await deleteFolderMovingMail(prisma, { id: folderId, mailboxId: mailbox.mailboxId }, recursive ? 'recursive' : 'reparent');
      // deleteFolderMovingMail announces the folder list itself
      if (r.ok) audit(mailbox, 'mailbox.foreign.folder.delete', { count: 1 });
      return r.ok ? 'ok' : r.reason === 'no-trash' ? 'no-trash' : 'not-found';
    },

    async listMessages(folderId) {
      const rows = await prisma.message.findMany({
        where: { folderId, deletedAt: null, softDeletedAt: null }, select: SUMMARY_SELECT, orderBy: { uid: 'asc' },
      });
      return summariesOf(rows);
    },

    async listSyncRows(folderId) {
      const rows = await prisma.message.findMany({
        where: { folderId, deletedAt: null, softDeletedAt: null },
        select: { id: true, folderId: true, uid: true, flags: true, modSeq: true, createdAt: true }, orderBy: { uid: 'asc' },
      });
      const mapi = await mapiInfoOf(rows);
      return rows.map((r) => ({ id: r.id, uid: r.uid, flags: r.flags, modSeq: r.modSeq, createdAt: r.createdAt, clientId: mapi.get(r.id)?.clientId ?? null }));
    },

    async messagesByRowIds(folderId, ids) {
      if (ids.length === 0) return [];
      const rows = await prisma.message.findMany({ where: { id: { in: [...ids] }, folderId, deletedAt: null, softDeletedAt: null }, select: SUMMARY_SELECT });
      return summariesOf(rows);
    },

    async findMessage(folderId, uid) {
      const row = await prisma.message.findFirst({ where: { folderId, uid, deletedAt: null, softDeletedAt: null }, select: SUMMARY_SELECT });
      return row ? (await summariesOf([row]))[0]! : null;
    },

    async loadContent(message): Promise<MessageContent> {
      const row = await prisma.message.findUnique({ where: { id: message.id } });
      if (!row) throw new Error('message vanished');
      const raw = await loadRawMessage(row as unknown as RawSourceMessage);
      const parsed = await parseRawMessage(raw);
      const attachments = await prisma.attachment.findMany({
        where: { messageId: message.id }, orderBy: { createdAt: 'asc' },
        select: { id: true, filename: true, mimeType: true, size: true, contentId: true, inline: true },
      });
      return {
        bodyText: parsed.bodyText, bodyHtml: parsed.bodyHtml, bccAddrs: row.bccAddrs ?? [], attachments, calendar: imipPart(raw),
        ...(row.flags.includes(DELETED_APPOINTMENT_FLAG) ? { appointment: deletedAppointmentPart(raw) } : {}),
      };
    },

    async loadAttachment(attachmentId) {
      const row = await prisma.attachment.findUnique({ where: { id: attachmentId }, select: { storagePath: true } });
      if (!row) throw new Error('attachment vanished');
      return downloadBuffer(row.storagePath);
    },

    async setRead(mailbox, message, read) {
      return prisma.$transaction(async (tx) => {
        const rows = await modifyFlags(tx, [message.id], (flags) => {
          const has = flags.includes(SEEN);
          if (has === read) return null;
          return read ? [...flags, SEEN] : flags.filter((f) => f !== SEEN);
        }, { mailboxId: mailbox.mailboxId });
        if (rows.length > 0) {
          await tx.folder.update({
            where: { id: message.folderId },
            data: { unreadCount: read ? { decrement: 1 } : { increment: 1 } },
          });
        }
        return rows[0]?.modSeq ?? null;
      });
    },

    async deleteMessages(mailbox, folderId, uids) {
      const rows = await liveRows(folderId, uids);
      await tombstone(mailbox, folderId, rows);
      if (rows.length > 0) audit(mailbox, 'mailbox.foreign.message.delete', { count: rows.length });
      return rows.length;
    },

    async moveOrCopy(source: FolderTarget, target: FolderTarget, uids, copy) {
      const rows = await liveRows(source.folderId, uids);
      if (rows.length === 0) return 0;
      await refuseRecoverableTarget(target.folderId);
      // 10.9.6: a copy or a move into another mailbox adds bytes there — the hard quota applies (as IMAP COPY/MOVE)
      const grows = copy || source.mailbox.mailboxId !== target.mailbox.mailboxId;
      if (grows && await deps.writeBlocked(target.mailbox.mailboxId, rows.reduce((n, r) => n + r.rawSize, 0))) throw new MailboxFullError();
      const ids = rows.map((r) => r.id);
      const done = await prisma.$transaction(async (tx) => {
        let applied = rows;
        if (copy) {
          await copyMessages(tx, ids, target.folderId, { targetMailboxId: target.mailbox.mailboxId });
        } else {
          // a row another client moved or expunged since liveRows is skipped, never pulled into the target (as IMAP MOVE)
          const { mapping } = await moveMessages(tx, ids, target.folderId, {
            targetMailboxId: target.mailbox.mailboxId, sourceMailboxId: source.mailbox.mailboxId,
            where: { folderId: source.folderId, deletedAt: null },
          });
          const moved = new Set(mapping.map((m) => m.id));
          applied = rows.filter((r) => moved.has(r.id));
          if (applied.length === 0) return applied;
          const unreadMoved = applied.filter((r) => !r.flags.includes(SEEN)).length;
          await tx.folder.update({
            where: { id: source.folderId },
            data: { totalCount: { decrement: applied.length }, ...(unreadMoved ? { unreadCount: { decrement: unreadMoved } } : {}) },
          });
        }
        const unread = applied.filter((r) => !r.flags.includes(SEEN)).length;
        await tx.folder.update({
          where: { id: target.folderId },
          data: { totalCount: { increment: applied.length }, ...(unread ? { unreadCount: { increment: unread } } : {}) },
        });
        return applied;
      });
      if (!copy && done.length > 0) audit(source.mailbox, 'mailbox.foreign.message.move', { count: done.length });
      return done.length;
    },

    async saveDraft(mailbox, folderId, message, replaces) {
      if (replaces?.folderId !== folderId) await refuseRecoverableTarget(folderId);
      if (await deps.writeBlocked(mailbox.mailboxId)) throw new MailboxFullError();
      const raw = buildMime(message, { address: message.from ?? mailbox.email, name: message.from ? '' : mailbox.displayName }, deps.now());
      // one announcement once the new draft is complete and the replaced one is gone
      const row = await deferMailboxChanges(async () => {
        const stored = await storeRawInFolder({
          mailboxId: mailbox.mailboxId, folderId, raw, flags: [DRAFT, SEEN], bccAddrs: unique(message.bcc),
        });
        if (replaces) await tombstone(mailbox, replaces.folderId, [{ id: replaces.id, flags: replaces.flags }]);
        return stored;
      });
      return toSummary(row, await attachmentOwners([row.id]));
    },

    submissionLimits: (user) => deps.limits(user.userId),

    async submit(user, mailbox, message, opts): Promise<SubmitResult> {
      if (mailbox.readOnly) return { ok: false, reason: 'read-only' };
      const recipients = unique([...message.to, ...message.cc, ...message.bcc]);
      if (recipients.length === 0) return { ok: false, reason: 'no-recipients' };
      const limits = await deps.limits(user.userId);
      if (recipients.length > limits.maxRecipients) return { ok: false, reason: 'too-many-recipients' };
      if (!(await deps.sendAllowed(user.userId))) return { ok: false, reason: 'over-quota' };
      const from = normalizeSenderAddress(message.from ?? mailbox.email);
      if (!isSenderAddressAllowed(from, await deps.allowedSenders(user.userId))) {
        log.warn({ userId: user.userId, from }, 'MAPI submit refused: sender not allowed');
        return { ok: false, reason: 'sender-not-allowed' };
      }
      const name = from === normalizeSenderAddress(user.email) ? user.displayName
        : from === normalizeSenderAddress(mailbox.email) ? mailbox.displayName : '';
      const raw = buildMime(message, { address: from, name }, deps.now());
      if (raw.length > limits.maxMessageBytes) return { ok: false, reason: 'too-large' };
      // 10.5: hourly send rate (shared with every submission path; counted here,
      // after every other check — a refused message is not counted).
      const rate = await (deps.sendRate ?? defaultSendRate)(user.userId, recipients.length);
      if (!rate.allowed) {
        log.info({ userId: user.userId, reason: rate.reason, limit: rate.limit }, 'MAPI submit refused: send rate limit');
        return { ok: false, reason: 'rate-limited' };
      }
      const jobId = `mapi-${randomUUID()}`;
      // A From: other than the user's own address may be a send as / on behalf of a
      // Shared Mailbox: the worker audits it and files the box's Sent copy — audit
      // only when this logon is that box and keeps the copy itself.
      const foreign = from !== normalizeSenderAddress(user.email)
        ? { foreignSendSource: 'mapi' as const, ...(mailbox.kind === 'shared' && opts.saveCopy ? { foreignSendAuditOnly: true as const } : {}) }
        : {};
      const traceId = newTraceId(); // 10.13: correlation id (MAIL_FLOW trace.id)
      await deps.enqueue({ messageId: jobId, traceId, from, to: recipients, senderUserId: user.userId, rawMessage: raw.toString('base64'), ...foreign });
      log.info({ userId: user.userId, jobId, rcpt: recipients.length }, 'MAPI mail enqueued');
      void recordMailFlow({
        service: 'mapi-server', message: `Sent (MAPI): ${from} → ${recipients.join(', ')}`, userId: user.userId,
        direction: 'OUTBOUND', status: 'ACCEPTED', envelopeFrom: from, recipients,
        headerFrom: from, subject: message.subject, messageId: rawHeaderFacts(raw).messageId,
        size: raw.length, queueId: jobId, protocol: 'MAPI', traceId,
      });

      // The mail is queued: failures below must not make the client send it again.
      try {
        await deferMailboxChanges(async () => {
          const sentId = opts.saveCopy ? await sentFolderId(mailbox.mailboxId) : null;
          if (sentId) {
            await storeRawInFolder({ mailboxId: mailbox.mailboxId, folderId: sentId, raw, flags: [SEEN], bccAddrs: unique(message.bcc) });
          }
        });
      } catch (err) {
        log.error({ err, userId: user.userId, jobId }, 'Sent copy failed (mail was sent)');
      }
      // 10.16.0: a draft left behind (an Outbox message is one) could be sent again: one retry, then a warning
      const draft = opts.draft;
      for (let attempt = 1; draft && attempt <= 2; attempt++) {
        try {
          await deferMailboxChanges(() => tombstone(mailbox, draft.folderId, [{ id: draft.id, flags: draft.flags }]));
          break;
        } catch (err) {
          if (attempt === 2) log.warn({ err, userId: user.userId, jobId, mailboxId: mailbox.mailboxId, draftId: draft.id }, 'MAPI draft cleanup failed twice (mail was sent, the draft stays)');
        }
      }
      return { ok: true, jobId };
    },

    async highestModSeq(mailboxId) {
      // 10.11.1: the counter of the shared CN space (messages, appointments, FAI)
      const row = await prisma.mailbox.findUnique({ where: { id: mailboxId }, select: { highestModSeq: true, highestChangeNumber: true } });
      return row ? highestChangeNumberOf(row) : 0n;
    },

    async messagesCreatedSince(folderIds, sinceModSeq, limit) {
      if (folderIds.length === 0) return [];
      const rows = await prisma.message.findMany({
        where: { folderId: { in: [...folderIds] }, createdModSeq: { gt: sinceModSeq }, deletedAt: null, softDeletedAt: null },
        select: { id: true, folderId: true, uid: true, flags: true, createdModSeq: true },
        orderBy: { createdModSeq: 'asc' },
        take: limit,
      });
      const mapi = await mapiInfoOf(rows);
      return rows.map((r) => ({
        folderId: r.folderId, uid: r.uid, read: r.flags.includes(SEEN), createdModSeq: r.createdModSeq ?? 0n,
        clientId: mapi.get(r.id)?.clientId ?? null,
      }));
    },

    async importMessage(mailbox, folderId, message, opts) {
      await refuseRecoverableTarget(folderId);
      if (await deps.writeBlocked(mailbox.mailboxId)) throw new MailboxFullError();
      const own = message.from === null;
      const raw = buildMime(message, { address: message.from ?? mailbox.email, name: own ? mailbox.displayName : '' }, opts.date ?? deps.now());
      const row = await storeRawInFolder({
        mailboxId: mailbox.mailboxId, folderId, raw, flags: opts.read ? [SEEN] : [], bccAddrs: unique(message.bcc),
      });
      return toSummary(row, await attachmentOwners([row.id]));
    },

    async renameFolder(mailbox, folderId, parent, displayName) {
      const name = parent ? `${parent.name}.${displayName}` : displayName;
      if (reservedFolderPrefix(name) || isRecoverableItemsName(name)) return 'invalid-name';
      if (!parent && TOP_LEVEL_DEFAULTS.has(name.toLowerCase())) return 'exists';
      const folders = await prisma.folder.findMany({ where: { mailboxId: mailbox.mailboxId }, select: { id: true, name: true } });
      const folder = folders.find((f) => f.id === folderId);
      if (!folder) return 'not-found';
      const moving = folders.filter((f) => f.id === folderId || f.name.startsWith(`${folder.name}.`));
      if (parent && moving.some((f) => f.id === parent.id)) return 'invalid-name'; // into itself
      const renames = moving.map((f) => ({ id: f.id, name: name + f.name.slice(folder.name.length) }));
      const others = new Set(folders.filter((f) => !moving.includes(f)).map((f) => f.name));
      if (renames.some((r) => others.has(r.name))) return 'exists';
      await prisma.$transaction(async (tx) => {
        // 10.10.4: a new name may be one an IMAP client still caches for another folder (mailbox lock first)
        await renewFolders(tx, mailbox.mailboxId, renames.map((r) => r.id));
        await tx.folder.update({ where: { id: folderId }, data: { name, displayName, parentId: parent?.id ?? null } });
        for (const r of renames) if (r.id !== folderId) await tx.folder.update({ where: { id: r.id }, data: { name: r.name } });
      });
      announceFolderListChange(mailbox.mailboxId);
      audit(mailbox, 'mailbox.foreign.folder.update', { count: 1 });
      return 'ok';
    },

    async reserveLocalIds(mailboxId, count) {
      // Above every client ID the mailbox's objects keep, also when the Redis counter was lost.
      const [top, fai] = await Promise.all([
        prisma.mapiObject.findFirst({
          where: { mailboxId, clientId: { gte: LOCAL_ID_BASE } }, select: { clientId: true }, orderBy: { clientId: 'desc' },
        }),
        prisma.mapiAssociatedMessage.findFirst({ where: { mailboxId }, select: { counter: true }, orderBy: { counter: 'desc' } }),
      ]);
      const highest = [top?.clientId ?? 0n, fai?.counter ?? 0n].reduce((a, b) => (a > b ? a : b));
      return deps.localIds.reserve(mailboxId, count, highest + 1n);
    },
    replacedLocalIds: (mailboxId) => deps.localIds.replaced(mailboxId),
    folderPointers: (mailboxId) => (deps.pointers ?? defaultStoreDeps.pointers!).get(mailboxId),
    setFolderPointers: (mailboxId, values) => (deps.pointers ?? defaultStoreDeps.pointers!).set(mailboxId, values),
    async hideClientFolders(mailboxId, folderIds) {
      await prisma.folder.updateMany({ where: { mailboxId, id: { in: [...folderIds] }, clientHidden: false }, data: { clientHidden: true } });
    },
    addReplacedLocalIds: (mailboxId, ids) => deps.localIds.addReplaced(mailboxId, ids),
    isDeletedFolder: (mailboxId, id) => deps.localIds.isDeletedFolder(mailboxId, id),
    addDeletedFolderIds: (mailboxId, ids) => deps.localIds.addDeletedFolders(mailboxId, ids),
    localIdsHandedOutBelow: (mailboxId) => deps.localIds.handedOutBelow(mailboxId),

    async findMessagesByCounters(folderId, counters) {
      const out = new Map<bigint, MessageSummary>();
      const uids = counters.filter(isServerMessageId).map(Number);
      if (uids.length > 0) {
        const rows = await prisma.message.findMany({ where: { folderId, uid: { in: uids }, deletedAt: null, softDeletedAt: null }, select: SUMMARY_SELECT });
        for (const s of await summariesOf(rows)) out.set(BigInt(s.uid), s);
      }
      const rest = counters.filter((c) => !out.has(c));
      if (rest.length === 0) return out;
      const folder = await prisma.folder.findUnique({ where: { id: folderId }, select: { mailboxId: true } });
      if (!folder) return out;
      const objects = await prisma.mapiObject.findMany({
        where: { mailboxId: folder.mailboxId, clientId: { in: [...rest] }, messageId: { not: null } }, select: { messageId: true },
      });
      if (objects.length === 0) return out;
      const rows = await prisma.message.findMany({
        where: { id: { in: objects.map((o) => o.messageId!) }, folderId, deletedAt: null, softDeletedAt: null }, select: SUMMARY_SELECT,
      });
      for (const s of await summariesOf(rows)) if (s.clientId !== null) out.set(s.clientId, s);
      return out;
    },

    async messageByRowId(id) {
      const row = await prisma.message.findFirst({ where: { id, deletedAt: null, softDeletedAt: null }, select: SUMMARY_SELECT });
      return row ? (await summariesOf([row]))[0]! : null;
    },

    async clientIdOwner(mailboxId, clientId) {
      const [o, fai] = await Promise.all([
        prisma.mapiObject.findFirst({ where: { mailboxId, clientId }, select: { messageId: true, folderId: true, calendarId: true, calendarEventId: true, contactId: true } }),
        prisma.mapiAssociatedMessage.findFirst({ where: { mailboxId, counter: clientId }, select: { folderCounter: true } }),
      ]);
      if (fai) return { kind: 'associated', folderCounter: fai.folderCounter };
      if (!o) return null;
      if (o.folderId) return { kind: 'folder', folderId: o.folderId };
      if (o.calendarId) return { kind: 'calendar', calendarId: o.calendarId };
      if (o.calendarEventId) return { kind: 'event', eventId: o.calendarEventId };
      if (o.contactId) return { kind: 'contact', contactId: o.contactId };
      if (o.messageId) {
        const live = await prisma.message.findFirst({ where: { id: o.messageId, deletedAt: null, softDeletedAt: null }, select: { id: true } });
        if (live) return { kind: 'message', messageId: o.messageId };
      }
      return { kind: 'retired' };
    },

    async assignedClientIds(mailboxId, ranges) {
      if (ranges.length === 0) return [];
      const low = ranges.reduce((m, r) => (r.low < m ? r.low : m), ranges[0]!.low);
      const high = ranges.reduce((m, r) => (r.high > m ? r.high : m), ranges[0]!.high);
      const [rows, fai] = await Promise.all([
        prisma.mapiObject.findMany({
          where: { mailboxId, clientId: { gte: low, lte: high } }, select: { clientId: true }, take: MAX_ASSIGNED_LOOKUP,
        }),
        // 10.11: live FAI messages keep their IDs in the same range (deleted ones retire into MapiObject)
        prisma.mapiAssociatedMessage.findMany({ where: { mailboxId, counter: { gte: low, lte: high } }, select: { counter: true } }),
      ]);
      const sorted = normalize(ranges);
      return [...rows.map((r) => r.clientId!), ...fai.map((r) => r.counter)].filter((id) => contains(sorted, id));
    },

    async bindMapiObject(mailboxId, target, data) {
      const own = target as Partial<Record<keyof typeof UNBOUND, string>>;
      const bind = { ...UNBOUND, ...own };
      const pcl = data.pcl ? { pcl: data.pcl } : {};
      await prisma.$transaction(async (tx) => {
        let mine = await tx.mapiObject.findFirst({ where: own, select: { id: true, clientId: true } });
        if (data.clientId !== undefined && mine && mine.clientId !== null && mine.clientId !== data.clientId) {
          // The row's previous client ID retires (its clients are told it is gone).
          await tx.mapiObject.update({ where: { id: mine.id }, data: UNBOUND });
          mine = null;
        }
        const holder = data.clientId === undefined ? null
          : await tx.mapiObject.findFirst({ where: { mailboxId, clientId: data.clientId }, select: { id: true } });
        if (holder && holder.id !== mine?.id) {
          if (mine) await tx.mapiObject.deleteMany({ where: { id: mine.id } });
          await tx.mapiObject.update({ where: { id: holder.id }, data: { ...bind, ...pcl } });
        } else if (mine) {
          await tx.mapiObject.update({ where: { id: mine.id }, data: { ...(data.clientId !== undefined ? { clientId: data.clientId } : {}), ...pcl } });
        } else {
          await tx.mapiObject.create({ data: { mailboxId, ...bind, ...(data.clientId !== undefined ? { clientId: data.clientId } : {}), ...pcl } });
        }
      });
    },

    async foreignAccess(user, mailbox) {
      const accessible = await listAccessibleMailboxes(prisma, user.userId);
      const hit = accessible.find((a) => a.mailboxId === mailbox.mailboxId);
      return hit ? { ...mailbox, readOnly: hit.readOnly } : null;
    },

    async listCalendars(mailbox) {
      const grants = await calendarGrants(mailbox);
      if (grants.size === 0) return [];
      const rows = await prisma.calendar.findMany({
        where: { id: { in: [...grants.keys()] } },
        select: {
          id: true, name: true, isDefault: true, sortOrder: true, createdAt: true, _count: { select: { events: true } },
          mapiObject: { select: { clientId: true, mailboxId: true } }, user: { select: { email: true, displayName: true } },
        },
      });
      // a masked calendar counts only what the viewer sees (no hint of CONFIDENTIAL events)
      const masked = [...grants.values()].filter((g) => g.masked).map((g) => g.id);
      const full = [...grants.values()].filter((g) => !g.masked).map((g) => g.id);
      const [hidden, changed, deletedFull, deletedMasked] = await Promise.all([
        hiddenEvents(masked),
        full.length === 0 ? [] : prisma.calendarEvent.groupBy({ by: ['calendarId'], where: { calendarId: { in: full } }, _max: { updatedAt: true } }),
        tombstoneFacts(full.map(davCalendarCollection), true),
        tombstoneFacts(masked.map(davCalendarCollection), false),
      ]);
      const visible = masked.length === 0 ? [] : await prisma.calendarEvent.findMany({
        where: { calendarId: { in: masked }, ...GRANTEE_VISIBLE }, select: { id: true, calendarId: true, updatedAt: true },
      });
      const seen = new Map<string, number>();
      // 10.16.2: newest change a logon sees per calendar (a masked one: of the events it shows)
      const latest = new Map(changed.map((r) => [r.calendarId, r._max.updatedAt]));
      for (const e of visible) {
        if (hidden.has(e.id)) continue;
        seen.set(e.calendarId, (seen.get(e.calendarId) ?? 0) + 1);
        latest.set(e.calendarId, newest(latest.get(e.calendarId), e.updatedAt));
      }
      return rows.map(({ _count, mapiObject, user, ...c }) => {
        const g = grants.get(c.id)!;
        const deleted = (g.masked ? deletedMasked : deletedFull).get(davCalendarCollection(c.id));
        return {
          ...c, eventCount: g.masked ? seen.get(c.id) ?? 0 : _count.events, clientId: mapiObject?.mailboxId === mailbox.mailboxId ? mapiObject.clientId : null,
          access: g.access, masked: g.masked,
          sharedBy: g.viewer ? { userId: g.ownerUserId, email: user.email, displayName: user.displayName || user.email } : null,
          commit: { at: newest(latest.get(c.id), deleted?.at), deleted: deleted?.count ?? 0 },
        };
      });
    },

    async calendarEventKeys(mailbox) {
      const grants = await calendarGrants(mailbox);
      if (grants.size === 0) return [];
      const ids = (masked: boolean): string[] => [...grants.values()].filter((g) => g.masked === masked).map((g) => g.id);
      const hidden = await hiddenEvents(ids(true));
      const rows = await prisma.calendarEvent.findMany({
        where: { OR: [{ calendarId: { in: ids(false) } }, { calendarId: { in: ids(true) }, ...GRANTEE_VISIBLE }] },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, calendarId: true, mapiObject: { select: { clientId: true, mailboxId: true } } },
      });
      return rows.filter((r) => !hidden.has(r.id))
        .map(({ mapiObject, ...k }) => ({ ...k, clientId: mapiObject?.mailboxId === mailbox.mailboxId ? mapiObject.clientId : null }));
    },

    async findCalendarEventByUid(mailbox, uid) {
      if (mailbox.kind !== 'own' || !uid) return null;
      const row = await prisma.calendarEvent.findFirst({
        where: { uid: { equals: uid, mode: 'insensitive' }, calendar: { userId: mailbox.directoryId } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true },
      });
      return row ? (await this.calendarEvents(mailbox, [row.id]))[0] ?? null : null;
    },

    async calendarEvents(mailbox, ids) {
      if (ids.length === 0) return [];
      const grants = await calendarGrants(mailbox);
      if (grants.size === 0) return [];
      const rows = await prisma.calendarEvent.findMany({
        where: { id: { in: [...ids] }, calendarId: { in: [...grants.keys()] } },
        select: {
          id: true, calendarId: true, icalData: true, createdAt: true, updatedAt: true, classification: true,
          mapiProps: { select: { props: true, eventUpdatedAt: true } }, calendar: { select: { user: { select: { email: true, displayName: true } } } },
        },
      });
      const visible = rows.flatMap(({ classification, mapiProps, calendar, ...e }) => {
        const g = grants.get(e.calendarId)!;
        const view = eventForViewer({ ...e, mapiProps: freshMapiProps(e, mapiProps) }, classification, !g.masked);
        return view ? [{ view, g, owner: { email: calendar.user.email, displayName: calendar.user.displayName || calendar.user.email } }] : [];
      });
      const changes = await changeNumbersOf(mailbox, visible.map((v) => ({ event: v.view, viewer: v.g.viewer })));
      // an event deleted while its change number was read is left out like an unknown id
      return visible.filter((v) => changes.has(v.view.id)).map(({ view: { masked, ...e }, g, owner }) => ({
        ...e, changeNumber: changes.get(e.id)!.changeNumber, pcl: changes.get(e.id)!.pcl,
        ...(masked ? { masked } : {}), ...(g.viewer ? { owner } : {}),
      }));
    },

    async calendarChangeNumbers(mailbox, calendarId) {
      const g = (await calendarGrants(mailbox)).get(calendarId);
      if (!g) return new Map();
      const hidden = g.masked ? await hiddenEvents([calendarId]) : new Set<string>();
      const rows = await prisma.calendarEvent.findMany({
        where: { calendarId, ...(g.masked ? GRANTEE_VISIBLE : {}) }, select: { id: true, calendarId: true, updatedAt: true },
      });
      const changes = await changeNumbersOf(mailbox, rows.filter((r) => !hidden.has(r.id)).map((event) => ({ event, viewer: g.viewer })));
      return new Map([...changes].map(([id, c]) => [id, c.changeNumber]));
    },

    // 10.11: calendar writes go through the storage writer (one writer for every client's columns).
    // 10.12: only in calendars the logon may write. Shares are queried again on every write (a
    // revoked or reduced share counts at once); the delegation state (kind / readOnly) comes from
    // the logon and is invalidated through session/foreign-access.ts. A masked event is never
    // written (granteeMayWrite).
    async createCalendarEvent(mailbox, calendarId, icalData, props, pcl = null) {
      const g = await writableCalendar(mailbox, calendarId);
      if (!g) return { ok: false, reason: 'not-found' };
      const mapi = { mailboxId: mailbox.mailboxId, pcl, viewer: g.viewer };
      const result = eventWrite(await createCalendarEvent({ ownerId: g.ownerUserId, calendarId, icalData, props, mapi }));
      if (result.ok) audit(mailbox, 'mailbox.foreign.folder.update', { calendar: true, count: 1 });
      return result;
    },

    async updateCalendarEvent(mailbox, eventId, icalData, props, pcl = null) {
      const g = await writableEvent(mailbox, eventId);
      if (!g) return { ok: false, reason: 'not-found' };
      const mapi = { mailboxId: mailbox.mailboxId, pcl, viewer: g.viewer };
      const result = eventWrite(await updateCalendarEvent({ ownerId: g.ownerUserId, eventId, icalData, props, mapi }));
      if (result.ok) audit(mailbox, 'mailbox.foreign.folder.update', { calendar: true, count: 1 });
      return result;
    },

    async deleteCalendarEvents(mailbox, ids) {
      let deleted = 0;
      for (const id of ids) {
        const g = await writableEvent(mailbox, id);
        if (g) deleted += await deleteCalendarEvents(g.ownerUserId, [id]);
      }
      if (deleted > 0) audit(mailbox, 'mailbox.foreign.message.delete', { calendar: true, count: deleted });
      return deleted;
    },

    async moveCalendarEvent(mailbox, eventId, toCalendarId, copy) {
      const [from, to] = await Promise.all([writableEvent(mailbox, eventId), writableCalendar(mailbox, toCalendarId)]);
      // a move stays among one owner's calendars (a shared calendar's events never leave it)
      if (!from || !to || from.ownerUserId !== to.ownerUserId || from.viewer || to.viewer) return { ok: false, reason: 'not-found' };
      const result = eventWrite(await moveCalendarEvent({ ownerId: from.ownerUserId, eventId, toCalendarId, copy }));
      if (result.ok) audit(mailbox, 'mailbox.foreign.message.move', { calendar: true, count: 1 });
      return result;
    },

    async storeDeletedAppointment(mailbox, folderId, icalData, subject) {
      await refuseRecoverableTarget(folderId);
      if (await deps.writeBlocked(mailbox.mailboxId)) throw new MailboxFullError();
      const raw = buildRfc822FromFields({
        subject, fromAddr: mailbox.email, fromName: mailbox.displayName, toAddrs: [], ccAddrs: [], replyTo: null,
        messageId: `<${randomUUID()}@${domainOf(mailbox.email)}>`, inReplyTo: null, date: deps.now(), bodyText: subject, bodyHtml: '',
      }, [{ filename: 'appointment.ics', mimeType: 'text/calendar', contentId: null, inline: false, content: Buffer.from(icalData, 'utf8') }]);
      const row = await storeRawInFolder({ mailboxId: mailbox.mailboxId, folderId, raw, flags: [SEEN, DELETED_APPOINTMENT_FLAG] });
      return toSummary(row, await attachmentOwners([row.id]));
    },

    // 10.12: calendars are created, renamed and deleted by their owner only (own logon; never a
    // delegate, also with full access — the rop layer answers ecAccessDenied before this)
    async createCalendar(mailbox, name) {
      if (mailbox.kind !== 'own' || mailbox.readOnly) return { ok: false, reason: 'not-found' };
      return createOwnCalendar(mailbox.directoryId, name);
    },

    async renameCalendar(mailbox, calendarId, name) {
      if (mailbox.kind !== 'own' || mailbox.readOnly) return { ok: false, reason: 'not-found' };
      return renameOwnCalendar(mailbox.directoryId, calendarId, name);
    },

    async deleteCalendar(mailbox, calendarId) {
      if (mailbox.kind !== 'own' || mailbox.readOnly) return { ok: false, reason: 'not-found' };
      return deleteOwnCalendar(mailbox.directoryId, calendarId);
    },

    // 10.16.0: contacts. The address book is the mailbox user's (contactOwner); writes go through the
    // storage contact writer and are announced like every other contact writer's (realtime `contacts`).
    async contactBook(mailbox) {
      const o = await contactOwner(mailbox);
      if (!o) return null;
      const collection = davContactCollection(o.userId);
      const [all, adopted, deleted] = await Promise.all([
        prisma.contact.aggregate({ where: { userId: o.userId }, _count: { _all: true }, _max: { createdAt: true, updatedAt: true } }),
        prisma.mapiObject.count({ where: { mailboxId: mailbox.mailboxId, contactId: { not: null } } }),
        tombstoneFacts([collection], true),
      ]);
      const gone = deleted.get(collection);
      return {
        access: o.access, count: all._count._all, newest: all._max.createdAt?.getTime() ?? 0, adopted,
        commit: { at: newest(all._max.updatedAt, gone?.at), deleted: gone?.count ?? 0 },
      };
    },

    async contactKeys(mailbox, since) {
      const o = await contactOwner(mailbox);
      if (!o) return [];
      const rows = await prisma.contact.findMany({
        where: { userId: o.userId, ...(since ? { createdAt: { gte: since } } : {}) }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, mapiObject: { select: { clientId: true, mailboxId: true } } },
      });
      return rows.map(({ id, mapiObject }) => ({ id, clientId: mapiObject?.mailboxId === mailbox.mailboxId ? mapiObject.clientId : null }));
    },

    async contacts(mailbox, ids) {
      const o = ids.length === 0 ? null : await contactOwner(mailbox);
      if (!o) return [];
      const rows = await prisma.contact.findMany({
        where: { userId: o.userId, id: { in: [...ids] } }, select: { id: true, vcardData: true, createdAt: true, updatedAt: true },
      });
      const changes = await contactChangeNumbers(mailbox.mailboxId, rows);
      // a contact deleted while its change number was read is left out like an unknown id
      return rows.filter((r) => changes.has(r.id)).map((r) => ({ ...r, ...changes.get(r.id)! }));
    },

    async contactChangeNumbers(mailbox) {
      const o = await contactOwner(mailbox);
      if (!o) return new Map();
      const rows = await prisma.contact.findMany({ where: { userId: o.userId }, select: { id: true, updatedAt: true } });
      return new Map([...(await contactChangeNumbers(mailbox.mailboxId, rows))].map(([id, c]) => [id, c.changeNumber]));
    },

    async createContact(mailbox, vcardData, pcl = null) {
      const o = await contactOwner(mailbox);
      if (o?.access !== 'write') return { ok: false, reason: 'not-found' };
      if (await deps.writeBlocked(mailbox.mailboxId)) throw new MailboxFullError();
      const row = await createContactRow(o.userId, vcardData, undefined, { mailboxId: mailbox.mailboxId, pcl });
      announceUserEvent(o.userId, { type: 'contacts', action: 'create', ids: [row.id] });
      audit(mailbox, 'mailbox.foreign.folder.update', { contacts: true, count: 1 });
      return { ok: true, id: row.id };
    },

    async updateContact(mailbox, id, vcardData, pcl = null) {
      const o = await contactOwner(mailbox);
      const mine = o?.access === 'write' && await prisma.contact.findFirst({ where: { id, userId: o.userId }, select: { id: true } });
      if (!o || !mine) return { ok: false, reason: 'not-found' };
      if (await deps.writeBlocked(mailbox.mailboxId)) throw new MailboxFullError();
      await updateContactRow(id, vcardData, { mailboxId: mailbox.mailboxId, pcl });
      announceUserEvent(o.userId, { type: 'contacts', action: 'update', ids: [id] });
      audit(mailbox, 'mailbox.foreign.folder.update', { contacts: true, count: 1 });
      return { ok: true, id };
    },

    async deleteContacts(mailbox, ids) {
      const o = ids.length === 0 ? null : await contactOwner(mailbox);
      if (o?.access !== 'write') return 0;
      const rows = await prisma.contact.findMany({ where: { userId: o.userId, id: { in: [...ids] } }, select: { id: true, uid: true, vcardData: true } });
      const groups = new Set<string>();
      for (const r of rows) for (const g of await deleteContactRow(o.userId, r)) groups.add(g);
      if (rows.length === 0) return 0;
      announceUserEvent(o.userId, { type: 'contacts', action: 'delete', ids: rows.map((r) => r.id) });
      if (groups.size > 0) announceUserEvent(o.userId, { type: 'contacts', action: 'update', ids: [...groups] });
      audit(mailbox, 'mailbox.foreign.message.delete', { contacts: true, count: rows.length });
      return rows.length;
    },

    // shortcut: FAI rows key on the folder counter (no foreign key) and stay when their folder is deleted; purge them with the folder if that ever matters.
    async listAssociated(mailboxId, folderCounter) {
      const rows = await prisma.mapiAssociatedMessage.findMany({
        where: { mailboxId, folderCounter }, select: ASSOCIATED_SELECT, orderBy: { counter: 'asc' },
      });
      return rows.map(associatedOf);
    },

    async associatedCounts(mailboxId) {
      const rows = await prisma.mapiAssociatedMessage.groupBy({ by: ['folderCounter'], where: { mailboxId }, _count: { _all: true } });
      return new Map(rows.map((r) => [r.folderCounter, r._count._all]));
    },

    async namedProperties(mailboxId) {
      const rows = await prisma.mapiNamedProperty.findMany({ where: { mailboxId }, select: { propId: true, guid: true, lid: true, name: true } });
      // a LID is a uint32, kept as a signed Int
      return rows.map((r) => ({
        id: r.propId,
        name: r.lid !== null ? { kind: NameKind.Lid, guid: Buffer.from(r.guid), lid: r.lid >>> 0 } : { kind: NameKind.Name, guid: Buffer.from(r.guid), name: r.name ?? '' },
      }));
    },

    async addNamedProperties(mailboxId, entries) {
      const data = entries.map(({ id, name }) => ({
        mailboxId, propId: id, nameKey: keyOf(name), guid: name.guid,
        ...(name.kind === NameKind.Lid ? { lid: (name.lid ?? 0) | 0 } : { name: name.name ?? '' }),
      }));
      // a batch saved again after a lost reply is stored already; an ID or name kept for another entry is a conflict
      await prisma.mapiNamedProperty.createMany({ data, skipDuplicates: true });
      const stored = await prisma.mapiNamedProperty.count({ where: { mailboxId, OR: data.map((d) => ({ propId: d.propId, nameKey: d.nameKey })) } });
      if (stored !== data.length) throw new Error('named property ID or name registered for another entry');
    },

    async saveAssociated(mailbox, folderCounter, counter, props, opts = {}) {
      const { mailboxId } = mailbox;
      const pcl = opts.pcl ?? null;
      // 10.11: like other writes in a shared / delegated mailbox, an audit event (FAI: folder data)
      const saved = <T extends { pcl: Uint8Array | null }>(row: T) => {
        audit(mailbox, 'mailbox.foreign.folder.update', { associated: true, count: 1 });
        return associatedOf(row);
      };
      // The change number is allocated in the transaction that writes the row (visible in CN order, plan.ts).
      if (counter !== null) {
        const row = await prisma.$transaction(async (tx) => {
          if (!(await tx.mapiAssociatedMessage.findFirst({ where: { mailboxId, folderCounter, counter }, select: { id: true } }))) return null;
          const changeNumber = await allocateModSeqs(tx, mailboxId, 1);
          return tx.mapiAssociatedMessage.update({
            where: { mailboxId_counter: { mailboxId, counter } }, data: { props, changeNumber, pcl }, select: ASSOCIATED_SELECT,
          });
        });
        if (row) return saved(row);
      }
      // shortcut: count-then-insert is not atomic; two parallel saves may pass the cap by one each.
      if (await prisma.mapiAssociatedMessage.count({ where: { mailboxId, folderCounter } }) >= MAX_ASSOCIATED_PER_FOLDER) return 'folder-full';
      const id = counter !== null && opts.keepCounter ? counter : await this.reserveLocalIds(mailboxId, 1);
      return saved(await prisma.$transaction(async (tx) => {
        const changeNumber = await allocateModSeqs(tx, mailboxId, 1);
        return tx.mapiAssociatedMessage.create({ data: { mailboxId, folderCounter, counter: id, props, changeNumber, pcl }, select: ASSOCIATED_SELECT });
      }));
    },

    async deleteAssociated(mailbox, folderCounter, counters) {
      if (counters.length === 0) return 0;
      const { mailboxId } = mailbox;
      const count = await prisma.$transaction(async (tx) => {
        const gone = await tx.mapiAssociatedMessage.findMany({ where: { mailboxId, folderCounter, counter: { in: [...counters] } }, select: { counter: true } });
        if (gone.length === 0) return 0;
        await tx.mapiAssociatedMessage.deleteMany({ where: { mailboxId, counter: { in: gone.map((g) => g.counter) } } });
        // the IDs retire: other clients' downloads report them deleted (plan.ts known client IDs)
        await tx.mapiObject.createMany({ data: gone.map((g) => ({ mailboxId, clientId: g.counter })), skipDuplicates: true });
        return gone.length;
      });
      if (count > 0) audit(mailbox, 'mailbox.foreign.folder.update', { associated: true, count });
      return count;
    },
  };
}
