/**
 * 9.5 review: revoking a Shared Mailbox permission or a delegation ends the
 * access to that mailbox in open MAPI sessions at once (the logon and its
 * objects go); a permission reduced to read-only applies to the next write;
 * a deactivated owner ends the delegates' logons to the owner's mailbox.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveConnectionRegistry } from '@coremail/core';
import { executeRopBuffer } from '../rop/engine.js';
import { ROP_REGISTRY } from '../rop/registry.js';
import { RopId } from '../rop/codes.js';
import { HANDLE_UNUSED } from '../rop/handles.js';
import { SessionRegistry } from './registry.js';
import { applyForeignAccessChange, FOREIGN_RECHECK_MS, revalidateIfDue, sessionsConcerned } from './foreign-access.js';
import { MemoryRedis } from '../testing/memory-redis.js';
import { MemoryStore } from '../testing/memory-store.js';
import { decodeLogon, rop, ropInput, ropOutput, responseHead, Writer, type Reader } from '../testing/mapi-client.js';
import { folderCounterForRow, globcntOf, makeId, replicaGuid } from '../ids.js';
import type { MailboxRef } from '../store/types.js';
import type { MapiSession } from './session.js';

const U = HANDLE_UNUSED;
const USER = { userId: 'u1', email: 'user@example.test', displayName: 'User', domainId: 'd1' };
const DN = '/o=CoreMail/ou=Exchange Administrative Group (FYDIBOHF23SPDLT)/cn=Recipients/cn=';

function logon(logonId: number, out: number, essdn: string): Buffer {
  const dn = Buffer.from(`${essdn}\u0000`, 'ascii');
  return new Writer().u8(RopId.Logon).u8(logonId).u8(out).u8(0x01).u32(0x01000000).u32(0).u16(dn.length).bytes(dn).toBuffer();
}

const openFolder = (logonId: number, input: number, out: number, fid: bigint): Buffer =>
  new Writer().u8(RopId.OpenFolder).u8(logonId).u8(input).u8(out).u64(fid).u8(0).toBuffer();

const createFolder = (logonId: number, input: number, out: number, name: string): Buffer =>
  new Writer().u8(RopId.CreateFolder).u8(logonId).u8(input).u8(out).u8(1).u8(1).u8(0).u8(0).utf16Z(name).utf16Z('').toBuffer();

async function setup(foreign: MailboxRef) {
  const store = new MemoryStore();
  store.addMailbox({ mailboxId: 'mb1', kind: 'own', email: USER.email, displayName: USER.displayName, readOnly: false, directoryId: 'u1' });
  store.addMailbox(foreign);
  store.access.set('u1', [foreign]);
  const sessions = new SessionRegistry({ redis: new MemoryRedis(), live: new LiveConnectionRegistry('test'), idleMs: 60_000 });
  const { session } = await sessions.create({ user: USER, credential: 'password', authKey: 'k' }, Date.now());
  let handles: number[] = Array.from({ length: 8 }, () => U);
  const run = async (...rops: Buffer[]): Promise<Reader> => {
    const out = ropOutput(await executeRopBuffer(ropInput(rops, handles), { session, store, registry: ROP_REGISTRY }, 0x8000));
    handles = out.handles;
    return out.responses;
  };
  const own = decodeLogon(await run(logon(0, 0, ''))).folderIds;
  const shared = decodeLogon(await run(logon(1, 1, DN + foreign.directoryId))).folderIds;
  const r = await run(openFolder(1, 1, 2, shared[4]!), openFolder(0, 0, 3, own[4]!));
  assert.equal(responseHead(r).returnValue, 0); r.u8(); r.u8();
  assert.equal(responseHead(r).returnValue, 0); r.u8(); r.u8();
  return { store, sessions, session, run, own, shared };
}

const SHARED: MailboxRef = { mailboxId: 'mbS', kind: 'shared', email: 'team@example.test', displayName: 'Team', readOnly: false, directoryId: 'sm1' };

test('a revoked shared mailbox permission ends that logon and its objects at once; the own mailbox stays', async () => {
  const { store, sessions, session, run } = await setup(SHARED);
  assert.equal(session.logons.size, 2);
  store.access.set('u1', []);
  assert.equal(await applyForeignAccessChange({ userId: 'u1', reason: 'permission-change' }, { sessions, store }), 1);
  assert.deepEqual([...session.logons.keys()], [0]);
  const r = await run(new Writer().u8(RopId.GetHierarchyTable).u8(1).u8(2).u8(4).u8(0).toBuffer(), new Writer().u8(RopId.GetHierarchyTable).u8(0).u8(3).u8(5).u8(0).toBuffer());
  assert.notEqual(responseHead(r).returnValue, 0, 'the shared Inbox handle is gone');
  assert.equal(responseHead(r).returnValue, 0, 'the own Inbox still works');
});

test('a permission reduced to read-only applies to the next write; an unrelated event changes nothing', async () => {
  const { store, sessions, session, run } = await setup(SHARED);
  assert.equal(await applyForeignAccessChange({ userId: 'other', reason: 'permission-change' }, { sessions, store }), 0);
  store.access.set('u1', [{ ...SHARED, readOnly: true }]);
  await applyForeignAccessChange({ userId: 'u1', reason: 'permission-change' }, { sessions, store });
  assert.equal(session.logons.get(1)!.mailbox.readOnly, true);
  const r = await run(createFolder(1, 2, 4, 'New'));
  assert.equal(responseHead(r).returnValue, 0x80070005, 'AccessDenied');
});

test('a deactivated owner ends the delegate logon to the owner mailbox (the event names the owner)', async () => {
  const delegated: MailboxRef = { mailboxId: 'mbO', kind: 'delegated', email: 'owner@example.test', displayName: 'Owner', readOnly: false, directoryId: 'owner1' };
  const { store, sessions, session } = await setup(delegated);
  assert.deepEqual(sessionsConcerned(sessions.sessionsOf('emsmdb'), 'owner1'), [session] as MapiSession[]);
  store.access.set('u1', []);
  assert.equal(await applyForeignAccessChange({ userId: 'owner1', reason: 'deactivated' }, { sessions, store }), 1);
  assert.equal(session.logons.has(1), false);
});

const getHierarchy = (logonId: number, input: number, out: number): Buffer =>
  new Writer().u8(RopId.GetHierarchyTable).u8(logonId).u8(input).u8(out).u8(0).toBuffer();

test('10.12.1: a lost revocation event — the Execute after 30 s finds the logon released and its ROPs fail', async () => {
  const { store, session, run } = await setup(SHARED);
  const t0 = session.foreignCheckedAt;
  assert.ok(t0 > 0, 'the foreign logon stamped its access check');
  store.access.set('u1', []); // revoked, but no event arrives
  assert.equal(await revalidateIfDue(session, store, t0 + FOREIGN_RECHECK_MS - 1_000), 0);
  assert.equal(session.logons.has(1), true, 'within 30 s the cached check stands');
  assert.equal(await revalidateIfDue(session, store, t0 + FOREIGN_RECHECK_MS + 1_000), 1);
  assert.deepEqual([...session.logons.keys()], [0]);
  const r = await run(getHierarchy(1, 2, 4), getHierarchy(0, 3, 5));
  assert.notEqual(responseHead(r).returnValue, 0, 'the shared Inbox handle is gone');
  assert.equal(responseHead(r).returnValue, 0, 'the own Inbox still works');
});

test('10.12.1: a lost read-only downgrade applies after 30 s; a session with only its own logon is never re-checked', async () => {
  const { store, session, run } = await setup(SHARED);
  store.access.set('u1', [{ ...SHARED, readOnly: true }]);
  await revalidateIfDue(session, store, session.foreignCheckedAt + FOREIGN_RECHECK_MS);
  assert.equal(session.logons.get(1)!.mailbox.readOnly, true);
  assert.equal((responseHead(await run(createFolder(1, 2, 4, 'New')))).returnValue, 0x80070005, 'AccessDenied');
  session.dropLogon(1);
  let reads = 0;
  store.foreignAccess = async () => { reads++; return null; };
  assert.equal(await revalidateIfDue(session, store, session.foreignCheckedAt + 10 * FOREIGN_RECHECK_MS), 0);
  assert.equal(reads, 0);
});

test('10.12.1: a revocation while RopLogon awaits its lookups refuses the logon (no stale logon is kept)', async () => {
  const { store, sessions, session, run } = await setup(SHARED);
  session.dropLogon(1);
  const limits = store.submissionLimits.bind(store);
  store.submissionLimits = async () => {
    store.access.set('u1', []);
    // the event is processed now; the logon is not in session.logons yet
    assert.equal(await applyForeignAccessChange({ userId: 'u1', reason: 'permission-change' }, { sessions, store }), 0);
    return limits();
  };
  const r = await run(logon(1, 1, DN + SHARED.directoryId));
  assert.equal(responseHead(r).returnValue, 0x3f2, 'ecLoginPerm');
  assert.equal(session.logons.has(1), false);
});

test('10.12.1 review: a logon id reused while the re-check awaits is not dropped by the stale result', async () => {
  const { store, session } = await setup(SHARED);
  const checked = session.logons.get(1)!;
  store.foreignAccess = async () => {
    // meanwhile the client released logon 1 and logged on again under the same id
    session.logons.set(1, { ...checked, mailbox: { ...checked.mailbox } });
    return null; // the access of the logon that was checked is gone
  };
  assert.equal(await revalidateIfDue(session, store, session.foreignCheckedAt + FOREIGN_RECHECK_MS), 0);
  assert.equal(session.logons.has(1), true, 'the new logon stays');
  assert.notEqual(session.logons.get(1), checked);
});

/** MS-OXCFXICS source key: replica GUID + 6-byte global counter. */
function sourceKeyOf(mailboxId: string, globcnt: bigint): Buffer {
  const b = Buffer.alloc(22);
  replicaGuid(mailboxId).copy(b, 0);
  b.writeUIntBE(Number(globcnt), 16, 6);
  return b;
}

