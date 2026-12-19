/**
 * 10.16.0 contacts over MAPI (MS-OXOCNTC): the user's contacts as IPM.Contact messages of the
 * Contacts folder — rows, open, create, modify (patched into the vCard: what the client cannot
 * see survives), delete, refusals — and in cached mode (MS-OXCFXICS): download with change
 * numbers, changes by another client, upload keeping the client's IDs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeRopBuffer } from '../engine.js';
import { ROP_REGISTRY } from '../registry.js';
import { Ec, RopId } from '../codes.js';
import { HANDLE_UNUSED } from '../handles.js';
import { MapiSession } from '../../session/session.js';
import { MemoryStore } from '../../testing/memory-store.js';
import {
  rop, ropInput, ropOutput, decodeLogon, decodeQueryRows, decodeOpenMessage, decodeGetBuffer, decodeIcsStream, readRow, responseHead,
  clientChange, ICS, TAG, Writer, type Reader,
} from '../../testing/mapi-client.js';
import { PropType, Tag, tag } from '../../props/tags.js';
import { toFileTime } from '../../props/values.js';
import { folderCounterForRow, makeId, replicaGuid } from '../../ids.js';
import { dispatchUserEvent } from '../../emsmdb/notify/bus.js';
import { MAX_CONTACT_VCARD_BYTES } from './contacts.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const NOW = new Date('2026-03-01T00:00:00Z');
const CONTACTS = makeId(12n);
const PSETID_ADDRESS = Buffer.from('0420060000000000c000000000000046', 'hex');
const PS_PUBLIC_STRINGS = Buffer.from('2903020000000000c000000000000046', 'hex');
const S = (id: number): number => tag(id, PropType.String);
const P = {
  GivenName: S(0x3a06), Surname: S(0x3a11), Company: S(0x3a16), Title: S(0x3a17), Department: S(0x3a18),
  BusinessPhone: S(0x3a08), Mobile: S(0x3a1c), Car: S(0x3a1e), BusinessFax: S(0x3a24), HomeCity: S(0x3a59),
  Birthday: tag(0x3a42, PropType.Time), Children: tag(0x3a58, PropType.MultipleString),
};
const FLAGS = ICS.FlagUnicode | ICS.FlagNormal | ICS.FlagReadState | ICS.FlagFAI;
const EXTRA = ICS.ExtraEid | ICS.ExtraCN;
const PCL_TAG = 0x65e30102;

const vcard = (...lines: string[]): string => ['BEGIN:VCARD', 'VERSION:3.0', ...lines, 'END:VCARD', ''].join('\r\n');
const JANE = vcard(
  'UID:jane-1', 'FN:Jane Doe', 'N:Doe;Jane;;;', 'ORG:Acme;Sales', 'TITLE:Manager',
  'EMAIL;TYPE=INTERNET,WORK:jane@acme.test', 'EMAIL;TYPE=INTERNET,HOME:jane@home.test', 'EMAIL;TYPE=INTERNET:j3@x.test', 'EMAIL;TYPE=INTERNET:j4@x.test',
  'TEL;TYPE=WORK,VOICE:+49 30 1', 'TEL;TYPE=CELL:+49 170 2', 'TEL;TYPE=WORK,FAX:+49 30 9',
  'ADR;TYPE=HOME:;;Main St 1;Berlin;;10115;Germany', 'BDAY:1980-05-17', 'NOTE:Met at the fair', 'CATEGORIES:VIP,Customer',
  'X-RELATED;TYPE=CHILD:Tom', 'X-CUSTOM-THING:keep me',
);
const ACME = vcard('UID:acme-1', 'FN:Acme Desk', 'ORG:Acme', 'EMAIL;TYPE=INTERNET:desk@acme.test');

class Harness {
  store = new MemoryStore();
  session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
  handles: number[] = Array.from({ length: 10 }, () => U);
  jane: string;

  constructor() {
    this.store.addMailbox({ mailboxId: 'mb1', kind: 'own', email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' });
    this.jane = this.store.addContact('u1', JANE).id;
    this.store.addContact('u1', ACME);
    this.store.addContact('u2', vcard('UID:other', 'FN:Not Mine'));
  }

  async run(...rops: Buffer[]): Promise<Reader> {
    const out = ropOutput(await executeRopBuffer(ropInput(rops, this.handles), { session: this.session, store: this.store, registry: ROP_REGISTRY, now: () => NOW }, 0x8000));
    this.handles = out.handles;
    return out.responses;
  }

  /** Tags of the PSETID_Address properties (and PidNameKeywords) the tests use. */
  async names(): Promise<Record<'EMAIL1' | 'EMAIL1_NAME' | 'EMAIL3' | 'FILE_UNDER' | 'WORK_STREET' | 'WORK_CITY' | 'HOME_ADDRESS' | 'BIRTHDAY_LOCAL' | 'KEYWORDS', number>> {
    const defs: Array<[string, Buffer, number | string, number]> = [
      ['EMAIL1', PSETID_ADDRESS, 0x8083, PropType.String], ['EMAIL1_NAME', PSETID_ADDRESS, 0x8080, PropType.String],
      ['EMAIL3', PSETID_ADDRESS, 0x80a3, PropType.String], ['FILE_UNDER', PSETID_ADDRESS, 0x8005, PropType.String],
      ['WORK_STREET', PSETID_ADDRESS, 0x8045, PropType.String], ['WORK_CITY', PSETID_ADDRESS, 0x8046, PropType.String],
      ['HOME_ADDRESS', PSETID_ADDRESS, 0x801a, PropType.String], ['BIRTHDAY_LOCAL', PSETID_ADDRESS, 0x80de, PropType.Time],
      ['KEYWORDS', PS_PUBLIC_STRINGS, 'Keywords', PropType.MultipleString],
    ];
    const w = new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(defs.length);
    for (const [, guid, n] of defs) {
      if (typeof n === 'number') w.u8(0).bytes(guid).u32(n);
      else { const s = Buffer.from(n, 'utf16le'); w.u8(1).bytes(guid).u8(s.length + 2).bytes(s).u16(0); }
    }
    const r = await this.run(w.toBuffer());
    ok(r, RopId.GetPropertyIdsFromNames);
    assert.equal(r.u16(), defs.length);
    return Object.fromEntries(defs.map(([name, , , type]) => [name, tag(r.u16(), type)])) as never;
  }
}

