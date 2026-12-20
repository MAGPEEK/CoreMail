/**
 * REST contacts: a webmail edit patches the stored vCard (CardDAV data survives),
 * every edited field is persisted, text is escaped, /gal is reachable.
 * Express app on an ephemeral loopback port, Prisma faked via globalThis.__prisma.
 * Run: node --import tsx --test src/routes/contacts.test.ts  (in packages/api-gateway)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { setTestEnv } from '../test-support/fake-prisma.js';
import { noProtocolPolicies } from '@coremail/storage/auth/testing';

setTestEnv();

type Row = Record<string, unknown>;
const contacts: Row[] = [];
let seq = 0;
const matches = (row: Row, where: Row): boolean => Object.entries(where).every(([k, v]) => row[k] === v);
let settingsRow: Row | null = null;
const day = (d: number) => new Date(Date.now() - d * 86_400_000);
const sentMessages: Row[] = [
  { date: day(1), toAddrs: ['Bobby Sent <bobby@example.com>', 'a.alias@example.com'], ccAddrs: [], bccAddrs: [] },
  { date: day(2), toAddrs: ['bobby@example.com'], ccAddrs: ['alice@example.com'], bccAddrs: [] },
  { date: day(3), toAddrs: ['bob@example.com', 'bobo@elsewhere.org'], ccAddrs: [], bccAddrs: [] },
];
const COLUMNS = { email: '', email2: '', phone: '', mobile: '', company: '', department: '', jobTitle: '', notes: '' };

(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  ...noProtocolPolicies(),
  contact: {
    findFirst: async (a: { where: Row }) => contacts.find((c) => matches(c, a.where)) ?? null,
    findMany: async (a: { where: Row; skip?: number; take?: number }) =>
      contacts.filter((c) => c['userId'] === a.where['userId']).slice(a.skip ?? 0, (a.skip ?? 0) + (a.take ?? contacts.length)),
    create: async (a: { data: Row }) => {
      const row = { id: `c${++seq}`, ...COLUMNS, ...a.data, updatedAt: new Date() };
      contacts.push(row);
      return row;
    },
    update: async (a: { where: Row; data: Row }) => {
      const row = contacts.find((c) => matches(c, a.where))!;
      Object.assign(row, a.data, { updatedAt: new Date() });
      return row;
    },
    delete: async (a: { where: Row }) => contacts.splice(contacts.findIndex((c) => matches(c, a.where)), 1)[0],
  },
  mailbox: { findFirst: async (a: { where: Row }) => (a.where['userId'] === 'alice' ? { id: 'mb-alice' } : null) },
  contactGroup: { findMany: async () => [] },
  emailAlias: { findMany: async () => [{ address: 'a.alias@example.com' }] },
  folder: { findFirst: async (a: { where: Row }) => (a.where['mailboxId'] === 'mb-alice' && a.where['name'] === 'Sent' ? { id: 'sent-alice' } : null) },
  message: { findMany: async () => sentMessages },
  userSettings: {
    findUnique: async () => (settingsRow ? { ...settingsRow } : null),
    create: async (a: { data: Row }) => { settingsRow = { ...a.data, updatedAt: new Date(1) }; return settingsRow; },
    updateMany: async (a: { data: Row }) => { settingsRow = { ...settingsRow!, ...a.data, updatedAt: new Date(settingsRow!['updatedAt'] as Date) }; return { count: 1 }; },
  },
  user: {
    findUnique: async (a: { where: { id: string } }) => users.find((u) => u['id'] === a.where.id) ?? null,
    findMany: async (a: { where: Row; skip?: number; take?: number }) => {
      galQueries.push(a);
      const rows = users.filter((u) => userMatches(u, a.where));
      return rows.slice(a.skip ?? 0, (a.skip ?? 0) + (a.take ?? rows.length));
    },
    count: async (a: { where: Row }) => users.filter((u) => userMatches(u, a.where)).length,
  },
};

/** Two tenants on one server: alice + bob on example.com, mallory on other.example. */
const users: Row[] = [
  { id: 'alice', email: 'alice@example.com', displayName: 'Alice', domainId: 'd1', active: true, domain: { name: 'example.com' } },
  { id: 'u2', email: 'bob@example.com', displayName: 'Bob', domainId: 'd1', active: true, domain: { name: 'example.com' } },
  { id: 'u3', email: 'mallory@other.example', displayName: 'Bobby Other', domainId: 'd2', active: true, domain: { name: 'other.example' } },
];
const galQueries: Array<{ where: Row; skip?: number; take?: number }> = [];
function userMatches(u: Row, where: Row): boolean {
  if (where['domainId'] !== undefined && u['domainId'] !== where['domainId']) return false;
  if (where['active'] !== undefined && u['active'] !== where['active']) return false;
  const not = where['NOT'] as { mailFlowPolicy?: { is?: { hiddenFromGal?: boolean } } } | undefined;
  if (not?.mailFlowPolicy?.is?.hiddenFromGal === true && u['hiddenFromGal'] === true) return false;
  const or = where['OR'] as Array<Record<string, { contains: string }>> | undefined;
  if (or && !or.some((c) => Object.entries(c).some(([k, v]) => String(u[k]).toLowerCase().includes(v.contains.toLowerCase())))) return false;
  return true;
}

