/**
 * 10.10.7: tombstones of deleted CalDAV/CardDAV resources. A sync-collection REPORT
 * (RFC 6578) answers a client's sync token with what changed AND what was deleted since
 * the token was issued. Every delete of an event, task, contact or contact group — DAV,
 * REST, ActiveSync — records one here, in the transaction of the delete. Tombstones older
 * than DAV_TOMBSTONE_DAYS are pruned; a token older than that gets DAV:valid-sync-token.
 */
import type { Prisma } from '@prisma/client';
import { granteeView } from '@coremail/core/calendar';
import { prisma } from './prisma/index.js';

export const DAV_TOMBSTONE_DAYS = 30;
const DAY_MS = 86_400_000;

export const davCalendarCollection = (calendarId: string): string => `cal:${calendarId}`;
export const davTaskCollection = (userId: string): string => `tasks:${userId}`;
export const davContactCollection = (userId: string): string => `contacts:${userId}`;

/** A grantee never sees this event — the granteeView rule (the iCal CLASS wins over the column). */
export function eventHiddenFromGrantees(icalData: string, classification: string | null): boolean {
  return granteeView(icalData, classification, false) === null;
}

function pruneDavTombstones(): Promise<unknown> {
  return prisma.davTombstone.deleteMany({ where: { deletedAt: { lt: new Date(Date.now() - DAV_TOMBSTONE_DAYS * DAY_MS) } } });
}

/**
 * Run `remove` and record the tombstones of `resourceIds` in one transaction, then prune
 * expired ones. `hidden`: a CONFIDENTIAL event — never shown to a calendar grantee.
 */
export async function deleteWithTombstones<T>(
  collection: string, resourceIds: string[], hidden: boolean, remove: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  const result = await prisma.$transaction(async (tx) => {
    const r = await remove(tx);
    await tx.davTombstone.createMany({ data: resourceIds.map((resourceId) => ({ collection, resourceId, hidden })) });
    return r;
  });
  await pruneDavTombstones();
  return result;
}

type EventRef = { id: string; calendarId: string; classification: string | null; icalData: string };

/** Delete a calendar event row together with its tombstone. */
export function deleteCalendarEventRow(ev: EventRef): Promise<unknown> {
  return deleteWithTombstones(davCalendarCollection(ev.calendarId), [ev.id], eventHiddenFromGrantees(ev.icalData, ev.classification),
    (tx) => tx.calendarEvent.delete({ where: { id: ev.id } }));
}

/** Tombstone of an event that left a calendar without being deleted (ActiveSync MoveItems). */
export async function recordEventTombstone(ev: EventRef): Promise<void> {
  const hidden = eventHiddenFromGrantees(ev.icalData, ev.classification);
  await prisma.davTombstone.createMany({ data: [{ collection: davCalendarCollection(ev.calendarId), resourceId: ev.id, hidden }] });
}

/** Newest deletion per collection (absent when none), optionally without hidden ones. */
export async function davTombstoneMax(collections: string[], withHidden: boolean): Promise<Map<string, Date>> {
  const out = new Map<string, Date>();
  if (collections.length === 0) return out;
  const rows = await prisma.davTombstone.groupBy({
    by: ['collection'],
    where: { collection: { in: collections }, ...(withHidden ? {} : { hidden: false }) },
    _max: { deletedAt: true },
  });
  for (const r of rows) if (r._max.deletedAt) out.set(r.collection, r._max.deletedAt);
  return out;
}

/** Resource ids deleted from a collection after `since` (hidden ones only with `withHidden`). */
export async function davTombstonesSince(collection: string, since: Date, withHidden: boolean): Promise<string[]> {
  const rows = await prisma.davTombstone.findMany({
    where: { collection, deletedAt: { gt: since }, ...(withHidden ? {} : { hidden: false }) },
    select: { resourceId: true },
  });
  return [...new Set(rows.map((r) => r.resourceId))];
}
