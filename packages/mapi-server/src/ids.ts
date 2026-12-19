/**
 * MAPI identifiers for CoreMail objects.
 *
 * Folder and message IDs (MS-OXCDATA 2.2.1.1/2.2.1.2) are 8 bytes: a 2-byte
 * replica ID (little-endian) followed by a 6-byte global counter (big-endian);
 * on the wire they are read as one little-endian 64-bit value. Every mailbox
 * uses replica ID 1.
 *
 *  - Special folders without a database row: fixed counters 1..17.
 *  - Database folders: 0x8000_0000_0000 | 47 bits of sha256(folder id) — stable
 *    across sessions and server restarts, collision-free in practice.
 *  - Messages: the message UID (mailbox-wide counter of the message store); a
 *    move gives a new UID, which MAPI also treats as a new message ID. Messages
 *    are always addressed within their folder, so even legacy duplicate UIDs in
 *    different folders stay unambiguous.
 *  - Unsaved new messages: counters from 0x7F00_0000_0000 per session.
 *  - 10.11: own calendars: the default one is the Calendar folder (counter 11),
 *    every other one a subfolder of it with 0x8000_0000_0000 | 47 bits of
 *    sha256(calendar id) (own label, so never equal to a mail folder's counter).
 *  - 10.11: appointments (calendar events): 0x7F80_0000_0000 | 39 bits of
 *    sha256(event id) — the upper half of the session-draft range, which a
 *    session never counts up to. A collision within the mailbox is resolved in
 *    creation order (appointmentCounters).
 *
 * EntryIDs (MS-OXCDATA 2.2.4): ProviderUID = the mailbox GUID, the database GUID
 * = the replica GUID; both are derived from the mailbox id.
 */
import { createHash } from 'node:crypto';
import { BufferReader } from './wire/reader.js';
import { BufferWriter } from './wire/writer.js';

export const REPLID = 0x0001;

export const SpecialCounter = {
  Root: 1n,
  DeferredAction: 2n,
  SpoolerQueue: 3n,
  IpmSubtree: 4n,
  Outbox: 5n,
  CommonViews: 6n,
  Schedule: 7n,
  Finder: 8n,
  Views: 9n,
  Shortcuts: 10n,
  // 10.10.18: the folders a desktop client needs at start (MS-OXOSFLD); no content yet.
  Calendar: 11n,
  Contacts: 12n,
  Journal: 13n,
  Notes: 14n,
  Tasks: 15n,
  /** Search folder below Finder (PidTagRemindersOnlineEntryId); empty until items have reminders. */
  Reminders: 16n,
  /** 10.14.0: the delegate data folder "Freebusy Data" below Root (MS-OXODLGT 2.2.1): holds the Delegate Information object. */
  FreebusyData: 17n,
} as const;

/** Highest counter of a special folder. */
export const LAST_SPECIAL_COUNTER = SpecialCounter.FreebusyData;

/**
 * 10.14.0: the folder key under which the FAI store (objects/associated.ts) keeps the normal messages
 * of Freebusy Data. No folder has it (folders: specials 1…17, client IDs from 2^32, database rows from
 * 2^47), so no FAI path (associated table, PidTagAssociatedContentCount, ICS FAI rows) sees them.
 */
export const FREEBUSY_ITEMS_KEY = 0xfb00_0011n;

const DB_FOLDER_BIT = 0x8000_0000_0000n;
const COUNTER_MASK = 0xffff_ffff_ffffn;
export const DRAFT_COUNTER_BASE = 0x7f00_0000_0000n;

/** The 64-bit ID value of a global counter (replica ID 1). */
export function makeId(globcnt: bigint): bigint {
  const b = Buffer.alloc(8);
  b.writeUInt16LE(REPLID, 0);
  b.writeUIntBE(Number(globcnt & COUNTER_MASK), 2, 6);
  return b.readBigUInt64LE(0);
}

export function globcntOf(id: bigint): bigint {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt.asUintN(64, id));
  return BigInt(b.readUIntBE(2, 6));
}

export function replidOf(id: bigint): number {
  return Number(BigInt.asUintN(64, id) & 0xffffn);
}

