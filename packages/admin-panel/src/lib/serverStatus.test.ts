import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rowNote, statusGroups, statusSummary, type HealthReport } from './serverStatus.ts';

const report: HealthReport = {
  checkedAt: '2026-01-01T00:00:00Z',
  services: [
    { name: 'api-gateway', ports: '3000', status: 'up' },
    { name: 'smtp-server', ports: '25/465', status: 'up' },
    { name: 'imap-server', ports: '143/993', status: 'down', downPorts: [993] },
    { name: 'pop3-server', ports: '—', status: 'unknown', state: 'off' },
    { name: 'clamav', ports: '—', status: 'unknown', state: 'absent' },
    { name: 'public-https', ports: '443', status: 'down', reason: 'expired' },
    { name: 'mapi-server', ports: '3007', status: 'up', state: 'off' },
    { name: 'new-service', ports: '1', status: 'unknown' },
  ],
  dependencies: [{ name: 'Object storage', status: 'up', driver: 'filesystem' }],
};

test('state wins over status; off and not set up do not count; unknown services stay visible', () => {
  const groups = statusGroups(report);
  const s = statusSummary(groups);
  assert.deepEqual([s.up, s.total, s.off, s.unknown], [3, 6, 3, 1]);
  assert.deepEqual(s.down.map((r) => r.id), ['imap-server', 'public-https']);
  assert.equal(groups[3]!.rows.at(-1)!.id, 'new-service');
});

test('only an uncheckable public address keeps the headline green', () => {
  const only = (name: string) => statusSummary(statusGroups({ checkedAt: '', services: [{ name, status: 'unknown' }], dependencies: [] })).doubtful;
  assert.deepEqual([only('public-https'), only('rspamd')], [false, true]);
});

test('row notes: failed port, certificate reason, ports of a running listener, storage driver', () => {
  const rows = new Map(statusGroups(report).flatMap((g) => g.rows).map((r) => [r.id, rowNote(r)]));
  assert.deepEqual(rows.get('imap-server'), { key: 'sst_port_down', ports: '993' });
  assert.deepEqual(rows.get('public-https'), { key: 'sst_cert_expired' });
  assert.deepEqual(rows.get('smtp-server'), { text: '25, 465' });
  assert.deepEqual(rows.get('mapi-server'), { key: 'sst_off' });
  assert.deepEqual(rows.get('clamav'), { key: 'sst_absent' });
  assert.deepEqual(rows.get('Object storage'), { key: 'sst_driver_filesystem' });
  assert.equal(rows.get('api-gateway'), null);
  const blocked = statusGroups({ ...report, dependencies: [{ name: 'Object storage', status: 'down', reason: 'missing-objects' }] });
  assert.deepEqual(rowNote(blocked[3]!.rows[0]!), { key: 'sst_storage_missing' });
});
