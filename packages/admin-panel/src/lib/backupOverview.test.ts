import { test } from 'node:test';
import assert from 'node:assert/strict';
import { translations } from '../i18n/translations.ts';
import {
  calendarKeyTarget, cronIntervalDays, estimateKeptRuns, fill, fullRunKeys, healthReasonKey, keepForm, mailboxLabel, mailboxSources,
  monthWeeks, parseKeepForm, retentionChips, scheduleStatusLabel, scopeKey, shiftMonth, triggerKey, cadenceCron, nextRun, parseCadence, suggestSchedule, dayOffset, needsRetentionConfirm, retentionCutoffDate, retentionSentence, copyScheduleBody, copyTaken, settingsPath, settingsTabOf, settingsTabOfReason, SETTINGS_TABS, relativeDay, storeCareIssues,
  KEEP_REASON_KEYS, RESULT_LABELS, type KeepReason,
} from './backupOverview.ts';
import type { RestoreSource } from './backupRestore.ts';
import { backendList } from '../../dev/backupBackend.ts';

// read from the backup-service: a new value there without a text here fails
const CODES = backendList('scheduler/backup-health.ts', 'HEALTH_CODES');

test('every API value has a German and an English text of its own', () => {
  assert.deepEqual(Object.keys(KEEP_REASON_KEYS).sort(), backendList('scheduler/retention-tiers.ts', 'KEEP_REASONS').sort());
  const groups = [
    Object.values(RESULT_LABELS).map((l) => l.key),
    [...CODES.map((code) => healthReasonKey({ code, lastFullBackupAt: '2026-12-01T00:00:00Z' })), healthReasonKey({ code: 'full-backup-stale' })],
    Object.values(KEEP_REASON_KEYS),
    ['full', 'user', 'system', 'restore'].map(scopeKey),
    ['CRON', 'MANUAL', 'RESTORE'].map(triggerKey),
    ['COMPLETED', 'PARTIAL', 'FAILED', 'RUNNING', 'SKIPPED', 'INVALID_CRON', 'INVALID', null].map((s) => scheduleStatusLabel(s).key),
  ];
  for (const keys of groups) {
    assert.equal(new Set(keys).size, keys.length, `duplicate text in ${keys.join()}`);
    for (const k of keys) {
      assert.notEqual(k, 'bkp_unknown');
      assert.ok(translations.de[k] && translations.en[k], k);
    }
  }
  assert.equal(healthReasonKey({ code: 'something-new' }), 'bkp_unknown');
  assert.equal(scheduleStatusLabel('NEW').key, 'bkp_unknown');
  assert.equal(fill('{n} von {m} {x}', { n: 1, m: 2 }), '1 von 2 {x}');
});

