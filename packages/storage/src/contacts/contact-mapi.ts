/**
 * 10.16.0: change numbers of contacts for MAPI over HTTP cached mode (docs/mapi.md, MS-OXCFXICS).
 * Same rules as the calendar (calendar/event-store.ts eventChangeNumbers): a contact's CN comes
 * from the CN counter of its owner's mailbox (allocateModSeqs), so CNs grow strictly per mailbox
 * across mail, appointments, contacts and FAI messages. The CN belongs to a version key (the
 * contact's updatedAt): a MAPI write allocates it in its own transaction (contact-store `mapi`),
 * every other writer's change (webmail, CardDAV, ActiveSync) is noticed by the next MAPI read,
 * which gives the new version its CN then.
 */
import { prisma } from '../prisma/index.js';
import { allocateModSeqs } from '../message-store.js';

/** MAPI side of a contact write: the CN goes to `mailboxId`'s counter; `pcl` = the client's uploaded PCL. */
export interface ContactMapiWrite { mailboxId: string; pcl: Buffer | null }
export interface ContactVersion { id: string; updatedAt: Date }
export interface ContactChange { changeNumber: bigint; pcl: Buffer | null }

/** The version a change number belongs to. */
export const contactVersionKey = (updatedAt: Date): string => String(updatedAt.getTime());

type Tx = Pick<typeof prisma, 'mapiContactChange' | 'mailbox' | 'message'>;

/** A new change number for the contact version written in `tx`. */
export async function writeContactChangeNumber(tx: Tx, contactId: string, updatedAt: Date, mapi: ContactMapiWrite): Promise<void> {
  const changeNumber = await allocateModSeqs(tx as never, mapi.mailboxId, 1);
  const data = { versionKey: contactVersionKey(updatedAt), changeNumber, pcl: mapi.pcl };
  await tx.mapiContactChange.upsert({ where: { contactId }, create: { contactId, ...data }, update: data });
}

/**
 * The change numbers of the contacts' current versions (`mailboxId` = the owner's mailbox): a
 * version without one yet (changed by another writer, new) gets the next CN of the mailbox
 * counter now, under the mailbox row lock in the transaction that stores it; what another
 * reader stored for the same version meanwhile wins. Contacts deleted meanwhile are left out.
 */
export async function contactChangeNumbers(mailboxId: string, contacts: readonly ContactVersion[], retry = true): Promise<Map<string, ContactChange>> {
  const out = new Map<string, ContactChange>();
  if (contacts.length === 0) return out;
  const select = { contactId: true, versionKey: true, changeNumber: true, pcl: true } as const;
  type Row = { contactId: string; versionKey: string; changeNumber: bigint; pcl: Uint8Array | null };
  const take = (r: Row): ContactChange => ({ changeNumber: r.changeNumber, pcl: r.pcl ? Buffer.from(r.pcl) : null });
  const find = (db: Pick<Tx, 'mapiContactChange'>, ids: string[]): Promise<Row[]> =>
    db.mapiContactChange.findMany({ where: { contactId: { in: ids } }, select });
  const stored = new Map((await find(prisma, contacts.map((c) => c.id))).map((r) => [r.contactId, r]));
  const stale: ContactVersion[] = [];
  for (const c of contacts) {
    const r = stored.get(c.id);
    if (r && r.versionKey === contactVersionKey(c.updatedAt)) out.set(c.id, take(r)); else stale.push(c);
  }
  if (stale.length === 0) return out;
  try {
    await prisma.$transaction(async (tx) => {
      const first = await allocateModSeqs(tx, mailboxId, stale.length);
      const ids = stale.map((c) => c.id);
      const now = new Map((await find(tx, ids)).map((r) => [r.contactId, r]));
      const live = new Set((await tx.contact.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((r) => r.id));
      for (const [i, c] of stale.entries()) {
        const r = now.get(c.id);
        if (r && r.versionKey === contactVersionKey(c.updatedAt)) { out.set(c.id, take(r)); continue; }
        if (!live.has(c.id)) continue;
        const data = { versionKey: contactVersionKey(c.updatedAt), changeNumber: first + BigInt(i), pcl: null };
        await tx.mapiContactChange.upsert({ where: { contactId: c.id }, create: { contactId: c.id, ...data }, update: data });
        out.set(c.id, { changeNumber: data.changeNumber, pcl: null });
      }
    });
  } catch (err) {
    // a contact deleted between the check and the insert (foreign key): once more without it
    if (!retry) throw err;
    return contactChangeNumbers(mailboxId, contacts, false);
  }
  return out;
}
