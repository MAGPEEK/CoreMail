/**
 * 9.5: whose copy of a meeting is being written? Only the organizer's own copy sends
 * invitations / cancellations; an attendee's copy of someone else's meeting changes
 * (or deletes) only itself.
 */
import { prisma } from '../prisma/index.js';
import { recipientAddresses } from '../itip-inbound.js';

export interface MeetingWriter {
  /** The acting user (id + login address). */
  userId: string;
  email: string;
  /** Owner of the calendar the event is stored in (the acting user, or the one who granted WRITE). */
  calendarOwnerId: string;
}

/** Pure: a calendar address as compared here (`mailto:` stripped, trimmed, lower case). */
const calendarAddress = (address: string): string => address.trim().replace(/^mailto:/i, '').toLowerCase();

/**
 * Is the stored event the organizer's own copy of the meeting? True without organizer (an
 * appointment), when the organizer is the acting user, or when it is the owner of the
 * calendar the event lives in (the acting user is that owner or a delegate with WRITE) —
 * own addresses and active aliases count.
 */
export async function isOrganizerCopy(organizer: string | null, writer: MeetingWriter): Promise<boolean> {
  if (!organizer) return true;
  const address = calendarAddress(organizer);
  if (calendarAddress(writer.email) === address) return true;
  if (writer.calendarOwnerId !== writer.userId) {
    const owner = await prisma.user.findUnique({ where: { id: writer.calendarOwnerId }, select: { email: true } });
    if (owner && calendarAddress(owner.email) === address) return true;
  }
  const alias = await prisma.emailAlias.findFirst({
    where: { targetUserId: { in: [...new Set([writer.userId, writer.calendarOwnerId])] }, active: true, address: { equals: address, mode: 'insensitive' } },
    select: { id: true },
  });
  return alias !== null;
}

/**
 * 12.7.1: does deleting this copy cancel the meeting for everyone? Only in the organizer's own calendar, or for
 * a meeting the acting user organized in the calendar of somebody it does not invite (there is no other copy).
 * A delegate deleting an invitee's copy of the own meeting removes only that copy.
 */
export async function deleteCancelsMeeting(organizer: string | null, attendees: readonly string[], writer: MeetingWriter): Promise<boolean> {
  if (!organizer) return true;
  const owner = await recipientAddresses(writer.calendarOwnerId);
  if (owner.has(calendarAddress(organizer))) return true;
  return !attendees.some((a) => owner.has(calendarAddress(a))) && isOrganizerCopy(organizer, writer);
}
