/**
 * 9.5: the address objects of the default address book — contacts and contact
 * groups (`KIND:group` / `X-ADDRESSBOOKSERVER-KIND:group`) share one resource
 * namespace (`<id>.vcf`). Data access for the CardDAV handlers; every write
 * derives its columns through the storage contact / group mapping.
 */
import {
  prisma, announceUserEvent, davContactCollection, davTombstoneMax, deleteWithTombstones, contactGroupColumnsFromVcard, contactGroupData, createContactRow, deleteContactRow, updateContactRow,
  detachCardFromGroups, findContactUidOwner, isGroupVcard, membersFromJson, StaleWriteError, vcardUidKey,
} from '@coremail/storage';
import { collectionTag, newest } from '../dav-utils.js';

export type AddressObjectKind = 'contact' | 'group';
export type AddressObject = { kind: AddressObjectKind; id: string; vcardData: string; updatedAt: Date };
export type AddressObjectRef = { kind: AddressObjectKind; id: string; userId: string; updatedAt: Date };

const DATA = { id: true, vcardData: true, updatedAt: true } as const;
const REF = { id: true, userId: true, updatedAt: true } as const;

export const kindOfVcard = (vcard: string): AddressObjectKind => (isGroupVcard(vcard) ? 'group' : 'contact');

/** CTag / sync-token of the default address book: object count + newest change or deletion (contacts and groups). */
export async function addressbookTag(userId: string): Promise<string> {
  const [c, g, deleted] = await Promise.all([
    prisma.contact.aggregate({ where: { userId }, _count: { _all: true }, _max: { updatedAt: true } }),
    prisma.contactGroup.aggregate({ where: { userId }, _count: { _all: true }, _max: { updatedAt: true } }),
    davTombstoneMax([davContactCollection(userId)], true),
  ]);
  return collectionTag(c._count._all + g._count._all, newest(c._max.updatedAt, g._max.updatedAt, deleted.get(davContactCollection(userId))));
}

/** Every address object of the user (optionally only the given resource ids, or those changed after `since`). */
export async function listAddressObjects(userId: string, ids?: string[], since?: Date): Promise<AddressObject[]> {
  const where = { userId, ...(ids ? { id: { in: ids } } : {}), ...(since ? { updatedAt: { gt: since } } : {}) };
  const [contacts, groups] = await Promise.all([
    prisma.contact.findMany({ where, select: DATA }),
    prisma.contactGroup.findMany({ where, select: DATA }),
  ]);
  return [
    ...contacts.map((c) => ({ kind: 'contact' as const, ...c })),
    ...groups.map((g) => ({ kind: 'group' as const, ...g })),
  ];
}

/** One address object of the user (null when absent). */
export async function findAddressObject(userId: string, id: string): Promise<AddressObject | null> {
  const c = await prisma.contact.findFirst({ where: { id, userId }, select: DATA });
  if (c) return { kind: 'contact', ...c };
  const g = await prisma.contactGroup.findFirst({ where: { id, userId }, select: DATA });
  return g ? { kind: 'group', ...g } : null;
}

/** The object with this resource id, whoever owns it (resource names are global). */
export async function findAnyObject(id: string): Promise<AddressObjectRef | null> {
  const c = await prisma.contact.findFirst({ where: { id }, select: REF });
  if (c) return { kind: 'contact', ...c };
  const g = await prisma.contactGroup.findFirst({ where: { id }, select: REF });
  return g ? { kind: 'group', ...g } : null;
}

/** Resource id of another object of the user that already uses `uid` (null when unique). */
export function findUidOwner(userId: string, uid: string, selfId: string): Promise<string | null> {
  return findContactUidOwner(userId, uid, selfId);
}

export type PutOutcome =
  | { status: 'created' | 'updated'; id: string; updatedAt: Date }
  | { status: 'kindChanged' }
  /** 10.24.8: the object changed or vanished since `existing` was read (nothing written) */
  | { status: 'stale' };

/**
 * Store a client vCard as contact or group (create or replace an object of the same user).
 * 10.24.8: a replace writes only the version of `existing` (the one the precondition was checked on).
 */
export async function putAddressObject(userId: string, id: string, vcardData: string, existing: AddressObjectRef | null): Promise<PutOutcome> {
  const kind = kindOfVcard(vcardData);
  // A resource keeps its kind: a contact never silently turns into a group (or back)
  if (existing && existing.kind !== kind) return { status: 'kindChanged' };

  let saved: { id: string; updatedAt: Date };
  if (kind === 'group') {
    const previous = existing
      ? membersFromJson((await prisma.contactGroup.findFirst({ where: { id }, select: { members: true } }))?.members)
      : [];
    const data = contactGroupData(contactGroupColumnsFromVcard(vcardData, previous)!);
    if (existing) {
      // one transaction: the ETag returned is the one this write produced
      const row = await prisma.$transaction(async (tx) => {
        const won = await tx.contactGroup.updateMany({ where: { id, userId, updatedAt: existing.updatedAt }, data });
        return won.count === 0 ? null : tx.contactGroup.findFirst({ where: { id }, select: { id: true, updatedAt: true } });
      });
      if (!row) return { status: 'stale' };
      saved = row;
    } else {
      saved = await prisma.contactGroup.create({ data: { id, userId, ...data }, select: { id: true, updatedAt: true } });
    }
  } else if (existing) {
    try {
      saved = await updateContactRow(id, vcardData, undefined, existing.updatedAt);
    } catch (err) {
      if (err instanceof StaleWriteError) return { status: 'stale' };
      throw err;
    }
  } else {
    saved = await createContactRow(userId, vcardData, id);
  }
  announceUserEvent(userId, { type: 'contacts', action: existing ? 'update' : 'create', ids: [id] });
  // (the contact writer returns the whole row: only its id and version leave this function)
  return { status: existing ? 'updated' : 'created', id: saved.id, updatedAt: saved.updatedAt };
}

/**
 * Delete an address object; a deleted card also leaves every group it was a member of.
 * 10.24.8: only the version of `obj` (the one the precondition was checked on) — false when it
 * changed or vanished meanwhile (nothing deleted).
 */
export async function deleteAddressObject(userId: string, obj: AddressObject): Promise<boolean> {
  let changedGroups: string[];
  try {
    if (obj.kind === 'group') {
      await deleteWithTombstones(davContactCollection(userId), [obj.id], false, async (tx) => {
        const gone = await tx.contactGroup.deleteMany({ where: { id: obj.id, userId, updatedAt: obj.updatedAt } });
        if (gone.count === 0) throw new StaleWriteError(); // rolls the tombstone back
      });
      changedGroups = await detachCardFromGroups(userId, vcardUidKey(obj.vcardData));
    } else {
      changedGroups = await deleteContactRow(userId, obj, obj.updatedAt);
    }
  } catch (err) {
    if (err instanceof StaleWriteError) return false;
    throw err;
  }
  announceUserEvent(userId, { type: 'contacts', action: 'delete', ids: [obj.id] });
  if (changedGroups.length) announceUserEvent(userId, { type: 'contacts', action: 'update', ids: changedGroups });
  return true;
}
