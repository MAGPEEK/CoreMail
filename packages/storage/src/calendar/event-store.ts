/**
 * 10.11: the calendar writer of MAPI (desktop clients over MAPI over HTTP, docs/mapi.md).
 * Every MAPI write of an event or a calendar goes through here: the row columns are derived
 * from the calendar object exactly as the other writers do (columnsOf), deletes and moves
 * leave the DAV tombstones, and owner + grantees hear about every change.
 *
 * Property bag: the appointment properties a desktop client saved that iCalendar cannot
 * hold live in MapiCalendarProps, one opaque bag per event, stamped with the event's
 * updatedAt of the write that stored it. A later change by any other writer moves
 * updatedAt on, so the bag is stale from then on (freshMapiProps) and the next MAPI save
 * replaces it. Writes only touch calendars of `ownerId`; the caller checks the logon.
 *
 * Change numbers (cached mode, MS-OXCFXICS): an event's CN comes from the mailbox's CN
 * counter (allocateModSeqs: max(highestModSeq, highestChangeNumber), 10.11.1 without raising the
 * mail-visible highestModSeq), so CNs grow strictly per mailbox across mail, appointments and
 * FAI messages — updatedAt itself is no CN (equal in one millisecond, older after a restore).
 * The CN belongs to a version key (calendar + updatedAt): a MAPI write allocates it in its
 * own transaction (`mapi`), every other writer's change is noticed by the next MAPI read
 * (eventChangeNumbers), which gives the new version its CN then.
 *
 * 10.12: a calendar shared with another user (CalendarShare) is a calendar folder in that user's
 * mailbox too; there its events need CNs from that mailbox's counter (`viewer`: MapiEventView,
 * one row per event and mailbox). A MAPI write invalidates the CNs every other mailbox holds for
 * the event, so a write that keeps the version key (a bag-only save) still reaches the others.
 */
import { randomUUID } from 'node:crypto';
import type { CalendarEvent } from '@prisma/client';
import { createLogger } from '@coremail/core';
import { prisma } from '../prisma/index.js';
import { announceCalendarChange, announceUserEvent } from '../realtime/announce.js';
import { davCalendarCollection, deleteWithTombstones, eventHiddenFromGrantees, recordEventTombstone } from '../dav-tombstones.js';
import { allocateModSeqs } from '../message-store.js';
import { StaleWriteError } from '../task-store.js';
import { granteeView, parseCalendarObject } from '@coremail/core/calendar';
import { columnsOf, withUid, type EventColumns } from './event-ical.js';

const log = createLogger('calendar-event-store');

/** Largest property bag stored per event; a larger one is dropped (the event is still saved). */
export const MAX_MAPI_PROPS_BYTES = 64 * 1024;
export const MAX_CALENDAR_NAME = 80;
const DEFAULT_COLOR = '#0078D4';

export type EventWriteResult =
  | { ok: true; id: string; calendarId: string; uid: string; updatedAt: Date }
  | { ok: false; reason: 'not-found' | 'invalid' | 'uid-clash' };

export type CalendarWriteResult =
  | { ok: true; id: string }
  | { ok: false; reason: 'not-found' | 'invalid' | 'default-calendar' };

/** The bag of an event when it is still valid (no other writer changed the event since). */
export function freshMapiProps(
  event: { updatedAt: Date },
  bag: { props: Uint8Array; eventUpdatedAt: Date } | null | undefined,
): Buffer | null {
  return bag && bag.eventUpdatedAt.getTime() === event.updatedAt.getTime() ? Buffer.from(bag.props) : null;
}

type Tx = Pick<typeof prisma, 'mapiCalendarProps' | 'mapiEventChange' | 'mapiEventView' | 'mailbox' | 'message'>;

/** The version a change number belongs to: the calendar holding the event and its updatedAt. */
export const eventVersionKey = (calendarId: string, updatedAt: Date): string => `${calendarId}:${updatedAt.getTime()}`;

/**
 * MAPI side of an event write: the change number goes to `mailboxId`'s counter; `pcl` = the client's
 * uploaded PCL; `viewer` (10.12): `mailboxId` is not the owner's (a shared calendar: MapiEventView).
 */
