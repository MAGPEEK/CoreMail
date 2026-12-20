/**
 * The data the MAPI layer reads and writes, independent of Prisma. The
 * production implementation is prisma-store.ts (message-store, raw message
 * storage, object store, BullMQ); ROP handlers only see this interface.
 */
import type { FolderPointerValue } from './folder-pointers.js';
import type { NamedEntry } from '../props/named.js';

/** The authenticated account of a MAPI session. */
export interface MapiUser {
  userId: string;
  email: string;
  displayName: string;
  domainId: string;
}

/** A recipient of the address book (NSPI): an active user or Shared Mailbox. */
export interface DirectoryRecord {
  /** User id or Shared Mailbox id (the id in its legacy DN). */
  id: string;
  kind: 'user' | 'shared';
  /** Primary address, lower case. */
  email: string;
  displayName: string;
  /** Active alias addresses, lower case. */
  aliases: string[];
  /** Hidden from the address list (mail flow policy): not listed or found by name, only by DN. */
  hidden: boolean;
}

/** The address book a user sees: the recipients of the user's own domain. */
export interface DirectoryStore {
  listDirectory(user: MapiUser): Promise<DirectoryRecord[]>;
}

/** A mailbox the session logged on to. */
export interface MailboxRef {
  mailboxId: string;
  kind: 'own' | 'shared' | 'delegated';
  /** Primary address of the mailbox (lower case). */
  email: string;
  displayName: string;
  readOnly: boolean;
  /** Directory id used in the legacy DN (user id, or shared mailbox id). */
  directoryId: string;
  /**
   * The session user of a logon to a mailbox that is not their own (shared /
   * delegated): set by resolveLogon, the actor of the mailbox access audit.
   */
  actor?: { userId: string; email: string };
}

export interface FolderRecord {
  id: string;
  name: string;
  displayName: string;
  parentId: string | null;
  totalCount: number;
  unreadCount: number;
  createdAt: Date;
  /** The ID the client assigned (cached mode, MapiObject): replaces the folder counter. */
  clientId: bigint | null;
  /** 10.23: a desktop client's own helper folder (Sync Issues and its subfolders); hidden in the webmail. */
  clientHidden?: boolean;
  /**
   * 10.16.4 (listFolders only): highest modSeq among the folder's messages (0n: none). With the
   * counts it tells that the contents changed (objects/folder-watch.ts).
   */
  modSeq?: bigint;
}

/**
 * 10.16.2: newest change or deletion of the items of a calendar / the address book (null: none)
 * and how many deletions are recorded (DAV tombstones) — what PidTagLocalCommitTimeMax and
 * PidTagDeletedCountTotal of its folder derive from (objects/props.ts folderCommit).
 */
export interface FolderCommit { at: Date | null; deleted: number }

export interface MessageSummary {
  id: string;
  folderId: string;
  uid: number;
  flags: string[];
  subject: string;
  fromAddr: string;
  fromName: string;
  toAddrs: string[];
  ccAddrs: string[];
  messageIdHeader: string | null;
  inReplyTo: string | null;
  date: Date;
  createdAt: Date;
  rawSize: number;
  hasAttachments: boolean;
  modSeq: bigint;
  /** modSeq of the row's creation (its content never changes afterwards). */
  createdModSeq: bigint;
  /** The ID the client assigned (cached mode, MapiObject): replaces the UID as message counter. */
  clientId: bigint | null;
  /** PidTagPredecessorChangeList of the version a client uploaded (conflict detection). */
  pcl: Buffer | null;
}

/** The columns of a message an ICS download plan needs (ics/plan.ts). */
export type SyncRow = Pick<MessageSummary, 'id' | 'uid' | 'flags' | 'modSeq' | 'createdAt' | 'clientId'>;

export interface AttachmentRecord {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  contentId: string | null;
  inline: boolean;
}

/** Full content of a stored message (bodies from the raw original). */
export interface MessageContent {
  bodyText: string;
  bodyHtml: string;
  bccAddrs: string[];
  attachments: AttachmentRecord[];
  /** 10.11: the iMIP calendar object of the message (METHOD REQUEST / CANCEL / REPLY …); absent: none. */
  calendar?: string | null;
  /** 10.12: the calendar object of an appointment moved to Deleted Items (objects/deleted-appointment.ts); absent: none. */
  appointment?: string | null;
}

