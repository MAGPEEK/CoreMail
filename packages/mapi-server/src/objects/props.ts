/**
 * MAPI properties of CoreMail objects (MS-OXPROPS, MS-OXCSTOR store
 * properties, MS-OXCFOLD folder properties, MS-OXCMSG message and attachment
 * properties). Pure mapping from records to property bags.
 */
import { randomUUID } from 'node:crypto';
import { domainToASCII } from 'node:url';
import { legacyDnFor } from '@coremail/storage';
import type { PropertyBag } from '../props/bag.js';
import { Tag, ObjectType, MessageFlag, RecipientKind } from '../props/tags.js';
import {
  makeId, folderEntryId, messageEntryId, addressBookEntryId, objectKey, SpecialCounter, FREEBUSY_ITEMS_KEY,
} from '../ids.js';
import { changeKey, changeNumberId, downloadPcl, folderChangeNumber, messageCounter, predecessorChangeList, sourceKey } from '../ics/keys.js';
import type { FolderNode, MailboxView } from './mailbox-view.js';
import type { LogonState, AttachmentState, RecipientState } from './state.js';
import { DELETED_APPOINTMENT_FLAG, type AttachmentRecord, type MessageContent, type MessageSummary } from '../store/types.js';

/**
 * PidTagStoreSupportMask (MS-OXCSTOR 2.2.2.1): ENTRYID_UNIQUE, SEARCH_OK, MODIFY_OK,
 * CREATE_OK, ATTACH_OK, OLE_OK, SUBMIT_OK, NOTIFY_OK, MV_PROPS_OK, RESTRICTION_OK,
 * SORT_OK, HTML_OK, ANSI_OK, UNICODE_OK — no RTF (bodies are plain text and HTML).
 */
const STORE_SUPPORT_MASK = 0x00000001 | 0x00000004 | 0x00000008 | 0x00000010 | 0x00000020 | 0x00000040
  | 0x00000080 | 0x00000100 | 0x00000200 | 0x00001000 | 0x00002000 | 0x00010000 | 0x00020000 | 0x00040000;

/** PidTagAccess bits (MS-OXCPRPT 2.2.1.1). */
const ACCESS_READ = 0x02;
const ACCESS_FULL = 0x01 | 0x02 | 0x04 | 0x08 | 0x10 | 0x20;
/** Contents only: ACCESS_FULL without Delete (0x04, the folder) and CreateHierarchy (0x08, subfolders). */
const ACCESS_EDITOR = 0x01 | 0x02 | 0x10 | 0x20;
/** PidTagRights (MS-OXCPERM PidTagMemberRights bits): owner, and read-only access (ReadAny | FolderVisible). */
const RIGHTS_OWNER = 0x000007fb;
const RIGHTS_READ_ONLY = 0x00000001 | 0x00000400;
/** Editor: RIGHTS_OWNER without CreateSubFolder (0x80), FolderOwner (0x100) and FolderContact (0x200). */
const RIGHTS_EDITOR = RIGHTS_OWNER & ~(0x80 | 0x100 | 0x200);

const FOLDER_TYPE_ROOT = 0;
const FOLDER_TYPE_GENERIC = 1;
const FOLDER_TYPE_SEARCH = 2;

