/**
 * 10.11 cached mode for calendar folders and FAI messages (MS-OXCFXICS):
 * calendar subfolders in the hierarchy download, appointments as full
 * messages (recipients, exceptions as embedded messages, named properties)
 * in contents downloads, change numbers from the mailbox modSeq counter,
 * deletions from IdsetGiven, FAI messages (SynchronizationFlags FAI,
 * CnsetSeenFAI), and uploads that keep the client's IDs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeRopBuffer } from '../rop/engine.js';
import { ROP_REGISTRY } from '../rop/registry.js';
import { RopId } from '../rop/codes.js';
import { HANDLE_UNUSED } from '../rop/handles.js';
import { MapiSession } from '../session/session.js';
import { MemoryStore } from '../testing/memory-store.js';
import {
  rop, ropInput, ropOutput, decodeLogon, responseHead, decodeGetBuffer, decodeIcsStream, decodeHierarchyStream, globcntOfId, clientChange, ICS, TAG, Writer, type Reader,
} from '../testing/mapi-client.js';
import { IdSet } from './idset.js';
import { calendarFolderCounter, folderCounterForRow, makeId, replicaGuid } from '../ids.js';
import { PropType, Tag, tag } from '../props/tags.js';
import { toFileTime } from '../props/values.js';
import { globalObjectId } from '../calendar/goid.js';
import { parseCalendarObject } from '@coremail/core/calendar';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const OWN = { mailboxId: 'mb1', kind: 'own' as const, email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' };
const REPLICA = replicaGuid('mb1');
const NOW = new Date('2026-03-01T00:00:00Z');
const CALENDAR = 11n;
const PSETID_APPOINTMENT = Buffer.from('0220060000000000c000000000000046', 'hex');
const START_WHOLE = `${PSETID_APPOINTMENT.toString('hex')}:820d`;
const FLAGS = ICS.FlagUnicode | ICS.FlagNormal | ICS.FlagReadState | ICS.FlagFAI;
const EXTRA = ICS.ExtraEid | ICS.ExtraCN;
const IMPORT_ASSOCIATED = 0x10;
const PCL_TAG = 0x65e30102;

const ical = (...events: string[][]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', ...events.flatMap((e) => ['BEGIN:VEVENT', 'DTSTAMP:20260101T000000Z', ...e, 'END:VEVENT']), 'END:VCALENDAR', ''].join('\r\n');
const REVIEW = (summary: string): string => ical([
  'UID:single-1@example.test', 'DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', `SUMMARY:${summary}`,
  'ORGANIZER;CN=User One:mailto:user@example.test',
  'ATTENDEE;CN=Bob;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:bob@example.test',
  'ATTENDEE;CN=Carol;ROLE=OPT-PARTICIPANT:mailto:carol@example.test',
]);
const STANDUP = ical([
  'UID:weekly-1@example.test', 'DTSTART:20260302T080000Z', 'DTEND:20260302T083000Z', 'RRULE:FREQ=WEEKLY;COUNT=5', 'SUMMARY:Standup',
], [
  'UID:weekly-1@example.test', 'RECURRENCE-ID:20260309T080000Z', 'DTSTART:20260309T100000Z', 'DTEND:20260309T103000Z', 'SUMMARY:Standup moved',
]);
const HOLIDAY = ical(['UID:allday@example.test', 'DTSTART;VALUE=DATE:20260320', 'DTEND;VALUE=DATE:20260321', 'SUMMARY:Holiday']);

function sourceKey(globcnt: bigint): Buffer {
  const b = Buffer.alloc(22);
  REPLICA.copy(b, 0);
  b.writeUIntBE(Number(globcnt), 16, 6);
  return b;
}
const globcnt = (key: unknown): bigint => BigInt((key as Buffer).readUIntBE(16, 6));

class Harness {
  store = new MemoryStore();
  session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
  handles: number[] = Array.from({ length: 10 }, () => U);
  folderIds: bigint[] = [];
  main: string;
  team: string;

  constructor() {
    this.store.addMailbox(OWN);
    this.main = this.store.addCalendar('u1', 'Calendar', { isDefault: true }).id;
    this.team = this.store.addCalendar('u1', 'Team', { sortOrder: 1 }).id;
  }

  async run(...rops: Buffer[]): Promise<Reader> {
    const out = ropOutput(await executeRopBuffer(ropInput(rops, this.handles), { session: this.session, store: this.store, registry: ROP_REGISTRY, now: () => NOW }, 0x8000));
    this.handles = out.handles;
    return out.responses;
  }

  async logon(): Promise<void> { this.folderIds = decodeLogon(await this.run(rop.logon(0))).folderIds; }
  get ipmSubtree(): bigint { return this.folderIds[3]!; }
  get inbox(): bigint { return this.folderIds[4]!; }
}

function ok(r: Reader, ropId: number): void {
  const head = responseHead(r);
  assert.equal(head.ropId, ropId);
  assert.equal(head.returnValue, 0, `ROP 0x${ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
}

async function download(h: Harness, folderId: bigint, type: number, state?: Map<number, Buffer>, flags = FLAGS): Promise<ReturnType<typeof decodeIcsStream> & { stream: Buffer }> {
  let r = await h.run(rop.openFolder(0, 1, folderId), rop.syncConfigure(1, 2, type, flags, EXTRA));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationConfigure);
  for (const [t, value] of state ?? []) {
    r = await h.run(rop.uploadStateBegin(2, t, value.length), rop.uploadStateContinue(2, value), rop.uploadStateEnd(2));
    ok(r, RopId.SynchronizationUploadStateStreamBegin); ok(r, RopId.SynchronizationUploadStateStreamContinue); ok(r, RopId.SynchronizationUploadStateStreamEnd);
  }
  const parts: Buffer[] = [];
  for (;;) {
    const g = decodeGetBuffer(await h.run(rop.getBuffer(2, 0x1000)));
    assert.equal(g.returnValue, 0);
    parts.push(g.data);
    if (g.status === 0x0003) break;
  }
  const stream = Buffer.concat(parts);
  return { ...decodeIcsStream(stream), stream };
}

async function collectorState(h: Harness, collectorIndex: number): Promise<Map<number, Buffer>> {
  ok(await h.run(rop.getTransferState(collectorIndex, 9)), RopId.SynchronizationGetTransferState);
  const parts: Buffer[] = [];
  for (;;) {
    const g = decodeGetBuffer(await h.run(rop.getBuffer(9, 0xbabe)));
    parts.push(g.data);
    if (g.status === 3) break;
  }
  return decodeIcsStream(Buffer.concat(parts)).state;
}

/** A download state with the client's own IDs given and an upload context's state merged in. */
function mergeStates(download: Map<number, Buffer>, upload: Map<number, Buffer>, own: bigint[]): Map<number, Buffer> {
  const out = new Map(download);
  out.set(ICS.IdsetGiven, IdSet.decodeGuidForm(out.get(ICS.IdsetGiven)!).add(REPLICA, own).encodeGuidForm());
  for (const [t, value] of upload) {
    const mine = out.get(t);
    out.set(t, mine ? IdSet.decodeGuidForm(mine).union(IdSet.decodeGuidForm(value)).encodeGuidForm() : value);
  }
  return out;
}