export function folderCounterForRow(folderId: string): bigint {
  const h = createHash('sha256').update(`mapi-folder:${folderId}`).digest();
  return DB_FOLDER_BIT | (BigInt(h.readUIntBE(0, 6)) & (DB_FOLDER_BIT - 1n));
}

export function calendarFolderCounter(calendarId: string): bigint {
  const h = createHash('sha256').update(`mapi-calendar:${calendarId}`).digest();
  return DB_FOLDER_BIT | (BigInt(h.readUIntBE(0, 6)) & (DB_FOLDER_BIT - 1n));
}

export const APPOINTMENT_COUNTER_BASE = 0x7f80_0000_0000n;
const APPOINTMENT_MASK = 0x7f_ffff_ffffn;

function appointmentHash(key: string): bigint {
  const h = createHash('sha256').update(`mapi-appointment:${key}`).digest();
  return APPOINTMENT_COUNTER_BASE | (BigInt(h.readUIntBE(0, 5)) & APPOINTMENT_MASK);
}

/** The appointment IDs the server assigns (the deletion scope of a calendar folder's download). */
export const APPOINTMENT_COUNTER_RANGE = { low: APPOINTMENT_COUNTER_BASE, high: APPOINTMENT_COUNTER_BASE | APPOINTMENT_MASK } as const;

export function isAppointmentCounter(counter: bigint): boolean {
  return counter >= APPOINTMENT_COUNTER_BASE && counter <= (APPOINTMENT_COUNTER_BASE | APPOINTMENT_MASK);
}

/**
 * Message counters of the events of a mailbox, given in creation order (createdAt,
 * id): an event a desktop client created keeps the client's ID; the others hash their
 * calendar and id (a move is a new ID, like a moved mail's new UID); the first event
 * keeps its hash, a later one that collides takes the hash of `<key>#<n>`. shortcut: deleting the earlier of two colliding events changes the
 * later one's ID (a client sees it as deleted and new); at 2^39 values practically
 * never — persist counters if a mailbox ever shows it.
 */
export function appointmentCounters(events: ReadonlyArray<{ id: string; calendarId: string; clientId: bigint | null }>): Map<string, bigint> {
  const taken = new Set<bigint>();
  const out = new Map<string, bigint>();
  for (const { id, calendarId, clientId } of events) {
    if (clientId !== null) { out.set(id, clientId); continue; }
    const key = `${calendarId}/${id}`;
    let c = appointmentHash(key);
    for (let n = 1; taken.has(c); n++) c = appointmentHash(`${key}#${n}`);
    taken.add(c);
    out.set(id, c);
  }
  return out;
}

/**
 * 10.16.0: contacts (the Contacts folder, objects/contact.ts) take the top quarter of the
 * session draft range: sha256 of the contact id in 38 bits (drafts count up from
 * DRAFT_COUNTER_BASE, one per created message of a session, far below).
 */
export const CONTACT_COUNTER_BASE = 0x7f40_0000_0000n;
const CONTACT_MASK = 0x3f_ffff_ffffn;

function contactHash(key: string): bigint {
  const h = createHash('sha256').update(`mapi-contact:${key}`).digest();
  return CONTACT_COUNTER_BASE | (BigInt(h.readUIntBE(0, 5)) & CONTACT_MASK);
}

/** The contact IDs the server assigns (the deletion scope of the Contacts folder's download). */
export const CONTACT_COUNTER_RANGE = { low: CONTACT_COUNTER_BASE, high: CONTACT_COUNTER_BASE | CONTACT_MASK } as const;

/**
 * Message counters of a user's contacts in creation order: the rules of appointmentCounters.
 * `taken`: the derived counters of the contacts before these (contacts added later continue it).
 */
export function contactCounters(contacts: ReadonlyArray<{ id: string; clientId: bigint | null }>, taken = new Set<bigint>()): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const { id, clientId } of contacts) {
    if (clientId !== null) { out.set(id, clientId); continue; }
    let c = contactHash(id);
    for (let n = 1; taken.has(c); n++) c = contactHash(`${id}#${n}`);
    taken.add(c);
    out.set(id, c);
  }
  return out;
}