export function storeBag(logon: LogonState): PropertyBag {
  const { guids, mailbox, view } = logon;
  const fe = (c: bigint): Buffer => folderEntryId(guids, c);
  const ownerDn = legacyDnFor(mailbox.directoryId);
  const bag: PropertyBag = new Map();
  bag.set(Tag.DisplayName, `${mailbox.displayName}`);
  bag.set(Tag.MailboxOwnerName, mailbox.displayName);
  bag.set(Tag.MailboxOwnerEntryId, addressBookEntryId(ownerDn));
  bag.set(Tag.UserEntryId, addressBookEntryId(ownerDn));
  bag.set(Tag.RecordKey, guids.mailbox);
  bag.set(Tag.StoreRecordKey, guids.mailbox);
  bag.set(Tag.MappingSignature, guids.mailbox);
  bag.set(Tag.ObjectType, ObjectType.Store);
  bag.set(Tag.StoreSupportMask, STORE_SUPPORT_MASK);
  bag.set(Tag.StoreState, 0);
  bag.set(Tag.OutOfOfficeState, false);
  bag.set(Tag.MaximumSubmitMessageSize, Math.floor(logon.maxSubmitBytes / 1024)); // in KB (MS-OXPROPS)
  bag.set(Tag.IpmSubtreeEntryId, fe(SpecialCounter.IpmSubtree));
  bag.set(Tag.IpmOutboxEntryId, fe(SpecialCounter.Outbox));
  bag.set(Tag.CommonViewsEntryId, fe(SpecialCounter.CommonViews));
  bag.set(Tag.ViewsEntryId, fe(SpecialCounter.Views));
  bag.set(Tag.FinderEntryId, fe(SpecialCounter.Finder));
  const sent = view.role('sent');
  const trash = view.role('trash');
  if (sent) bag.set(Tag.IpmSentMailEntryId, fe(sent.counter));
  if (trash) bag.set(Tag.IpmWastebasketEntryId, fe(trash.counter));
  for (const [t, v] of view.pointers) bag.set(t, v); // PidTagAdditionalRenEntryIdsEx lives here too (MS-OXOSFLD 2.2.5)
  return bag;
}

/** A calendar or address book whose items never changed: a fixed commit time. */
const NO_COMMIT = new Date(Date.UTC(2000, 0, 1));

/**
 * 10.16.2: PidTagLocalCommitTimeMax and PidTagDeletedCountTotal of a calendar or the Contacts folder
 * (MS-OXCFOLD 2.2.2.2.1.14 / .15): the newest change or deletion of an item and the recorded
 * deletions (DAV tombstones). A cached-mode client compares them with what it kept from its last
 * synchronization of the folder to decide whether to synchronize its contents again (MS-OXCFXICS
 * 3.1.5.3: the folder's change number does not move when its items change).
 * 10.16.4: every other folder: when the service saw its contents or subfolders change
 * (objects/folder-watch.ts) — a mail moved, flagged or deleted by another client reaches a
 * cached-mode client through these values too. null only on a view that was not stamped (the
 * first view of a logon).
 */
export function folderCommit(node: FolderNode): { at: Date; deleted: number } | null {
  const c = node.calendar?.commit ?? node.contacts?.commit;
  return c ? { at: c.at ?? NO_COMMIT, deleted: c.deleted } : node.watch ? { at: node.watch.at, deleted: node.watch.deleted } : null;
}

const FOLDER_FLAG_IPM = 1;
const FOLDER_FLAG_SEARCH = 2;
const FOLDER_FLAG_NORMAL = 4;

/** 10.16.4: PidTagFolderFlags (MS-OXCFOLD 2.2.2.2.1.5): IPM below "Top of Information Store"; a search folder or a generic one. */
function folderFlags(view: MailboxView, node: FolderNode): number {
  let ipm = false;
  for (let p = node.parentCounter; p !== null && !ipm; p = view.get(p)?.parentCounter ?? null) ipm = p === SpecialCounter.IpmSubtree;
  return (ipm ? FOLDER_FLAG_IPM : 0) | (node.special === 'reminders' ? FOLDER_FLAG_SEARCH : FOLDER_FLAG_NORMAL);
}