/** An outgoing / draft message composed by the client. */
export interface ComposedMessage {
  subject: string;
  bodyText: string;
  bodyHtml: string;
  /** Requested From address (PidTagSentRepresentingEmailAddress); null = the logon mailbox. */
  from: string | null;
  to: string[];
  cc: string[];
  bcc: string[];
  inReplyTo: string | null;
  /** 10.16.0: the Message-ID it is stored and sent with (PidTagInternetMessageId); absent: a new one. */
  messageId?: string;
  /** 10.11.2: `embeddedMessage` = an attached message (message/rfc822, sent unencoded: storage buildRfc822FromFields). */
  attachments: Array<{ filename: string; mimeType: string; contentId: string | null; inline: boolean; content: Buffer; embeddedMessage?: boolean }>;
  /** 10.11: a meeting message: its iMIP calendar object (sent inline as text/calendar and as invite.ics). */
  calendar?: { method: 'REQUEST' | 'CANCEL' | 'REPLY'; ics: string };
}

export interface FolderTarget { mailbox: MailboxRef; folderId: string }

/** 10.12: Message.flags keyword of an appointment moved to Deleted Items (objects/deleted-appointment.ts). */
export const DELETED_APPOINTMENT_FLAG = '$MapiAppointment';

/**
 * 10.12: what a logon may do with a calendar: 'owner' = an own calendar on an own logon
 * (events and the calendar itself), 'write' = its events (a WRITE share, a delegation with
 * full access), 'read' = nothing (a READ share, a read-only delegation).
 */
export type CalendarAccess = 'owner' | 'write' | 'read';

/** 10.11: a calendar shown as a calendar folder (10.12: also a delegator's or one shared with the user). */
export interface CalendarRecord {
  id: string;
  name: string;
  isDefault: boolean;
  sortOrder: number;
  createdAt: Date;
  eventCount: number;
  /** The ID a desktop client assigned to the calendar folder (MapiObject of this mailbox), null: server-assigned. */
  clientId: bigint | null;
  /** 10.12: what the logon may do with it. */
  access: CalendarAccess;
  /** 10.12: the logon's user is not the owner: PRIVATE events masked, CONFIDENTIAL ones hidden (granteeView). */
  masked: boolean;
  /** 10.12: a calendar another user shared with this user (CalendarShare): its owner; null: one of the mailbox's own. */
  sharedBy: { userId: string; email: string; displayName: string } | null;
  /** 10.16.2: what the logon sees change (a masked calendar: only the events it shows). */
  commit: FolderCommit;
}

/** 10.11: what an appointment's message ID derives from (ids.ts appointmentCounters). */
export interface CalendarEventKey {
  id: string;
  calendarId: string;
  /** The ID a desktop client assigned to the appointment (MapiObject), null: derived from the event. */
  clientId: bigint | null;
}

/** 10.11: a calendar event; the iCalendar object is the source of every appointment property. */
export interface CalendarEventRecord {
  id: string;
  calendarId: string;
  icalData: string;
  createdAt: Date;
  updatedAt: Date;
  /**
   * The properties a desktop client set over MAPI that iCalendar cannot hold
   * (objects/appointment-write.ts), only while no other client changed the event since.
   */
  mapiProps: Buffer | null;
  /**
   * The change number of this version (mailbox modSeq counter, storage calendar/event-store.ts
   * eventChangeNumbers: a version first seen by a MAPI read gets the next one).
   */
  changeNumber: bigint;
  /** PidTagPredecessorChangeList a client uploaded with exactly this version (null: none). */
  pcl: Buffer | null;
  /** 10.12: the viewer sees a masked copy (granteeView): never written back, without the property bag. */
  masked?: boolean;
  /** 10.12: the owner of a calendar shared with the logon's user (organizer / sender defaults); absent: the mailbox's. */
  owner?: { email: string; displayName: string };
}

/** 10.11: result of a calendar event write (storage calendar/event-store.ts). */
export type CalendarEventWrite = { ok: true; id: string } | { ok: false; reason: 'not-found' | 'invalid' | 'uid-clash' };
/** 10.11: result of a calendar create / rename / delete. */
export type CalendarWrite = { ok: true; id: string } | { ok: false; reason: 'not-found' | 'invalid' | 'default-calendar' };

