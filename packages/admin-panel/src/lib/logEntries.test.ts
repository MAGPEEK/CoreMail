import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayBounds, describeEntry, localDay, logDays, type LogEntry } from './logEntries.ts';

const entry = (o: Partial<LogEntry>): LogEntry => ({
  id: 'x', timestamp: '2026-12-28T12:00:00.000Z', level: 'INFO', service: 'smtp-server', category: 'SYSTEM', message: 'raw',
  acknowledgedAt: null, acknowledgedBy: null, ...o,
});

test('entry in words: mail, rejection, warning, unknown metadata', () => {
  const mail = describeEntry(entry({ category: 'MAIL_FLOW', metadata: { status: 'DELIVERED', envelope: { from: '' }, email: { to: { address: ['b@x.test'] }, subject: 'Hi' } } }));
  assert.equal(mail.text, '<> → b@x.test');
  assert.equal(mail.status, 'mox_mt_status_delivered');
  assert.equal(mail.facts[0]!.value, 'Hi');
  const rej = describeEntry(entry({ category: 'SMTP_REJECT', metadata: { reason: 'connect-block', source: { ip: '192.0.2.1' }, reply: '421 no' } }));
  assert.deepEqual([rej.type, rej.lead, rej.text], ['slg_rejected', 'slg_r_connect', '192.0.2.1']);
  assert.equal(describeEntry(entry({ category: 'SMTP_REJECT', metadata: { reason: 'suppressed', suppressed: 5 } })).text, 'raw');
  const warn = describeEntry(entry({ level: 'WARN', category: 'MAIL_FLOW', metadata: null }));
  assert.deepEqual([warn.tone, warn.type, warn.text], ['warning', 'slg_warning', 'raw']);
  assert.equal(describeEntry(entry({ metadata: 'text' })).text, 'raw');
  assert.equal(describeEntry(entry({ category: 'AUTODISCOVER_AUTH', metadata: { ip: '192.0.2.9' } })).facts[0]!.value, '192.0.2.9');
});

test('days: entries and groups in one order; a day with groups only is shown', () => {
  const at = (d: number, h: number) => new Date(2026, 11, d, h).toISOString();
  const group = (day: string, last: string) => ({ day, reason: 'quota', count: 2, first: last, last, ips: 1, ip: null, reply: null });
  const days = logDays(
    [entry({ id: 'a', timestamp: at(28, 14) }), entry({ id: 'b', timestamp: at(28, 9) }), entry({ id: 'c', timestamp: at(26, 9) })],
    [group('2026-12-28', at(28, 12)), group('2026-12-27', at(27, 12))],
  );
  assert.deepEqual(days.map((d) => [d.day, d.rows.map((r) => r.kind)]), [
    ['2026-12-28', ['entry', 'group', 'entry']], ['2026-12-27', ['group']], ['2026-12-26', ['entry']],
  ]);
});

test('bounds of a day', () => {
  const b = dayBounds('2026-12-31');
  assert.equal(localDay(new Date(b.from)), '2026-12-31');
  assert.equal(localDay(new Date(b.to)), '2026-12-31');
  assert.equal(localDay(new Date(Date.parse(b.to) + 1)), '2027-01-01');
});