const express = (await import('express')).default;
const { signAccessToken } = await import('@coremail/core');
const { contactsRouter } = await import('./contacts.js');
const { vcardUid } = await import('@coremail/core/vcard');
const { contactCardFromVcard, flatContactColumns } = await import('@coremail/storage');
const vcardFields = (card: string) => flatContactColumns(contactCardFromVcard(card));

const token = signAccessToken({ sub: 'alice', email: 'alice@example.com', role: 'USER', domainId: 'd1', sessionId: 's1', mfaVerified: false });

let server: Server;
let base = '';
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/contacts', contactsRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/contacts`;
});
after(() => { server.close(); });

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

/** What a CardDAV client (iOS/DAVx5) stored. */
const CARDDAV_CARD = [
  'BEGIN:VCARD', 'VERSION:3.0', 'UID:6F1C-ios-uid', 'FN:Jane Doe', 'N:Doe;Jane;;;',
  'EMAIL;TYPE=INTERNET:jane@example.com', 'TEL;TYPE=CELL:+49 170 1234', 'TEL;TYPE=HOME:+49 30 999',
  'ADR;TYPE=HOME:;;Main St 1;Berlin;;10115;DE', 'PHOTO;ENCODING=b;TYPE=JPEG:QUJDRA==', 'NOTE:allergic to nuts',
  'BDAY:1990-04-01', 'X-SOCIALPROFILE;TYPE=twitter:https://x.example/jane', 'END:VCARD', '',
].join('\r\n');

test('PUT patches the stored vCard: every property a CardDAV client stored survives a webmail edit', async () => {
  contacts.push({ id: 'dav1', userId: 'alice', vcardData: CARDDAV_CARD, displayName: 'Jane Doe', ...COLUMNS, email: 'jane@example.com', updatedAt: new Date() });
  // The webmail sends its whole form (unchanged fields included)
  const r = await call('PUT', '/dav1', {
    displayName: 'Jane Doe', email: 'jane.doe@example.com', email2: '', company: 'ACME', phone: '+49 30 999',
    mobile: '+49 170 1234', department: '', jobTitle: 'CTO', notes: 'allergic to nuts',
  });
  assert.equal(r.status, 200);
  const card = String(contacts.find((c) => c['id'] === 'dav1')!['vcardData']).replace(/\r\n /g, '');
  for (const kept of ['UID:6F1C-ios-uid', 'TEL;TYPE=CELL:+49 170 1234', 'TEL;TYPE=HOME:+49 30 999', 'ADR;TYPE=HOME:;;Main St 1;Berlin;;10115;DE',
    'PHOTO;ENCODING=b;TYPE=JPEG:QUJDRA==', 'NOTE:allergic to nuts', 'BDAY:1990-04-01', 'X-SOCIALPROFILE;TYPE=twitter:https://x.example/jane', 'N:Doe;Jane;;;']) {
    assert.ok(card.includes(kept), `lost ${kept}`);
  }
  assert.match(card, /^EMAIL;TYPE=INTERNET:jane.doe@example.com$/m);
  assert.match(card, /^ORG:ACME$/m);
  assert.match(card, /^TITLE:CTO$/m);
  assert.equal(vcardUid(card), '6F1C-ios-uid');
  // Columns follow the vCard (the TEL lines were not indexed before)
  assert.deepEqual([r.json.email, r.json.company, r.json.jobTitle, r.json.mobile, r.json.phone],
    ['jane.doe@example.com', 'ACME', 'CTO', '+49 170 1234', '+49 30 999']);
});

test('POST/PUT persist the extended fields and escape ",", ";" and newlines (no property injection)', async () => {
  const created = await call('POST', '/', {
    displayName: 'Anna Maria Schmidt', email: '', email2: 'anna@private.example', phone: '1', mobile: '2',
    company: 'Foo; Bar', department: 'IT', jobTitle: 'Admin', notes: 'line1\nEMAIL:evil@x.example',
  });
  assert.equal(created.status, 201);
  const card = String(created.json.vcardData);
  assert.match(card, /^N:Schmidt;Anna Maria;;;$/m);
  assert.match(card, /^ORG:Foo\\; Bar;IT$/m);
  assert.match(card, /^NOTE:line1\\nEMAIL:evil@x.example$/m);
  assert.ok(vcardUid(card));
  const f = vcardFields(card);
  assert.equal(f.email, 'anna@private.example', 'only one EMAIL property');
  assert.deepEqual([created.json.mobile, created.json.department, created.json.notes], ['2', 'IT', 'line1\nEMAIL:evil@x.example']);

  const name = await call('PUT', `/${created.json.id}`, { displayName: 'Dr, Who; Else\nFN:x' });
  assert.equal(name.status, 200);
  assert.equal(vcardFields(String(name.json.vcardData)).displayName, 'Dr, Who; Else\nFN:x');
  assert.equal((String(name.json.vcardData).match(/^FN:/gm) ?? []).length, 1);
  assert.equal((await call('PUT', `/${created.json.id}`, { email: 'not-an-address' })).status, 400);
});