test('10.13: IDs a cached-mode client remembers from a revoked shared mailbox name nothing on the own logon; a new logon is ecLoginPerm', async () => {
  const { store, sessions, run, own, shared } = await setup(SHARED);
  const secret = store.addMessage(store.folderByName('mbS', 'Archive').id, { subject: 'TOPSECRET' });
  const archive = (await store.listFolders('mbS')).find((f) => f.name === 'Archive')!;
  const archiveFid = makeId(folderCounterForRow(archive.id));
  const mid = makeId(BigInt(secret.summary.uid));
  // control: the IDs are right while the grant exists (shared logon 1, handle 1)
  const openOnShared = new Writer().u8(RopId.OpenMessage).u8(1).u8(1).u8(4).u16(1252).u64(archiveFid).u8(0).u64(mid).toBuffer();
  assert.equal(responseHead(await run(openOnShared)).returnValue, 0, 'readable while the grant exists');

  store.access.set('u1', []);
  assert.equal(await applyForeignAccessChange({ userId: 'u1', reason: 'permission-change' }, { sessions, store }), 1);
  const NOT_FOUND = 0x8004010f;
  // own logon (handle 0): the shared folder / message IDs, also inside an own folder
  assert.equal(responseHead(await run(rop.openFolder(0, 4, archiveFid))).returnValue, NOT_FOUND, 'OpenFolder of a support folder ID');
  assert.equal(responseHead(await run(rop.openFolder(0, 4, shared[4]!))).returnValue, NOT_FOUND, 'OpenFolder of the support Inbox ID');
  assert.equal(responseHead(await run(rop.openMessage(0, 4, archiveFid, mid))).returnValue, NOT_FOUND, 'OpenMessage in a support folder');
  assert.equal(responseHead(await run(rop.openMessage(0, 4, own[4]!, mid))).returnValue, NOT_FOUND, 'a support message ID in the own Inbox');
  // ICS upload of the own Inbox naming the support message by its (support-replica) source keys: nothing moves
  const opened = await run(rop.openFolder(0, 4, own[4]!), rop.openCollector(4, 5, true),
    rop.importMessageMove(5, sourceKeyOf('mbS', globcntOf(archiveFid)), sourceKeyOf('mbS', BigInt(secret.summary.uid)), sourceKeyOf('mb1', 0x7000_0000_0001n)));
  assert.equal(responseHead(opened).returnValue, 0); opened.u8(); opened.u8();
  assert.equal(responseHead(opened).returnValue, 0);
  assert.equal(responseHead(opened).returnValue, NOT_FOUND, 'SynchronizationImportMessageMove from the support mailbox');
  // crafted: the own replica GUID with the support folder counter — the own folder tree has no such folder
  const crafted = await run(rop.importMessageMove(5, sourceKeyOf('mb1', globcntOf(archiveFid)), sourceKeyOf('mb1', BigInt(secret.summary.uid)), sourceKeyOf('mb1', 0x7000_0000_0002n)));
  assert.equal(responseHead(crafted).returnValue, NOT_FOUND, 'own GUID, support folder counter');
  assert.equal(secret.summary.folderId, archive.id);
  assert.equal(secret.deleted, false);
  // the client's next logon to the support store (its LegacyDN): refused, so it cannot sync the copy
  assert.equal(decodeLogon(await run(logon(1, 1, DN + SHARED.directoryId))).returnValue, 0x3f2, 'ecLoginPerm');
});