export function folderBag(logon: LogonState, node: FolderNode): PropertyBag {
  const { guids, view, mailbox } = logon;
  const bag: PropertyBag = new Map();
  const children = view.children(node.counter);
  const id = node.record?.id ?? `special:${node.counter}`;
  bag.set(Tag.FolderId, makeId(node.counter));
  bag.set(Tag.DisplayName, node.displayName);
  bag.set(Tag.EntryId, folderEntryId(guids, node.counter));
  bag.set(Tag.RecordKey, folderEntryId(guids, node.counter));
  bag.set(Tag.InstanceKey, objectKey('folder-instance', `${mailbox.mailboxId}:${id}`));
  const folderChange = changeKey(guids, folderChangeNumber(node));
  bag.set(Tag.SourceKey, sourceKey(guids, node.counter));
  bag.set(Tag.ChangeKey, folderChange);
  bag.set(Tag.PredecessorChangeList, predecessorChangeList(folderChange));
  bag.set(Tag.ObjectType, ObjectType.Folder);
  bag.set(Tag.FolderType, node.special === 'root' ? FOLDER_TYPE_ROOT : node.special === 'reminders' ? FOLDER_TYPE_SEARCH : FOLDER_TYPE_GENERIC);
  // 10.14.0: Freebusy Data's messages are kept in the FAI store under their own key
  bag.set(Tag.ContentCount, node.record?.totalCount ?? node.calendar?.eventCount ?? node.contacts?.count ?? (node.special === 'freebusy' ? view.associatedCount(FREEBUSY_ITEMS_KEY)
    // 10.16.0: the Drafts rows the Outbox lists (rop/ops/message.ts outboxRows)
    : node.special === 'outbox' ? logon.outbox?.size ?? 0 : 0));
  bag.set(Tag.ContentUnreadCount, node.record?.unreadCount ?? 0);
  bag.set(Tag.AssociatedContentCount, view.associatedCount(node.counter));
  bag.set(Tag.Subfolders, children.length > 0);
  bag.set(Tag.FolderChildCount, children.length);
  bag.set(Tag.AttributeHidden, node.hidden);
  // 10.12: a calendar the logon may only read (READ share, read-only delegation) is a read-only folder
  const readOnly = mailbox.readOnly || node.calendar?.access === 'read';
  // a delegate writes the delegator's events but never creates, renames or deletes the calendars themselves
  const delegateCalendar = !!node.calendar && mailbox.kind === 'delegated';
  bag.set(Tag.Access, readOnly ? ACCESS_READ : delegateCalendar ? ACCESS_EDITOR : ACCESS_FULL);
  bag.set(Tag.AccessLevel, readOnly ? 0 : 1);
  bag.set(Tag.Rights, readOnly ? RIGHTS_READ_ONLY : delegateCalendar ? RIGHTS_EDITOR : RIGHTS_OWNER);
  bag.set(Tag.HierarchyChangeNumber, children.length);
  const commit = folderCommit(node);
  if (commit) {
    bag.set(Tag.LocalCommitTimeMax, commit.at);
    bag.set(Tag.DeletedCountTotal, commit.deleted);
  }
  // 10.16.4: what a cached-mode client reads beside them in its root hierarchy table
  if (node.watch) bag.set(Tag.HierRev, node.watch.hierRev);
  bag.set(Tag.FolderFlags, folderFlags(view, node));
  if (node.containerClass) bag.set(Tag.ContainerClass, node.containerClass);
  if (node.record) {
    bag.set(Tag.CreationTime, node.record.createdAt);
    bag.set(Tag.LastModificationTime, node.record.createdAt);
  }
  if (node.parentCounter !== null) {
    bag.set(Tag.ParentFolderId, makeId(node.parentCounter));
    bag.set(Tag.ParentEntryId, folderEntryId(guids, node.parentCounter));
    bag.set(Tag.ParentSourceKey, sourceKey(guids, node.parentCounter));
  }
  if (node.special === 'root' || node.role === 'inbox') {
    // Special folder entry IDs a desktop client reads from the root folder and the Inbox (MS-OXOSFLD).
    const fe = (c: bigint): Buffer => folderEntryId(guids, c);
    const drafts = view.role('drafts');
    if (drafts) bag.set(Tag.IpmDraftsEntryId, fe(drafts.counter));
    bag.set(Tag.IpmAppointmentEntryId, fe(SpecialCounter.Calendar));
    bag.set(Tag.IpmContactEntryId, fe(SpecialCounter.Contacts));
    bag.set(Tag.IpmJournalEntryId, fe(SpecialCounter.Journal));
    bag.set(Tag.IpmNoteEntryId, fe(SpecialCounter.Notes));
    bag.set(Tag.IpmTaskEntryId, fe(SpecialCounter.Tasks));
    const junk = view.role('junk');
    const none = Buffer.alloc(0);
    bag.set(Tag.AdditionalRenEntryIds, [none, none, none, none, junk ? fe(junk.counter) : none]);
    bag.set(Tag.RemindersOnlineEntryId, fe(SpecialCounter.Reminders));
    // What the client stored for the folders it created itself wins (store/folder-pointers.ts).
    for (const [t, v] of view.pointers) bag.set(t, v);
  }
  return bag;
}

