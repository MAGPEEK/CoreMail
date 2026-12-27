import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupsDe, backupsEn } from '../i18n/ux/backups.ts';
import { backendList } from '../../dev/backupBackend.ts';
import { cronIntervalDays } from './backupOverview.ts';
import {
  budgetText, copiesAtOnce, dailyCopies, importView, isSwitchable, parseBudget, skipReasonKey, switchFigures, type ImportRun,
} from './backupImport.ts';

test('every reason to leave an archive alone has its own German and English text', () => {
  const reasons = backendList('store/import.ts', 'IMPORT_SKIP_REASONS');
  const keys = reasons.map((r) => skipReasonKey(r) as keyof typeof backupsDe);
  assert.ok(!keys.includes('bkp_unknown'), reasons.filter((r) => skipReasonKey(r) === 'bkp_unknown').join());
  assert.equal(new Set(keys.map((k) => backupsDe[k])).size, reasons.length);
  for (const k of keys) assert.ok(backupsDe[k] && backupsEn[k], k);
  assert.equal(skipReasonKey('toString'), 'bkp_unknown');
});

test('an import starts only from figures of a fresh dry run', () => {
  const now = new Date('2026-12-27T12:00:00Z');
  const run = (status: string, startedAt: string, finishedAt: string | null = startedAt) => ({ status, startedAt, finishedAt }) as ImportRun;
  const kind = (r: ImportRun | null, dryRun: ImportRun | null) => importView({ run: r, dryRun }, now).kind;
  const fresh = '2026-12-27T11:30:00Z';
  assert.equal(kind(null, null), 'idle');
  assert.equal(kind(null, run('RUNNING', fresh, null)), 'checking');
  assert.equal(kind(null, run('COMPLETED', fresh)), 'plan');
  assert.equal(kind(null, run('COMPLETED', '2026-12-27T10:00:00Z')), 'idle', 'too old to agree to');
  assert.equal(kind(null, run('FAILED', fresh)), 'check-failed');
  assert.equal(kind(run('RUNNING', '2026-12-27T11:00:00Z', null), run('COMPLETED', fresh)), 'running');
  assert.equal(kind(run('COMPLETED', '2026-12-27T11:45:00Z'), run('COMPLETED', fresh)), 'result', 'the import came after the count');
  assert.equal(kind(run('ABORTED', '2026-12-27T11:00:00Z'), run('COMPLETED', fresh)), 'plan');
});

test('switch: only schedules that write complete copies, never the dump or the monthly copy', () => {
  const s = (o: object) => ({ scope: 'full', format: 'zip', enabled: true, cron: '0 2 * * *', ...o });
  assert.deepEqual([s({}), s({ scope: 'user', format: 'mbox' }), s({ format: 'snapshot' }), s({ scope: 'system', format: 'pgdump' }), s({ secondCopy: true })].map(isSwitchable),
    [true, true, false, false, false]);
  const daily = s({}); const hourly = s({ cron: '5 * * * *' });
  assert.deepEqual(dailyCopies([daily, hourly, s({ cron: '0 2 * * 1' }), s({ enabled: false }), s({ secondCopy: true }), s({ cron: '*/7 1 * 2 *' })], cronIntervalDays), [daily, hourly]);
  const r = (archives: number, sizeBytes: number) => ({ archives, sizeBytes }) as never;
  assert.deepEqual(switchFigures({ runs: [r(3, 100), r(3, 90), r(0, 0)], lastRunBytes: 100 }), { n: 2, total: 190, one: 100 });
  assert.equal(switchFigures({ runs: [], lastRunBytes: null }), null);
});

test('monthly copies at the same time under Object Lock', () => {
  assert.deepEqual([0, 1, 30, 31, 90].map(copiesAtOnce), [1, 2, 2, 3, 4]);
});

test('storage available: GB with a comma, empty = not known', () => {
  const GB = 1024 ** 3;
  assert.deepEqual(['', ' ', '500', '1,5', '1.5'].map(parseBudget), [null, null, 500 * GB, 1.5 * GB, 1.5 * GB]);
  assert.deepEqual(['0', '0,5', '-1', 'x', '1e3', '1.234'].map(parseBudget), Array(6).fill(undefined));
  assert.deepEqual([null, 500 * GB, 1.5 * GB].map(budgetText), ['', '500', '1,5']);
});
