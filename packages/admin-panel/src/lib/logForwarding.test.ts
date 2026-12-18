import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftOf, patchOf, statusRows, toggleCategory, type LogForwardingView, type QueueStats } from './logForwarding.ts';

const view: LogForwardingView = {
  syslog: { enabled: false, host: '', port: 6514, tls: true, allowInsecure: false, caPem: null, facility: 13, appName: 'coremail', categories: ['audit', 'security', 'authentication', 'mailflow'] },
  webhook: { enabled: false, url: '', authHeader: null, categories: ['audit'], hasSecret: true, secretUnreadable: false },
  redaction: { addresses: 'clear', subject: false },
  updatedAt: null, updatedBy: null,
};

test('patchOf: nothing changed → null; only changed fields are sent, trimmed', () => {
  const saved = draftOf(view);
  assert.equal(patchOf(saved, draftOf(view)), null);
  const d = { ...draftOf(view), syslogEnabled: true, syslogHost: ' siem.example.org ', addresses: 'hmac' as const };
  assert.deepEqual(patchOf(saved, d), { syslog: { enabled: true, host: 'siem.example.org' }, redaction: { addresses: 'hmac' } });
});

test('patchOf: the secret is sent only when typed or cleared; empty auth header → null', () => {
  const saved = draftOf(view);
  assert.deepEqual(patchOf(saved, { ...saved, secret: 's3cret' }), { webhook: { secret: 's3cret' } });
  assert.deepEqual(patchOf(saved, { ...saved, secret: 's3cret', clearSecret: true }), { webhook: { secret: null } });
  assert.deepEqual(patchOf({ ...saved, webhookAuthHeader: 'X-Key' }, saved), { webhook: { authHeader: null } });
});

test('toggleCategory keeps the canonical order', () => {
  assert.deepEqual(toggleCategory(['mailflow'], 'audit'), ['audit', 'mailflow']);
  assert.deepEqual(toggleCategory(['audit', 'mailflow'], 'audit'), ['mailflow']);
});

test('statusRows: one row per process and active target', () => {
  const q: QueueStats = { queued: 0, sent: 3, dropped: 0, failed: 0, lastError: null, lastErrorAt: null, lastSuccessAt: null };
  const rows = statusRows([
    { service: 'smtp-server', host: 'h', pid: 1, updatedAt: '', syslog: q, webhook: null },
    { service: 'api-gateway', host: 'h', pid: 2, updatedAt: '', syslog: q, webhook: q },
  ]);
  assert.deepEqual(rows.map((r) => `${r.service}:${r.target}`), ['smtp-server:syslog', 'api-gateway:syslog', 'api-gateway:webhook']);
});