/**
 * 10.16.0: the logon's address book, shown in the Contacts folder: the contacts of the mailbox's
 * user (own logon: the user's own; delegated logon: the delegator's). Shared mailboxes have none.
 */
export interface ContactBook {
  /** 'write': an own logon or a delegation with full access; 'read': a read-only delegation. */
  access: 'write' | 'read';
  count: number;
  /** createdAt (ms) of the newest contact, 0: none; with `count` and `adopted` what tells a logon its contact IDs are unchanged (rop/ops/contacts.ts contactItems). */
  newest: number;
  /** Contacts that keep an ID a desktop client assigned in this mailbox (MapiObject). */
  adopted: number;
  /** 10.16.2: newest contact change or deletion. */
  commit: FolderCommit;
}

/** 10.16.0: what a contact's message ID derives from (ids.ts contactCounters). */
export interface ContactKey {
  id: string;
  /** The ID a desktop client assigned to the contact (MapiObject), null: derived from the contact. */
  clientId: bigint | null;
}

/** 10.16.0: a contact; its vCard is the source of every contact property (objects/contact.ts). */
export interface ContactRecord {
  id: string;
  vcardData: string;
  createdAt: Date;
  updatedAt: Date;
  /** The change number of this version (storage contacts/contact-mapi.ts contactChangeNumbers). */
  changeNumber: bigint;
  /** PidTagPredecessorChangeList a client uploaded with exactly this version (null: none). */
  pcl: Buffer | null;
}

/** 10.16.0: result of a contact write. */
export type ContactWrite = { ok: true; id: string } | { ok: false; reason: 'not-found' };

/** 10.11: a folder-associated (FAI) message: the client's properties, kept opaque (objects/associated.ts). */
export interface AssociatedRecord {
  counter: bigint;
  folderCounter: bigint;
  props: Buffer;
  createdAt: Date;
  updatedAt: Date;
  /** Change number of the stored version (mailbox modSeq counter, allocated by every save). */
  changeNumber: bigint;
  /** PidTagPredecessorChangeList a client uploaded with this version (null: none). */
  pcl: Buffer | null;
}

/** FAI caps: serialized properties of one message, messages per folder. */
export const MAX_ASSOCIATED_BYTES = 256 * 1024;
export const MAX_ASSOCIATED_PER_FOLDER = 256;

/** The mailbox is at its hard quota: nothing may be added (drafts included). */
export class MailboxFullError extends Error {
  constructor() {
    super('mailbox is over its storage quota');
    this.name = 'MailboxFullError';
  }
}

export type SubmitResult =
  | { ok: true; jobId: string }
  | { ok: false; reason: 'no-recipients' | 'too-many-recipients' | 'too-large' | 'sender-not-allowed' | 'over-quota' | 'read-only' | 'rate-limited' };

/** Size and recipient limits of a message the user submits (storage submissionLimitsForUser: global + per mailbox). */
export interface SubmissionLimits { maxMessageBytes: number; maxRecipients: number }