/** Subject prefix ("RE: ", "FW: " …) and the normalized subject. */
export function splitSubject(subject: string): { prefix: string; normalized: string } {
  const m = /^((?:re|aw|fw|fwd|wg|tr|sv|vs|antw)\s*:\s*)/i.exec(subject);
  return m ? { prefix: m[1]!, normalized: subject.slice(m[1]!.length) } : { prefix: '', normalized: subject };
}

function messageFlags(flags: readonly string[], hasAttachments: boolean, ownStoreDraft: boolean): number {
  let v = 0;
  if (flags.includes('\\Seen')) v |= MessageFlag.Read;
  if (hasAttachments) v |= MessageFlag.HasAttach;
  if (flags.includes('\\Draft') || ownStoreDraft) v |= MessageFlag.Unsent;
  return v;
}

const ICON_UNREAD = 0xffffffff;
const ICON_READ = 0x00000100;
const ICON_REPLIED = 0x00000105;
const ICON_FORWARDED = 0x00000106;

function iconIndex(flags: readonly string[]): number {
  if (flags.includes('\\Answered')) return ICON_REPLIED;
  if (flags.includes('$Forwarded')) return ICON_FORWARDED;
  return flags.includes('\\Seen') ? ICON_READ : ICON_UNREAD;
}

/** Properties of a stored message that come from its row (contents tables, RopOpenMessage). */
export function messageSummaryBag(logon: LogonState, folderCounter: bigint, m: MessageSummary): PropertyBag {
  const { guids } = logon;
  const counter = messageCounter(m);
  const bag: PropertyBag = new Map();
  const { prefix, normalized } = splitSubject(m.subject);
  const senderName = m.fromName || m.fromAddr;
  bag.set(Tag.Mid, makeId(counter));
  bag.set(Tag.InstID, makeId(counter));
  bag.set(Tag.InstanceNum, 0);
  bag.set(Tag.RowType, 1);
  bag.set(Tag.FolderId, makeId(folderCounter));
  bag.set(Tag.ParentFolderId, makeId(folderCounter));
  bag.set(Tag.EntryId, messageEntryId(guids, folderCounter, counter));
  bag.set(Tag.ParentEntryId, folderEntryId(guids, folderCounter));
  bag.set(Tag.RecordKey, messageEntryId(guids, folderCounter, counter));
  bag.set(Tag.InstanceKey, objectKey('message-instance', m.id));
  bag.set(Tag.SearchKey, objectKey('message-search', m.messageIdHeader ?? m.id));
  const change = changeKey(guids, m.modSeq);
  bag.set(Tag.SourceKey, sourceKey(guids, counter));
  bag.set(Tag.ParentSourceKey, sourceKey(guids, folderCounter));
  bag.set(Tag.ChangeKey, change);
  bag.set(Tag.PredecessorChangeList, downloadPcl(guids, m));
  bag.set(Tag.ChangeNumber, changeNumberId(m.modSeq));
  bag.set(Tag.ObjectType, ObjectType.Message);
  // 10.12: an appointment moved to Deleted Items stays one (objects/deleted-appointment.ts)
  bag.set(Tag.MessageClass, m.flags.includes(DELETED_APPOINTMENT_FLAG) ? 'IPM.Appointment' : 'IPM.Note');
  bag.set(Tag.Subject, m.subject);
  bag.set(Tag.SubjectPrefix, prefix);
  bag.set(Tag.NormalizedSubject, normalized);
  bag.set(Tag.ConversationTopic, normalized);
  bag.set(Tag.MessageFlags, messageFlags(m.flags, m.hasAttachments, false));
  bag.set(Tag.Read, m.flags.includes('\\Seen'));
  bag.set(Tag.HasAttachments, m.hasAttachments);
  bag.set(Tag.MessageSize, m.rawSize);
  bag.set(Tag.MessageSizeExtended, BigInt(m.rawSize));
  bag.set(Tag.MessageDeliveryTime, m.createdAt);
  bag.set(Tag.ClientSubmitTime, m.date);
  bag.set(Tag.CreationTime, m.createdAt);
  bag.set(Tag.LastModificationTime, m.createdAt);
  bag.set(Tag.SenderName, senderName);
  bag.set(Tag.SenderEmailAddress, m.fromAddr);
  bag.set(Tag.SenderAddressType, 'SMTP');
  bag.set(Tag.SenderSmtpAddress, m.fromAddr);
  bag.set(Tag.SentRepresentingName, senderName);
  bag.set(Tag.SentRepresentingEmailAddress, m.fromAddr);
  bag.set(Tag.SentRepresentingAddressType, 'SMTP');
  bag.set(Tag.SentRepresentingSmtpAddress, m.fromAddr);
  // A reply addresses the sender through these; without them the client has only the name.
  if (m.fromAddr) {
    const entryId = oneOffEntryId(senderName, m.fromAddr);
    const searchKey = smtpSearchKey(m.fromAddr);
    bag.set(Tag.SenderEntryId, entryId);
    bag.set(Tag.SentRepresentingEntryId, entryId);
    bag.set(Tag.SenderSearchKey, searchKey);
    bag.set(Tag.SentRepresentingSearchKey, searchKey);
  }
  bag.set(Tag.DisplayTo, m.toAddrs.join('; '));
  bag.set(Tag.DisplayCc, m.ccAddrs.join('; '));
  bag.set(Tag.Importance, 1);
  bag.set(Tag.Priority, 0);
  bag.set(Tag.Sensitivity, 0);
  bag.set(Tag.IconIndex, iconIndex(m.flags));
  if (m.messageIdHeader) bag.set(Tag.InternetMessageId, m.messageIdHeader);
  if (m.inReplyTo) bag.set(Tag.InReplyToId, m.inReplyTo);
  return bag;
}