test('GET /gal is reachable (no longer shadowed by GET /:id)', async () => {
  const r = await call('GET', '/gal');
  assert.equal(r.status, 200);
  assert.ok(r.json.entries.some((e: { email: string }) => e.email === 'bob@example.com'));
});

test('GAL and autocomplete never list users of another domain (multi-tenant), /gal is paginated in the DB', async () => {
  const gal = await call('GET', '/gal');
  assert.deepEqual(gal.json.entries.map((e: { email: string }) => e.email).sort(), ['alice@example.com', 'bob@example.com']);
  assert.equal(gal.json.total, 2);
  const q = await call('GET', '/gal?q=bob');
  assert.deepEqual(q.json.entries.map((e: { email: string }) => e.email), ['bob@example.com']);
  const last = galQueries.at(-1)!;
  assert.equal(last.where['domainId'], 'd1');
  assert.equal(typeof last.take, 'number', 'GAL query is bounded');

  const page = await call('GET', '/gal?limit=1&offset=1');
  assert.equal(page.json.entries.length, 1);
  assert.equal(page.json.total, 2);

  const auto = await call('GET', '/?q=bob');
  assert.equal(auto.status, 200);
  const emails = auto.json.map((e: { email: string }) => e.email);
  assert.ok(emails.includes('bob@example.com'));
  assert.ok(!emails.includes('mallory@other.example'), 'autocomplete leaked another tenant');
});

test('9.4: a mailbox hidden from the address list is in neither the GAL nor the autocomplete', async () => {
  users.push({ id: 'u4', email: 'boss@example.com', displayName: 'Hidden Boss', domainId: 'd1', active: true, hiddenFromGal: true, domain: { name: 'example.com' } });
  try {
    const gal = await call('GET', '/gal');
    assert.ok(!gal.json.entries.some((e: { email: string }) => e.email === 'boss@example.com'));
    assert.equal(gal.json.total, 2, 'not counted either');
    const auto = await call('GET', '/?q=boss');
    assert.ok(!auto.json.some((e: { email: string }) => e.email === 'boss@example.com'));
    assert.ok(galQueries.at(-1)!.where['NOT'], 'the filter is part of the database query');
  } finally {
    users.pop();
  }
});

test('GET / pages the address book with limit / offset (old cap of 100 without them)', async () => {
  for (let i = 0; i < 3; i++) contacts.push({ id: `page${i}`, userId: 'alice', displayName: `Zeta ${i}`, ...COLUMNS, updatedAt: new Date() });
  const all = (await call('GET', '/?limit=500')).json as Row[];
  assert.ok(all.length >= 3);
  const page = (await call('GET', '/?limit=2&offset=1')).json as Row[];
  assert.deepEqual(page.map((c) => c['id']), all.slice(1, 3).map((c) => c['id']));
  assert.equal((await call('GET', '/?offset=9999&limit=10')).json.length, 0);
});

test('compose suggestions: Sent-folder addresses come first, own addresses are left out, a GAL duplicate collapses', async () => {
  const r = await call('GET', '/?q=bob&groups=1&recent=1');
  assert.equal(r.status, 200);
  const list = r.json as Array<{ id: string; kind?: string; email: string; displayName: string }>;
  assert.deepEqual(list.slice(0, 3).map((e) => e.email), ['bobby@example.com', 'bob@example.com', 'bobo@elsewhere.org']);
  assert.equal(list[0]!.id, 'recent-bobby@example.com');
  assert.equal(list[0]!.kind, 'recent');
  assert.equal(list[0]!.displayName, 'Bobby Sent');
  assert.equal(list.filter((e) => e.email === 'bob@example.com').length, 1); // GAL user bob is the same address
  const own = (await call('GET', '/?q=alias&recent=1')).json as Array<{ email: string }>;
  assert.ok(!own.some((e) => e.email === 'a.alias@example.com'));
  // other pickers (sharing, permissions, contact search) never get Sent-folder entries
  const plain = (await call('GET', '/?q=bob&groups=1')).json as Array<{ kind?: string; id: string }>;
  assert.ok(!plain.some((e) => e.kind === 'recent' || e.id.startsWith('recent-')));
});

test('POST /recent/hide stores the address, lower-cased, and the suggestion disappears', async () => {
  assert.equal((await call('POST', '/recent/hide', { email: ' Bobby@Example.com ' })).status, 204);
  assert.equal((await call('POST', '/recent/hide', { email: 'bobby@example.com' })).status, 204); // idempotent
  assert.deepEqual((settingsRow!['preferences'] as { compose: { hiddenRecipientSuggestions: string[] } }).compose.hiddenRecipientSuggestions, ['bobby@example.com']);
  const list = (await call('GET', '/?q=bob&recent=1')).json as Array<{ email: string; kind?: string }>;
  assert.ok(!list.some((e) => e.email === 'bobby@example.com'));
  assert.equal(list[0]!.email, 'bob@example.com');
  assert.equal((await call('POST', '/recent/hide', { email: 'nope' })).status, 400);
  assert.equal((await call('POST', '/recent/hide', {})).status, 400);
});
