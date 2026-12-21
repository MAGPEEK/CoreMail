/**
 * 9.5: the contact row writer. Every write of a `contacts` row — REST, CardDAV and
 * ActiveSync — stores the vCard (the source of truth) together with the columns
 * derived from it in one place (contactColumnsFromVcard); a deleted contact leaves
 * every contact group. Realtime announcements stay with the callers (the REST
 * middleware, the CardDAV handler, the ActiveSync class module, MAPI).
 * `mapi` (10.16.0, MAPI over HTTP): the write also gives the new version its change number
 * in the same transaction (contact-mapi.ts).
 */
import { prisma } from '../prisma/index.js';
import {
  applyContactCard, contactCardFromRow, contactColumnsFromVcard, vcardUidKey, type ContactRowFlat,
} from './contact-vcard.js';
import { contactRowData, detachCardFromGroups } from './contact-groups.js';
import { davContactCollection, deleteWithTombstones } from '../dav-tombstones.js';
import { writeContactChangeNumber, type ContactMapiWrite } from './contact-mapi.js';
import { StaleWriteError } from '../task-store.js';

/** Create a contact of `userId` from its vCard (`id`: a client-chosen resource id, CardDAV). */
export async function createContactRow(userId: string, vcardData: string, id?: string, mapi?: ContactMapiWrite) {
  const data = { ...(id ? { id } : {}), userId, vcardData, ...contactRowData(contactColumnsFromVcard(vcardData)) };
  if (!mapi) return prisma.contact.create({ data });
  return prisma.$transaction(async (tx) => {
    const row = await tx.contact.create({ data });
    await writeContactChangeNumber(tx, row.id, row.updatedAt, mapi);
    return row;
  });
}

/**
 * Replace the vCard of contact `id` (the derived columns follow).
 * 10.24.8: `expectedUpdatedAt` (CardDAV If-Match) writes only while the row still carries that
 * version — StaleWriteError (task-store.ts) otherwise, nothing written.
 */
export async function updateContactRow(id: string, vcardData: string, mapi?: ContactMapiWrite, expectedUpdatedAt?: Date) {
  const data = { vcardData, ...contactRowData(contactColumnsFromVcard(vcardData)) };
  if (!mapi && !expectedUpdatedAt) return prisma.contact.update({ where: { id }, data });
  return prisma.$transaction(async (tx) => {
    let row;
    if (expectedUpdatedAt) {
      const won = await tx.contact.updateMany({ where: { id, updatedAt: expectedUpdatedAt }, data });
      row = won.count === 0 ? null : await tx.contact.findFirst({ where: { id } });
      if (!row) throw new StaleWriteError();
    } else {
      row = await tx.contact.update({ where: { id }, data });
    }
    if (!mapi) return row;
    await writeContactChangeNumber(tx, row.id, row.updatedAt, mapi);
    return row;
  });
}

/**
 * Delete a contact of `userId`; it leaves every group. Returns the ids of the groups that changed.
 * 10.24.8: `expectedUpdatedAt` (CardDAV) deletes only that version — StaleWriteError otherwise.
 */
export async function deleteContactRow(
  userId: string, contact: { id: string; uid?: string; vcardData: string }, expectedUpdatedAt?: Date,
): Promise<string[]> {
  await deleteWithTombstones(davContactCollection(userId), [contact.id], false, async (tx) => {
    if (!expectedUpdatedAt) return tx.contact.delete({ where: { id: contact.id } });
    const gone = await tx.contact.deleteMany({ where: { id: contact.id, updatedAt: expectedUpdatedAt } });
    if (gone.count === 0) throw new StaleWriteError(); // rolls the tombstone back
    return gone;
  });
  return detachCardFromGroups(userId, contact.uid || vcardUidKey(contact.vcardData));
}

/**
 * UID of a contact as a group member references it. A contact without a UID
 * (created before 7.1) gets one written into its vCard; a pre-9.5 row gets
 * its `uid` column filled.
 */
export async function ensureContactUid(contact: { id: string; uid: string } & ContactRowFlat): Promise<string> {
  if (contact.uid) return contact.uid;
  const vcardData = vcardUidKey(contact.vcardData) ? contact.vcardData : applyContactCard(contact.vcardData, contactCardFromRow(contact));
  await updateContactRow(contact.id, vcardData);
  return vcardUidKey(vcardData);
}
