/**
 * 10.11 meetings over MAPI: Meeting Requests / Cancellations / Responses submitted by the
 * client go out as iMIP (REQUEST / CANCEL / REPLY), a response updates the attendee's own
 * event; received iMIP mail is served as a meeting message (class, GOID, meeting
 * properties, organizer and attendees). Refusals: counter proposals, other meeting
 * classes, a sender the user may not send as.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { executeRopBuffer } from '../engine.js';
import { ROP_REGISTRY } from '../registry.js';
import { Ec, RopId } from '../codes.js';
import { HANDLE_UNUSED } from '../handles.js';
import { MapiSession } from '../../session/session.js';
import { MemoryStore } from '../../testing/memory-store.js';
import { rop, ropInput, ropOutput, decodeLogon, decodeOpenMessage, readRow, responseHead, Writer, TAG, type Reader } from '../../testing/mapi-client.js';
import { getProperty, parseCalendarObject, parseIcal } from '@coremail/core/calendar';
import { PropType, Tag, tag } from '../../props/tags.js';
import { toFileTime } from '../../props/values.js';
import { folderCounterForRow, makeId } from '../../ids.js';
import { globalObjectId } from '../../calendar/goid.js';
import { encodeTimeZoneDefinition, zoneRule } from '../../calendar/timezone.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const NOW = new Date('2026-03-01T00:00:00Z');
const CALENDAR = makeId(11n);
const PSETID_APPOINTMENT = Buffer.from('0220060000000000c000000000000046', 'hex');
const PSETID_MEETING = Buffer.from('90dad86e0b451b1098da00aa003f1305', 'hex');
const ft = (iso: string): bigint => toFileTime(new Date(iso));

const ical = (method: string | null, ...lines: string[]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', ...(method ? [`METHOD:${method}`] : []), 'BEGIN:VEVENT', 'DTSTAMP:20260101T000000Z', ...lines, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');

class Harness {
  store = new MemoryStore();
  session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
  handles: number[] = [U, U, U, U, U, U, U, U];
  calendarId: string;

  constructor() {
    this.store.addMailbox({ mailboxId: 'mb1', kind: 'own', email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' });
    this.calendarId = this.store.addCalendar('u1', 'Calendar', { isDefault: true }).id;
  }

  async run(...rops: Buffer[]): Promise<Reader> {
    const out = ropOutput(await executeRopBuffer(ropInput(rops, this.handles), { session: this.session, store: this.store, registry: ROP_REGISTRY, now: () => NOW }, 0x8000));
    this.handles = out.handles;
    return out.responses;
  }

  async ids(...names: Array<[Buffer, number]>): Promise<number[]> {
    const w = new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(names.length);
    for (const [guid, n] of names) w.u8(0).bytes(guid).u32(n);
    const r = await this.run(w.toBuffer());
    ok(r, RopId.GetPropertyIdsFromNames);
    return Array.from({ length: r.u16() }, () => r.u16());
  }

  folder(name: string): bigint {
    return makeId(folderCounterForRow(this.store.folderByName('mb1', name).id));
  }
}

function ok(r: Reader, ropId: number): void {
  const head = responseHead(r);
  assert.equal(head.ropId, ropId);
  assert.equal(head.returnValue, 0, `ROP 0x${ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
}

async function tags(h: Harness) {
  const [start, end, location, busy, seq, intended, counter, goid, meetingType, isException, replace, tzStart, response] = await h.ids(
    [PSETID_APPOINTMENT, 0x820d], [PSETID_APPOINTMENT, 0x820e], [PSETID_APPOINTMENT, 0x8208], [PSETID_APPOINTMENT, 0x8205],
    [PSETID_APPOINTMENT, 0x8201], [PSETID_APPOINTMENT, 0x8224], [PSETID_APPOINTMENT, 0x8257],
    [PSETID_MEETING, 0x0003], [PSETID_MEETING, 0x0026], [PSETID_MEETING, 0x000a], [PSETID_APPOINTMENT, 0x8228],
    [PSETID_APPOINTMENT, 0x825e], [PSETID_APPOINTMENT, 0x8218],
  );
  return {
    START: tag(start!, PropType.Time), END: tag(end!, PropType.Time), LOCATION: tag(location!, PropType.String), BUSY: tag(busy!, PropType.Integer32),
    SEQUENCE: tag(seq!, PropType.Integer32), INTENDED: tag(intended!, PropType.Integer32), COUNTER: tag(counter!, PropType.Boolean),
    GOID: tag(goid!, PropType.Binary), MEETING_TYPE: tag(meetingType!, PropType.Integer32), IS_EXCEPTION: tag(isException!, PropType.Boolean),
    REPLACE: tag(replace!, PropType.Time), TZ_START: tag(tzStart!, PropType.Binary), RESPONSE_STATUS: tag(response!, PropType.Integer32),
  };
}

type Tags = Awaited<ReturnType<typeof tags>>;
type Recipient = { rowId: number; type: number; email: string; name: string; values?: number[] };

/** Creates a message in Drafts with `props` and `recipients` (RecipientFlags column) and submits it; the SubmitMessage return value. */
async function submit(h: Harness, props: Array<{ tag: number; value: unknown }>, recipients: Recipient[]): Promise<number> {
  const drafts = h.folder('Drafts');
  const r = await h.run(
    rop.openFolder(0, 1, drafts), rop.createMessage(1, 2, drafts),
    rop.setProperties(2, props as Array<{ tag: number; value: never }>),
    rop.modifyRecipients(2, recipients.map((x) => ({ ...x, values: x.values ?? [0x1] })), [Tag.RecipientFlags]),
    rop.submitMessage(2),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.ModifyRecipients);
  return responseHead(r).returnValue;
}

