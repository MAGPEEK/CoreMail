/**
 * Calendar access decisions (calendar-access.ts): owner / WRITE share / READ share / no share,
 * a self-share never wins over ownership, and the single check agrees with the listing (the
 * REST + CalDAV check and the REST / CalDAV home / MAPI listing are both these functions).
 * Run: node --import tsx --import ./src/test-support/realtime-off.ts --test src/calendar/calendar-access.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';

type Row = Record<string, unknown>;
const user = (id: string) => ({ displayName: id.toUpperCase(), email: `${id}@example.test` });
const calendars: Row[] = [
  { id: 'c-owner', userId: 'owner', name: 'Work', color: '#111111', icon: null, sortOrder: 0, isDefault: true },
];
const shares: Row[] = [
  { id: 's-read', calendarId: 'c-owner', granteeId: 'reader', permission: 'READ', localColor: '#222222', sortOrder: 5 },
  { id: 's-write', calendarId: 'c-owner', granteeId: 'writer', permission: 'WRITE', localColor: null, sortOrder: 1 },
  { id: 's-self', calendarId: 'c-owner', granteeId: 'owner', permission: 'READ', localColor: null, sortOrder: 0 }, // legacy self-share
];
const withCalendar = (s: Row): Row => {
  const c = calendars.find((x) => x['id'] === s['calendarId'])!;
  return { ...s, calendar: { ...c, user: user(c['userId'] as string) } };
};

(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  calendar: {
    findUnique: async ({ where }: { where: Row }) => calendars.find((c) => c['id'] === where['id']) ?? null,
    findMany: async ({ where }: { where: Row }) => calendars.filter((c) => c['userId'] === where['userId']),
  },
  calendarShare: {
    findUnique: async ({ where }: { where: { calendarId_granteeId: Row } }) => shares.find((s) =>
      s['calendarId'] === where.calendarId_granteeId['calendarId'] && s['granteeId'] === where.calendarId_granteeId['granteeId']) ?? null,
    findMany: async ({ where }: { where: Row }) => shares.filter((s) => s['granteeId'] === where['granteeId']).map(withCalendar),
  },
};

const { canAccessCalendar, listAccessibleCalendars } = await import('./calendar-access.js');

const CASES = [
  { userId: 'owner', permission: 'OWNER', write: true },
  { userId: 'writer', permission: 'WRITE', write: true },
  { userId: 'reader', permission: 'READ', write: false },
  { userId: 'stranger', permission: null, write: false },
] as const;

test('owner / WRITE / READ / no share: the single check and the listing give the same answer', async () => {
  for (const c of CASES) {
    const read = await canAccessCalendar(c.userId, 'c-owner', 'READ');
    const write = await canAccessCalendar(c.userId, 'c-owner', 'WRITE');
    const listed = (await listAccessibleCalendars(c.userId)).find((a) => a.calendar.id === 'c-owner');
    assert.equal(read?.permission ?? null, c.permission, `${c.userId}: READ check`);
    assert.equal(write !== null, c.write, `${c.userId}: WRITE check (a READ share never writes)`);
    if (write) assert.equal(write.permission, c.permission);
    assert.equal(listed?.permission ?? null, c.permission, `${c.userId}: listing`);
    if (read) {
      assert.equal(read.ownerId, 'owner');
      assert.equal(read.isOwner, c.permission === 'OWNER');
      assert.equal(listed!.share === null, c.permission === 'OWNER', 'a share only on a calendar the user does not own');
    }
  }
  assert.equal(await canAccessCalendar('owner', 'missing', 'READ'), null, 'unknown calendar');
});

test('a self-share never yields a second entry or less than OWNER', async () => {
  const own = await listAccessibleCalendars('owner');
  assert.deepEqual(own.map((a) => [a.calendar.id, a.permission, a.share]), [['c-owner', 'OWNER', null]]);
  assert.equal((await canAccessCalendar('owner', 'c-owner', 'WRITE'))?.permission, 'OWNER');
});

test('a shared entry carries the raw calendar plus the grantee-local share fields and the owner', async () => {
  const [entry] = await listAccessibleCalendars('reader');
  assert.equal(entry!.calendar.color, '#111111', 'the owner\'s colour stays on the calendar (CalDAV shows it)');
  assert.deepEqual(entry!.share, { id: 's-read', localColor: '#222222', sortOrder: 5, ownerDisplayName: 'OWNER', ownerEmail: 'owner@example.test' });
});