export interface MailStore {
  /** Resolves the mailbox named by a RopLogon Essdn (own mailbox for an empty DN). */
  resolveLogon(user: MapiUser, essdn: string): Promise<MailboxRef | null>;
  /** SMTP address of a directory object named by its legacy DN (EX recipients). */
  resolveLegacyDn(dn: string): Promise<string | null>;
  listFolders(mailboxId: string): Promise<FolderRecord[]>;
  createFolder(mailbox: MailboxRef, parent: FolderRecord | null, displayName: string): Promise<FolderRecord | 'exists' | 'invalid-name'>;
  /** Deletes a folder (recursive: with its subfolders); its mail moves to Deleted Items. */
  deleteFolder(mailbox: MailboxRef, folderId: string, recursive: boolean): Promise<'ok' | 'not-found' | 'no-trash'>;
  listMessages(folderId: string): Promise<MessageSummary[]>;
  /** The live messages of a folder with only what an ICS download plans with (slim read). */
  listSyncRows(folderId: string): Promise<SyncRow[]>;
  /** Live messages of a folder by row id (missing or moved-away ones are left out, any order). */
  messagesByRowIds(folderId: string, ids: readonly string[]): Promise<MessageSummary[]>;
  findMessage(folderId: string, uid: number): Promise<MessageSummary | null>;
  loadContent(message: MessageSummary): Promise<MessageContent>;
  loadAttachment(attachmentId: string): Promise<Buffer>;
  /** Sets or clears \Seen; returns the row's new modSeq (null: nothing changed). */
  setRead(mailbox: MailboxRef, message: MessageSummary, read: boolean): Promise<bigint | null>;
  /** Soft-deletes messages (tombstones, recoverable) — returns how many. */
  deleteMessages(mailbox: MailboxRef, folderId: string, uids: number[]): Promise<number>;
  moveOrCopy(source: FolderTarget, target: FolderTarget, uids: number[], copy: boolean): Promise<number>;
  /** Saves a draft (replacing `replaces` when given) and returns the stored row. */
  saveDraft(mailbox: MailboxRef, folderId: string, message: ComposedMessage, replaces: MessageSummary | null): Promise<MessageSummary>;
  /** The limits RopSubmitMessage enforces for the user (PidTagMaximumSubmitMessageSize of the store). */
  submissionLimits(user: MapiUser): Promise<SubmissionLimits>;
  /** Sends a message (limits, sender check, quota, queue) and files the Sent copy. */
  submit(user: MapiUser, mailbox: MailboxRef, message: ComposedMessage, opts: { saveCopy: boolean; draft: MessageSummary | null }): Promise<SubmitResult>;
  /** Highest modSeq written in the mailbox (the message store's counter). */
  highestModSeq(mailboxId: string): Promise<bigint>;
  /**
   * Live messages of the given folders that appeared in their mailbox after
   * `sinceModSeq` (created, copied or moved in), oldest first, at most `limit`.
   */
  messagesCreatedSince(folderIds: readonly string[], sinceModSeq: bigint, limit: number): Promise<NewMessage[]>;

  // ── Cached mode (ICS upload, docs/mapi.md) ──
  /** Stores a message the client uploaded as a regular (not draft) message; returns the row. */
  importMessage(mailbox: MailboxRef, folderId: string, message: ComposedMessage, opts: ImportOptions): Promise<MessageSummary>;
  /** Renames and / or moves a folder below `parent` (null = top level); its subfolders follow. */
  renameFolder(mailbox: MailboxRef, folderId: string, parent: FolderRecord | null, displayName: string): Promise<'ok' | 'exists' | 'invalid-name' | 'not-found'>;
  /** Reserves `count` IDs for the client (RopGetLocalReplicaIds); returns the first GLOBCNT. */
  reserveLocalIds(mailboxId: string, count: number): Promise<bigint>;
  /** Client-assigned IDs whose objects the server stored under its own ID. */
  replacedLocalIds(mailboxId: string): Promise<Set<bigint>>;
  /** 10.10.18: entry IDs of the folders the client created itself (store/folder-pointers.ts). */
  folderPointers(mailboxId: string): Promise<Map<number, FolderPointerValue>>;
  setFolderPointers(mailboxId: string, values: ReadonlyMap<number, FolderPointerValue>): Promise<void>;
  /** 10.23: marks folders of the mailbox as a client's helper folders (Folder.clientHidden). */
  hideClientFolders(mailboxId: string, folderIds: readonly string[]): Promise<void>;
  addReplacedLocalIds(mailboxId: string, ids: readonly bigint[]): Promise<void>;
  /** 10.18.0: folder IDs the server deleted or replaced on behalf of a client upload (store/local-ids.ts). */
  isDeletedFolder(mailboxId: string, id: bigint): Promise<boolean>;
  addDeletedFolderIds(mailboxId: string, ids: readonly bigint[]): Promise<void>;
  /** The first GLOBCNT RopGetLocalReplicaIds has not handed out yet (null: the counter is unknown). */
  localIdsHandedOutBelow(mailboxId: string): Promise<bigint | null>;
  /**
   * Live messages of a folder by MAPI counter: a UID, or an ID a client
   * assigned (MapiObject; also a retired UID that a draft saved again keeps).
   */
  findMessagesByCounters(folderId: string, counters: readonly bigint[]): Promise<Map<bigint, MessageSummary>>;
  /** A live message by its row id. */
  messageByRowId(id: string): Promise<MessageSummary | null>;
  /** What a client-assigned ID of the mailbox names (null: never assigned). */
  clientIdOwner(mailboxId: string, clientId: bigint): Promise<ClientIdOwner | null>;
  /** IDs within `ranges` that the mailbox's clients ever had assigned (live or retired objects). */
  assignedClientIds(mailboxId: string, ranges: readonly IdRange[]): Promise<bigint[]>;
  /**
   * Binds a client-assigned ID and / or the PCL of an uploaded version to a
   * message or folder row. A client ID bound to another row moves to this one
   * (a draft saved again keeps its ID); callers check clientIdOwner first.
   */
  bindMapiObject(mailboxId: string, target: MapiObjectTarget, data: { clientId?: bigint; pcl?: Buffer }): Promise<void>;
  /**
   * The session user's current access to a shared / delegated mailbox it is
   * logged on to (null = revoked); no mailbox access audit entry.
   */
  foreignAccess(user: MapiUser, mailbox: MailboxRef): Promise<MailboxRef | null>;