function guidFrom(label: string, mailboxId: string): Buffer {
  return createHash('sha256').update(`${label}:${mailboxId}`).digest().subarray(0, 16);
}

export function mailboxGuid(mailboxId: string): Buffer { return guidFrom('mapi-mailbox', mailboxId); }
export function replicaGuid(mailboxId: string): Buffer { return guidFrom('mapi-replica', mailboxId); }

function counterBytes(globcnt: bigint): Buffer {
  const b = Buffer.alloc(6);
  b.writeUIntBE(Number(globcnt & COUNTER_MASK), 0, 6);
  return b;
}

const EITLT_PRIVATE_FOLDER = 0x0001;
const EITLT_PRIVATE_MESSAGE = 0x0007;

export interface StoreGuids { mailbox: Buffer; replica: Buffer }

export function storeGuids(mailboxId: string): StoreGuids {
  return { mailbox: mailboxGuid(mailboxId), replica: replicaGuid(mailboxId) };
}

/** Folder EntryID (46 bytes, MS-OXCDATA 2.2.4.1). */
export function folderEntryId(g: StoreGuids, folderCounter: bigint): Buffer {
  return new BufferWriter(46)
    .u32(0).bytes(g.mailbox).u16(EITLT_PRIVATE_FOLDER).bytes(g.replica).bytes(counterBytes(folderCounter)).u16(0)
    .toBuffer();
}

/** Message EntryID (70 bytes, MS-OXCDATA 2.2.4.2). */
export function messageEntryId(g: StoreGuids, folderCounter: bigint, messageCounter: bigint): Buffer {
  return new BufferWriter(70)
    .u32(0).bytes(g.mailbox).u16(EITLT_PRIVATE_MESSAGE)
    .bytes(g.replica).bytes(counterBytes(folderCounter)).u16(0)
    .bytes(g.replica).bytes(counterBytes(messageCounter)).u16(0)
    .toBuffer();
}

export type ParsedEntryId =
  | { kind: 'folder'; folder: bigint }
  | { kind: 'message'; folder: bigint; message: bigint };

/** Parses a folder/message EntryID of this store; null for anything else. */
export function parseEntryId(g: StoreGuids, entryId: Buffer): ParsedEntryId | null {
  if (entryId.length !== 46 && entryId.length !== 70) return null;
  const r = new BufferReader(entryId);
  r.u32();
  if (!r.bytes(16).equals(g.mailbox)) return null;
  const type = r.u16();
  const readCounter = (): bigint | null => {
    if (!r.bytes(16).equals(g.replica)) return null;
    const c = BigInt(r.bytes(6).readUIntBE(0, 6));
    r.u16();
    return c;
  };
  const folder = readCounter();
  if (folder === null) return null;
  if (type === EITLT_PRIVATE_FOLDER && entryId.length === 46) return { kind: 'folder', folder };
  if (type !== EITLT_PRIVATE_MESSAGE || entryId.length !== 70) return null;
  const message = readCounter();
  return message === null ? null : { kind: 'message', folder, message };
}

/** GUID_NSPI, the provider UID of permanent address book EntryIDs. */
export const ADDRESS_BOOK_PROVIDER = Buffer.from('dca740c8c042101ab4b908002b2fe182', 'hex');

/**
 * Permanent address book EntryID (MS-OXCDATA 2.2.5.2, MS-OXNSPI 2.2.9.3) of a
 * directory object (X500 DN): flags 0, GUID_NSPI, version 1, display type, DN.
 */
export function addressBookEntryId(legacyDn: string, displayType = 0): Buffer {
  return new BufferWriter(32 + legacyDn.length)
    .u32(0).bytes(ADDRESS_BOOK_PROVIDER).u32(1).u32(displayType).asciiZ(legacyDn, 'ascii')
    .toBuffer();
}

/** Stable 16-byte keys (PidTagRecordKey / PidTagInstanceKey / PidTagSearchKey). */
export function objectKey(label: string, id: string): Buffer {
  return createHash('sha256').update(`${label}:${id}`).digest().subarray(0, 16);
}
