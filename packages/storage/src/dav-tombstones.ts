/**
 * 10.10.7: tombstones of deleted CalDAV/CardDAV resources. A sync-collection REPORT
 * (RFC 6578) answers a client's sync token with what changed AND what was deleted since
 * the token was issued. Every delete of an event, task, contact or contact group — DAV,
 * REST, ActiveSync — records one here. Tombstones older than DAV_TOMBSTONE_DAYS are
 * pruned; a token older than that gets DAV:valid-sync-token (full resync).
 */
import { prisma } from './prisma/index.js';

export const DAV_TOMBSTONE_DAYS = 30;
const DAY_MS = 86_400_000;

export const davCalendarCollection = (calendarId: string): string => `cal:${calendarId}`;
export const davTaskCollection = (userId: string): string => `tasks:${userId}`;
export const davContactCollection = (userId: string): string => `contacts:${userId}`;

/**
 * Record deleted resources of one collection (after the row is gone) and prune expired
 * tombstones. `hidden`: a CONFIDENTIAL event — not part of a grantee's sync token.
 */
export async function recordDavTombstones(collection: string, resourceIds: string[], hidden = false): Promise<void> {
  if (resourceIds.length === 0) return;
  await prisma.davTombstone.createMany({ data: resourceIds.map((resourceId) => ({ collection, resourceId, hidden })) });
  await prisma.davTombstone.deleteMany({ where: { deletedAt: { lt: new Date(Date.now() - DAV_TOMBSTONE_DAYS * DAY_MS) } } });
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

/** Resource ids deleted from a collection after `since`. */
export async function davTombstonesSince(collection: string, since: Date): Promise<string[]> {
  const rows = await prisma.davTombstone.findMany({ where: { collection, deletedAt: { gt: since } }, select: { resourceId: true } });
  return [...new Set(rows.map((r) => r.resourceId))];
}

/** Tombstone of a deleted calendar event (CONFIDENTIAL ones stay out of a grantee's sync token). */
export function recordEventTombstone(ev: { id: string; calendarId: string; classification?: string | null }): Promise<void> {
  const hidden = (ev.classification ?? '').trim().toUpperCase() === 'CONFIDENTIAL';
  return recordDavTombstones(davCalendarCollection(ev.calendarId), [ev.id], hidden);
}
