/**
 * Calendar access decisions — the one implementation for REST, CalDAV and MAPI.
 *
 * - the calendar's owner → OWNER
 * - a CalendarShare with WRITE → WRITE (satisfies READ + WRITE)
 * - a CalendarShare with READ → READ (satisfies READ only)
 * - anything else → no access
 *
 * The owner always wins: a share row whose grantee owns the calendar is ignored (never a
 * second entry in a listing). Event privacy for non-owners is `granteeView` in
 * @coremail/core/calendar; the webmail calendar module switch is checked by each surface.
 */
import { prisma } from '../prisma/index.js';

export type CalendarPermission = 'OWNER' | 'WRITE' | 'READ';

export interface CalendarAccess {
  calendarId: string;
  ownerId: string;
  isOwner: boolean;
  permission: CalendarPermission;
}

const sharePermission = (p: string): 'WRITE' | 'READ' => (p === 'WRITE' ? 'WRITE' : 'READ');

/** The access of `userId` on `calendarId` when it satisfies `required`; null = none (or READ only when WRITE is required). */
export async function canAccessCalendar(
  userId: string,
  calendarId: string,
  required: 'READ' | 'WRITE',
): Promise<CalendarAccess | null> {
  const cal = await prisma.calendar.findUnique({ where: { id: calendarId }, select: { id: true, userId: true } });
  if (!cal) return null;
  if (cal.userId === userId) return { calendarId: cal.id, ownerId: cal.userId, isOwner: true, permission: 'OWNER' };

  const share = await prisma.calendarShare.findUnique({
    where: { calendarId_granteeId: { calendarId, granteeId: userId } },
    select: { permission: true },
  });
  if (!share) return null;
  const permission = sharePermission(share.permission);
  if (required === 'WRITE' && permission === 'READ') return null;
  return { calendarId: cal.id, ownerId: cal.userId, isOwner: false, permission };
}

export interface AccessibleCalendar {
  calendar: { id: string; name: string; color: string; icon: string | null; sortOrder: number; isDefault: boolean; userId: string };
  permission: CalendarPermission;
  /** The share a non-owned calendar comes through (grantee-local colour and order); null for an own calendar. */
  share: { id: string; localColor: string | null; sortOrder: number; ownerDisplayName: string | null; ownerEmail: string | null } | null;
}

/** Every calendar `userId` may read: own ones first (default, order, name), then shared ones (the grantee's order). */
export async function listAccessibleCalendars(userId: string): Promise<AccessibleCalendar[]> {
  const calendarColumns = { id: true, name: true, color: true, icon: true, sortOrder: true, isDefault: true, userId: true } as const;
  const [owned, shares] = await Promise.all([
    prisma.calendar.findMany({
      where: { userId },
      select: calendarColumns,
      orderBy: [{ isDefault: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
    }),
    prisma.calendarShare.findMany({
      where: { granteeId: userId },
      select: {
        id: true, permission: true, localColor: true, sortOrder: true,
        calendar: { select: { ...calendarColumns, user: { select: { displayName: true, email: true } } } },
      },
      orderBy: { sortOrder: 'asc' },
    }),
  ]);
  return [
    ...owned.map((calendar): AccessibleCalendar => ({ calendar, permission: 'OWNER', share: null })),
    ...shares
      .filter((s) => s.calendar.userId !== userId)
      .map(({ calendar: { user, ...calendar }, ...s }): AccessibleCalendar => ({
        calendar,
        permission: sharePermission(s.permission),
        share: { id: s.id, localColor: s.localColor, sortOrder: s.sortOrder, ownerDisplayName: user.displayName ?? null, ownerEmail: user.email ?? null },
      })),
  ];
}
