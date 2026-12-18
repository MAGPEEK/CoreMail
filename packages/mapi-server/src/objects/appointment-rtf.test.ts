/**
 * 10.11.1: appointment bodies written as PidTagRtfCompressed only (desktop clients often write
 * just that): an online save takes the RTF text when the client changed the RTF and not
 * PidTagBody, a new appointment takes the text of encapsulated HTML; an RTF that gives the
 * served text again or cannot be read leaves the description as it is.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeRopBuffer } from '../rop/engine.js';
import { ROP_REGISTRY } from '../rop/registry.js';
import { RopId } from '../rop/codes.js';
import { HANDLE_UNUSED } from '../rop/handles.js';
import { MapiSession } from '../session/session.js';
import { MemoryStore } from '../testing/memory-store.js';
import { rop, ropInput, ropOutput, decodeLogon, decodeQueryRows, decodeOpenMessage, readRow, responseHead, Writer, TAG, type Reader } from '../testing/mapi-client.js';
import { parseCalendarObject } from '@coremail/core/calendar';
import { PropType, Tag, tag } from '../props/tags.js';
import { toFileTime } from '../props/values.js';
import { makeId } from '../ids.js';
import { appointmentOf } from './appointment.js';
import { patchedAppointment } from './appointment-write.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const NOW = new Date('2026-03-01T00:00:00Z');
const CALENDAR = makeId(11n);
const PSETID_APPOINTMENT = Buffer.from('0220060000000000c000000000000046', 'hex');
const REVIEW = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', 'BEGIN:VEVENT', 'DTSTAMP:20260101T000000Z', 'UID:single-1@example.test',
  'DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', 'SUMMARY:Review', 'DESCRIPTION:Agenda', 'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');

/** An UNCOMPRESSED (MS-OXRTFCP "MELA") PidTagRtfCompressed value. */
function rtfValue(rtf: string): Buffer {
  const body = Buffer.from(rtf, 'latin1');
  const header = Buffer.alloc(16);
  header.writeUInt32LE(body.length + 12, 0);
  header.writeUInt32LE(body.length, 4);
  header.writeUInt32LE(0x414c454d, 8);
  return Buffer.concat([header, body]);
}
const fromText = (text: string): Buffer => rtfValue(`{\\rtf1\\ansi\\ansicpg1252\\fromtext \\deff0{\\fonttbl{\\f0\\fswiss Arial;}}\\f0 ${text}}`);

class Harness {
  store = new MemoryStore();
  session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
  handles: number[] = [U, U, U, U, U, U, U, U];