function meetingProps(t: Tags, cls: string, uid: string, extra: Array<{ tag: number; value: unknown }> = []): Array<{ tag: number; value: unknown }> {
  return [
    { tag: TAG.MessageClass, value: cls }, { tag: TAG.Subject, value: 'Planning' }, { tag: TAG.Body, value: 'Agenda' },
    { tag: t.GOID, value: globalObjectId(uid, null) },
    { tag: t.START, value: ft('2026-04-14T08:00:00Z') }, { tag: t.END, value: ft('2026-04-14T09:00:00Z') },
    { tag: t.LOCATION, value: 'Room 7' }, ...extra,
  ];
}

const vevent = (ics: string) => {
  const root = parseIcal(ics)!;
  return { root, method: getProperty(root, 'METHOD')?.value, main: parseCalendarObject(ics)!.main };
};

test('10.11 meetings: a Meeting Request goes out as iMIP REQUEST (UID from the GOID, the sender organizes); the organizer event takes the newer SEQUENCE', async () => {
  const h = new Harness();
  // the organizer's event, with the UID in lower-case hex (a GOID-encoded UID)
  const blob = Buffer.concat([Buffer.from('040000008200e00074c5b7101a82e008', 'hex'), Buffer.alloc(20), Buffer.from([16, 0, 0, 0]), randomBytes(16)]);
  const uid = blob.toString('hex');
  h.store.addEvent(h.calendarId, ical(null, `UID:${uid}`, 'DTSTART:20260414T080000Z', 'DTEND:20260414T090000Z', 'SUMMARY:Planning', 'SEQUENCE:0',
    'ORGANIZER:mailto:user@example.test', 'ATTENDEE:mailto:bob@example.test'));
  decodeLogon(await h.run(rop.logon(0)));
  const t = await tags(h);
  const rv = await submit(h, meetingProps(t, 'IPM.Schedule.Meeting.Request', uid, [
    { tag: t.SEQUENCE, value: 1 }, { tag: t.BUSY, value: 1 }, { tag: t.INTENDED, value: 2 },
  ]), [
    { rowId: 0, type: 1, email: 'user@example.test', name: 'User One', values: [0x3] },
    { rowId: 1, type: 1, email: 'bob@example.test', name: 'Bob' },
    { rowId: 2, type: 2, email: 'carol@example.test', name: 'Carol' },
  ]);
  assert.equal(rv, 0);
  assert.equal(h.store.sent.length, 1);
  const sent = h.store.sent[0]!.message;
  assert.deepEqual([sent.to, sent.cc], [['bob@example.test'], ['carol@example.test']], 'the organizer is not mailed');
  assert.equal(sent.calendar?.method, 'REQUEST');
  const { method, main, root } = vevent(sent.calendar!.ics);
  assert.equal(method, 'REQUEST');
  assert.equal(main.uid, uid, 'the stored UID exactly (the GOID gives it in upper case)');
  assert.equal(main.organizer, 'user@example.test');
  assert.deepEqual(main.attendees.map((a) => [a.email, a.role]), [['bob@example.test', 'REQ-PARTICIPANT'], ['carol@example.test', 'OPT-PARTICIPANT']]);
  assert.deepEqual([main.sequence, main.showAs, main.alarm, main.location], [1, 'BUSY', null, 'Room 7'], 'busy from PidLidIntendedBusyStatus, no reminder');
  assert.ok(!root.components[0]!.components.some((c) => c.name === 'VALARM'));
  assert.equal(parseCalendarObject(h.store.events[0]!.icalData)!.main.sequence, 1, 'the organizer event follows the request SEQUENCE');
});

