/**
 * 12.7.1: the organizer cancelled a meeting (iTIP CANCEL in a mail) — the invitee's side.
 *  - `loadCancellation()`       — what the cancellation means for the user's calendar
 *  - `removeCancelled()`        — the event, or the cancelled dates, removed (webmail button)
 *  - `applyCancellationMail()`  — the same on delivery, only for an authenticated organizer
 */
import { createLogger } from '@coremail/core';
import { parseCalendarObject } from '@coremail/core/calendar';
import { excludeOccurrence, isSeriesOccurrence } from '@coremail/core/calendar-exceptions';
import { prisma } from '../prisma/index.js';
import { extractCalendarParts, isAttendeeAuthenticated, recipientAddresses, type ITipContext } from '../itip-inbound.js';
import { findITipCancel, REQUEST_STAMP, type ITipCancel } from '../itip-reply.js';
import { onlyFromAddress } from '../mail-flow.js';
import { rememberCancelled } from './cancelled-meetings.js';
import { removeCalendarEvent, saveCalendarEvent, type EventRef } from './event-store.js';
import { normalizeAddress, stampOf } from './invitation-response.js';

const log = createLogger('calendar-cancellation');

/** 'remove' the event · `icalData`: the series without the cancelled dates · 'outdated': the calendar holds a newer version · 'none': not in the calendar (any more). */
export type CancelEffect = 'remove' | 'outdated' | 'none' | { icalData: string };

/** Pure: what the cancellation does to the stored object (`sequence`: of its row). */
export function cancelEffect(cancel: Pick<ITipCancel, 'occurrences' | 'sequence' | 'stamp'>, storedIcal: string, sequence: number): CancelEffect {
  const stored = parseCalendarObject(storedIcal);
  if (!stored) return 'none';
  const older = (heldSequence: number, occurrence?: Date): boolean => {
    const known = (occurrence ? stampOf(storedIcal, REQUEST_STAMP, occurrence) : undefined) ?? stampOf(storedIcal, REQUEST_STAMP);
    return cancel.sequence < heldSequence || (known !== undefined && (cancel.stamp ?? 0) < known);
  };
  const held = Math.max(sequence, stored.main.sequence ?? 0);
  if (!cancel.occurrences) return older(held) ? 'outdated' : 'remove';
  // the calendar holds one date of a series without the series
  const only = stored.main.recurrenceId?.date.getTime();
  if (only !== undefined) return !cancel.occurrences.some((d) => d.getTime() === only) ? 'none' : older(held) ? 'outdated' : 'remove';
  let icalData = storedIcal;
  for (const date of cancel.occurrences) {
    if (!isSeriesOccurrence(icalData, date)) continue;
    const override = stored.overrides.find((o) => o.recurrenceId!.date.getTime() === date.getTime());
    if (older(override?.sequence ?? stored.main.sequence ?? 0, date)) return 'outdated';
    icalData = excludeOccurrence(icalData, date) ?? icalData;
  }
  return icalData === storedIcal ? 'none' : { icalData };
}

export interface Cancellation {
  cancel: ITipCancel;
  event: (EventRef & { updatedAt: Date }) | null;
  effect: CancelEffect;
}

/** The cancellation as it concerns this user; null when the user organizes the meeting. */
async function cancellationFor(userId: string, cancel: ITipCancel, own?: Set<string>): Promise<Cancellation | null> {
  if ((own ?? await recipientAddresses(userId)).has(cancel.organizer)) return null;
  const event = await prisma.calendarEvent.findFirst({
    where: { uid: cancel.uid, calendar: { userId } },
    select: { id: true, calendarId: true, classification: true, icalData: true, sequence: true, organizer: true, updatedAt: true },
  });
  // only the organizer of the stored event can cancel it (an older row may name it only in its object)
  const holds = event && normalizeAddress(event.organizer ?? parseCalendarObject(event.icalData)?.main.organizer) === cancel.organizer;
  return holds ? { cancel, event, effect: cancelEffect(cancel, event.icalData, event.sequence) } : { cancel, event: null, effect: 'none' };
}

/** The cancellation in a raw mail as this user sees it; null: none, or of a meeting the user organizes. */
export async function loadCancellation(userId: string, raw: Buffer): Promise<Cancellation | null> {
  const cancel = findITipCancel(extractCalendarParts(raw.toString('utf8')));
  return cancel && cancellationFor(userId, cancel);
}

/** Take the cancelled event / dates out of the calendar; 'conflict': it changed since it was read. */
export async function removeCancelled({ event, effect }: Cancellation): Promise<boolean | 'conflict'> {
  if (!event || effect === 'none' || effect === 'outdated') return false;
  const at = { ifUpdatedAt: event.updatedAt };
  if (effect === 'remove') return (await removeCalendarEvent(event, at)) || 'conflict';
  const saved = await saveCalendarEvent({ event, icalData: effect.icalData, keepColumns: true, overrides: { changeKey: Date.now().toString(36) }, ...at });
  return saved.ok || (saved.reason === 'conflict' ? 'conflict' : false);
}

/**
 * On delivery. Only when the mail provably comes from the organizer and names the recipient (so nobody
 * else on the list can pass a signed cancellation on); everything else is left to the button in the mail.
 */
export async function applyCancellationMail(rawBuffer: Buffer, cancel: ITipCancel, ctx: ITipContext & { recipientUserId: string }): Promise<boolean> {
  if (ctx.junk || onlyFromAddress(rawBuffer) !== cancel.organizer || !isAttendeeAuthenticated(cancel.organizer, ctx.senderAuth)) return false;
  const own = await recipientAddresses(ctx.recipientUserId);
  if (!cancel.attendees.some((a) => own.has(a))) return false;
  if (!cancel.occurrences) await rememberCancelled(ctx.recipientUserId, cancel);
  for (let attempt = 0; attempt < 5; attempt++) {
    const found = await cancellationFor(ctx.recipientUserId, cancel, own);
    const removed = found ? await removeCancelled(found) : false;
    if (removed !== 'conflict') return removed;
  }
  log.warn({ uid: cancel.uid }, 'cancellation not applied: the event kept changing concurrently');
  return false;
}
