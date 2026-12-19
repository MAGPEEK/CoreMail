/**
 * 10.16.0: the contacts of the Contacts folder (objects/contact.ts) — message IDs, opening, the
 * table rows and the writes. A logon shows the address book of its mailbox's user (store
 * ContactBook: own logon, or a delegated one read-only or writable like the delegation; a shared
 * mailbox has none). Every write goes through the storage contact writer (MailStore createContact
 * / updateContact / deleteContacts), which keeps the vCard, the derived columns and the change
 * number together and announces the change to the user's other clients.
 */
import { Ec, RopError } from '../codes.js';
import { assertWritable, type RopContext } from '../context.js';
import { contactCounters, makeId } from '../../ids.js';
import { setProperty, stringProp, type PropertyBag } from '../../props/bag.js';
import { MessageFlag, Tag, propIdOf } from '../../props/tags.js';
import { CONTACT_CLASS, contactOf, contactVcardOf, isContactClass } from '../../objects/contact.js';
import type { FolderNode } from '../../objects/mailbox-view.js';
import type { LogonState, MessageState } from '../../objects/state.js';
import { MailboxFullError, type ContactBook, type ContactRecord, type MailStore } from '../../store/types.js';
import { refreshView } from './common.js';
import { adoptOrReplace } from './sync-import.js';
import { adoptStored, importSaved, messageBagWithRecipients, objectImportOf } from './message.js';

/** The largest vCard a MAPI save stores: the CardDAV limit (caldav-server body.ts DAV_OBJECT_BODY_LIMIT). */
export const MAX_CONTACT_VCARD_BYTES = 10 * 1024 * 1024;

/** The contacts of a logon's address book: contact id → message counter in creation order, and back. */
export interface ContactIndex { byId: ReadonlyMap<string, bigint>; byCounter: ReadonlyMap<bigint, string> }

interface CachedIndex { book: ContactBook; byId: Map<string, bigint>; byCounter: Map<bigint, string>; taken: Set<bigint>; adopted: number }
const indexes = new WeakMap<LogonState, CachedIndex>();
const NO_CONTACTS: ContactIndex = { byId: new Map(), byCounter: new Map() };

function indexOf(book: ContactBook, keys: ReadonlyArray<{ id: string; clientId: bigint | null }>): CachedIndex {
  const taken = new Set<bigint>();
  const byId = contactCounters(keys, taken);
  return { book, byId, byCounter: new Map([...byId].map(([id, c]) => [c, id])), taken, adopted: keys.filter((k) => k.clientId !== null).length };
}

/**
 * The logon's contact index, kept per logon so that opening, saving and uploading a contact do not
 * read every contact again: it stays while the address book's count, newest contact and adopted
 * client IDs are unchanged (another writer's change of a contact keeps every ID); contacts created
 * since are added to it; anything else (a deletion, a client ID adopted later) reads every key again.
 */
export async function contactItems(store: MailStore, logon: LogonState): Promise<ContactIndex> {
  const book = await store.contactBook(logon.mailbox);
  if (!book) { indexes.delete(logon); return NO_CONTACTS; }
  const index = indexes.get(logon);
  if (index && book.count === index.book.count && book.newest === index.book.newest && book.adopted === index.book.adopted) return index;
  if (index && book.newest > index.book.newest) {
    // shortcut: a new contact with the same createdAt ms as the newest known one and a lower id is put after it (a full read sorts it before); this matters only on a 38-bit hash collision.
    const added = (await store.contactKeys(logon.mailbox, new Date(index.book.newest))).filter((k) => !index.byId.has(k.id));
    const adopted = added.filter((k) => k.clientId !== null).length;
    if (index.byId.size + added.length === book.count && index.adopted + adopted === book.adopted) {
      for (const [id, c] of contactCounters(added, index.taken)) { index.byId.set(id, c); index.byCounter.set(c, id); }
      index.adopted += adopted;
      index.book = book;
      return index;
    }
  }
  const fresh = indexOf(book, await store.contactKeys(logon.mailbox));
  indexes.set(logon, fresh);
  return fresh;
}