/** MS-OXCDATA 2.2.5.1 ProviderUID of a One-Off EntryID. */
const ONE_OFF_PROVIDER = Buffer.from('812b1fa4bea310199d6e00dd010f5402', 'hex');
/** M (pure MIME) | U (Unicode strings) | L (no address book lookup), in the spec's bit order (big-endian). */
const ONE_OFF_FLAGS = 0x0100 | 0x0080 | 0x0010;

/** One-Off EntryID of an SMTP recipient (MS-OXCDATA 2.2.5.1). */
export function oneOffEntryId(displayName: string, address: string): Buffer {
  const z = (s: string): Buffer => Buffer.from(`${s}\u0000`, 'utf16le');
  const head = Buffer.alloc(24);
  ONE_OFF_PROVIDER.copy(head, 4); // Flags 0, ProviderUID, Version 0
  head.writeUInt16BE(ONE_OFF_FLAGS, 22);
  return Buffer.concat([head, z(displayName || address), z('SMTP'), z(address)]);
}

/** Search key "ADDRTYPE:ADDRESS" in upper case, null-terminated. */
export function smtpSearchKey(address: string): Buffer {
  return Buffer.from(`SMTP:${address.toUpperCase()}\u0000`, 'latin1');
}

const NATIVE_BODY_PLAIN = 1;
const NATIVE_BODY_HTML = 3;
const CODEPAGE_UTF8 = 65001;

/** Adds the content properties (bodies) of a loaded message. */
export function applyContent(bag: PropertyBag, content: MessageContent): void {
  bag.set(Tag.Body, content.bodyText);
  if (content.bodyHtml) {
    bag.set(Tag.Html, Buffer.from(content.bodyHtml, 'utf8'));
    bag.set(Tag.InternetCodepage, CODEPAGE_UTF8);
  }
  bag.set(Tag.NativeBody, content.bodyHtml ? NATIVE_BODY_HTML : NATIVE_BODY_PLAIN);
  if (content.bccAddrs.length > 0) bag.set(Tag.DisplayBcc, content.bccAddrs.join('; '));
}

/** 10.16.0: the Message-ID of a new mail message (ASCII domain: a MIME build and parse gives back exactly this string). */
export function newMessageId(email: string): string {
  return `<${randomUUID()}@${domainToASCII(email.slice(email.lastIndexOf('@') + 1)) || 'localhost'}>`;
}