function ok(r: Reader, ropId: number, index?: number): void {
  const head = responseHead(r);
  assert.equal(head.ropId, ropId);
  assert.equal(head.returnValue, 0, `ROP 0x${ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
  if (index !== undefined) assert.equal(head.index, index);
}

const ft = (iso: string): bigint => toFileTime(new Date(iso));
const TRASH = (h: Harness): bigint => makeId(folderCounterForRow(h.store.folderByName('mb1', 'Trash').id));

/** Opens the Contacts folder (handle 1) and its contents table (handle 2); returns its rows for `columns`. */
async function rows(h: Harness, columns: number[]): Promise<unknown[][]> {
  const r = await h.run(rop.openFolder(0, 1, CONTACTS), rop.getContentsTable(1, 2), rop.setColumns(2, columns), rop.queryRows(2, 50));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetContentsTable); r.u32();
  ok(r, RopId.SetColumns); r.u8();
  return decodeQueryRows(r, columns).rows;
}

async function midOf(h: Harness, name: string): Promise<bigint> {
  const found = (await rows(h, [TAG.DisplayName, TAG.Mid])).find((x) => x[0] === name);
  assert.ok(found, `contact ${name}`);
  return found[1] as bigint;
}

/** Opens a contact (handle 3, the folder at handle 1) and reads `columns`. */
async function open(h: Harness, mid: bigint, columns: number[], mode = 0x03): Promise<unknown[]> {
  const r = await h.run(rop.release(3), rop.openMessage(1, 3, CONTACTS, mid, mode), rop.getPropertiesSpecific(3, columns));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r, RopId.GetPropertiesSpecific);
  return readRow(r, columns);
}

async function save(h: Harness, values: Array<{ tag: number; value: string | bigint | number | string[] }>): Promise<number> {
  const r = await h.run(rop.setProperties(3, values), rop.saveChangesMessage(3, 3));
  ok(r, RopId.SetProperties); r.u16();
  return responseHead(r).returnValue;
}

test('10.16.0 Contacts folder: the user\'s contacts as IPM.Contact rows and messages (MS-OXOCNTC properties, PSETID_Address)', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const n = await h.names();
  let r = await h.run(rop.openFolder(0, 1, CONTACTS), rop.getPropertiesSpecific(1, [Tag.ContainerClass, Tag.ContentCount]));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetPropertiesSpecific);
  assert.deepEqual(readRow(r, [Tag.ContainerClass, Tag.ContentCount]), ['IPF.Contact', 2], 'only the user\'s own contacts');

  const cols = [TAG.DisplayName, TAG.MessageClass, TAG.Subject, n.EMAIL1, n.EMAIL1_NAME, P.GivenName, P.Surname, P.Company, P.Department, P.Title,
    P.BusinessPhone, P.Mobile, P.BusinessFax, P.HomeCity, n.FILE_UNDER];
  assert.deepEqual(await rows(h, cols), [
    ['Jane Doe', 'IPM.Contact', 'Jane Doe', 'jane@acme.test', 'Jane Doe (jane@acme.test)', 'Jane', 'Doe', 'Acme', 'Sales', 'Manager',
      '+49 30 1', '+49 170 2', '+49 30 9', 'Berlin', 'Doe, Jane'],
    ['Acme Desk', 'IPM.Contact', 'Acme Desk', 'desk@acme.test', 'Acme Desk (desk@acme.test)', { error: 0x8004010f }, { error: 0x8004010f }, 'Acme',
      { error: 0x8004010f }, { error: 0x8004010f }, { error: 0x8004010f }, { error: 0x8004010f }, { error: 0x8004010f }, { error: 0x8004010f }, 'Acme Desk'],
  ]);
  const mid = await midOf(h, 'Jane Doe');
  assert.deepEqual(await open(h, mid, [TAG.Body, P.Birthday, n.BIRTHDAY_LOCAL, n.KEYWORDS, n.EMAIL3, n.HOME_ADDRESS, P.Children]), [
    'Met at the fair', ft('1980-05-17T11:59:00Z'), ft('1980-05-17T00:00:00Z'), ['VIP', 'Customer'], 'j3@x.test', 'Main St 1\r\n10115 Berlin\r\nGermany', ['Tom'],
  ]);
});

test('10.16.0 write: a contact created over MAPI becomes a vCard through the contact writer; read back', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const n = await h.names();
  let r = await h.run(rop.openFolder(0, 1, CONTACTS), rop.createMessage(1, 3, CONTACTS));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage, 3); r.u8();
  assert.equal(await save(h, [
    { tag: TAG.MessageClass, value: 'IPM.Contact' }, { tag: TAG.DisplayName, value: 'Max Mustermann' }, { tag: P.GivenName, value: 'Max' },
    { tag: P.Surname, value: 'Mustermann' }, { tag: P.Company, value: 'Muster GmbH' }, { tag: n.EMAIL1, value: 'max@muster.test' },
    { tag: P.Mobile, value: '+49 151 1' }, { tag: P.Car, value: '+49 151 9' }, { tag: n.WORK_STREET, value: 'Hafen 2' }, { tag: n.WORK_CITY, value: 'Hamburg' },
    { tag: n.BIRTHDAY_LOCAL, value: ft('1990-02-03T00:00:00Z') }, { tag: TAG.Body, value: 'Hello' }, { tag: n.KEYWORDS, value: ['Red'] },
  ]), 0);
  r = await h.run(rop.getPropertiesSpecific(3, [TAG.Mid]));
  ok(r, RopId.GetPropertiesSpecific);
  const [mid] = readRow(r, [TAG.Mid]);
  assert.equal(h.store.contactWrites.length, 1);
  const written = h.store.contactWrites[0]!;
  for (const re of [/\r\nFN:Max Mustermann\r\n/, /\r\nN:Mustermann;Max;;;\r\n/, /\r\nORG:Muster GmbH/, /\r\nEMAIL[^:]*:max@muster\.test\r\n/,
    /\r\nTEL;TYPE=[^:]*cell[^:]*:\+49 151 1\r\n/i, /\r\nTEL;TYPE=[^:]*car[^:]*:\+49 151 9\r\n/i, /\r\nADR;TYPE=WORK:;;Hafen 2;Hamburg;;;\r\n/i,
    /\r\nBDAY[^:]*:1990-?02-?03\r\n/, /\r\nNOTE:Hello\r\n/, /\r\nCATEGORIES:Red\r\n/, /\r\nUID:/]) assert.match(written, re);
  assert.deepEqual(h.store.contactEvents.map((e) => [e.userId, e.action]), [['u1', 'create']]);
  assert.deepEqual(await open(h, mid as bigint, [TAG.DisplayName, n.EMAIL1, P.Car, n.WORK_CITY, P.Birthday]),
    ['Max Mustermann', 'max@muster.test', '+49 151 9', 'Hamburg', ft('1990-02-03T11:59:00Z')]);
});

test('10.16.0 write: a change patches the stored vCard — what no slot shows (4th e-mail, X- properties, kept parameters) survives; an unchanged save writes nothing', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const mid = await midOf(h, 'Jane Doe');
  await open(h, mid, [TAG.DisplayName]);
  assert.equal(await save(h, [{ tag: P.Title, value: 'Director' }, { tag: P.BusinessPhone, value: '+49 30 5' }]), 0);
  assert.equal(h.store.contactWrites.length, 1);
  const written = h.store.contactWrites[0]!;
  assert.match(written, /\r\nTITLE:Director\r\n/);
  assert.match(written, /\r\nTEL;TYPE=WORK,VOICE:\+49 30 5\r\n/, 'the same entry, its parameters kept');
  for (const kept of ['EMAIL;TYPE=INTERNET:j4@x.test', 'EMAIL;TYPE=INTERNET,HOME:jane@home.test', 'X-CUSTOM-THING:keep me', 'TEL;TYPE=WORK,FAX:+49 30 9',
    'X-RELATED;TYPE=CHILD:Tom', 'NOTE:Met at the fair', 'BDAY:1980-05-17', 'UID:jane-1']) assert.ok(written.includes(`\r\n${kept}\r\n`), kept);
  assert.ok(!written.includes('+49 30 1'));
  assert.deepEqual(h.store.contactEvents.map((e) => e.action), ['update']);

  // saved again without a change, and opened and saved unchanged: no write
  ok(await h.run(rop.saveChangesMessage(3, 3)), RopId.SaveChangesMessage);
  await open(h, mid, [TAG.DisplayName]);
  ok(await h.run(rop.saveChangesMessage(3, 3)), RopId.SaveChangesMessage);
  assert.equal(h.store.contactWrites.length, 1);

  // another client changes the contact: the next open shows it, a MAPI change applies to that version
  h.store.touchContact(h.jane, h.store.contactRows.find((c) => c.id === h.jane)!.vcardData.replace('ORG:Acme;Sales', 'ORG:Acme;Marketing'));
  assert.deepEqual(await open(h, mid, [P.Department, P.Title]), ['Marketing', 'Director']);
  assert.equal(await save(h, [{ tag: P.Surname, value: 'Smith' }, { tag: TAG.DisplayName, value: 'Jane Smith' }]), 0);
  assert.match(h.store.contactWrites[1]!, /\r\nN:Smith;Jane;;;\r\n/);
  assert.match(h.store.contactWrites[1]!, /\r\nFN:Jane Smith\r\n/);
  assert.match(h.store.contactWrites[1]!, /\r\nORG:Acme;Marketing\r\n/);
});

test('10.16.0 write: delete, a move to Deleted Items deletes; copies, contact groups, read-only delegates and shared mailboxes are refused or empty', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const jane = await midOf(h, 'Jane Doe');
  const desk = await midOf(h, 'Acme Desk');
  let r = await h.run(rop.openFolder(0, 2, TRASH(h)), rop.moveCopyMessages(1, 2, [jane], true), rop.moveCopyMessages(1, 2, [jane], false));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  assert.equal(responseHead(r).returnValue, Ec.NotSupported, 'no copy out of the address book'); r.u8();
  ok(r, RopId.MoveCopyMessages); assert.equal(r.u8(), 0);
  r = await h.run(rop.deleteMessages(1, [desk]));
  ok(r, RopId.DeleteMessages); assert.equal(r.u8(), 0);
  assert.deepEqual(h.store.contactRows.map((c) => c.userId), ['u2']);
  assert.deepEqual(h.store.contactEvents.map((e) => e.action), ['delete', 'delete']);

  r = await h.run(rop.createMessage(1, 3, CONTACTS));
  ok(r, RopId.CreateMessage); r.u8();
  assert.equal(await save(h, [{ tag: TAG.MessageClass, value: 'IPM.DistList' }, { tag: TAG.DisplayName, value: 'Team' }]), Ec.NotSupported);
  assert.equal(h.store.contactWrites.length, 0);

  // a read-only delegate sees the delegator's contacts but writes none
  h.store.addMailbox({ mailboxId: 'mb2', kind: 'delegated', email: 'boss@example.test', displayName: 'Boss', readOnly: true, directoryId: 'u2' });
  h.store.access.set('u1', [h.store.mailboxes.get('mb2')!]);
  decodeLogon(await h.run(rop.logon(0, '/o=CoreMail/ou=X/cn=Recipients/cn=u2')));
  const other = await midOf(h, 'Not Mine');
  r = await h.run(rop.createMessage(1, 3, CONTACTS));
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied);
  r = await h.run(rop.deleteMessages(1, [other]));
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied);
  assert.equal(h.store.contactRows.length, 1);

  // a shared mailbox has no contacts
  h.store.addMailbox({ mailboxId: 'mb3', kind: 'shared', email: 'team@example.test', displayName: 'Team', readOnly: false, directoryId: 'sm1' });
  h.store.access.set('u1', [h.store.mailboxes.get('mb3')!]);
  decodeLogon(await h.run(rop.logon(0, '/o=CoreMail/ou=X/cn=Recipients/cn=sm1')));
  assert.deepEqual(await rows(h, [TAG.DisplayName]), []);
  r = await h.run(rop.createMessage(1, 3, CONTACTS));
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied);
});

// ── cached mode ──────────────────────────────────────────────────────────────

const REPLICA = replicaGuid('mb1');
function sourceKey(globcnt: bigint): Buffer {
  const b = Buffer.alloc(22);
  REPLICA.copy(b, 0);
  b.writeUIntBE(Number(globcnt), 16, 6);
  return b;
}
const globcnt = (key: unknown): bigint => BigInt((key as Buffer).readUIntBE(16, 6));
const names = (res: { messages: Array<{ props: Map<number, unknown> }> }): unknown[] => res.messages.map((m) => m.props.get(TAG.DisplayName));

async function download(h: Harness, state?: Map<number, Buffer>, folder = CONTACTS): Promise<ReturnType<typeof decodeIcsStream>> {
  let r = await h.run(rop.openFolder(0, 1, folder), rop.syncConfigure(1, 2, ICS.SyncContents, FLAGS, EXTRA));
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
  return decodeIcsStream(Buffer.concat(parts));
}

test('10.16.0 cached mode: contacts download as full messages with change numbers; a change by another client, a new and a deleted contact follow', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const first = await download(h);
  assert.deepEqual(names(first), ['Jane Doe', 'Acme Desk']);
  const jane = first.messages[0]!;
  assert.equal(jane.props.get(TAG.MessageClass), 'IPM.Contact');
  assert.equal(jane.named.get(`${PSETID_ADDRESS.toString('hex')}:8083`), 'jane@acme.test', 'Email1 by its name (PSETID_Address 0x8083)');
  assert.deepEqual(first.read, [], 'contacts have no read state');
  const janeId = globcnt(jane.header.get(ICS.SourceKey));
  const deskId = globcnt(first.messages[1]!.header.get(ICS.SourceKey));
  const janeCn = jane.header.get(ICS.ChangeNumber) as bigint;

  h.store.touchContact(h.jane, JANE.replace('TITLE:Manager', 'TITLE:Chief'));
  h.store.addContact('u1', vcard('UID:new-1', 'FN:New Person'));
  await h.store.deleteContacts(h.store.mailboxes.get('mb1')!, [h.store.contactRows.find((c) => c.vcardData.includes('Acme Desk'))!.id]);
  const next = await download(h, first.state);
  assert.deepEqual(names(next).sort(), ['Jane Doe', 'New Person']);
  const changed = next.messages.find((m) => m.props.get(TAG.DisplayName) === 'Jane Doe')!;
  assert.equal(globcnt(changed.header.get(ICS.SourceKey)), janeId, 'changed in place: same ID');
  assert.ok((changed.header.get(ICS.ChangeNumber) as bigint) > janeCn, 'a newer change number');
  assert.equal(changed.props.get(P.Title), 'Chief');
  assert.deepEqual(next.deleted, [deskId]);

  const quiet = await download(h, next.state);
  assert.deepEqual([quiet.messages.length, quiet.deleted.length], [0, 0], 'nothing more');
});

test('10.16.0 cached mode upload: a new contact keeps its client ID, a change based on the downloaded version applies, no echo; deletions and a move to Deleted Items delete', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const initial = await download(h);
  const janeId = globcnt(initial.messages[0]!.header.get(ICS.SourceKey));
  let r = await h.run(rop.getLocalReplicaIds(0, 4));
  ok(r, RopId.GetLocalReplicaIds); r.bytes(16);
  const localId = BigInt(r.bytes(6).readUIntBE(0, 6));
  const n = await h.names();

  r = await h.run(
    rop.openFolder(0, 1, CONTACTS), rop.openCollector(1, 4, true),
    rop.importMessageChange(4, 5, sourceKey(localId)),
    rop.setProperties(5, [{ tag: TAG.MessageClass, value: 'IPM.Contact' }, { tag: TAG.DisplayName, value: 'Offline Olga' }, { tag: n.EMAIL1, value: 'olga@example.test' }]),
    rop.saveChangesMessage(5, 5),
  );
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  ok(r, RopId.SynchronizationImportMessageChange); r.u64();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8();
  assert.equal(r.u64(), makeId(localId), 'the contact keeps the client ID');
  const olga = h.store.contactRows.find((c) => c.vcardData.includes('FN:Offline Olga'))!;
  assert.ok(olga);
  assert.equal(h.store.mapiObjects.find((o) => o.contactId === olga.id)?.clientId, localId);

  // the whole message is uploaded: based on the downloaded version, only what differs from it is written
  const downloadedPcl = initial.messages[0]!.header.get(PCL_TAG) as Buffer;
  const whole = [...initial.messages[0]!.props].filter(([t]) => (t & 0xffff) === PropType.String).map(([t, v]) => ({ tag: t, value: v as string }));
  r = await h.run(rop.importMessageChange(4, 6, sourceKey(janeId), 0, clientChange(downloadedPcl)),
    rop.setProperties(6, [...whole.filter((x) => x.tag !== P.Title), { tag: P.Title, value: 'Head of Sales' }]), rop.saveChangesMessage(6, 6));
  ok(r, RopId.SynchronizationImportMessageChange); r.u64();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8();
  assert.equal(r.u64(), makeId(janeId), 'same ID');
  const jane = h.store.contactRows.find((c) => c.id === h.jane)!.vcardData;
  assert.match(jane, /\r\nTITLE:Head of Sales\r\n/);
  assert.ok(jane.includes('\r\nX-CUSTOM-THING:keep me\r\n') && jane.includes('\r\nEMAIL;TYPE=INTERNET:j4@x.test\r\n'), 'unseen values survive an upload');

  ok(await h.run(rop.getTransferState(4, 9)), RopId.SynchronizationGetTransferState);
  const parts: Buffer[] = [];
  for (;;) {
    const g = decodeGetBuffer(await h.run(rop.getBuffer(9, 0xbabe)));
    parts.push(g.data);
    if (g.status === 3) break;
  }
  const uploadState = decodeIcsStream(Buffer.concat(parts)).state;
  const { IdSet } = await import('../../ics/idset.js');
  const state = new Map(initial.state);
  state.set(ICS.IdsetGiven, IdSet.decodeGuidForm(state.get(ICS.IdsetGiven)!).add(REPLICA, [localId]).encodeGuidForm());
  for (const [t, value] of uploadState) {
    const mine = state.get(t);
    state.set(t, mine ? IdSet.decodeGuidForm(mine).union(IdSet.decodeGuidForm(value)).encodeGuidForm() : value);
  }
  const next = await download(h, state);
  assert.deepEqual([next.messages.length, next.deleted.length], [0, 0], 'no echo of the client\'s own changes');

  r = await h.run(rop.importDeletes(4, 0, [sourceKey(localId)]),
    rop.openFolder(0, 7, TRASH(h)), rop.openCollector(7, 8, true), rop.importMessageMove(8, sourceKey(12n), sourceKey(janeId), sourceKey(localId + 1n)));
  ok(r, RopId.SynchronizationImportDeletes);
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  ok(r, RopId.SynchronizationImportMessageMove);
  assert.deepEqual(h.store.contactRows.map((c) => c.vcardData.match(/FN:(.*)\r/)?.[1]), ['Acme Desk', 'Not Mine'], 'Olga and Jane deleted');
  assert.equal((await h.store.clientIdOwner('mb1', localId))?.kind, 'retired', 'the deleted ID stays known');
});

test('10.16.0 notifications: a contacts change of the user reaches the Contacts folder of an own logon', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const r = await h.run(rop.openFolder(0, 1, CONTACTS), rop.getContentsTable(1, 2, 0));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetContentsTable);
  const sessions = { sessionsOf: () => [h.session] } as never;
  h.store.addContact('u1', vcard('UID:n', 'FN:Pushed'));
  assert.equal(await dispatchUserEvent('u1', { type: 'contacts', action: 'create' }, { sessions, store: h.store }), 1);
  assert.equal(await dispatchUserEvent('u1', { type: 'tasks' }, { sessions, store: h.store }), 0, 'other types stay ignored');
  // a delegated logon on u2's mailbox gets u2's contacts changes
  h.store.addMailbox({ mailboxId: 'mb2', kind: 'delegated', email: 'boss@example.test', displayName: 'Boss', readOnly: false, directoryId: 'u2' });
  h.store.access.set('u1', [h.store.mailboxes.get('mb2')!]);
  decodeLogon(await h.run(rop.logon(5, '/o=CoreMail/ou=X/cn=Recipients/cn=u2')));
  assert.equal(await dispatchUserEvent('u2', { type: 'contacts', action: 'update' }, { sessions, store: h.store }), 1);
});

// ── review fixes ─────────────────────────────────────────────────────────────

const writeStream = (index: number, data: Buffer): Buffer =>
  new Writer().u8(RopId.WriteStream).u8(0).u8(index).u16(data.length).bytes(data).toBuffer();

test('10.16.0 limits: a vCard over the CardDAV size is refused (ecQuotaExceeded); a full mailbox refuses contact writes, deletes still work', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  let r = await h.run(rop.openFolder(0, 1, CONTACTS), rop.createMessage(1, 3, CONTACTS), rop.openStream(3, 4, TAG.Body, 0x02));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
  ok(r, RopId.OpenStream); r.u32();
  const chunk = Buffer.from('€'.repeat(15_000), 'utf16le'); // 3 bytes each in the vCard
  for (let written = 0; written * 3 < MAX_CONTACT_VCARD_BYTES; written += 30_000) await h.run(writeStream(4, chunk), writeStream(4, chunk));
  r = await h.run(rop.release(4), rop.setProperties(3, [{ tag: TAG.DisplayName, value: 'Big' }]), rop.saveChangesMessage(3, 3));
  ok(r, RopId.SetProperties); r.u16();
  assert.equal(responseHead(r).returnValue, Ec.QuotaExceeded);
  assert.equal(h.store.contactWrites.length, 0);

  h.store.quotaFull = true;
  r = await h.run(rop.release(3), rop.createMessage(1, 3, CONTACTS));
  ok(r, RopId.CreateMessage); r.u8();
  assert.equal(await save(h, [{ tag: TAG.DisplayName, value: 'Small' }]), Ec.QuotaExceeded, 'a new contact');
  await open(h, await midOf(h, 'Jane Doe'), [TAG.DisplayName]);
  assert.equal(await save(h, [{ tag: P.Title, value: 'CEO' }]), Ec.QuotaExceeded, 'a change');
  assert.equal(h.store.contactWrites.length, 0);
  r = await h.run(rop.deleteMessages(1, [await midOf(h, 'Acme Desk')]));
  ok(r, RopId.DeleteMessages);
  assert.equal(h.store.contactRows.filter((c) => c.userId === 'u1').length, 1, 'a delete frees space');
});

test('10.16.0 the logon keeps its contact IDs: creating contacts adds to them without reading every contact again; another writer\'s new and deleted contacts show', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  await rows(h, [TAG.DisplayName]);
  const loads = h.store.contactKeyLoads;
  for (const name of ['One', 'Two', 'Three']) {
    const r = await h.run(rop.release(3), rop.createMessage(1, 3, CONTACTS));
    ok(r, RopId.CreateMessage); r.u8();
    assert.equal(await save(h, [{ tag: TAG.DisplayName, value: name }]), 0);
  }
  h.store.touchContact(h.jane, JANE.replace('TITLE:Manager', 'TITLE:Boss'));
  h.store.addContact('u1', vcard('UID:w', 'FN:From Webmail'), { createdAt: new Date('2027-01-01T00:00:00Z') });
  assert.deepEqual((await rows(h, [TAG.DisplayName])).map((x) => x[0]), ['Jane Doe', 'Acme Desk', 'One', 'Two', 'Three', 'From Webmail']);
  assert.equal(h.store.contactKeyLoads, loads, 'no full read of the contacts');
  const two = await midOf(h, 'Two');
  await h.store.deleteContacts(h.store.mailboxes.get('mb1')!, [h.store.contactRows.find((c) => c.vcardData.includes('FN:One'))!.id]);
  assert.deepEqual((await rows(h, [TAG.DisplayName])).map((x) => x[0]), ['Jane Doe', 'Acme Desk', 'Two', 'Three', 'From Webmail']);
  assert.equal(await midOf(h, 'Two'), two, 'IDs stay after a deletion');
  assert.equal(h.store.contactKeyLoads, loads + 1, 'a deletion reads them again once');
});

test('10.16.0 cached mode: a contact moved to Deleted Items is deleted and the client\'s copy there goes with the next download; moving that copy back is ecNotFound; a contact group upload is dropped quietly', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const contacts = await download(h);
  const janeId = globcnt(contacts.messages[0]!.header.get(ICS.SourceKey));
  const trashCounter = folderCounterForRow(h.store.folderByName('mb1', 'Trash').id);
  const trash = await download(h, undefined, TRASH(h));
  let r = await h.run(rop.getLocalReplicaIds(0, 4));
  ok(r, RopId.GetLocalReplicaIds); r.bytes(16);
  const local = BigInt(r.bytes(6).readUIntBE(0, 6));

  r = await h.run(rop.openFolder(0, 7, TRASH(h)), rop.openCollector(7, 8, true), rop.importMessageMove(8, sourceKey(12n), sourceKey(janeId), sourceKey(local)));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  ok(r, RopId.SynchronizationImportMessageMove);
  assert.ok(!h.store.contactRows.some((c) => c.id === h.jane), 'deleted');
  const { IdSet } = await import('../../ics/idset.js');
  const state = new Map(trash.state);
  state.set(ICS.IdsetGiven, IdSet.decodeGuidForm(state.get(ICS.IdsetGiven)!).add(REPLICA, [local]).encodeGuidForm());
  assert.deepEqual((await download(h, state, TRASH(h))).deleted, [local], 'the client\'s copy in Deleted Items is reported deleted');

  // the client moves its copy back before that download: nothing to move (not an error that repeats as ecNotSupported)
  r = await h.run(rop.openFolder(0, 1, CONTACTS), rop.openCollector(1, 4, true), rop.importMessageMove(4, sourceKey(trashCounter), sourceKey(local), sourceKey(local + 1n)));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.SynchronizationOpenCollector);
  assert.equal(responseHead(r).returnValue, Ec.NotFound);

  // a contact group (IPM.DistList) uploaded: saved without a write, nothing to download, no error next time
  r = await h.run(rop.importMessageChange(4, 5, sourceKey(local + 2n)),
    rop.setProperties(5, [{ tag: TAG.MessageClass, value: 'IPM.DistList' }, { tag: TAG.DisplayName, value: 'Team' }]), rop.saveChangesMessage(5, 5));
  ok(r, RopId.SynchronizationImportMessageChange); r.u64();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage);
  assert.equal(h.store.contactWrites.length, 0);
  const next = await download(h, contacts.state);
  assert.deepEqual([names(next), next.deleted], [[], [janeId]], 'only the deleted contact');
});

test('10.16.0 write: PidTagBirthday alone as a local midnight east of UTC (UTC+13) names its own date, not the day before', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  await open(h, await midOf(h, 'Jane Doe'), [TAG.DisplayName]);
  assert.equal(await save(h, [{ tag: P.Birthday, value: ft('1985-07-08T11:00:00Z') }]), 0);
  assert.match(h.store.contactWrites[0]!, /\r\nBDAY[^:]*:1985-?07-?09\r\n/);
  // the value as served (11:59 UTC) names that date
  await open(h, await midOf(h, 'Jane Doe'), [TAG.DisplayName]);
  assert.equal(await save(h, [{ tag: P.Birthday, value: ft('1985-07-10T11:59:00Z') }]), 0);
  assert.match(h.store.contactWrites[1]!, /\r\nBDAY[^:]*:1985-?07-?10\r\n/);
});