const subjects = (res: { messages: Array<{ props: Map<number, unknown> }> }): unknown[] => res.messages.map((m) => m.props.get(TAG.Subject));

test('10.11 hierarchy sync: calendar subfolders under Calendar (counter 11 kept); rename and deletion of a calendar flow', async () => {
  const h = new Harness();
  await h.logon();
  const first = await download(h, h.ipmSubtree, ICS.SyncHierarchy, undefined, ICS.FlagUnicode);
  const folders = decodeHierarchyStream(first.stream);
  const calendar = folders.find((f) => f.get(TAG.DisplayName) === 'Calendar')!;
  const team = folders.find((f) => f.get(TAG.DisplayName) === 'Team')!;
  assert.deepEqual(calendar.get(ICS.SourceKey), sourceKey(CALENDAR), 'the default calendar keeps counter 11');
  assert.deepEqual(team.get(ICS.ParentSourceKey), sourceKey(CALENDAR), 'another calendar is a subfolder of Calendar');

  await h.store.renameCalendar(OWN, h.team, 'Team B');
  const renamed = await download(h, h.ipmSubtree, ICS.SyncHierarchy, first.state, ICS.FlagUnicode);
  assert.deepEqual(decodeHierarchyStream(renamed.stream).map((f) => f.get(TAG.DisplayName)), ['Team B'], 'only the renamed calendar; Calendar keeps its change number');
  await h.store.deleteCalendar(OWN, h.team);
  const gone = await download(h, h.ipmSubtree, ICS.SyncHierarchy, renamed.state, ICS.FlagUnicode);
  assert.deepEqual(gone.deleted, [globcnt(team.get(ICS.SourceKey))]);
});

test('10.11 contents sync of a calendar: appointments as full messages (recipients, exception as embedded message, named properties); incremental change / new / deleted by another client', async () => {
  const h = new Harness();
  const review = h.store.addEvent(h.main, REVIEW('Review'));
  const standup = h.store.addEvent(h.main, STANDUP);
  h.store.addEvent(h.team, HOLIDAY);
  await h.logon();
  const first = await download(h, makeId(CALENDAR), ICS.SyncContents);
  assert.deepEqual(subjects(first).sort(), ['Review', 'Standup'], 'only the calendar of the folder');
  const rv = first.messages.find((m) => m.props.get(TAG.Subject) === 'Review')!;
  const su = first.messages.find((m) => m.props.get(TAG.Subject) === 'Standup')!;
  assert.equal(rv.props.get(TAG.MessageClass), 'IPM.Appointment');
  assert.equal(rv.header.get(Tag.Associated), false);
  assert.equal(rv.recipients.length, 3, 'organizer and two attendees');
  assert.equal(typeof rv.named.get(START_WHOLE), 'bigint', 'named property with its name (PSETID_Appointment 0x820D)');
  assert.equal(su.attachments.length, 1, 'one exception');
  assert.equal(su.embedded.get(0)?.props.get(TAG.Subject), 'Standup moved', 'the exception as embedded message');
  const reviewId = globcnt(rv.header.get(ICS.SourceKey));
  const standupId = globcnt(su.header.get(ICS.SourceKey));
  const reviewCn = rv.header.get(ICS.ChangeNumber) as bigint;

  // another client (CalDAV, webmail): a change in place, a new event, a deletion
  Object.assign(review, { icalData: REVIEW('Review v2'), updatedAt: new Date('2026-03-02T00:00:00Z') });
  h.store.addEvent(h.main, ical(['UID:new@example.test', 'DTSTART:20260311T090000Z', 'DTEND:20260311T100000Z', 'SUMMARY:New']));
  await h.store.deleteCalendarEvents(OWN, [standup.id]);
  const next = await download(h, makeId(CALENDAR), ICS.SyncContents, first.state);
  assert.deepEqual(subjects(next).sort(), ['New', 'Review v2']);
  const changed = next.messages.find((m) => m.props.get(TAG.Subject) === 'Review v2')!;
  assert.equal(globcnt(changed.header.get(ICS.SourceKey)), reviewId, 'changed in place: same ID');
  assert.ok((changed.header.get(ICS.ChangeNumber) as bigint) > reviewCn, 'a newer change number');
  assert.deepEqual(next.deleted, [standupId]);
  assert.deepEqual(next.read, [], 'no read states for appointments');

  const quiet = await download(h, makeId(CALENDAR), ICS.SyncContents, next.state);
  assert.deepEqual([quiet.messages.length, quiet.deleted.length], [0, 0], 'nothing more');
});

