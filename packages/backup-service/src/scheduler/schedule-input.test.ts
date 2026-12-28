/**
 * 9.1.x: backup schedule input, reload signature and retention cutoff.
 * Run: node --import tsx --test src/scheduler/schedule-input.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseScheduleInput, retentionCutoff, newestArchivePerMailbox, scheduleSignature, type ScheduleData } from './schedule-input.js';

const stored: ScheduleData = { name: 'n', cron: '0 2 * * *', scope: 'user', format: 'mbox', targetUserId: 'u1', retentionDays: 30, enabled: true };

test('create: defaults; full backups are always zip without a target', () => {
  const r = parseScheduleInput({ name: ' Nightly ', cron: '0 2 * * *', format: 'mbox', targetUserId: 'u9' });
  assert.ok(r.ok);
  assert.deepEqual(r.data, { name: 'Nightly', cron: '0 2 * * *', scope: 'full', format: 'zip', targetUserId: null, retentionDays: 30, enabled: true });
});

test('create: scope user needs a target; bad enums / retention rejected', () => {
  assert.equal(parseScheduleInput({ name: 'x', cron: '* * * * *', scope: 'user' }).ok, false);
  assert.equal(parseScheduleInput({ name: 'x', cron: '* * * * *', scope: 'all' }).ok, false);
  assert.equal(parseScheduleInput({ name: 'x', cron: '* * * * *', format: 'pst' }).ok, false);
  assert.equal(parseScheduleInput({ name: 'x', cron: '* * * * *', retentionDays: 0 }).ok, false);
  assert.equal(parseScheduleInput({ name: 'x', cron: '* * * * *', retentionDays: '30' }).ok, false);
  assert.equal(parseScheduleInput({ cron: '* * * * *' }).ok, false, 'name required');
});

test('update: merged with the stored row', () => {
  const clear = parseScheduleInput({ targetUserId: null }, stored);
  assert.equal(clear.ok, false, 'user scope cannot lose its target');
  const toFull = parseScheduleInput({ scope: 'full' }, stored);
  assert.ok(toFull.ok);
  assert.deepEqual(toFull.data, { scope: 'full', format: 'zip', targetUserId: null });
  const keep = parseScheduleInput({ enabled: false }, stored);
  assert.ok(keep.ok);
  assert.deepEqual(keep.data, { enabled: false });
});

test('signature changes with scope / format / target, not only cron', () => {
  const a = scheduleSignature(stored);
  assert.notEqual(a, scheduleSignature({ ...stored, targetUserId: 'u2' }));
  assert.notEqual(a, scheduleSignature({ ...stored, format: 'zip' }));
  assert.notEqual(a, scheduleSignature({ ...stored, timeZone: 'Europe/Berlin' }));
  assert.notEqual(a, scheduleSignature({ ...stored, scope: 'full' }));
  assert.equal(a, scheduleSignature({ ...stored }));
});

test('retention cutoff', () => {
  const now = new Date('2026-11-16T00:00:00Z');
  assert.equal(retentionCutoff(30, now).toISOString(), '2026-10-17T00:00:00.000Z');
  assert.equal(retentionCutoff(0, now).toISOString(), '2026-11-15T00:00:00.000Z', 'at least one day');
});

test('retention keeps the newest archive of every mailbox, not just the newest job', () => {
  const keep = newestArchivePerMailbox([
    { id: 'master-2', userId: null, downloadUrl: null },      // newest full run, all exports failed
    { id: 'master-1', userId: null, downloadUrl: null },
    { id: 'alice-2', userId: 'alice', downloadUrl: 'k/a2' },
    { id: 'bob-1', userId: 'bob', downloadUrl: 'k/b1' },
    { id: 'alice-1', userId: 'alice', downloadUrl: 'k/a1' },
  ]);
  assert.deepEqual([...keep].sort(), ['alice-2', 'bob-1', 'master-2']);
});

test('keep rules: 1..3650 or null, only the ones sent', () => {
  const r = parseScheduleInput({ keepDaily: 7, keepYearly: null }, stored);
  assert.ok(r.ok);
  assert.deepEqual(r.data, { keepDaily: 7, keepYearly: null });
  for (const bad of [0, -1, 1.5, '7', 3651, true]) assert.equal(parseScheduleInput({ keepWeekly: bad }, stored).ok, false, String(bad));
  const c = parseScheduleInput({ name: 'x', cron: '0 2 * * *', keepLast: 3 });
  assert.ok(c.ok);
  assert.equal(c.data.keepLast, 3);
});

test('monthly ZIP copy: fixed values on create, contradictions refused, only name, time and enabled change later', () => {
  const base = { name: 'Kopie', cron: '0 5 1 * *', secondCopy: true };
  const fixed = { scope: 'full', format: 'zip', targetUserId: null, retentionDays: 1, keepLast: 1 };
  const made = parseScheduleInput(base);
  assert.deepEqual(made, { ok: true, data: { ...base, ...fixed, enabled: true } });
  assert.deepEqual(parseScheduleInput({ ...base, ...fixed, keepDaily: null }), { ok: true, data: { ...base, ...fixed, keepDaily: null, enabled: true } }, 'repeating them is fine');
  const code = (b: object, current?: ScheduleData) => { const r = parseScheduleInput(b, current); return r.ok ? 'ok' : r.code ?? 'plain'; };
  const contradictions = [{ scope: 'user', targetUserId: 'u1' }, { scope: 'system' }, { targetUserId: 'u1' }, { format: 'snapshot' }, { format: 'mbox' }, { retentionDays: 30 }, { keepLast: 2 }, { keepLast: null }, { keepMonthly: 6 }];
  for (const x of contradictions) assert.equal(code({ ...base, ...x }), 'BACKUP_COPY_FIXED', JSON.stringify(x));
  for (const secondCopy of ['true', 1, null, {}]) assert.equal(code({ ...base, secondCopy }), 'plain', String(secondCopy));
  for (const cron of ['0 5 * * *', '0 5 * * 1', '0 5 1,15 * *', '0 5 31 * *', '0 5 0 * *', '* 5 1 * *', '0 5 1 1 *', '0 0 5 1 * *']) assert.equal(code({ ...base, cron }), 'BACKUP_COPY_MONTHLY', cron);
  assert.equal(code({ ...base, cron: '30 23 28 * *' }), 'ok');
  assert.deepEqual(parseScheduleInput({ name: 'x', cron: '0 2 * * *', secondCopy: false }), parseScheduleInput({ name: 'x', cron: '0 2 * * *' }));

  const copy = { ...base, ...fixed, enabled: true } as ScheduleData;
  for (const x of contradictions) assert.equal(code(x, copy), 'BACKUP_COPY_FIXED', JSON.stringify(x));
  assert.equal(code({ cron: '0 5 * * *' }, copy), 'BACKUP_COPY_MONTHLY');
  assert.deepEqual(parseScheduleInput({ name: 'neu', cron: '0 6 2 * *', enabled: false }, copy), { ok: true, data: { name: 'neu', cron: '0 6 2 * *', enabled: false } });
  assert.equal(code({ ...copy }, copy), 'ok', 'the stored row sent back');
  assert.equal(code({ cron: '0 5 * * 0', retentionDays: 9 }, { ...copy, cron: '0 5 * * 0', retentionDays: 9 }), 'ok', 'also one stored before the values were fixed');
  assert.equal(code({ secondCopy: false }, copy), 'BACKUP_COPY_SWITCH');
  assert.equal(code({ secondCopy: true }, stored), 'BACKUP_COPY_SWITCH');
  assert.equal(code({ secondCopy: 'no' }, stored), 'plain');
  assert.equal(code({ secondCopy: false }, stored), 'ok');
});

test('fullBackupUserKey: two full backups on the same day never share an object key (live BCP test 9.2)', async () => {
  const { fullBackupUserKey } = await import('./schedule-input.js');
  const d = new Date('2026-11-16T18:05:00Z');
  const a = fullBackupUserKey(d, 'job1', 'bob@e2e.test');
  const b = fullBackupUserKey(new Date('2026-11-16T18:08:00Z'), 'job2', 'bob@e2e.test');
  assert.equal(a, 'full-backup/2026-11-16/job1/bob_at_e2e.test.zip');
  assert.notEqual(a, b);
  assert.equal(fullBackupUserKey(d, '../x', 'a/b@c'), 'full-backup/2026-11-16/___x/a_b_at_c.zip');
});

test('fullBackupMailboxKey: o\'neil@ and o_neil@ in one run get different keys; the owner guess ignores the suffix', async () => {
  const { fullBackupMailboxKey } = await import('./schedule-input.js');
  const { archiveKeyInfo } = await import('../restore/source.js');
  const d = new Date('2026-12-21T02:00:00Z');
  const used = new Set<string>();
  const a = fullBackupMailboxKey(used, d, 'run1', { mailboxId: 'mb-a', userId: 'u-a', email: "o'neil@firma.de" });
  const b = fullBackupMailboxKey(used, d, 'run1', { mailboxId: 'mb-b', userId: 'u-b', email: 'o_neil@firma.de' });
  assert.equal(a, 'full-backup/2026-12-21/run1/o_neil_at_firma.de.zip', 'first one keeps the plain name');
  assert.equal(b, 'full-backup/2026-12-21/run1/o_neil_at_firma.de~mb-b.zip');
  assert.equal(archiveKeyInfo(`${b}.enc`).ownerEmailGuess, 'o_neil@firma.de');
  // shared mailboxes clash among themselves the same way; another run starts fresh
  const s1 = fullBackupMailboxKey(used, d, 'run1', { mailboxId: 'mb-s1', userId: null, email: "te'am@ex.test" });
  const s2 = fullBackupMailboxKey(used, d, 'run1', { mailboxId: 'mb-s2', userId: null, email: 'te_am@ex.test' });
  assert.notEqual(s1, s2);
  assert.equal(archiveKeyInfo(s2).shared, true);
  assert.equal(fullBackupMailboxKey(new Set(), d, 'run2', { mailboxId: 'mb-b', userId: 'u-b', email: 'o_neil@firma.de' }), 'full-backup/2026-12-21/run2/o_neil_at_firma.de.zip');
});

test('10.9.3: a shared mailbox\'s full-backup key never collides with a user key; retention keeps its newest archive', async () => {
  const { fullBackupUserKey, fullBackupSharedKey } = await import('./schedule-input.js');
  const d = new Date('2026-12-13T02:00:00Z');
  assert.equal(fullBackupSharedKey(d, 'run1', 'team@ex.test'), 'full-backup/2026-12-13/run1/shared/team_at_ex.test.zip');
  assert.notEqual(fullBackupSharedKey(d, 'run1', 'team@ex.test'), fullBackupUserKey(d, 'run1', 'team@ex.test'));
  const keep = newestArchivePerMailbox([
    { id: 'master-2', userId: null, downloadUrl: null },
    { id: 'team-2', userId: null, downloadUrl: 'full-backup/2026-12-13/run2/shared/team_at_ex.test.zip.enc' },
    { id: 'sales-1', userId: null, downloadUrl: 'full-backup/2026-12-12/run1/shared/sales_at_ex.test.zip.enc' },
    { id: 'team-1', userId: null, downloadUrl: 'full-backup/2026-12-12/run1/shared/team_at_ex.test.zip.enc' },
  ]);
  assert.deepEqual([...keep].sort(), ['master-2', 'sales-1', 'team-2']);
});