export interface MapiWriteInfo { mailboxId: string; pcl: Buffer | null; viewer?: boolean }

/** A new change number for the event version written in `tx`; the CNs other mailboxes hold go stale. */
async function writeChangeNumber(tx: Tx, eventId: string, versionKey: string, mapi: MapiWriteInfo): Promise<void> {
  const changeNumber = await allocateModSeqs(tx as never, mapi.mailboxId, 1);
  const data = { versionKey, changeNumber, pcl: mapi.pcl };
  const { mailboxId } = mapi;
  await tx.mapiEventView.deleteMany({ where: { calendarEventId: eventId, mailboxId: { not: mailboxId } } });
  if (mapi.viewer) {
    await tx.mapiEventChange.deleteMany({ where: { calendarEventId: eventId } });
    const key = { calendarEventId_mailboxId: { calendarEventId: eventId, mailboxId } };
    await tx.mapiEventView.upsert({ where: key, create: { calendarEventId: eventId, mailboxId, ...data }, update: data });
    return;
  }
  await tx.mapiEventChange.upsert({ where: { calendarEventId: eventId }, create: { calendarEventId: eventId, ...data }, update: data });
}

export interface EventVersion { id: string; calendarId: string; updatedAt: Date }
export interface EventChange { changeNumber: bigint; pcl: Buffer | null }

/**
 * The change numbers of the events' current versions (`mailboxId` = the owner's mailbox; `viewer`
 * 10.12: another mailbox the events are shown in, MapiEventView): a
 * version that has none yet (changed by another writer, moved, new) gets the next CN of the
 * mailbox counter now. The CNs are allocated under the mailbox row lock in the transaction
 * that stores them, so a reader of the CN counter never sees a CN before its row; what another
 * reader stored for the same version meanwhile wins. Events deleted meanwhile are left out.
 */