  constructor() {
    this.store.addMailbox({ mailboxId: 'mb1', kind: 'own', email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' });
    this.store.addEvent(this.store.addCalendar('u1', 'Calendar', { isDefault: true }).id, REVIEW);
  }

  async run(...rops: Buffer[]): Promise<Reader> {
    const out = ropOutput(await executeRopBuffer(ropInput(rops, this.handles), { session: this.session, store: this.store, registry: ROP_REGISTRY, now: () => NOW }, 0x8000));
    this.handles = out.handles;
    return out.responses;
  }

  mid = 0n;

  /** Opens Review (handle 3), sets `values`, saves; returns the stored event's summary + description. */
  async saveReview(values: Array<{ tag: number; value: Buffer | string }>): Promise<[string, string]> {
    decodeLogon(await this.run(rop.logon(0)));
    let r = await this.run(rop.openFolder(0, 1, CALENDAR), rop.getContentsTable(1, 2), rop.setColumns(2, [TAG.Mid, TAG.Subject]), rop.queryRows(2, 50));
    ok(r, RopId.OpenFolder); r.u8(); r.u8();
    ok(r, RopId.GetContentsTable); r.u32();
    ok(r, RopId.SetColumns); r.u8();
    const mid = decodeQueryRows(r, [TAG.Mid, TAG.Subject]).rows.find((x) => x[1] === 'Review')![0] as bigint;
    this.mid = mid;
    r = await this.run(rop.openMessage(1, 3, CALENDAR, mid), rop.setProperties(3, values), rop.saveChangesMessage(3, 3));
    assert.equal(decodeOpenMessage(r).returnValue, 0);
    ok(r, RopId.SetProperties); r.u16();
    ok(r, RopId.SaveChangesMessage);
    const main = parseCalendarObject(this.store.events[0]!.icalData)!.main;
    return [main.summary, main.description];
  }
}

function ok(r: Reader, ropId: number): void {
  const head = responseHead(r);
  assert.equal(head.ropId, ropId);
  assert.equal(head.returnValue, 0, `ROP 0x${ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
}

test('10.11.1 online save: only PidTagRtfCompressed written — its text becomes the description', async () => {
  const h = new Harness();
  const rtf = fromText('New agenda:\\par 1. Caf\\\'e9\\par');
  assert.deepEqual(await h.saveReview([{ tag: Tag.RtfCompressed, value: rtf }]), ['Review', 'New agenda:\n1. Café\n']);
  // opened again: the computed body is the new description, the client's RTF comes back from the property bag
  const r = await h.run(rop.release(3), rop.openMessage(1, 3, CALENDAR, h.mid), rop.getPropertiesSpecific(3, [TAG.Body, Tag.RtfCompressed]));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r, RopId.GetPropertiesSpecific);
  const [body, served] = readRow(r, [TAG.Body, Tag.RtfCompressed]);
  assert.equal((body as string).replace(/\r\n/g, '\n'), 'New agenda:\n1. Café\n');
  assert.deepEqual(served, rtf);
});

test('10.11.1 online save: a changed PidTagBody wins over the RTF', async () => {
  const h = new Harness();
  const saved = await h.saveReview([{ tag: TAG.Body, value: 'Body text' }, { tag: Tag.RtfCompressed, value: fromText('RTF text') }]);
  assert.deepEqual(saved, ['Review', 'Body text']);
});

test('10.11.1 online save: an RTF with the served text, or an unreadable one, leaves the event as it is', async () => {
  for (const rtf of [fromText('Agenda\\par'), Buffer.from([0x10, 0, 0, 0]), rtfValue('not rtf')]) {
    const h = new Harness();
    const before = h.store.events[0]!.icalData;
    assert.deepEqual(await h.saveReview([{ tag: Tag.RtfCompressed, value: rtf }, { tag: TAG.Subject, value: 'Review' }]), ['Review', 'Agenda']);
    assert.equal(h.store.events[0]!.icalData, before, 'nothing written');
  }
});

test('10.11.1 a new appointment with an HTML body only in RTF (\\fromhtml1): the text of the HTML', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const w = new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(2);
  for (const lid of [0x820d, 0x820e]) w.u8(0).bytes(PSETID_APPOINTMENT).u32(lid);
  let r = await h.run(w.toBuffer());
  ok(r, RopId.GetPropertyIdsFromNames);
  const [start, end] = Array.from({ length: r.u16() }, () => r.u16());
  const html = rtfValue('{\\rtf1\\ansi\\ansicpg1252\\fromhtml1 \\deff0{\\fonttbl{\\f0\\fswiss Arial;}}{\\*\\htmltag64}'
    + '{\\*\\htmltag <p>}{\\htmlrtf \\b \\htmlrtf0 Bring{\\*\\htmltag <br>}\\htmlrtf\\line\\htmlrtf0 slides}{\\*\\htmltag </p>}\\htmlrtf\\par\\htmlrtf0}');
  r = await h.run(
    rop.openFolder(0, 1, CALENDAR), rop.createMessage(1, 2, CALENDAR),
    rop.setProperties(2, [
      { tag: TAG.MessageClass, value: 'IPM.Appointment' }, { tag: TAG.Subject, value: 'Planning' }, { tag: Tag.RtfCompressed, value: html },
      { tag: tag(start!, PropType.Time), value: toFileTime(new Date('2026-04-14T08:00:00Z')) }, { tag: tag(end!, PropType.Time), value: toFileTime(new Date('2026-04-14T09:00:00Z')) },
    ]),
    rop.saveChangesMessage(2, 2),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage);
  const created = parseCalendarObject(h.store.eventWrites.at(-1)!)!.main;
  assert.deepEqual([created.summary, created.description.trim()], ['Planning', 'Bring\nslides']);
});

test('10.11.1 cached-mode upload: an RTF body gives the description, alone or next to the served PidTagBody', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const logon = [...h.session.logons.values()][0]!;
  const record = (await h.store.calendarEvents(logon.mailbox, [h.store.events[0]!.id]))[0]!;
  const served = appointmentOf(logon, 11n, 1n, record, NOW)!;
  const rtf = fromText('Uploaded\\par');
  const withoutBody = new Map(served.props);
  withoutBody.delete(Tag.Body);
  for (const props of [withoutBody, new Map(served.props)]) {
    props.set(Tag.RtfCompressed, rtf);
    const saved = patchedAppointment(logon, served, { ...served, props }, record.icalData, NOW, true);
    assert.equal(parseCalendarObject(saved!)!.main.description, 'Uploaded\n');
  }
});