test('German and English texts use the same placeholders', () => {
  const marks = (s: string) => [...s.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort().join();
  for (const k of Object.keys(translations.de).filter((x) => /^bk[prsi]_/.test(x)) as Array<keyof typeof translations.de>) {
    assert.equal(marks(translations.de[k]), marks(translations.en[k]), k);
  }
});

test('retention state of a run', () => {
  const now = new Date('2026-12-26T12:00:00Z');
  const run = (o: object) => retentionChips({ expired: false, archives: 1, keepReasons: [], expiresAt: null, pin: null, ...o }, now).map((c) => c.key);
  assert.deepEqual(run({ expired: true, archives: 0 }), ['bkp_state_expired']);
  assert.deepEqual(run({ archives: 0 }), []);
  assert.deepEqual(run({}), ['bkp_state_until_deleted']);
  assert.deepEqual(run({ keepReasons: ['age'], expiresAt: '2027-01-02T00:00:00Z' }), ['bkp_state_expires']);
  assert.deepEqual(run({ expiresAt: '2026-12-20T00:00:00Z' }), ['bkp_state_due']);
  assert.deepEqual(run({ keepReasons: ['delete-failed'], expiresAt: '2026-12-20T00:00:00Z' }), ['bkp_state_delete_failed']);
  assert.deepEqual(run({ keepReasons: ['daily', 'elsewhere'], expiresAt: null }), ['bkp_state_elsewhere']);
  assert.deepEqual(run({ keepReasons: ['newest'] }), ['bkp_state_newest']);
  const chips = retentionChips({
    expired: false, archives: 2, keepReasons: ['daily', 'weekly', 'age', 'pinned'] as KeepReason[], expiresAt: null,
    pin: { at: '2026-12-01T00:00:00Z', by: null, note: null },
  }, now);
  assert.deepEqual(chips.map((c) => c.key), ['bkp_state_pinned', 'bkp_state_keep']);
  assert.deepEqual(chips[1]!.reasons, ['bkp_keep_daily', 'bkp_keep_weekly', 'bkp_keep_age']);
});

test('mailbox state: a failure without a message is still a failure', () => {
  assert.equal(mailboxLabel({ backups: 3, lastError: '' }).key, 'bkp_mb_failed');
  assert.equal(mailboxLabel({ backups: 3, lastError: null }).key, 'bkp_mb_ok');
  assert.equal(mailboxLabel({ backups: 0, lastError: null }).key, 'bkp_mb_none');
});

test('month grid and keyboard movement in UTC', () => {
  const dec = monthWeeks('2026-12'); // 1 December 2026 is a Tuesday
  assert.equal(dec.length, 5);
  assert.deepEqual(dec[0]!.slice(0, 2), [null, '2026-12-01']);
  assert.deepEqual(dec[4]!.slice(3), ['2026-12-31', null, null, null]);
  assert.equal(monthWeeks('2027-02').length, 4, 'four full weeks');
  assert.equal(monthWeeks('2028-02').flat().filter(Boolean).length, 29);
  assert.equal(shiftMonth('2026-12', 1), '2027-01');
  assert.equal(shiftMonth('2026-01', -1), '2025-12');
  const today = '2026-12-26';
  assert.equal(calendarKeyTarget('2026-12-01', 'ArrowLeft', today), '2026-11-30');
  assert.equal(calendarKeyTarget('2026-12-23', 'ArrowDown', today), today, 'never beyond today');
  assert.equal(calendarKeyTarget('2026-12-23', 'Home', today), '2026-12-21');
  assert.equal(calendarKeyTarget('2026-10-31', 'PageUp', today), '2026-09-30');
  assert.equal(calendarKeyTarget('2026-10-31', 'Enter', today), null);
});

test('keep rules: empty = off, 1..3650, retention days required', () => {
  const form = keepForm({ retentionDays: 14, keepDaily: 7, keepWeekly: null });
  assert.deepEqual(parseKeepForm(form), {
    rules: { retentionDays: 14, keepLast: null, keepDaily: 7, keepWeekly: null, keepMonthly: null, keepYearly: null },
  });
  assert.deepEqual(parseKeepForm({ ...form, retentionDays: '', keepDaily: '0', keepWeekly: '3651', keepMonthly: '1.5' }),
    { invalid: ['retentionDays', 'keepDaily', 'keepWeekly', 'keepMonthly'] });
});

test('storage estimate: rules add up, overlapping periods count once', () => {
  const rules = (o: object) => ({ retentionDays: 14, keepLast: null, keepDaily: null, keepWeekly: null, keepMonthly: null, keepYearly: null, ...o });
  assert.equal(estimateKeptRuns(rules({}), 1), 14);
  assert.equal(estimateKeptRuns(rules({ keepDaily: 7 }), 1), 14, 'the last 7 days are among the 14');
  assert.equal(estimateKeptRuns(rules({ keepDaily: 7, keepWeekly: 4, keepMonthly: 6 }), 1), 22);
  assert.equal(estimateKeptRuns(rules({ keepDaily: 7 }), 7), 7, 'a weekly run: 7 days with a run');
  assert.equal(estimateKeptRuns(rules({ retentionDays: 1 }), 30), 1);
  assert.deepEqual(['0 2 * * *', '5 * * * *', '0 2 * * 1', '0 2 1 * *', '*/5 * * * *', '0 2 * 3 *', 'x'].map(cronIntervalDays), [1, 1 / 24, 7, 30, null, null, null]);
});

test('archives: mailbox, run and keys of a full backup', () => {
  const src = (key: string, o: Partial<RestoreSource> = {}): RestoreSource => ({
    key, jobId: null, kind: 'full', format: 'zip', encrypted: true, ownerUserId: null, ownerEmail: null, shared: false, date: '', size: 1, ...o,
  });
  const a = src('full-backup/2026-12-01/r1/a_at_x.zip.enc', { ownerUserId: 'u1', ownerEmail: 'a@x' });
  const gone = src('full-backup/2026-12-01/r1/o_neil_at_x.zip.enc', { ownerEmail: 'o_neil@x' });
  const clash = src('full-backup/2026-12-01/r1/o_neil_at_x~m9.zip.enc', { ownerUserId: 'u1', ownerEmail: 'o_neil@x' });
  const shared = src('full-backup/2026-12-01/r1/shared/a_at_x.zip.enc', { ownerEmail: 'a@x', shared: true });
  const own = src('mailbox/u1/1763251200000.zip.enc', { kind: 'mailbox', ownerUserId: 'u1', jobId: 'j1' });
  const all = [a, gone, clash, shared, own];
  const of = (mailboxId: string, userId: string | null, email: string) => mailboxSources({ mailboxId, userId, email, shared: !userId }, all);
  assert.deepEqual(of('m1', 'u1', 'a@x'), [a, own]);
  assert.deepEqual(of('m2', null, 'a@x'), [shared]);
  assert.deepEqual(of('m8', 'u8', "o'neil@x"), [gone], 'account without a known id: by address');
  assert.deepEqual(of('m9', 'u9', 'other@x'), [clash]);
  assert.deepEqual(fullRunKeys('r1', [a.key, shared.key, own.key, 'full-backup/2026-12-01/r10/a.zip', 'full-backup/r1/r1/a.zip']),
    [a.key, shared.key, 'full-backup/r1/r1/a.zip']);
});

test('an incremental full-backup part with a name clash belongs to the named mailbox only', () => {
  const s = { key: 'full-backup/2026-12-01/r1/a_at_x~m1.snap.enc', kind: 'full', ownerUserId: null, ownerEmail: 'a@x' } as RestoreSource;
  const of = (mailboxId: string) => mailboxSources({ mailboxId, userId: null, email: 'a@x', shared: false }, [s]);
  assert.deepEqual(of('m1'), [s]);
  assert.deepEqual(of('m2'), []);
});

test('cadence: parsed, built back and unknown shapes stay custom', () => {
  assert.deepEqual(parseCadence('30 1 * * 1-3,7'), { kind: 'weekly', minute: 30, hour: 1, weekdays: [0, 1, 2, 3], day: 1 });
  assert.equal(cadenceCron({ ...parseCadence('0 2 * * 5,1'), kind: 'weekly' }), '0 2 * * 1,5');
  assert.deepEqual(['15 * * * *', '0 2 * * *', '0 2 3 * *'].map((c) => parseCadence(c).kind), ['hourly', 'daily', 'monthly']);
  for (const c of ['*/5 * * * *', '0 2 * * MON', '0 25 * * *', '0 2 1 * 1', '0 0 2 * * *', '0 2 * * 5-1']) assert.equal(parseCadence(c).kind, 'custom', c);
  assert.equal(cronIntervalDays('0 2 * * 1,4'), 3.5);
});

test('cadence: next run in UTC', () => {
  const now = new Date('2026-12-27T10:22:00Z'); // a Sunday
  const next = (cron: string, at = now) => nextRun(cron, at)?.toISOString().slice(0, 16) ?? null;
  assert.equal(next('0 2 * * *'), '2026-12-28T02:00');
  assert.equal(next('30 10 * * *'), '2026-12-27T10:30');
  assert.equal(next('5 * * * *'), '2026-12-27T11:05');
  assert.equal(next('0 2 * * 3,5'), '2026-12-30T02:00');
  assert.equal(next('0 2 31 * *', new Date('2027-01-31T03:00:00Z')), '2027-03-31T02:00', 'February has no 31st');
  assert.equal(next('*/5 * * * *'), null);
});

test('suggestion: default time, then 30 minutes after the latest schedule of the kind', () => {
  assert.equal(suggestSchedule('full', []).cron, '0 2 * * *');
  assert.deepEqual([suggestSchedule('system', []).cron, suggestSchedule('system', []).retentionDays], ['30 1 * * *', 30]);
  const full = suggestSchedule('full', [
    { scope: 'full', cron: '0 2 * * *' }, { scope: 'full', cron: '45 23 * * 1' }, { scope: 'full', cron: '0 5 1 * *', secondCopy: true },
    { scope: 'system', cron: '0 6 * * *' }, { scope: 'full', cron: '*/5 * * * *' },
  ]);
  assert.deepEqual([full.cron, full.shifted], ['15 0 * * *', true]);
});

test('manual retention: cut-off date and when saving asks first', () => {
  assert.equal(retentionCutoffDate(45, new Date('2026-12-27T12:00:00Z')).toISOString().slice(0, 10), '2026-11-12');
  assert.deepEqual([[null, 30], [45, 30], [30, 45], [30, 30], [30, null]].map(([a, b]) => needsRetentionConfirm(a!, b!)), [true, true, false, false, false]);
  assert.equal(dayOffset(new Date('2026-12-28T02:00:00Z'), new Date('2026-12-27T23:00:00Z'), true), 1);
});

test('retention in words: the age rule, then every keep rule that is set', () => {
  const rules = { retentionDays: 30, keepLast: null, keepDaily: 7, keepWeekly: null, keepMonthly: 6, keepYearly: null };
  const t = (key: string) => ({ bsc_say_days: 'all {days}d.', bsc_say_also: 'Also', bsc_say_daily: '{n} days', bsc_say_monthly: '{n} months' }[key] ?? key);
  assert.equal(retentionSentence(rules, t), 'all 30d. Also 7 days, 6 months.');
  assert.equal(retentionSentence({ ...rules, keepDaily: null, keepMonthly: null }, t), 'all 30d.');
});

test('settings page: tab and path in both directions, a health reason leads to its tab', () => {
  for (const tab of SETTINGS_TABS) assert.equal(settingsTabOf(settingsPath(tab).split('/').pop()), tab);
  assert.equal(settingsPath('retention', 'bk-ret-1'), '/backups/settings/retention#bk-ret-1');
  assert.equal(settingsTabOf('manual'), null);
  assert.equal(settingsTabOf(undefined), null);
  assert.deepEqual(['key-derived', 'copy-missing', 'temp-space-low', 'expiry-failed', 'no-full-schedule'].map(settingsTabOfReason),
    ['protection', 'storage', 'storage', 'retention', 'schedules']);
  const store = CODES.filter((c) => c.startsWith('store-'));
  assert.ok(store.length > 0);
  for (const code of store) assert.equal(settingsTabOfReason(code), 'storage', code);
});

test('monthly ZIP copy: the body carries only what can be chosen, one copy at most', () => {
  const form = { name: ' Copy ', day: 28, hour: 5, minute: 30, enabled: true };
  assert.deepEqual(copyScheduleBody(form, true), { name: 'Copy', cron: '30 5 28 * *', enabled: true, secondCopy: true });
  assert.deepEqual(copyScheduleBody(form, false), { name: 'Copy', cron: '30 5 28 * *', enabled: true });
  assert.equal(copyTaken([{}, { secondCopy: false }]), false);
  assert.equal(copyTaken([{ secondCopy: true }]), true);
});

test('today, tomorrow, yesterday in the local zone: day change, month change, DST', () => {
  const zone = process.env['TZ'];
  process.env['TZ'] = 'Europe/Berlin';
  try {
    const at = (iso: string, now: string) => relativeDay(new Date(iso), new Date(now));
    assert.equal(new Date('2026-12-01T00:00:00Z').getHours(), 1, 'the time zone took effect');
    assert.equal(at('2026-12-27T23:30:00Z', '2026-12-28T08:00:00Z'), 'today', 'the 27th in UTC, the 28th here');
    assert.equal(at('2026-12-27T22:30:00Z', '2026-12-28T08:00:00Z'), 'yesterday');
    assert.equal(at('2027-01-01T01:00:00Z', '2026-12-31T12:00:00Z'), 'tomorrow');
    assert.equal(at('2026-03-29T22:30:00Z', '2026-03-28T23:30:00Z'), 'tomorrow', '23 hours, the day of the time change');
    assert.equal(at('2026-12-30T12:00:00Z', '2026-12-28T12:00:00Z'), null);
  } finally {
    if (zone === undefined) delete process.env['TZ']; else process.env['TZ'] = zone;
  }
});

test('a failed check or clean-up of the store is told once', () => {
  const store = (checkFailed: boolean, status: string) => ({
    bytes: 1, objects: 1, dedupFactor: 1, lastCheckAt: null, checkFailed, lastGc: { at: '', status, deletedBytes: 0, braked: false },
  });
  assert.deepEqual(storeCareIssues(store(true, 'FAILED'), []), ['check', 'gc']);
  assert.deepEqual(storeCareIssues(store(true, 'FAILED'), [{ code: 'store-check-failed' }, { code: 'store-gc-stale' }]), []);
  assert.deepEqual(storeCareIssues(store(false, 'COMPLETED'), []), []);
  assert.deepEqual(storeCareIssues(null, []), []);
});