/**
 * Properties of a new message created by the client (RopCreateMessage, MS-OXCMSG 3.2.5.2).
 * 10.16.0: a mail message (`messageId`: its newMessageId; not for appointments or folder-associated
 * messages) also gets its keys at once — a client reads them before the first save:
 *  - PidTagSearchKey, server generated (MS-OXCMSG 3.2.5.2). It must not change (MS-OXCPRPT 2.2.1.9:
 *    even a copy keeps it), so it is derived like a stored message's (messageSummaryBag) from the
 *    Message-ID the message is stored and sent with (MessageState.messageId, rop/ops/compose.ts);
 *  - PidTagChangeKey, which every Message object has (MS-OXCMSG 2.2.1.1): a provisional XID of the
 *    session counter (MS-OXCFXICS 2.2.1.2.7) until a save assigns the stored version's.
 */
export function newMessageBag(logon: LogonState, folderCounter: bigint, counter: bigint, now: Date, messageId?: string): PropertyBag {
  const bag: PropertyBag = new Map();
  bag.set(Tag.MessageClass, 'IPM.Note');
  bag.set(Tag.MessageFlags, MessageFlag.Unsent | MessageFlag.Read);
  bag.set(Tag.FolderId, makeId(folderCounter));
  bag.set(Tag.ParentFolderId, makeId(folderCounter));
  bag.set(Tag.ParentEntryId, folderEntryId(logon.guids, folderCounter));
  bag.set(Tag.ObjectType, ObjectType.Message);
  bag.set(Tag.Importance, 1);
  bag.set(Tag.CreationTime, now);
  bag.set(Tag.LastModificationTime, now);
  bag.set(Tag.Mid, makeId(counter));
  if (messageId !== undefined) {
    bag.set(Tag.SearchKey, objectKey('message-search', messageId));
    const change = changeKey(logon.guids, counter);
    bag.set(Tag.ChangeKey, change);
    bag.set(Tag.PredecessorChangeList, predecessorChangeList(change));
    bag.set(Tag.Sensitivity, 0);
  }
  return bag;
}

export function recipientsFromRow(m: MessageSummary, content: MessageContent | null): RecipientState[] {
  const list: RecipientState[] = [];
  const add = (type: number, addrs: readonly string[]): void => {
    for (const email of addrs) list.push({ rowId: list.length, type, displayName: email, email, props: new Map() });
  };
  add(RecipientKind.To, m.toAddrs);
  add(RecipientKind.Cc, m.ccAddrs);
  if (content) add(RecipientKind.Bcc, content.bccAddrs);
  return list;
}

function extensionOf(filename: string): string {
  const i = filename.lastIndexOf('.');
  return i > 0 ? filename.slice(i) : '';
}

const ATTACH_BY_VALUE = 1;
const RENDERING_POSITION_NONE = 0xffffffff;

export function attachmentBag(num: number, record: AttachmentRecord): PropertyBag {
  const bag: PropertyBag = new Map();
  bag.set(Tag.AttachNumber, num);
  bag.set(Tag.AttachMethod, ATTACH_BY_VALUE);
  bag.set(Tag.AttachLongFilename, record.filename);
  bag.set(Tag.AttachFilename, record.filename);
  bag.set(Tag.AttachExtension, extensionOf(record.filename));
  bag.set(Tag.DisplayName, record.filename);
  bag.set(Tag.AttachMimeTag, record.mimeType);
  bag.set(Tag.AttachSize, record.size);
  bag.set(Tag.RenderingPosition, RENDERING_POSITION_NONE);
  bag.set(Tag.ObjectType, ObjectType.Attachment);
  bag.set(Tag.RecordKey, objectKey('attachment', record.id));
  bag.set(Tag.AttachmentHidden, record.inline && !!record.contentId);
  if (record.contentId) bag.set(Tag.AttachContentId, record.contentId);
  return bag;
}

export function newAttachment(num: number): AttachmentState {
  const props: PropertyBag = new Map();
  props.set(Tag.AttachNumber, num);
  props.set(Tag.AttachMethod, ATTACH_BY_VALUE);
  props.set(Tag.ObjectType, ObjectType.Attachment);
  props.set(Tag.RenderingPosition, RENDERING_POSITION_NONE);
  return { num, props, record: null, data: null, saved: false };
}
