/**
 * 10.11 folder-associated (FAI) messages: created in any folder (special
 * folders included), kept as property bags, listed by the associated contents
 * table, opened, saved again in place, deleted; size and count caps; read-only
 * logons refuse them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeRopBuffer } from '../engine.js';
import { ROP_REGISTRY } from '../registry.js';
import { Ec, RopId } from '../codes.js';
import { HANDLE_UNUSED } from '../handles.js';
import { MapiSession } from '../../session/session.js';
import { MemoryStore } from '../../testing/memory-store.js';
import { rop, ropInput, ropOutput, decodeLogon, decodeQueryRows, decodeOpenMessage, responseHead, Writer, TAG, type Reader } from '../../testing/mapi-client.js';
import { PropType, Tag, tag } from '../../props/tags.js';
import { makeId } from '../../ids.js';
import { MAX_ASSOCIATED_PER_FOLDER } from '../../store/types.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User One', domainId: 'd1' };
const CALENDAR = makeId(11n);
const ASSOCIATED_TABLE = 0x02 | 0x40;
const CONFIG = tag(0x7c07, PropType.Binary); // PidTagRoamingDictionary
const PS_PUBLIC_STRINGS = Buffer.from('2903020000000000c000000000000046', 'hex');

class Harness {
  store = new MemoryStore();
  session = new MapiSession('s1', { user: USER, credential: 'password', authKey: 'k' }, 'seq', Date.now());
  handles: number[] = [U, U, U, U, U, U, U, U];

  constructor() {
    this.store.addMailbox({ mailboxId: 'mb1', kind: 'own', email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' });
  }

  async run(...rops: Buffer[]): Promise<Reader> {
    const out = ropOutput(await executeRopBuffer(ropInput(rops, this.handles), { session: this.session, store: this.store, registry: ROP_REGISTRY }, 0x8000));
    this.handles = out.handles;
    return out.responses;
  }
}

function ok(r: Reader, ropId: number, index?: number): void {
  const head = responseHead(r);
  assert.equal(head.ropId, ropId);
  assert.equal(head.returnValue, 0, `ROP 0x${ropId.toString(16)} returned 0x${head.returnValue.toString(16)}`);
  if (index !== undefined) assert.equal(head.index, index);
}

const createAssociated = (input: number, out: number, fid: bigint): Buffer =>
  new Writer().u8(RopId.CreateMessage).u8(0).u8(input).u8(out).u16(1252).u64(fid).u8(1).toBuffer();

async function associatedRows(h: Harness, fid: bigint, cols: number[], flags = ASSOCIATED_TABLE): Promise<unknown[][]> {
  const r = await h.run(rop.openFolder(0, 1, fid), rop.getContentsTable(1, 2, flags), rop.setColumns(2, cols), rop.queryRows(2, 50));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.GetContentsTable); r.u32();
  ok(r, RopId.SetColumns); r.u8();
  return decodeQueryRows(r, cols).rows;
}

test('10.11 FAI: create in the Calendar, save, list in the associated table only, open, save again in place, delete', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  const names = new Writer().u8(RopId.GetPropertyIdsFromNames).u8(0).u8(0).u8(0x02).u16(1).u8(1).bytes(PS_PUBLIC_STRINGS);
  const nameBytes = Buffer.from('ViewName', 'utf16le');
  let r = await h.run(names.u8(nameBytes.length + 2).bytes(nameBytes).u16(0).toBuffer());
  ok(r, RopId.GetPropertyIdsFromNames); r.u16();
  const VIEW = tag(r.u16(), PropType.String);

  r = await h.run(rop.openFolder(0, 1, CALENDAR), createAssociated(1, 2, CALENDAR),
    rop.setProperties(2, [{ tag: TAG.MessageClass, value: 'IPM.Configuration.Calendar' }, { tag: CONFIG, value: Buffer.from('<xml/>') }, { tag: VIEW, value: 'Week' }]),
    rop.saveChangesMessage(2, 2));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8();
  const mid = r.u64();

  const cols = [TAG.Mid, TAG.MessageClass, Tag.Associated, TAG.MessageFlags, CONFIG, VIEW];
  assert.deepEqual(await associatedRows(h, CALENDAR, cols), [[mid, 'IPM.Configuration.Calendar', true, 0x41, Buffer.from('<xml/>'), 'Week']]);
  assert.deepEqual(await associatedRows(h, CALENDAR, [TAG.Mid], 0x40), [], 'not in the normal contents table');

  r = await h.run(rop.openMessage(1, 3, CALENDAR, mid), rop.setProperties(3, [{ tag: CONFIG, value: Buffer.from('<xml v="2"/>') }]), rop.saveChangesMessage(3, 3));
  assert.equal(decodeOpenMessage(r).returnValue, 0);
  ok(r, RopId.SetProperties); r.u16();
  ok(r, RopId.SaveChangesMessage); r.u8();
  assert.equal(r.u64(), mid, 'saved in place');
  assert.deepEqual((await associatedRows(h, CALENDAR, [TAG.Mid, CONFIG])), [[mid, Buffer.from('<xml v="2"/>')]]);
  assert.equal(h.store.associated.length, 1);

  r = await h.run(rop.openFolder(0, 1, CALENDAR), new Writer().u8(RopId.DeleteMessages).u8(0).u8(1).u8(0).u8(0).u16(1).u64(mid).toBuffer());
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.DeleteMessages);
  assert.equal(r.u8(), 0, 'PartialCompletion');
  assert.equal(h.store.associated.length, 0);
});

test('10.11 FAI caps: a bag over the size limit or a full folder answers ecQuotaExceeded; a read-only logon cannot create', async () => {
  const h = new Harness();
  decodeLogon(await h.run(rop.logon(0)));
  let r = await h.run(rop.openFolder(0, 1, CALENDAR), createAssociated(1, 2, CALENDAR));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  ok(r, RopId.CreateMessage); r.u8();
  for (let i = 0; i < 4; i++) {
    r = await h.run(rop.setProperties(2, [{ tag: tag(0x7c10 + i, PropType.Binary), value: Buffer.alloc(60_000, i) }]));
    ok(r, RopId.SetProperties); r.u16();
  }
  r = await h.run(rop.saveChangesMessage(2, 2));
  assert.equal(responseHead(r).returnValue, Ec.QuotaExceeded, 'over MAX_ASSOCIATED_BYTES serialized');

  for (let i = 0; i < MAX_ASSOCIATED_PER_FOLDER; i++) await h.store.saveAssociated(h.store.mailboxes.get('mb1')!, 11n, null, Buffer.from('[]'));
  r = await h.run(createAssociated(1, 3, CALENDAR), rop.saveChangesMessage(3, 3));
  ok(r, RopId.CreateMessage); r.u8();
  assert.equal(responseHead(r).returnValue, Ec.QuotaExceeded, 'folder full');

  h.store.addMailbox({ mailboxId: 'mb2', kind: 'shared', email: 'team@example.test', displayName: 'Team', readOnly: true, directoryId: 'sm1' });
  h.store.access.set('u1', [h.store.mailboxes.get('mb2')!]);
  decodeLogon(await h.run(rop.logon(0, '/o=CoreMail/ou=X/cn=Recipients/cn=sm1')));
  r = await h.run(rop.openFolder(0, 1, CALENDAR), createAssociated(1, 2, CALENDAR));
  ok(r, RopId.OpenFolder); r.u8(); r.u8();
  assert.equal(responseHead(r).returnValue, Ec.AccessDenied);
});