test('10.11 meetings: a Meeting Cancellation goes out as CANCEL with STATUS:CANCELLED; a zoned time comes with its VTIMEZONE', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const t = await tags(h);
  const rv = await submit(h, meetingProps(t, 'IPM.Schedule.Meeting.Canceled', 'cancel-1@example.test', [
    { tag: t.SEQUENCE, value: 3 }, { tag: t.TZ_START, value: encodeTimeZoneDefinition('W. Europe Standard Time', [zoneRule('Europe/Berlin', 2026)], 0, false) },
  ]),
    [{ rowId: 0, type: 1, email: 'bob@example.test', name: 'Bob' }]);
  assert.equal(rv, 0);
  const { method, main, root } = vevent(h.store.sent[0]!.message.calendar!.ics);
  assert.deepEqual([method, main.uid, main.status, main.sequence, main.organizer], ['CANCEL', 'cancel-1@example.test', 'CANCELLED', 3, 'user@example.test']);
  assert.deepEqual([main.tzid, main.start.toISOString()], ['Europe/Berlin', '2026-04-14T08:00:00.000Z']);
  const vtz = root.components.find((c) => c.name === 'VTIMEZONE')!;
  assert.equal(getProperty(vtz, 'TZID')?.value, 'Europe/Berlin');
  const rule = (name: string): string[] => ['RRULE', 'TZOFFSETFROM', 'TZOFFSETTO'].map((p) => getProperty(vtz.components.find((c) => c.name === name)!, p)!.value);
  assert.deepEqual(rule('DAYLIGHT'), ['FREQ=YEARLY;BYDAY=-1SU;BYMONTH=3', '+0100', '+0200']);
  assert.deepEqual(rule('STANDARD'), ['FREQ=YEARLY;BYDAY=-1SU;BYMONTH=10', '+0200', '+0100']);
});

test('10.11 meetings: refusals — counter proposal, forward notification, no GOID, a sender the user may not send as', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const t = await tags(h);
  const bob = [{ rowId: 0, type: 1, email: 'bob@example.test', name: 'Bob' }];
  assert.equal(await submit(h, meetingProps(t, 'IPM.Schedule.Meeting.Resp.Tent', 'x@ext.test', [{ tag: t.COUNTER, value: true }]), bob), Ec.NotSupported);
  assert.equal(await submit(h, meetingProps(t, 'IPM.Schedule.Meeting.Notification.Forward', 'x@ext.test'), bob), Ec.NotSupported);
  assert.equal(await submit(h, [{ tag: TAG.MessageClass, value: 'IPM.Schedule.Meeting.Request' }, { tag: TAG.Subject, value: 'x' }], bob), Ec.NotSupported);
  h.store.allowedSenders = ['user@example.test'];
  assert.equal(await submit(h, meetingProps(t, 'IPM.Schedule.Meeting.Request', 'x@ext.test', [
    { tag: Tag.SentRepresentingEmailAddress, value: 'boss@example.test' }, { tag: Tag.SentRepresentingAddressType, value: 'SMTP' },
  ]), bob), Ec.AccessDenied, 'organizing as another address needs send-as');
  assert.equal(h.store.sent.length, 0);
});