test('10.11 FAI sync: associated messages first with SynchronizationFlags FAI (CnsetSeenFAI), changed, deleted; a Normal-only download neither sends nor deletes them', async () => {
  const h = new Harness();
  h.store.addMessage(h.store.folderByName('mb1', 'INBOX').id, { subject: 'Mail' });
  await h.logon();
  const inbox = globcntOfId(h.inbox);
  const saved = await h.store.saveAssociated(OWN, inbox, null, Buffer.from('[]'));
  if (saved === 'folder-full') throw new Error('folder-full');
  const first = await download(h, h.inbox, ICS.SyncContents);
  assert.deepEqual(first.messages.map((m) => m.header.get(Tag.Associated)), [true, false], 'FAI first');
  assert.equal(globcnt(first.messages[0]!.header.get(ICS.SourceKey)), saved.counter);
  assert.ok(first.state.has(ICS.CnsetSeenFai));

  const normalOnly = await download(h, h.inbox, ICS.SyncContents, first.state, ICS.FlagUnicode | ICS.FlagNormal | ICS.FlagReadState);
  assert.deepEqual([normalOnly.messages.length, normalOnly.deleted.length], [0, 0], 'present though not synchronized');

  await h.store.saveAssociated(OWN, inbox, saved.counter, Buffer.from('[]'));
  const changed = await download(h, h.inbox, ICS.SyncContents, first.state);
  assert.deepEqual(changed.messages.map((m) => [m.header.get(Tag.Associated), globcnt(m.header.get(ICS.SourceKey))]), [[true, saved.counter]]);

  await h.store.deleteAssociated(OWN, inbox, [saved.counter]);
  const gone = await download(h, h.inbox, ICS.SyncContents, changed.state);
  assert.deepEqual([gone.messages.length, gone.deleted], [0, [saved.counter]]);
});