/** The contact of a message counter (null: none). */
export async function findContact(store: MailStore, logon: LogonState, counter: bigint): Promise<ContactRecord | null> {
  const id = (await contactItems(store, logon)).byCounter.get(counter);
  return id ? (await store.contacts(logon.mailbox, [id]))[0] ?? null : null;
}

/** Contact ids of message counters (unknown ones are left out). */
async function contactIdsOf(store: MailStore, logon: LogonState, counters: readonly bigint[]): Promise<string[]> {
  const { byCounter } = await contactItems(store, logon);
  return counters.flatMap((c) => byCounter.get(c) ?? []);
}

const quotaError = (err: unknown): never => {
  throw err instanceof MailboxFullError ? new RopError(Ec.QuotaExceeded, err.message) : err;
};

/** The vCard a save stores, within MAX_CONTACT_VCARD_BYTES. */
function sized(vcard: string): string {
  if (Buffer.byteLength(vcard, 'utf8') > MAX_CONTACT_VCARD_BYTES) throw new RopError(Ec.QuotaExceeded, `contact over ${MAX_CONTACT_VCARD_BYTES} bytes`);
  return vcard;
}

export function assertContactsWritable(logon: LogonState, book: ContactBook | undefined): asserts book is ContactBook {
  assertWritable(logon);
  if (!book || book.access !== 'write') throw new RopError(Ec.AccessDenied, 'the contacts are read-only for this account');
}

const writable = (logon: LogonState, book: ContactBook): boolean => !logon.mailbox.readOnly && book.access === 'write';

function contactMessage(logon: LogonState, node: FolderNode, counter: bigint, record: ContactRecord, readOnly: boolean): MessageState {
  const props = contactOf(logon, node.counter, counter, record);
  return {
    folderCounter: node.counter, counter, summary: null, props, recipients: [], attachments: [], nextAttachNum: 0,
    readOnly, contentLoaded: true, submitted: false, associated: false, imported: null,
    contact: { id: record.id, base: new Map(props) },
  };
}

/** RopOpenMessage: fills the contacts among `counters` into the empty slots of `out`. */
export async function openContacts(
  store: MailStore, logon: LogonState, node: FolderNode, counters: readonly bigint[], out: Array<MessageState | null>, readOnly: boolean,
): Promise<void> {
  const book = node.contacts;
  const wanted = counters.flatMap((c, i) => (out[i] ? [] : [c]));
  if (!book || wanted.length === 0) return;
  const { byCounter } = await contactItems(store, logon);
  const records = new Map((await store.contacts(logon.mailbox, wanted.flatMap((c) => byCounter.get(c) ?? []))).map((r) => [r.id, r]));
  counters.forEach((c, i) => {
    const id = out[i] ? undefined : byCounter.get(c);
    const record = id === undefined ? undefined : records.get(id);
    if (record) out[i] = contactMessage(logon, node, c, record, readOnly || !writable(logon, book));
  });
}

/** The contents table rows of the Contacts folder (a row has what the opened contact has). */
export async function contactTableRows(store: MailStore, logon: LogonState, node: FolderNode): Promise<PropertyBag[]> {
  const book = node.contacts!;
  const { byId } = await contactItems(store, logon);
  const records = new Map((await store.contacts(logon.mailbox, [...byId.keys()])).map((r) => [r.id, r]));
  return [...byId].flatMap(([id, counter]) => {
    const record = records.get(id);
    return record ? [messageBagWithRecipients({ ...contactMessage(logon, node, counter, record, !writable(logon, book)), contentLoaded: true })] : [];
  });
}

/** RopCreateMessage in the Contacts folder: a new contact (IPM.Contact). */
export function startContact(logon: LogonState, book: ContactBook, message: MessageState): void {
  assertContactsWritable(logon, book);
  message.props.set(Tag.MessageClass, CONTACT_CLASS);
  message.props.set(Tag.MessageFlags, MessageFlag.Read);
  message.contact = { id: null, base: null };
}