test('10.11 meetings: a received REQUEST is served as a meeting request, accepted into the calendar, answered with a REPLY that updates PARTSTAT', async () => {
  const h = new Harness();
  const inbox = h.store.folderByName('mb1', 'INBOX');
  const msg = h.store.addMessage(inbox.id, { subject: 'Planning', fromAddr: 'alice@ext.test', toAddrs: ['user@example.test'] });
  msg.content.calendar = ical('REQUEST', 'UID:inv-2@ext.test', 'DTSTART:20260414T080000Z', 'DTEND:20260414T090000Z', 'SUMMARY:Planning',
    'LOCATION:Room 9', 'SEQUENCE:0', 'ORGANIZER;CN=Alice:mailto:alice@ext.test',
    'ATTENDEE;CN=User One;RSVP=TRUE;PARTSTAT=NEEDS-ACTION:mailto:user@example.test', 'ATTENDEE;CN=Bob:mailto:bob@example.test');
  decodeLogon(await h.run(rop.logon(0)));
  const t = await tags(h);
  const cols = [TAG.MessageClass, t.GOID, t.MEETING_TYPE, t.INTENDED, t.BUSY, Tag.ResponseRequested, t.START, t.END];
  let r = await h.run(rop.openFolder(0, 1, h.folder('INBOX')), rop.openMessage(1, 2, h.folder('INBOX'), makeId(BigInt(msg.summary.uid))), rop.getPropertiesSpecific(2, cols));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  const open = decodeOpenMessage(r);
  assert.equal(open.returnValue, 0);
  assert.deepEqual(open.recipients.map((x) => x.email), ['alice@ext.test', 'user@example.test', 'bob@example.test']);
  assert.deepEqual(open.values.map((v) => v[0]), [0x3, 0x1, 0x1], 'the organizer row carries recipOrganizer');
  ok(r, RopId.GetPropertiesSpecific);
  const served = readRow(r, cols);
  assert.deepEqual(served.slice(0, 6), ['IPM.Schedule.Meeting.Request', globalObjectId('inv-2@ext.test', null), 0x1, 2, 1, true]);

  // Accept: the client copies the request into a meeting object in the calendar …
  r = await h.run(
    rop.openFolder(0, 3, CALENDAR), rop.createMessage(3, 4, CALENDAR),
    rop.setProperties(4, [
      { tag: TAG.MessageClass, value: 'IPM.Appointment' }, { tag: TAG.Subject, value: 'Planning' },
      { tag: t.GOID, value: served[1] as Buffer }, { tag: t.START, value: served[6] as bigint }, { tag: t.END, value: served[7] as bigint },
      { tag: t.RESPONSE_STATUS, value: 3 },
    ] as Array<{ tag: number; value: never }>),
    rop.modifyRecipients(4, open.recipients.map((x, i) => ({ rowId: i, type: x.type, email: x.email, name: x.name, values: [open.values[i]![0]!] })), [Tag.RecipientFlags]),
    rop.saveChangesMessage(4, 4),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.ModifyRecipients);
  ok(r, RopId.SaveChangesMessage); r.u8();
  const mid = r.u64();
  const event = parseCalendarObject(h.store.eventWrites.at(-1)!)!.main;
  assert.deepEqual([event.uid, event.organizer], ['inv-2@ext.test', 'alice@ext.test'], 'the meeting object keeps the UID and the external organizer');
  assert.equal(event.attendees.find((a) => a.email === 'user@example.test')?.partstat, 'ACCEPTED', 'accepted without a response: PidLidResponseStatus → own PARTSTAT');
  r = await h.run(rop.openMessage(3, 5, CALENDAR, mid), rop.getPropertiesSpecific(5, [t.RESPONSE_STATUS]));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [t.RESPONSE_STATUS]), [3], 'served again as accepted');

  // … and sends the response.
  const rv = await submit(h, meetingProps(t, 'IPM.Schedule.Meeting.Resp.Pos', 'inv-2@ext.test'), [{ rowId: 0, type: 1, email: 'alice@ext.test', name: 'Alice' }]);
  assert.equal(rv, 0);
  const sent = h.store.sent.at(-1)!.message;
  assert.deepEqual(sent.to, ['alice@ext.test']);
  const reply = vevent(sent.calendar!.ics);
  assert.equal(reply.method, 'REPLY');
  assert.deepEqual([reply.main.uid, reply.main.organizer, reply.main.sequence], ['inv-2@ext.test', 'alice@ext.test', 0]);
  assert.deepEqual(reply.main.attendees.map((a) => [a.email, a.partstat]), [['user@example.test', 'ACCEPTED']]);
  const own = parseCalendarObject(h.store.eventWrites.at(-1)!)!.main;
  assert.equal(own.attendees.find((a) => a.email === 'user@example.test')?.partstat, 'ACCEPTED', 'the own event holds the response');
});

test('10.11 meetings: received CANCEL and REPLY get their meeting classes; other iMIP stays a note', async () => {
  const h = new Harness();
  const inbox = h.store.folderByName('mb1', 'INBOX');
  const event = ['UID:inv-3@ext.test', 'DTSTART:20260414T080000Z', 'DTEND:20260414T090000Z', 'SUMMARY:Planning'];
  const add = (method: string, ...lines: string[]): bigint => {
    const m = h.store.addMessage(inbox.id);
    m.content.calendar = ical(method, ...event, ...lines);
    return makeId(BigInt(m.summary.uid));
  };
  const cancel = add('CANCEL', 'ORGANIZER:mailto:alice@ext.test', 'ATTENDEE:mailto:user@example.test', 'STATUS:CANCELLED');
  const decline = add('REPLY', 'ORGANIZER:mailto:user@example.test', 'ATTENDEE;PARTSTAT=DECLINED:mailto:bob@example.test');
  const publish = add('PUBLISH');
  decodeLogon(await h.run(rop.logon(0)));
  for (const [mid, cls] of [[cancel, 'IPM.Schedule.Meeting.Canceled'], [decline, 'IPM.Schedule.Meeting.Resp.Neg'], [publish, 'IPM.Note']] as const) {
    const r = await h.run(rop.openFolder(0, 1, h.folder('INBOX')), rop.openMessage(1, 2, h.folder('INBOX'), mid), rop.getPropertiesSpecific(2, [TAG.MessageClass]));
    ok(r, RopId.OpenFolder); r.u8(); r.u8();
    decodeOpenMessage(r);
    ok(r, RopId.GetPropertiesSpecific);
    assert.deepEqual(readRow(r, [TAG.MessageClass]), [cls]);
  }
});
