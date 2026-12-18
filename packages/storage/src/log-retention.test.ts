/**
 * 10.13.0 log retention: cutoffs, batching, 0 = forever, audit minimum.
 * Run: node --import tsx --test src/log-retention.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LogPurgeDb } from './log-retention.js';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
(globalThis as unknown as { __prisma: unknown }).__prisma = { $on: () => undefined };

const { purgeLogs, logPurgeCutoff, validAuditRetentionDays, AUDIT_MIN_RETENTION_DAYS, LOG_RETENTION_DEFAULTS } = await import('./log-retention.js');

const DAY = 86_400_000;
const NOW = new Date('2026-12-18T00:00:00Z');
type Row = { id: string; at: number; kind?: string };

/** In-memory tables; `calls` counts the delete batches per table. */
function memDb(rows: { system: Row[]; dnsbl: Row[]; audit: Row[] }) {
  const calls = { system: 0, dnsbl: 0, audit: 0 };
  const target = (key: 'system' | 'dnsbl' | 'audit', match: (r: Row) => boolean = () => true) => ({
    findIds: async (cutoff: Date, take: number) => rows[key].filter((r) => r.at < cutoff.getTime() && match(r)).slice(0, take).map((r) => r.id),
    deleteIds: async (ids: string[]) => {
      calls[key]++;
      const before = rows[key].length;
      rows[key] = rows[key].filter((r) => !ids.includes(r.id));
      return before - rows[key].length;
    },
  });
  const sys = target('system', (r) => r.kind !== 'MAIL_FLOW');
  const db: LogPurgeDb = {
    systemLog: {
      ...sys,
      findIdsMailFlow: async (cutoff, take) => rows.system.filter((r) => r.at < cutoff.getTime() && r.kind === 'MAIL_FLOW').slice(0, take).map((r) => r.id),
    },
    dnsblHit: target('dnsbl'),
    // the real query excludes mailbox.foreign.* — modelled by kind
    auditLog: target('audit', (r) => r.kind !== 'foreign'),
  };
  return { db, rows, calls };
}

const ago = (days: number) => NOW.getTime() - days * DAY;
const many = (n: number, days: number, kind?: string): Row[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${kind ?? 'r'}${days}-${i}`, at: ago(days), ...(kind ? { kind } : {}) }));

test('deletes only rows older than the retention, in batches', async () => {
  const m = memDb({ system: [...many(7, 100), ...many(3, 10)], dnsbl: [...many(2, 40), ...many(2, 5)], audit: [] });
  const r = await purgeLogs({ now: NOW, settings: { ...LOG_RETENTION_DEFAULTS, systemLogRetentionDays: 90, dnsblHitRetentionDays: 30 }, db: m.db, batch: 3 });
  assert.equal(r.systemLog, 7);
  assert.equal(r.dnsblHit, 2);
  assert.equal(m.rows.system.length, 3);
  assert.equal(m.rows.dnsbl.length, 2);
  assert.equal(m.calls.system, 3); // 3 + 3 + 1
});

test('MAIL_FLOW rows follow their own retention', async () => {
  const m = memDb({ system: [...many(2, 50, 'MAIL_FLOW'), ...many(2, 50)], dnsbl: [], audit: [] });
  const r = await purgeLogs({
    now: NOW, db: m.db,
    settings: { ...LOG_RETENTION_DEFAULTS, systemLogRetentionDays: 30, mailFlowRetentionDays: 60 },
  });
  assert.deepEqual([r.systemLog, r.mailFlow], [2, 0]);
  assert.deepEqual(m.rows.system.map((x) => x.kind), ['MAIL_FLOW', 'MAIL_FLOW']);
});

test('0 keeps rows forever — every default (an updated install deletes nothing)', async () => {
  assert.deepEqual({ ...LOG_RETENTION_DEFAULTS }, { systemLogRetentionDays: 0, mailFlowRetentionDays: 0, dnsblHitRetentionDays: 0, auditLogRetentionDays: 0 });
  const m = memDb({ system: [...many(2, 5000), ...many(2, 5000, 'MAIL_FLOW')], dnsbl: many(2, 5000), audit: many(2, 5000) });
  const r = await purgeLogs({ now: NOW, db: m.db, settings: { ...LOG_RETENTION_DEFAULTS } });
  assert.deepEqual(r, { systemLog: 0, mailFlow: 0, dnsblHit: 0, auditLog: 0 });
  assert.equal(m.calls.audit, 0);
});

test('audit retention is clamped to the minimum and skips mailbox access rows', async () => {
  const m = memDb({ system: [], dnsbl: [], audit: [...many(2, 400), ...many(2, 200), ...many(1, 400, 'foreign')] });
  // a stored value below the minimum (written around the API) still keeps 365 days
  const r = await purgeLogs({ now: NOW, db: m.db, settings: { ...LOG_RETENTION_DEFAULTS, auditLogRetentionDays: 30 } });
  assert.equal(r.auditLog, 2);
  assert.equal(m.rows.audit.length, 3);
  assert.ok(m.rows.audit.some((x) => x.kind === 'foreign'));
});

test('validation and cutoffs', () => {
  assert.equal(validAuditRetentionDays(0), true);
  assert.equal(validAuditRetentionDays(AUDIT_MIN_RETENTION_DAYS), true);
  assert.equal(validAuditRetentionDays(364), false);
  assert.equal(validAuditRetentionDays(4000), false);
  assert.equal(logPurgeCutoff(NOW, 0), null);
  assert.equal(logPurgeCutoff(NOW, 10)!.getTime(), ago(10));
  assert.equal(logPurgeCutoff(NOW, 10, 365)!.getTime(), ago(365));
});