test('10.11 upload: a new appointment and a FAI message keep their client IDs; no echo in the next download; a conflicting change keeps the server version; deletions through the collector', async () => {
  const h = new Harness();
  const review = h.store.addEvent(h.main, REVIEW('Review'));
  await h.logon();
  const initial = await download(h, makeId(CALENDAR), ICS.SyncContents);
  const reviewId = globcnt(initial.messages[0]!.header.get(ICS.SourceKey));
  let r = await h.run(rop.getLocalReplicaIds(0, 4));
  ok(r, RopId.GetLocalReplicaIds); r.bytes(16);
  const localId = BigInt(r.bytes(6).readUIntBE(0, 6));

  // named property IDs of the appointment start / end (created at logon for a mailbox with calendars)
  const w = new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(2);
  w.u8(0).bytes(PSETID_APPOINTMENT).u32(0x820d).u8(0).bytes(PSETID_APPOINTMENT).u32(0x820e);
  r = await h.run(w.toBuffer());
  ok(r, RopId.GetPropertyIdsFromNames); r.u16();
  const [start, end] = [tag(r.u16(), PropType.Time), tag(r.u16(), PropType.Time)];

  r = await h.run(
    rop.openFolder(0, 1, makeId(CALENDAR)), rop.openCollector(1, 4, true),
    rop.importMessageChange(4, 5, sourceKey(localId)),
    rop.setProperties(5, [
      { tag: TAG.MessageClass, value: 'IPM.Appointment' }, { tag: TAG.Subject, value: 'Planned offline' },
      { tag: start, value: toFileTime(new Date('2026-04-14T08:00:00Z')) }, { tag: end, value: toFileTime(new Date('2026-04-14T09:00:00Z')) },
    ]),
    rop.saveChangesMessage(5, 5),
    rop.importMessageChange(4, 6, sourceKey(localId + 1n), IMPORT_ASSOCIATED),
    rop.setProperties(6, [{ tag: TAG.MessageClass, value: 'IPM.Microsoft.FolderDesign.NamedView' }, { tag: TAG.Subject, value: 'My view' }]),
    rop.saveChangesMessage(6, 6),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  ok(r, RopId.SynchronizationImportMessageChange); r.u64();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8();
  assert.equal(r.u64(), makeId(localId), 'the appointment keeps the client ID');
  ok(r, RopId.SynchronizationImportMessageChange); r.u64();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8();
  assert.equal(r.u64(), makeId(localId + 1n), 'the FAI message keeps the client ID');
  const created = h.store.events.find((e) => e.icalData.includes('SUMMARY:Planned offline'))!;
  assert.ok(created, 'written as a calendar event');
  assert.equal(h.store.mapiObjects.find((o) => o.calendarEventId === created.id)?.clientId, localId);
  assert.deepEqual((await h.store.listAssociated('mb1', CALENDAR)).map((a) => a.counter), [localId + 1n]);

  // a change of the review made without the server's version (FailOnConflict) → SyncConflict, the server version stays
  r = await h.run(rop.importMessageChange(4, 7, sourceKey(reviewId), 0x40, clientChange()));
  assert.equal(responseHead(r).returnValue, 0x80040802);
  // a change based on the downloaded version applies to the same event (the import carries the whole message)
  const downloadedPcl = initial.messages[0]!.header.get(PCL_TAG) as Buffer;
  r = await h.run(rop.importMessageChange(4, 7, sourceKey(reviewId), 0, clientChange(downloadedPcl)),
    rop.setProperties(7, [
      { tag: TAG.MessageClass, value: 'IPM.Appointment' }, { tag: TAG.Subject, value: 'Review (A)' },
      { tag: start, value: toFileTime(new Date('2026-03-10T09:00:00Z')) }, { tag: end, value: toFileTime(new Date('2026-03-10T10:00:00Z')) },
    ]),
    rop.saveChangesMessage(7, 7));
  ok(r, RopId.SynchronizationImportMessageChange); r.u64();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8();
  assert.equal(r.u64(), makeId(reviewId), 'same ID');
  assert.match(h.store.events.find((e) => e.id === review.id)!.icalData, /SUMMARY:Review \(A\)/);
  r = await h.run(rop.importMessageChange(4, 7, sourceKey(reviewId), 0, clientChange()), rop.saveChangesMessage(7, 7));
  ok(r, RopId.SynchronizationImportMessageChange); r.u64();
  ok(r, RopId.SaveChangesMessage);
  assert.match(h.store.events.find((e) => e.id === review.id)!.icalData, /SUMMARY:Review \(A\)/, 'a conflict without FailOnConflict keeps the server version');

  const uploadState = await collectorState(h, 4);
  const state = mergeStates(initial.state, uploadState, [localId, localId + 1n]);
  const next = await download(h, makeId(CALENDAR), ICS.SyncContents, state);
  assert.deepEqual([next.messages.length, next.deleted.length], [0, 0], 'no echo of the client\'s own appointment and FAI message');

  r = await h.run(rop.importDeletes(4, 0, [sourceKey(localId), sourceKey(localId + 1n)]));
  ok(r, RopId.SynchronizationImportDeletes);
  assert.equal(h.store.events.some((e) => e.id === created.id), false, 'appointment deleted');
  assert.deepEqual(await h.store.listAssociated('mb1', CALENDAR), [], 'FAI message deleted');
  assert.equal((await h.store.clientIdOwner('mb1', localId))?.kind, 'retired', 'the deleted IDs stay known');
  assert.equal((await h.store.clientIdOwner('mb1', localId + 1n))?.kind, 'retired');
});

test('10.11 upload: a calendar folder created offline under Calendar keeps its client ID; renamed and deleted through the hierarchy collector', async () => {
  const h = new Harness();
  await h.logon();
  let r = await h.run(rop.getLocalReplicaIds(0, 4));
  ok(r, RopId.GetLocalReplicaIds); r.bytes(16);
  const localId = BigInt(r.bytes(6).readUIntBE(0, 6));
  r = await h.run(rop.openFolder(0, 1, h.ipmSubtree), rop.openCollector(1, 4, false),
    rop.importHierarchyChange(4, sourceKey(CALENDAR), sourceKey(localId), 'Offline Cal'));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  ok(r, RopId.SynchronizationImportHierarchyChange);
  const created = h.store.calendars.find((c) => c.name === 'Offline Cal')!;
  assert.ok(created, 'a calendar');
  const tree = decodeHierarchyStream((await download(h, h.ipmSubtree, ICS.SyncHierarchy, undefined, ICS.FlagUnicode)).stream);
  const folder = tree.find((f) => f.get(TAG.DisplayName) === 'Offline Cal')!;
  assert.deepEqual([folder.get(ICS.SourceKey), folder.get(ICS.ParentSourceKey)], [sourceKey(localId), sourceKey(CALENDAR)], 'kept client ID, under Calendar');

  r = await h.run(rop.importHierarchyChange(4, sourceKey(CALENDAR), sourceKey(localId), 'Renamed Cal'), rop.importDeletes(4, 0x01, [sourceKey(CALENDAR)]));
  ok(r, RopId.SynchronizationImportHierarchyChange); r.u64();
  assert.equal(responseHead(r).returnValue, 0x80070005, 'the Calendar folder cannot be deleted');
  assert.equal(h.store.calendars.find((c) => c.id === created.id)?.name, 'Renamed Cal');
  r = await h.run(rop.importDeletes(4, 0x01, [sourceKey(localId)]));
  ok(r, RopId.SynchronizationImportDeletes);
  assert.equal(h.store.calendars.some((c) => c.id === created.id), false, 'deleted');
});

test('10.17.1 upload: a calendar moved into Deleted Items through the hierarchy collector is deleted with its events and downloaded as deleted; the Calendar folder itself stays', async () => {
  const h = new Harness();
  await h.logon();
  const trash = sourceKey(folderCounterForRow(h.store.folderByName('mb1', 'Trash').id));
  const first = await download(h, h.ipmSubtree, ICS.SyncHierarchy, undefined, ICS.FlagUnicode);
  const team = decodeHierarchyStream(first.stream).find((f) => f.get(TAG.DisplayName) === 'Team')!.get(ICS.SourceKey) as Buffer;
  h.store.addEvent(h.team, STANDUP);
  let r = await h.run(rop.openFolder(0, 1, h.ipmSubtree), rop.openCollector(1, 4, false),
    rop.importHierarchyChange(4, trash, team, 'Team'), rop.importHierarchyChange(4, trash, sourceKey(CALENDAR), 'Calendar'));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  ok(r, RopId.SynchronizationImportHierarchyChange); r.u64();
  assert.equal(responseHead(r).returnValue, 0x80070005, 'the Calendar folder cannot be moved');
  assert.equal(h.store.calendars.some((c) => c.id === h.team), false, 'calendar deleted');
  assert.equal(h.store.events.some((e) => e.calendarId === h.team), false, 'its events deleted');
  const next = await download(h, h.ipmSubtree, ICS.SyncHierarchy, mergeStates(first.state, await collectorState(h, 4), []), ICS.FlagUnicode);
  assert.deepEqual(next.deleted, [globcnt(team)], 'reported deleted');
  assert.ok(h.store.calendars.some((c) => c.name === 'Calendar'), 'the default calendar stays');
});

test('10.18.0 a calendar deleted for a client upload: a new session opens it as an empty deleted placeholder (contents download only); unknown and other mailboxes\' IDs stay ecNotFound', async () => {
  const NOT_FOUND = 0x8004010f;
  const h = new Harness();
  await h.logon();
  const trash = sourceKey(folderCounterForRow(h.store.folderByName('mb1', 'Trash').id));
  let r = await h.run(rop.getLocalReplicaIds(0, 4));
  ok(r, RopId.GetLocalReplicaIds); r.bytes(16);
  const localId = BigInt(r.bytes(6).readUIntBE(0, 6));
  r = await h.run(rop.openFolder(0, 1, h.ipmSubtree), rop.openCollector(1, 4, false),
    rop.importHierarchyChange(4, sourceKey(CALENDAR), sourceKey(localId), 'Offline Cal'));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  ok(r, RopId.SynchronizationImportHierarchyChange);
  const first = await download(h, h.ipmSubtree, ICS.SyncHierarchy, undefined, ICS.FlagUnicode);
  const team = globcnt(decodeHierarchyStream(first.stream).find((f) => f.get(TAG.DisplayName) === 'Team')!.get(ICS.SourceKey));
  h.store.addEvent(h.team, STANDUP);
  // a view FAI message left under the client-ID calendar's counter must not come back
  const fai = await h.store.saveAssociated(OWN, localId, null, Buffer.from('[]'));
  if (fai === 'folder-full') throw new Error('folder-full');

  // 1. both calendars (client ID and server ID) moved into Deleted Items: deleted, IDs reported deleted
  r = await h.run(rop.openFolder(0, 1, h.ipmSubtree), rop.openCollector(1, 4, false),
    rop.importHierarchyChange(4, trash, sourceKey(localId), 'Offline Cal'), rop.importHierarchyChange(4, trash, sourceKey(team), 'Team'));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  ok(r, RopId.SynchronizationImportHierarchyChange); r.u64();
  ok(r, RopId.SynchronizationImportHierarchyChange);
  assert.deepEqual(h.store.calendars.map((c) => c.name), ['Calendar'], 'both deleted');
  assert.equal((await h.store.clientIdOwner('mb1', localId))?.kind, 'retired');
  const next = await download(h, h.ipmSubtree, ICS.SyncHierarchy, mergeStates(first.state, await collectorState(h, 4), [localId]), ICS.FlagUnicode);
  assert.deepEqual([...next.deleted].sort(), [localId, team].sort(), 'reported deleted');

  // 2. a new session syncs the folders' contents before any hierarchy download: an empty contents stream
  const s = new Harness();
  s.store = h.store;
  await s.logon();
  for (const id of [localId, team]) {
    const res = await download(s, makeId(id), ICS.SyncContents);
    assert.deepEqual([res.messages.length, res.deleted, res.ended], [0, [], true], `empty download of ${id}`);
    assert.ok(res.state.has(ICS.IdsetGiven), 'with a final state');
  }

  // 3. every other ROP on the placeholder fails; unknown IDs and another mailbox's deleted IDs stay ecNotFound
  const refused: Array<[number, Buffer]> = [
    [RopId.SynchronizationConfigure, rop.syncConfigure(1, 2, ICS.SyncHierarchy, ICS.FlagUnicode)],
    [RopId.SynchronizationOpenCollector, rop.openCollector(1, 2, true)],
    [RopId.GetContentsTable, rop.getContentsTable(1, 2)],
    [RopId.GetHierarchyTable, rop.getHierarchyTable(1, 2)],
    [RopId.CreateMessage, rop.createMessage(1, 2, makeId(localId))],
    [RopId.CreateFolder, rop.createFolder(1, 2, 'Child')],
    [RopId.GetPropertiesSpecific, rop.getPropertiesSpecific(1, [TAG.DisplayName])],
  ];
  for (const [id, req] of refused) {
    r = await s.run(rop.openFolder(0, 1, makeId(localId)), req);
    ok(r, RopId.OpenFolder); r.u8(); r.u8();
    const head = responseHead(r);
    assert.deepEqual([head.ropId, head.returnValue], [id, NOT_FOUND], `ROP 0x${id.toString(16)} refused`);
  }
  assert.deepEqual(h.store.calendars.map((c) => c.name), ['Calendar'], 'nothing resurrected');
  assert.equal((await h.store.listAssociated('mb1', localId)).length, 1, 'no FAI written under the placeholder');

  await h.store.addDeletedFolderIds('mb2', [localId + 2n]); // deleted in another mailbox
  for (const id of [localId + 3n, 0x7123n, localId + 2n]) {
    const head = responseHead(await s.run(rop.openFolder(0, 1, makeId(id))));
    assert.deepEqual([head.ropId, head.returnValue], [RopId.OpenFolder, NOT_FOUND], `ID ${id} not openable`);
  }
});

test('10.11 upload: an appointment created offline and moved to another calendar takes the destination ID; the source reports the old ID deleted, which stays known', async () => {
  const h = new Harness();
  await h.logon();
  const team = decodeHierarchyStream((await download(h, h.ipmSubtree, ICS.SyncHierarchy, undefined, ICS.FlagUnicode)).stream)
    .find((f) => f.get(TAG.DisplayName) === 'Team')!.get(ICS.SourceKey) as Buffer;
  const teamId = makeId(globcnt(team));
  const calState = (await download(h, makeId(CALENDAR), ICS.SyncContents)).state;
  const teamState = (await download(h, teamId, ICS.SyncContents)).state;
  let r = await h.run(rop.getLocalReplicaIds(0, 4));
  ok(r, RopId.GetLocalReplicaIds); r.bytes(16);
  const l1 = BigInt(r.bytes(6).readUIntBE(0, 6));
  const w = new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(2);
  w.u8(0).bytes(PSETID_APPOINTMENT).u32(0x820d).u8(0).bytes(PSETID_APPOINTMENT).u32(0x820e);
  r = await h.run(w.toBuffer());
  ok(r, RopId.GetPropertyIdsFromNames); r.u16();
  const [start, end] = [tag(r.u16(), PropType.Time), tag(r.u16(), PropType.Time)];
  r = await h.run(rop.openFolder(0, 1, makeId(CALENDAR)), rop.openCollector(1, 4, true), rop.importMessageChange(4, 5, sourceKey(l1)),
    rop.setProperties(5, [
      { tag: TAG.MessageClass, value: 'IPM.Appointment' }, { tag: TAG.Subject, value: 'Wandering' },
      { tag: start, value: toFileTime(new Date('2026-04-14T08:00:00Z')) }, { tag: end, value: toFileTime(new Date('2026-04-14T09:00:00Z')) },
    ]), rop.saveChangesMessage(5, 5));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  ok(r, RopId.SynchronizationImportMessageChange); r.u64();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8();
  assert.equal(r.u64(), makeId(l1));
  const calUpload = await collectorState(h, 4);

  r = await h.run(rop.openFolder(0, 6, teamId), rop.openCollector(6, 7, true), rop.importMessageMove(7, sourceKey(CALENDAR), sourceKey(l1), sourceKey(l1 + 1n)));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  ok(r, RopId.SynchronizationImportMessageMove);
  const event = h.store.events.find((e) => e.icalData.includes('SUMMARY:Wandering'))!;
  assert.equal(event.calendarId, h.team, 'moved');
  const teamUpload = await collectorState(h, 7);

  const inTeam = await download(h, teamId, ICS.SyncContents, mergeStates(teamState, teamUpload, [l1 + 1n]));
  assert.deepEqual([inTeam.messages.length, inTeam.deleted.length], [0, 0], 'the client\'s own move: no echo');
  const inCal = await download(h, makeId(CALENDAR), ICS.SyncContents, mergeStates(calState, calUpload, [l1]));
  assert.deepEqual([inCal.messages.length, inCal.deleted], [0, [l1]], 'the old ID is deleted from Calendar');
  assert.equal((await h.store.clientIdOwner('mb1', l1))?.kind, 'retired');
  assert.deepEqual(await h.store.clientIdOwner('mb1', l1 + 1n), { kind: 'event', eventId: event.id });
});

test('10.12 upload: an appointment moved to Deleted Items stays there as the appointment under the client\'s ID; moved back it is an event again; other appointment / mail crossings are refused', async () => {
  const h = new Harness();
  h.store.addEvent(h.main, REVIEW('Review'));
  h.store.addEvent(h.main, STANDUP);
  const inboxMail = h.store.addMessage(h.store.folderByName('mb1', 'INBOX').id, { subject: 'Mail' });
  await h.logon();
  const trash = makeId(folderCounterForRow(h.store.folderByName('mb1', 'Trash').id));
  const cal = await download(h, makeId(CALENDAR), ICS.SyncContents);
  const reviewId = globcnt(cal.messages.find((m) => m.props.get(TAG.Subject) === 'Review')!.header.get(ICS.SourceKey));
  const standupId = globcnt(cal.messages.find((m) => m.props.get(TAG.Subject) === 'Standup')!.header.get(ICS.SourceKey));
  const trashState = (await download(h, trash, ICS.SyncContents)).state;
  let r = await h.run(rop.getLocalReplicaIds(0, 4));
  ok(r, RopId.GetLocalReplicaIds); r.bytes(16);
  const localId = BigInt(r.bytes(6).readUIntBE(0, 6));

  r = await h.run(rop.openFolder(0, 1, trash), rop.openCollector(1, 4, true), rop.importMessageMove(4, sourceKey(CALENDAR), sourceKey(reviewId), sourceKey(localId)));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  ok(r, RopId.SynchronizationImportMessageMove);
  assert.equal(r.u64(), 0n, 'MessageId 0 (MS-OXCFXICS 2.2.3.2.4.4.2)');
  assert.equal(h.store.events.some((e) => e.icalData.includes('SUMMARY:Review')), false, 'the event is deleted');
  assert.equal([...h.store.deletedAppointments.values()].filter((v) => v.includes('SUMMARY:Review')).length, 1, 'kept in Deleted Items');
  const trashNext = await download(h, trash, ICS.SyncContents, mergeStates(trashState, await collectorState(h, 4), [localId]));
  assert.deepEqual([trashNext.messages.length, trashNext.deleted], [0, []], 'the client\'s copy in Deleted Items is the stored one');
  const fresh = await download(h, trash, ICS.SyncContents);
  const kept = fresh.messages.find((m) => m.props.get(TAG.Subject) === 'Review')!;
  assert.deepEqual([globcnt(kept.header.get(ICS.SourceKey)), kept.props.get(TAG.MessageClass)], [localId, 'IPM.Appointment'], 'a fresh download: the appointment under the client\'s ID');
  const calNext = await download(h, makeId(CALENDAR), ICS.SyncContents, cal.state);
  assert.deepEqual([calNext.messages.length, calNext.deleted], [0, [reviewId]], 'the source reports the appointment deleted');

  // moved back into the calendar: an event again, the message goes (MS-OXCFXICS 2.2.3.2.4.4)
  r = await h.run(rop.openFolder(0, 1, makeId(CALENDAR)), rop.openCollector(1, 4, true), rop.importMessageMove(4, sourceKey(globcntOfId(trash)), sourceKey(localId), sourceKey(localId + 3n)));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  ok(r, RopId.SynchronizationImportMessageMove);
  assert.equal(h.store.events.filter((e) => e.icalData.includes('SUMMARY:Review')).length, 1, 'restored');
  assert.equal((await download(h, trash, ICS.SyncContents)).messages.some((m) => m.props.get(TAG.Subject) === 'Review'), false, 'gone from Deleted Items');
  const back = await download(h, makeId(CALENDAR), ICS.SyncContents);
  assert.equal(globcnt(back.messages.find((m) => m.props.get(TAG.Subject) === 'Review')!.header.get(ICS.SourceKey)), localId + 3n, 'under the client\'s ID');

  // appointments into a mail folder other than Deleted Items, mail into a calendar: refused like online mode
  const inbox = h.inbox;
  r = await h.run(rop.openFolder(0, 5, inbox), rop.openCollector(5, 6, true), rop.importMessageMove(6, sourceKey(CALENDAR), sourceKey(standupId), sourceKey(localId + 1n)),
    rop.openFolder(0, 7, makeId(CALENDAR)), rop.openCollector(7, 8, true),
    rop.importMessageMove(8, sourceKey(globcntOfId(inbox)), sourceKey(BigInt(inboxMail.summary.uid)), sourceKey(localId + 2n)),
    rop.importReadStateChanges(8, [{ sourceKey: sourceKey(standupId), read: false }]));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  assert.equal(responseHead(r).returnValue, 0x80040102, 'appointment → Inbox: ecNotSupported');
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  assert.equal(responseHead(r).returnValue, 0x80040102, 'mail → calendar: ecNotSupported');
  ok(r, RopId.SynchronizationImportReadStateChanges);
  assert.equal(h.store.events.some((e) => e.icalData.includes('SUMMARY:Standup')), true, 'the standup stays');
});

test('10.11 cached mode: a received iMIP REQUEST in the Inbox downloads as a meeting request (class, GOID by name, organizer row flagged)', async () => {
  const h = new Harness();
  const m = h.store.addMessage(h.store.folderByName('mb1', 'INBOX').id, { subject: 'Planning' });
  m.content.calendar = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'DTSTAMP:20260101T000000Z',
    'UID:inv-9@ext.test', 'DTSTART:20260414T080000Z', 'DTEND:20260414T090000Z', 'SUMMARY:Planning', 'SEQUENCE:2',
    'ORGANIZER:mailto:alice@ext.test', 'ATTENDEE;RSVP=TRUE:mailto:user@example.test', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  await h.logon();
  const res = await download(h, h.inbox, ICS.SyncContents);
  const msg = res.messages.find((x) => x.props.get(TAG.Subject) === 'Planning')!;
  assert.equal(msg.props.get(TAG.MessageClass), 'IPM.Schedule.Meeting.Request');
  assert.deepEqual(msg.named.get('90dad86e0b451b1098da00aa003f1305:3'), globalObjectId('inv-9@ext.test', null), 'PidLidGlobalObjectId');
  assert.equal(msg.named.get('90dad86e0b451b1098da00aa003f1305:26'), 0x10000, 'PidLidMeetingType mtgFull for an update');
  assert.deepEqual(msg.recipients.map((r) => [r.get(TAG.SmtpAddress), r.get(Tag.RecipientFlags)]), [['alice@ext.test', 0x3], ['user@example.test', 0x1]]);
});

test('10.11 upload: an appointment change without PidTagBody — the text of PidTagHtml, unchanged for an RTF-only body, none without any body (whole-message upload)', async () => {
  const h = new Harness();
  const event = h.store.addEvent(h.main, ical(['UID:notes@example.test', 'DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', 'SUMMARY:Notes', 'DESCRIPTION:Agenda']));
  await h.logon();
  const initial = await download(h, makeId(CALENDAR), ICS.SyncContents);
  const id = globcnt(initial.messages[0]!.header.get(ICS.SourceKey));
  const w = new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(2);
  w.u8(0).bytes(PSETID_APPOINTMENT).u32(0x820d).u8(0).bytes(PSETID_APPOINTMENT).u32(0x820e);
  let r = await h.run(w.toBuffer());
  ok(r, RopId.GetPropertyIdsFromNames); r.u16();
  const [start, end] = [tag(r.u16(), PropType.Time), tag(r.u16(), PropType.Time)];
  ok(await h.run(rop.openFolder(0, 1, makeId(CALENDAR)), rop.openCollector(1, 4, true)), RopId.OpenFolder);
  let change = clientChange(initial.messages[0]!.header.get(PCL_TAG) as Buffer);
  const upload = async (extra: Array<{ tag: number; value: Buffer | string }>): Promise<string> => {
    r = await h.run(rop.importMessageChange(4, 5, sourceKey(id), 0, change),
      rop.setProperties(5, [
        { tag: TAG.MessageClass, value: 'IPM.Appointment' }, { tag: TAG.Subject, value: 'Notes' },
        { tag: start, value: toFileTime(new Date('2026-03-10T09:00:00Z')) }, { tag: end, value: toFileTime(new Date('2026-03-10T10:00:00Z')) }, ...extra,
      ]), rop.saveChangesMessage(5, 5), rop.release(5));
    ok(r, RopId.SynchronizationImportMessageChange); r.u64();
    ok(r, RopId.SetProperties); r.u16();
    ok(r, RopId.SaveChangesMessage);
    change = clientChange(change.pcl);
    return parseCalendarObject(event.icalData)!.main.description ?? '';
  };
  assert.equal(await upload([{ tag: Tag.RtfCompressed, value: Buffer.from([0x10, 0, 0, 0]) }]), 'Agenda', 'RTF only: unchanged');
  assert.equal(await upload([{ tag: Tag.Html, value: Buffer.from('<p>New <b>agenda</b> &amp; notes</p>') }]), 'New agenda & notes', 'the text of the HTML body');
  assert.equal(await upload([]), '', 'no body at all: the upload removed it');
});

test('10.12 cached mode on a shared calendar: hierarchy folder, masked contents, owner changes as new CNs, PRIVATE→CONFIDENTIAL as a deletion, access change and revocation', async () => {
  const h = new Harness();
  h.store.users.set('u2', { email: 'boss@example.test', displayName: 'Boss' });
  const boss = h.store.addCalendar('u2', 'Board', { isDefault: true }).id;
  const board = h.store.addEvent(boss, REVIEW('Board meeting'));
  const doctor = h.store.addEvent(boss, ical(['UID:doctor@example.test', 'DTSTART:20260311T090000Z', 'DTEND:20260311T100000Z', 'SUMMARY:Doctor', 'CLASS:PRIVATE']), { classification: 'PRIVATE' });
  h.store.addEvent(h.store.addCalendar('u2', 'Not shared').id, HOLIDAY);
  const share = { calendarId: boss, granteeId: 'u1', permission: 'READ' as 'READ' | 'WRITE' };
  h.store.shares.push(share);
  await h.logon();
  const folder = makeId(calendarFolderCounter(boss));

  const tree = await download(h, h.ipmSubtree, ICS.SyncHierarchy, undefined, ICS.FlagUnicode);
  const sharedFolder = decodeHierarchyStream(tree.stream).find((f) => f.get(TAG.DisplayName) === '[Geteilt] Board')!;
  assert.deepEqual(sharedFolder.get(ICS.ParentSourceKey), sourceKey(CALENDAR), 'a subfolder of Calendar');
  assert.equal(decodeHierarchyStream(tree.stream).some((f) => f.get(TAG.DisplayName) === 'Not shared'), false);

  const first = await download(h, folder, ICS.SyncContents);
  assert.deepEqual(subjects(first).sort(), ['Beschäftigt', 'Board meeting']);
  const boardMsg = first.messages.find((m) => m.props.get(TAG.Subject) === 'Board meeting')!;
  const doctorId = globcnt(first.messages.find((m) => m.props.get(TAG.Subject) === 'Beschäftigt')!.header.get(ICS.SourceKey));
  const boardCn = boardMsg.header.get(ICS.ChangeNumber) as bigint;

  h.store.touchEvent(board.id, REVIEW('Board meeting v2'));
  h.store.touchEvent(doctor.id, doctor.icalData.replace('CLASS:PRIVATE', 'CLASS:CONFIDENTIAL'), 'CONFIDENTIAL');
  const next = await download(h, folder, ICS.SyncContents, first.state);
  assert.deepEqual(subjects(next), ['Board meeting v2']);
  assert.ok((next.messages[0]!.header.get(ICS.ChangeNumber) as bigint) > boardCn, 'a newer change number of this mailbox');
  assert.deepEqual(next.deleted, [doctorId], 'now hidden: deleted for the grantee');

  share.permission = 'WRITE';
  const upgraded = await download(h, h.ipmSubtree, ICS.SyncHierarchy, tree.state, ICS.FlagUnicode);
  assert.deepEqual(decodeHierarchyStream(upgraded.stream).map((f) => f.get(TAG.DisplayName)), ['[Geteilt] Board'], 'the access change is a folder change');
  h.store.shares.splice(h.store.shares.indexOf(share), 1);
  const revoked = await download(h, h.ipmSubtree, ICS.SyncHierarchy, upgraded.state, ICS.FlagUnicode);
  assert.deepEqual(revoked.deleted, [globcnt(sharedFolder.get(ICS.SourceKey))]);
});