  // ── Calendar (10.11, read side; 10.12: the logon's calendars — own logon: the user's own and
  //    those shared with the user (CalendarShare); delegated logon: the delegator's; shared
  //    mailbox: none). Events a non-owner may not see (CONFIDENTIAL) are left out everywhere,
  //    PRIVATE ones come masked (granteeView). Change numbers come from the logon mailbox's counter. ──
  /** The logon's calendars (none without the calendar module). */
  listCalendars(mailbox: MailboxRef): Promise<CalendarRecord[]>;
  /** Every visible event of the logon's calendars, in creation order (createdAt, id): what appointment IDs derive from. */
  calendarEventKeys(mailbox: MailboxRef): Promise<CalendarEventKey[]>;
  /** Visible events of the logon's calendars by id (others are left out, any order), with their change numbers. */
  calendarEvents(mailbox: MailboxRef, ids: readonly string[]): Promise<CalendarEventRecord[]>;
  /** The change number of every visible event of a calendar of the logon (event id → CN; cached mode). */
  calendarChangeNumbers(mailbox: MailboxRef, calendarId: string): Promise<Map<string, bigint>>;
  /** 10.11 meetings: the event of the owner's calendars with this UID (compared case-insensitively), null: none. */
  findCalendarEventByUid(mailbox: MailboxRef, uid: string): Promise<CalendarEventRecord | null>;

  // ── Calendar writes (10.11; 10.12: in calendars the logon may write — access 'owner' / 'write',
  //    a masked event never; anything else is 'not-found', checked again on every write);
  //    storage calendar/event-store.ts derives the columns, keeps the MAPI property bag, writes
  //    the DAV tombstones and announces the change to the owner and the grantees ──
  /**
   * A new event in a calendar of the logon; `props` = the MAPI property bag (null: none). Every MAPI
   * write gives the version a new change number; `pcl` = the PCL a client uploaded with it.
   */
  createCalendarEvent(mailbox: MailboxRef, calendarId: string, icalData: string, props: Buffer | null, pcl?: Buffer | null): Promise<CalendarEventWrite>;
  /** `icalData` null: the event is not changed (only the bag, which keeps its version). */
  updateCalendarEvent(mailbox: MailboxRef, eventId: string, icalData: string | null, props: Buffer | null, pcl?: Buffer | null): Promise<CalendarEventWrite>;
  deleteCalendarEvents(mailbox: MailboxRef, ids: readonly string[]): Promise<number>;
  /** Move (or copy: a new event with a new UID) to another writable calendar of the same owner. */
  moveCalendarEvent(mailbox: MailboxRef, eventId: string, toCalendarId: string, copy: boolean): Promise<CalendarEventWrite>;
  /**
   * 10.12: an appointment moved to Deleted Items: a read message in `folderId` that carries the
   * event's calendar object (objects/deleted-appointment.ts); MailboxFullError at the hard quota.
   */
  storeDeletedAppointment(mailbox: MailboxRef, folderId: string, icalData: string, subject: string): Promise<MessageSummary>;
  /** 10.12: calendars of the mailbox's own (never a shared one), on the owner's own logon only (never a delegate). */
  createCalendar(mailbox: MailboxRef, name: string): Promise<CalendarWrite>;
  renameCalendar(mailbox: MailboxRef, calendarId: string, name: string): Promise<CalendarWrite>;
  /** The default calendar is refused ('default-calendar'). */
  deleteCalendar(mailbox: MailboxRef, calendarId: string): Promise<CalendarWrite>;