/**
 * RopSaveChangesMessage of a contact: a new one is created, a stored one gets only what the
 * client changed since it was served (patched into its vCard; nothing changed: no write).
 */
export async function persistContact(ctx: RopContext, logon: LogonState, message: MessageState): Promise<void> {
  const c = message.contact!;
  const book = (await refreshView(ctx.store, logon)).special('contacts').contacts;
  assertContactsWritable(logon, book);
  const imp = objectImportOf(message);
  // contact groups (IPM.DistList) have no form in the address book: refused online; a cached-mode
  // upload is dropped (saved without a write), else the client would send it again on every sync
  if (!isContactClass(stringProp(message.props, Tag.MessageClass))) {
    if (imp) { message.imported = { kind: 'dropped' }; return; }
    throw new RopError(Ec.NotSupported, 'only contacts (IPM.Contact) are kept here');
  }
  const pcl = imp?.pcl ?? null;
  let id: string;
  let replaced = false;
  if (c.id === null) {
    const result = await ctx.store.createContact(logon.mailbox, sized(contactVcardOf(logon, null, message.props, null, imp !== null)!), pcl).catch(quotaError);
    if (!result.ok) throw new RopError(Ec.NotFound, `contact not created: ${result.reason}`);
    id = result.id;
    // an imported new contact keeps the client's ID when it may (MapiObject)
    if (imp?.clientId != null) replaced = !(await adoptOrReplace(ctx.store, logon.mailbox.mailboxId, { contactId: id }, imp.clientId));
  } else {
    const current = (await ctx.store.contacts(logon.mailbox, [c.id]))[0];
    if (!current) throw new RopError(Ec.NotFound, 'the contact was deleted');
    const vcard = contactVcardOf(logon, c.base, message.props, current.vcardData, imp !== null);
    if (vcard !== null) {
      const result = await ctx.store.updateContact(logon.mailbox, current.id, sized(vcard), pcl).catch(quotaError);
      if (!result.ok) throw new RopError(Ec.NotFound, 'the contact was deleted');
    }
    id = current.id;
  }
  const record = (await ctx.store.contacts(logon.mailbox, [id]))[0];
  const counter = (await contactItems(ctx.store, logon)).byId.get(id);
  if (!record || counter === undefined) throw new RopError(Ec.GeneralFailure, 'saved contact not visible');
  if (imp) importSaved(logon, message, imp, record.changeNumber, replaced);
  message.counter = counter;
  setProperty(message.props, Tag.Mid, makeId(counter));
  const stored = contactOf(logon, message.folderCounter, counter, record);
  adoptStored(message, stored);
  // and what the stored contact has beyond what the client set (computed e-mail display names, an empty body …)
  const have = new Set([...message.props.keys()].map(propIdOf));
  for (const [t, v] of stored) if (!have.has(propIdOf(t))) message.props.set(t, v);
  c.id = id;
  c.base = new Map(message.props);
}

/** Deletes contacts by message counter (unknown ones are ignored); returns how many were deleted. */
export async function deleteContactCounters(store: MailStore, logon: LogonState, node: FolderNode, counters: readonly bigint[]): Promise<number> {
  assertContactsWritable(logon, node.contacts);
  const ids = await contactIdsOf(store, logon, counters);
  return ids.length > 0 ? store.deleteContacts(logon.mailbox, ids) : 0;
}

/**
 * RopMoveCopyMessages / RopSynchronizationImportMessageMove out of the Contacts folder: a move to
 * Deleted Items deletes the contacts (the address book keeps no deleted contacts); any other move
 * or copy, and anything moved into the Contacts folder, is refused.
 */
export async function moveContacts(store: MailStore, logon: LogonState, source: FolderNode | undefined, dest: FolderNode | null, counters: readonly bigint[], copy: boolean): Promise<number> {
  if (!source?.contacts || dest?.role !== 'trash' || copy) throw new RopError(Ec.NotSupported, 'contacts move only to Deleted Items, which deletes them');
  return deleteContactCounters(store, logon, source, counters);
}