export async function eventChangeNumbers(mailboxId: string, events: readonly EventVersion[], viewer = false, retry = true): Promise<Map<string, EventChange>> {
  const out = new Map<string, EventChange>();
  if (events.length === 0) return out;
  const keyOf = (e: EventVersion): string => eventVersionKey(e.calendarId, e.updatedAt);
  const select = { calendarEventId: true, versionKey: true, changeNumber: true, pcl: true } as const;
  type Row = { calendarEventId: string; versionKey: string; changeNumber: bigint; pcl: Uint8Array | null };
  const take = (r: Row): EventChange => ({ changeNumber: r.changeNumber, pcl: r.pcl ? Buffer.from(r.pcl) : null });
  const find = (db: Pick<Tx, 'mapiEventChange' | 'mapiEventView'>, ids: string[]): Promise<Row[]> => viewer
    ? db.mapiEventView.findMany({ where: { mailboxId, calendarEventId: { in: ids } }, select })
    : db.mapiEventChange.findMany({ where: { calendarEventId: { in: ids } }, select });
  const stored = new Map<string, Row>();
  for (const r of await find(prisma, events.map((e) => e.id))) stored.set(r.calendarEventId, r);
  const stale: EventVersion[] = [];
  for (const e of events) {
    const r = stored.get(e.id);
    if (r && r.versionKey === keyOf(e)) out.set(e.id, take(r)); else stale.push(e);
  }
  if (stale.length === 0) return out;
  try {
    await prisma.$transaction(async (tx) => {
      const first = await allocateModSeqs(tx, mailboxId, stale.length);
      const ids = stale.map((e) => e.id);
      const now = new Map((await find(tx, ids)).map((r) => [r.calendarEventId, r]));
      const live = new Set((await tx.calendarEvent.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((r) => r.id));
      for (const [i, e] of stale.entries()) {
        const r = now.get(e.id);
        if (r && r.versionKey === keyOf(e)) { out.set(e.id, take(r)); continue; }
        if (!live.has(e.id)) continue;
        const data = { versionKey: keyOf(e), changeNumber: first + BigInt(i), pcl: null };
        if (viewer) {
          const key = { calendarEventId_mailboxId: { calendarEventId: e.id, mailboxId } };
          await tx.mapiEventView.upsert({ where: key, create: { calendarEventId: e.id, mailboxId, ...data }, update: data });
        } else {
          await tx.mapiEventChange.upsert({ where: { calendarEventId: e.id }, create: { calendarEventId: e.id, ...data }, update: data });
        }
        out.set(e.id, { changeNumber: data.changeNumber, pcl: null });
      }
    });
  } catch (err) {
    // an event deleted between the check and the insert (foreign key): once more without it
    if (!retry) throw err;
    return eventChangeNumbers(mailboxId, events, viewer, false);
  }
  return out;
}

/**
 * 10.12: an event as a viewer who is not its owner sees it over MAPI — the CalDAV / REST rule
 * (granteeView): null = hidden (CONFIDENTIAL); a masked copy (PRIVATE) never carries the MAPI
 * property bag, which may hold the body or anything else the mask removes.
 */
export function eventForViewer<T extends { icalData: string; mapiProps: Buffer | null }>(
  event: T, classification: string | null, isOwner: boolean,
): (T & { masked: boolean }) | null {
  const view = granteeView(event.icalData, classification, isOwner);
  if (!view) return null;
  return view.masked ? { ...event, icalData: view.data, mapiProps: null, masked: true } : { ...event, masked: false };
}

/** Store (or drop) the bag of an event at the event version `eventUpdatedAt`. */
async function writeBag(tx: Tx, eventId: string, props: Buffer | null, eventUpdatedAt: Date): Promise<void> {
  if (props && props.length > MAX_MAPI_PROPS_BYTES) {
    log.warn({ eventId, bytes: props.length }, 'MAPI property bag too large, not stored');
    props = null;
  }
  if (!props || props.length === 0) {
    await tx.mapiCalendarProps.deleteMany({ where: { calendarEventId: eventId } });
    return;
  }
  const data = { props, eventUpdatedAt };
  await tx.mapiCalendarProps.upsert({ where: { calendarEventId: eventId }, create: { calendarEventId: eventId, ...data }, update: data });
}

async function ownCalendar(ownerId: string, calendarId: string): Promise<{ id: string; isDefault: boolean; userId: string } | null> {
  return prisma.calendar.findFirst({ where: { id: calendarId, userId: ownerId }, select: { id: true, isDefault: true, userId: true } });
}

async function ownEvent(ownerId: string, eventId: string) {
  return prisma.calendarEvent.findFirst({
    where: { id: eventId, calendar: { userId: ownerId } },
    select: { id: true, calendarId: true, uid: true, icalData: true, classification: true, updatedAt: true },
  });
}

const uidOf = (icalData: string): string | null => parseCalendarObject(icalData)?.main.uid || null;

/**
 * 10.25: the only writer of CalendarEvent rows — REST, CalDAV, ActiveSync, MAPI, iTIP, OOF. The
 * columns come from the calendar object (columnsOf); `overrides` are column values a writer keeps
 * beside it (iTIP reply DTSTAMPs in `attendees`, a SEQUENCE the REST API counts on the row, the
 * MeetingResponse status mapping). The functions below take a calendar / event the caller has
 * already authorized; the MAPI functions further down check the owner themselves.
 */
export type EventColumnOverrides = Partial<Omit<EventColumns, 'icalData'>> & { changeKey?: string };

export type EventSaveResult =
  | { ok: true; event: CalendarEvent }
  | { ok: false; reason: 'invalid' | 'uid-clash' | 'conflict' };

/** The row an event delete / tombstone needs. */
export type EventRef = { id: string; calendarId: string; classification: string | null; icalData: string };

const isUniqueViolation = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === 'P2002';

function rowData(icalData: string, overrides: EventColumnOverrides | undefined): EventColumns | null {
  const columns = columnsOf(icalData);
  return columns ? { ...columns, ...overrides } : null;
}

/**
 * A new event. `uid` defaults to the object's UID; `id`: the CalDAV resource name. A UID (or id)
 * the calendar already has is 'uid-clash' (also when created concurrently). `announce: false`:
 * the caller announces a batch once (ics import).
 */
export async function insertCalendarEvent(input: {
  calendarId: string; icalData: string; uid?: string; id?: string; overrides?: EventColumnOverrides;
  announce?: boolean; props?: Buffer | null; mapi?: MapiWriteInfo;
}): Promise<EventSaveResult> {
  const columns = rowData(input.icalData, input.overrides);
  const uid = input.uid ?? uidOf(input.icalData);
  if (!columns || !uid) return { ok: false, reason: 'invalid' };
  const data = { ...(input.id ? { id: input.id } : {}), calendarId: input.calendarId, uid, ...columns };
  let event: CalendarEvent;
  try {
    event = input.props !== undefined || input.mapi
      ? await prisma.$transaction(async (tx) => {
        const row = await tx.calendarEvent.create({ data });
        if (input.props !== undefined) await writeBag(tx, row.id, input.props, row.updatedAt);
        if (input.mapi) await writeChangeNumber(tx, row.id, eventVersionKey(row.calendarId, row.updatedAt), input.mapi);
        return row;
      })
      : await prisma.calendarEvent.create({ data });
  } catch (err) {
    if (isUniqueViolation(err)) return { ok: false, reason: 'uid-clash' };
    throw err;
  }
  if (input.announce !== false) announceCalendarChange([event.calendarId], { action: 'create', ids: [event.id] });
  return { ok: true, event };
}

/**
 * A changed event. `icalData` null = the calendar object stays: only `overrides` are written (none:
 * the row is not written and keeps its version — a MAPI bag-only save). `uid`: a new UID (CalDAV).
 * `ifUpdatedAt`: only that version of the row in its calendar (the one the caller checked) is
 * overwritten, else 'conflict' (CalDAV If-Match, iTIP optimistic concurrency).
 * `keepColumns`: only the object and `overrides` are written, every other column stays — for a
 * change of a part of the object (webmail edit, one occurrence, iTIP REPLY): a row of an older
 * release may hold values its object does not carry (organizer, texts, dates).
 */
export async function saveCalendarEvent(input: {
  event: { id: string; calendarId: string }; icalData: string | null; uid?: string;
  overrides?: EventColumnOverrides; keepColumns?: boolean; ifUpdatedAt?: Date; props?: Buffer | null; mapi?: MapiWriteInfo;
}): Promise<EventSaveResult> {
  const { event } = input;
  const columns = input.icalData === null ? null
    : input.keepColumns ? { icalData: input.icalData, ...input.overrides } : rowData(input.icalData, input.overrides);
  if (input.icalData !== null && !columns) return { ok: false, reason: 'invalid' };
  const data = { ...(columns ?? input.overrides), ...(input.uid !== undefined ? { uid: input.uid } : {}) };
  const write = Object.keys(data).length > 0;
  const bagWork = input.props !== undefined || !!input.mapi;
  let saved: CalendarEvent | null;
  try {
    saved = !input.ifUpdatedAt && !bagWork && write
      ? await prisma.calendarEvent.update({ where: { id: event.id }, data })
      : await prisma.$transaction(async (tx) => {
        let row: CalendarEvent | null;
        if (write && input.ifUpdatedAt) {
          const { count } = await tx.calendarEvent.updateMany({ where: { id: event.id, calendarId: event.calendarId, updatedAt: input.ifUpdatedAt }, data });
          // the row read back inside the transaction is the written version (the row lock holds)
          row = count === 0 ? null : await tx.calendarEvent.findFirst({ where: { id: event.id, calendarId: event.calendarId } });
        } else {
          row = write
            ? await tx.calendarEvent.update({ where: { id: event.id }, data })
            : await tx.calendarEvent.findFirst({ where: { id: event.id } });
        }
        if (!row) return null;
        if (input.props !== undefined) await writeBag(tx, row.id, input.props, row.updatedAt);
        if (input.mapi) await writeChangeNumber(tx, row.id, eventVersionKey(row.calendarId, row.updatedAt), input.mapi);
        return row;
      });
  } catch (err) {
    if (isUniqueViolation(err)) return { ok: false, reason: 'uid-clash' };
    throw err;
  }
  if (!saved) return { ok: false, reason: 'conflict' };
  // a bag-only change is news for the owner's other MAPI clients
  if (write || (input.mapi && input.props !== undefined)) announceCalendarChange([saved.calendarId], { action: 'update', ids: [saved.id] });
  return { ok: true, event: saved };
}

/**
 * Delete an event with its DAV tombstone (one transaction). `ifUpdatedAt`: only that version of
 * the row in its calendar — false (nothing deleted, no tombstone) when it changed meanwhile.
 */
export async function removeCalendarEvent(event: EventRef, opts: { ifUpdatedAt?: Date; announce?: boolean } = {}): Promise<boolean> {
  try {
    await deleteWithTombstones(davCalendarCollection(event.calendarId), [event.id], eventHiddenFromGrantees(event.icalData, event.classification), async (tx) => {
      if (!opts.ifUpdatedAt) return tx.calendarEvent.delete({ where: { id: event.id } });
      const { count } = await tx.calendarEvent.deleteMany({ where: { id: event.id, calendarId: event.calendarId, updatedAt: opts.ifUpdatedAt } });
      if (count === 0) throw new StaleWriteError();
      return null;
    });
  } catch (err) {
    if (err instanceof StaleWriteError) return false;
    throw err;
  }
  if (opts.announce !== false) announceCalendarChange([event.calendarId], { action: 'delete', ids: [event.id] });
  return true;
}

/** A new event in an own calendar; `props` = its property bag (null: none); `mapi`: give it its change number. */
export async function createCalendarEvent(input: {
  ownerId: string; calendarId: string; icalData: string; props: Buffer | null; mapi?: MapiWriteInfo;
}): Promise<EventWriteResult> {
  const cal = await ownCalendar(input.ownerId, input.calendarId);
  if (!cal) return { ok: false, reason: 'not-found' };
  const uid = uidOf(input.icalData);
  if (!columnsOf(input.icalData) || !uid) return { ok: false, reason: 'invalid' };
  if (await prisma.calendarEvent.findFirst({ where: { calendarId: cal.id, uid }, select: { id: true } })) return { ok: false, reason: 'uid-clash' };
  const saved = await insertCalendarEvent({ calendarId: cal.id, icalData: input.icalData, uid, props: input.props, ...(input.mapi ? { mapi: input.mapi } : {}) });
  if (!saved.ok) return { ok: false, reason: saved.reason === 'conflict' ? 'invalid' : saved.reason };
  return { ok: true, id: saved.event.id, calendarId: cal.id, uid, updatedAt: saved.event.updatedAt };
}

/**
 * A changed event. `icalData` null = the calendar object is unchanged (only the bag
 * changed): the event row is not written and keeps its version. `props` undefined = the
 * bag is left as it is. `mapi`: the write (also a bag-only one, which MAPI clients see) gets
 * a new change number.
 */
export async function updateCalendarEvent(input: {
  ownerId: string; eventId: string; icalData: string | null; props?: Buffer | null; mapi?: MapiWriteInfo;
}): Promise<EventWriteResult> {
  const row = await ownEvent(input.ownerId, input.eventId);
  if (!row) return { ok: false, reason: 'not-found' };
  const changed = input.icalData !== null && input.icalData !== row.icalData;
  if (changed && uidOf(input.icalData!) !== row.uid) return { ok: false, reason: 'invalid' };
  const saved = await saveCalendarEvent({
    event: row, icalData: changed ? input.icalData : null,
    ...(input.props !== undefined ? { props: input.props } : {}), ...(input.mapi ? { mapi: input.mapi } : {}),
  });
  if (!saved.ok) return { ok: false, reason: saved.reason === 'conflict' ? 'not-found' : saved.reason };
  return { ok: true, id: row.id, calendarId: row.calendarId, uid: row.uid, updatedAt: saved.event.updatedAt };
}

/** Delete events of the owner (with their DAV tombstones); the number deleted. */
export async function deleteCalendarEvents(ownerId: string, eventIds: readonly string[]): Promise<number> {
  let deleted = 0;
  const calendars = new Set<string>();
  for (const id of eventIds) {
    const row = await ownEvent(ownerId, id);
    if (!row) continue;
    await removeCalendarEvent(row, { announce: false });
    calendars.add(row.calendarId);
    deleted++;
  }
  if (calendars.size > 0) announceCalendarChange([...calendars], { action: 'delete', ids: [...eventIds] });
  return deleted;
}

/**
 * Move an event to another own calendar (copy: a new event with the same calendar object
 * and a new UID, without the bag). A UID is unique per calendar: a clash is refused.
 */
export async function moveCalendarEvent(input: {
  ownerId: string; eventId: string; toCalendarId: string; copy: boolean;
}): Promise<EventWriteResult> {
  const row = await ownEvent(input.ownerId, input.eventId);
  const dst = await ownCalendar(input.ownerId, input.toCalendarId);
  if (!row || !dst) return { ok: false, reason: 'not-found' };
  if (input.copy) {
    return createCalendarEvent({ ownerId: input.ownerId, calendarId: dst.id, icalData: withUid(row.icalData, randomUUID()), props: null });
  }
  if (dst.id === row.calendarId) return { ok: true, id: row.id, calendarId: row.calendarId, uid: row.uid, updatedAt: row.updatedAt };
  if (await prisma.calendarEvent.findFirst({ where: { calendarId: dst.id, uid: row.uid }, select: { id: true } })) return { ok: false, reason: 'uid-clash' };
  const saved = await prisma.$transaction(async (tx) => {
    const next = await tx.calendarEvent.update({ where: { id: row.id }, data: { calendarId: dst.id }, select: { updatedAt: true } });
    // the move is no change of the event's content: a bag that was valid stays valid
    await tx.mapiCalendarProps.updateMany({ where: { calendarEventId: row.id, eventUpdatedAt: row.updatedAt }, data: { eventUpdatedAt: next.updatedAt } });
    return next;
  });
  // gone from the source calendar for its CalDAV clients
  await recordEventTombstone(row);
  announceCalendarChange([row.calendarId, dst.id], { action: 'update', ids: [row.id] });
  return { ok: true, id: row.id, calendarId: dst.id, uid: row.uid, updatedAt: saved.updatedAt };
}

const calendarName = (name: string): string | null => {
  const n = name.trim();
  return n.length >= 1 && n.length <= MAX_CALENDAR_NAME ? n : null;
};

/** A new (non-default) calendar of the owner, sorted after the others (as the REST API). */
export async function createOwnCalendar(ownerId: string, name: string): Promise<CalendarWriteResult> {
  const n = calendarName(name);
  if (!n) return { ok: false, reason: 'invalid' };
  const max = await prisma.calendar.aggregate({ where: { userId: ownerId }, _max: { sortOrder: true } });
  const cal = await prisma.calendar.create({
    data: { userId: ownerId, name: n, color: DEFAULT_COLOR, sortOrder: (max._max.sortOrder ?? 0) + 10 },
    select: { id: true },
  });
  announceUserEvent([ownerId], { type: 'calendar', action: 'create', calendarIds: [cal.id] });
  return { ok: true, id: cal.id };
}

export async function renameOwnCalendar(ownerId: string, calendarId: string, name: string): Promise<CalendarWriteResult> {
  const n = calendarName(name);
  if (!n) return { ok: false, reason: 'invalid' };
  if (!(await ownCalendar(ownerId, calendarId))) return { ok: false, reason: 'not-found' };
  await prisma.calendar.update({ where: { id: calendarId }, data: { name: n } });
  announceCalendarChange([calendarId], { action: 'update' });
  return { ok: true, id: calendarId };
}

/** Delete an own calendar with its events; the default calendar stays. */
export async function deleteOwnCalendar(ownerId: string, calendarId: string): Promise<CalendarWriteResult> {
  const cal = await ownCalendar(ownerId, calendarId);
  if (!cal) return { ok: false, reason: 'not-found' };
  if (cal.isDefault) return { ok: false, reason: 'default-calendar' };
  // the audience is gone with the row: collect the grantees first (as the REST API)
  const grantees = await prisma.calendarShare.findMany({ where: { calendarId }, select: { granteeId: true } });
  await prisma.calendar.delete({ where: { id: calendarId } });
  announceUserEvent([cal.userId, ...grantees.map((g) => g.granteeId)], { type: 'calendar', action: 'delete', calendarIds: [calendarId] });
  return { ok: true, id: calendarId };
}
