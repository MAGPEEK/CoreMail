/**
 * /api/v1/contacts import and export of .vcf files. Express app on an ephemeral loopback port,
 * Prisma faked, object store on a temp directory. All data is invented.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { installFakePrisma, setTestEnv } from '../test-support/fake-prisma.js';
import { noProtocolPolicies } from '@coremail/storage/auth/testing';

setTestEnv();
const storeDir = mkdtempSync(join(tmpdir(), 'cm-vcf-'));
process.env['OBJECT_STORAGE'] = 'filesystem';
process.env['STORAGE_PATH'] = storeDir;

type Row = any;
const FLAT = { uid: '', email: '', email2: '', phone: '', mobile: '', emails: [], phones: [] };
let contacts: Row[] = [];
let groups: Row[] = [];
let failNames: string[] = [];
let policy: Row | null = null;
const published: Row[] = [];
globalThis.__realtimeRedis = { publish: async (_channel, message) => { published.push(JSON.parse(message) as Row); return 1; } };
const hit = (r: Row, w: Row): boolean => Object.entries(w).every(([k, v]) =>
  (v && typeof v === 'object' ? (v as { in: unknown[] }).in.includes(r[k]) : r[k] === v));
const table = (rows: () => Row[]) => ({
  findMany: (a: unknown) => rows().filter((r) => hit(r, (a as Row).where)),
  findFirst: (a: unknown) => rows().find((r) => hit(r, (a as Row).where)) ?? null,
});

installFakePrisma({
  ...noProtocolPolicies(),
  webmailPolicy: { findMany: () => (policy ? [policy] : []), findFirst: () => policy, findUnique: () => policy },
  contact: {
    ...table(() => contacts),
    create: (a: unknown) => {
      const data = (a as Row).data as Row;
      if (failNames.includes(data.displayName)) throw new Error('value too long');
      const row = { ...FLAT, id: `c${contacts.length + 1}`, ...data };
      contacts.push(row);
      return row;
    },
    update: (a: unknown) => Object.assign(contacts.find((r) => r.id === (a as Row).where.id)!, (a as Row).data),
  },
  contactGroup: table(() => groups),
  user: {
    findUnique: () => ({ domainId: 'd1' }),
    // the entries of the caller's domain, active and not hidden
    findFirst: (a: unknown) => {
      const { id, domainId, active, NOT } = (a as Row).where as Row;
      return [
        { id: 'u2', domainId: 'd1', active: true, hidden: false, email: 'ben@example.test', displayName: 'Ben Büro' },
        { id: 'hidden', domainId: 'd1', active: true, hidden: true, email: 'h@example.test', displayName: 'H' },
        { id: 'elsewhere', domainId: 'd2', active: true, hidden: false, email: 'e@other.test', displayName: 'E' },
        { id: 'left', domainId: 'd1', active: false, hidden: false, email: 'l@example.test', displayName: 'L' },
      ].find((u) => u.id === id && (domainId === undefined || u.domainId === domainId) && (active === undefined || u.active === active)
        && !(u.hidden && NOT?.mailFlowPolicy?.is?.hiddenFromGal)) ?? null;
    },
  },
  attachment: {
    findFirst: (a: unknown) => {
      const w = (a as Row).where as Row;
      return w.id === 'att1' && w.message.folder ? { id: 'att1', filename: 'karte.vcf', mimeType: 'text/x-vcard', size: 100, storagePath: 'att/karte.vcf' } : null;
    },
  },
} as never);

const express = (await import('express')).default;
const { signAccessToken } = await import('@coremail/core');
const { uploadBuffer, contactCardFromVcard, invalidateWebmailPolicyCache } = await import('@coremail/storage');
const { contactsRouter } = await import('./contacts.js');
const token = signAccessToken({ sub: 'alice', email: 'alice@example.test', role: 'USER', domainId: 'd1', sessionId: 's1', mfaVerified: false });

let server: Server;
let base = '';
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/contacts', contactsRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/contacts`;
});
after(() => { server.close(); rmSync(storeDir, { recursive: true, force: true }); });
beforeEach(() => { contacts = []; groups = []; failNames = []; published.length = 0; setPolicy(null); });
function setPolicy(row: Row | null): void { policy = row; invalidateWebmailPolicyCache(); }

const auth = { Authorization: `Bearer ${token}` };
const card = (...lines: string[]) => ['BEGIN:VCARD', 'VERSION:3.0', ...lines, 'END:VCARD', ''].join('\r\n');
async function send(path: string, text: string): Promise<{ status: number; json: any }> {
  const form = new FormData();
  form.append('file', new File([text], 'a.vcf', { type: 'text/vcard' }));
  const res = await fetch(base + path, { method: 'POST', headers: auth, body: form });
  return { status: res.status, json: await res.json() };
}
async function attachment(id: string, path = '/import?duplicates=update'): Promise<{ status: number; json: any }> {
  const res = await fetch(base + path, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ attachmentId: id }) });
  return { status: res.status, json: await res.json() };
}

test('import: stores the original properties; the preview writes nothing and marks known contacts', async () => {
  const text = card('UID:u-1', 'FN:Ada Probe', 'EMAIL:ada@example.test', 'X-SPIEL:Go') + card('FN:Bo Test', 'EMAIL:bo@example.test');
  const p = await send('/import/preview', text);
  assert.equal(p.status, 200);
  assert.deepEqual(p.json.cards.map((c: Row) => [c.name, c.emails[0], c.duplicate]), [['Ada Probe', 'ada@example.test', false], ['Bo Test', 'bo@example.test', false]]);
  assert.equal(contacts.length, 0);
  assert.equal(published.length, 0);
  const r = await send('/import?duplicates=update', text);
  assert.deepEqual(r.json, { created: 2, updated: 0, unchanged: 0, unreadable: 0, failed: 0, groups: 0 });
  assert.deepEqual(published.map((e) => [e.type, e.action]), [['contacts', 'create']], 'one announcement for the whole file');
  assert.match(contacts[0]!.vcardData, /X-SPIEL:Go/);
  assert.equal(contacts[0]!.uid, 'u-1');
  assert.equal(contacts[0]!.userId, 'alice');
  assert.deepEqual((await send('/import/preview', text)).json.cards.map((c: Row) => c.duplicate), [true, true]);
});

test('duplicates: update adds and never overwrites, create gives the second card its own UID', async () => {
  await send('/import?duplicates=update', card('UID:u-1', 'FN:Ada Probe', 'ORG:Eigene', 'EMAIL:ada@example.test'));
  const again = card('UID:u-1', 'FN:Andere', 'ORG:Fremde', 'EMAIL:ada@example.test', 'TEL:030 5550105');
  assert.equal((await send('/import?duplicates=update', again)).json.updated, 1);
  const c = contactCardFromVcard(contacts[0]!.vcardData);
  assert.deepEqual([c.displayName, c.company, c.phones[0]?.value], ['Ada Probe', 'Eigene', '030 5550105']);
  assert.equal((await send('/import?duplicates=update', again)).json.unchanged, 1);
  assert.equal(contacts.length, 1);
  assert.equal((await send('/import?duplicates=create', again)).json.created, 1);
  assert.equal(contacts.length, 2);
  assert.ok(contacts[1]!.uid && contacts[1]!.uid !== 'u-1');
  assert.equal((await send('/import', again)).status, 400, 'no silent choice');
});

test('the same card twice in one file and a UID used by a list', async () => {
  groups = [{ id: 'g1', userId: 'alice', uid: 'list-uid', name: 'L', members: [] }];
  const r = await send('/import?duplicates=update', card('UID:list-uid', 'FN:Cem', 'TEL:5550106') + card('FN:Cem', 'TEL:5550106', 'TITLE:Koch'));
  assert.deepEqual([r.json.created, r.json.updated], [1, 1]);
  assert.notEqual(contacts[0]!.uid, 'list-uid');
});

test('one contact that cannot be stored does not stop the rest', async () => {
  failNames = ['Kaputt'];
  const r = await send('/import?duplicates=update', card('FN:Kaputt') + card('NOTE:ohne Namen') + card('FN:Gut'));
  assert.deepEqual([r.json.created, r.json.failed, r.json.unreadable], [1, 1, 1]);
});

test('attachment: an own one is imported, a foreign one is 404, a blocked type 403', async () => {
  await uploadBuffer('att/karte.vcf', Buffer.from(card('FN:Aus Mail')), 'text/vcard');
  assert.equal((await attachment('att2')).status, 404);
  assert.equal((await attachment('att2', '/import/preview')).status, 404);
  assert.equal((await attachment('att1')).json.created, 1);
  setPolicy({ id: 'global', domainId: null, userId: null, blockedExtensions: ['vcf'], downloadOnlyExtensions: null, maxUploadMb: null, externalImages: null });
  const refused = await attachment('att1', '/import/preview');
  assert.deepEqual([refused.status, refused.json.code], [403, 'ATTACHMENT_BLOCKED']);
});

test('contacts module off: import and export are refused', async () => {
  setPolicy({ id: 'global', domainId: null, userId: null, contacts: 'OFF', blockedExtensions: null, downloadOnlyExtensions: null, maxUploadMb: null, externalImages: null });
  assert.equal((await send('/import?duplicates=update', card('FN:Nein'))).status, 403);
  assert.equal((await fetch(`${base}/c1/vcf`, { headers: auth })).status, 403);
  assert.equal(contacts.length, 0);
});

test('no vCard is 400, an oversized file 413', async () => {
  assert.equal((await send('/import?duplicates=update', 'hello')).status, 400);
  const res = await fetch(`${base}/import/preview`, { method: 'POST', headers: { ...auth, 'Content-Type': 'text/vcard' }, body: 'x'.repeat(10 * 1024 * 1024 + 1) }).catch(() => null);
  if (res) assert.equal(res.status, 413);
  assert.equal(contacts.length, 0);
});

test('export: contact, list with nested members, directory entry; nothing of another user', async () => {
  const vcardData = (name: string, uid: string) => card(`UID:${uid}`, `FN:${name}`, 'NOTE:privat');
  contacts = [
    { ...FLAT, id: 'c1', userId: 'alice', uid: 'u1', displayName: 'Jörg: Ä', vcardData: vcardData('Jörg: Ä', 'u1') },
    { ...FLAT, id: 'c2', userId: 'alice', uid: 'u2', displayName: 'Zoe', vcardData: vcardData('Zoe', 'u2') },
    { ...FLAT, id: 'c9', userId: 'bob', uid: 'u9', displayName: 'Bobs', vcardData: vcardData('Bobs', 'u9') },
  ];
  groups = [
    { id: 'g1', userId: 'alice', uid: 'gu1', name: 'Team', members: [{ kind: 'card', uid: 'u1' }, { kind: 'card', uid: 'gu2' }, { kind: 'card', uid: 'u9' }, { kind: 'address', address: 'x@example.test', name: 'X' }] },
    { id: 'g2', userId: 'alice', uid: 'gu2', name: 'Innen', members: [{ kind: 'card', uid: 'u2' }, { kind: 'card', uid: 'gu1' }, { kind: 'address', address: 'X@example.test', name: '' }] },
  ];
  const get = async (path: string) => { const r = await fetch(base + path, { headers: auth }); return { r, text: await r.text() }; };
  const single = await get('/c1/vcf');
  assert.equal(single.r.headers.get('content-type'), 'text/vcard; charset=utf-8');
  assert.match(single.r.headers.get('content-disposition')!, /filename\*=UTF-8''J%C3%B6rg%20%C3%84\.vcf/);
  assert.match(single.text, /FN:Jörg: Ä/);
  assert.doesNotMatch(single.text, /privat/);
  const list = await get('/groups/g1/vcf');
  assert.deepEqual(list.text.match(/^FN:.*$/gm)?.map((l) => l.trim()), ['FN:Jörg: Ä', 'FN:Zoe', 'FN:X']);
  assert.match((await get('/gal/user-u2/vcf')).text, /FN:Ben Büro[\s\S]*ben@example\.test/);
  for (const path of ['/c9/vcf', '/groups/nope/vcf', '/gal/user-u3/vcf', '/gal/user-hidden/vcf', '/gal/user-elsewhere/vcf', '/gal/user-left/vcf']) assert.equal((await get(path)).r.status, 404, path);
});