  // ── Contacts (10.16.0): the logon's address book (ContactBook; none without the contacts
  //    module). Writes need access 'write' (checked again on every write), go through the storage
  //    contact writer (vCard + derived columns, the change number in the same transaction) and
  //    are announced to the user's clients (realtime `contacts`). ──
  contactBook(mailbox: MailboxRef): Promise<ContactBook | null>;
  /** Every contact of the address book in creation order (createdAt, id): what contact IDs derive from; `since`: only those created then or later. */
  contactKeys(mailbox: MailboxRef, since?: Date): Promise<ContactKey[]>;
  /** Contacts of the address book by id (others are left out, any order), with their change numbers. */
  contacts(mailbox: MailboxRef, ids: readonly string[]): Promise<ContactRecord[]>;
  /** The change number of every contact of the address book (contact id → CN; cached mode). */
  contactChangeNumbers(mailbox: MailboxRef): Promise<Map<string, bigint>>;
  /** A new contact; `pcl` = the PCL a client uploaded with it. */
  createContact(mailbox: MailboxRef, vcardData: string, pcl?: Buffer | null): Promise<ContactWrite>;
  updateContact(mailbox: MailboxRef, id: string, vcardData: string, pcl?: Buffer | null): Promise<ContactWrite>;
  deleteContacts(mailbox: MailboxRef, ids: readonly string[]): Promise<number>;

  // ── 10.16.1: the named-property map of a mailbox (props/named.ts) ──
  namedProperties(mailboxId: string): Promise<NamedEntry[]>;
  /** An entry stored already is fine; an ID or a name stored for another entry fails. */
  addNamedProperties(mailboxId: string, entries: readonly NamedEntry[]): Promise<void>;

  // ── Folder-associated messages (10.11) ──
  listAssociated(mailboxId: string, folderCounter: bigint): Promise<AssociatedRecord[]>;
  /** FAI messages per folder counter (PidTagAssociatedContentCount). */
  associatedCounts(mailboxId: string): Promise<Map<bigint, number>>;
  /**
   * Stores a FAI message with a new change number: a new one (`counter` null, or not
   * stored and not `keepCounter`) gets an ID from the client range, `keepCounter` keeps the
   * client's ID for a new one (an upload; the caller checked it is free); 'folder-full' when
   * the folder already holds MAX_ASSOCIATED_PER_FOLDER. A write in a shared / delegated
   * mailbox is a mailbox access audit event.
   */
  saveAssociated(
    mailbox: MailboxRef, folderCounter: bigint, counter: bigint | null, props: Buffer,
    opts?: { keepCounter?: boolean; pcl?: Buffer | null },
  ): Promise<AssociatedRecord | 'folder-full'>;
  /** Deletes FAI messages of a folder; returns how many (audited like saveAssociated). Their IDs stay known (retired). */
  deleteAssociated(mailbox: MailboxRef, folderCounter: bigint, counters: readonly bigint[]): Promise<number>;
}

export interface IdRange { low: bigint; high: bigint }

export type MapiObjectTarget = { messageId: string } | { folderId: string } | { calendarId: string } | { calendarEventId: string } | { contactId: string };

/** The object a client-assigned ID names; `retired`: that object no longer exists. */
export type ClientIdOwner =
  | { kind: 'message'; messageId: string } | { kind: 'folder'; folderId: string }
  | { kind: 'calendar'; calendarId: string } | { kind: 'event'; eventId: string } | { kind: 'contact'; contactId: string }
  | { kind: 'associated'; folderCounter: bigint } | { kind: 'retired' };

export interface ImportOptions {
  read: boolean;
  /** Date of the message (PidTagClientSubmitTime / delivery time); null = now. */
  date: Date | null;
}

/** A message that appeared in a folder (NewMail notifications). */
export interface NewMessage { folderId: string; uid: number; read: boolean; createdModSeq: bigint; clientId: bigint | null }
