import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actionsMatching, auditActionLabel, changeLines } from './auditActions.ts';

test('action codes in plain words, both spellings of one action alike', () => {
  assert.equal(auditActionLabel('certificates.put', 'de'), 'Zertifikat geändert');
  assert.equal(auditActionLabel('certificates.put', 'en'), 'Certificate changed');
  assert.equal(auditActionLabel('backup.archive.delete', 'de'), auditActionLabel('backups.archive.delete', 'de'));
  assert.equal(auditActionLabel('mcp.tool.create_mailbox', 'de'), 'KI: Postfach angelegt');
  assert.equal(auditActionLabel('logs.levels.smtp-server.delete', 'de'), 'Protokollstufe zurückgesetzt');
  assert.equal(auditActionLabel('logs.levels.*.delete', 'de'), 'Protokollstufe zurückgesetzt');
  assert.equal(auditActionLabel('queues.jobs.api-1f-2.retry.post', 'en'), 'Message retried');
  assert.equal(auditActionLabel('queues.jobs.*.delete', 'de'), 'Nachricht in der Warteschlange gelöscht');
  assert.equal(auditActionLabel('services.listeners.smtp.post', 'de'), 'Dienst-Port angelegt');
  assert.equal(auditActionLabel('services.listeners.smtp.restore-defaults.post', 'de'), 'Dienst-Ports auf Standard gesetzt');
  assert.equal(auditActionLabel('branding.assets.logo.delete', 'de'), 'Branding-Bild gelöscht');
  assert.equal(auditActionLabel('shared-mailboxes.permissions.SEND_AS.delete', 'de'), 'Zugriff auf freigegebenes Postfach entzogen');
  assert.equal(auditActionLabel('tasks.list.share.leave', 'de'), 'Freigabe einer Aufgabenliste verlassen');
});

test('mail certificates: every code of the API and of the audit middleware has a text', () => {
  const codes = ['ca.create', 'ca.renew', 'ca.delete', 'settings.update', 'key.issue', 'key.renew', 'key.import', 'key.revoke', 'key.export', 'key.delete', 'issue-all',
    'ca.post', 'ca.renew.post', 'settings.put', 'issue-all.post', 'mailboxes.issue.post', 'shared-mailboxes.issue.post', 'mailboxes.import.post',
    'shared-mailboxes.import.post', 'keys.revoke.post', 'keys.export.post', 'keys.key.delete'].map((c) => `smime.${c}`);
  for (const c of codes) for (const lang of ['de', 'en'] as const) assert.notEqual(auditActionLabel(c, lang), c);
});

test('an unknown code is shown as it is', () => {
  for (const a of ['new.thing.put', 'mcp.tool.new_one', 'certificates.new', 'x', 'constructor.put']) assert.equal(auditActionLabel(a, 'de'), a);
});

test('search by the words shown', () => {
  const all = ['certificates.put', 'certificate.sni.switch', 'domains.post'];
  assert.deepEqual(actionsMatching(all, ' ZERTIFIKAT ', 'de'), ['certificates.put', 'certificate.sni.switch']);
  assert.deepEqual(actionsMatching(all, ' ', 'de'), []);
});

test('changes as lines: every stored form', () => {
  const v = (c: unknown) => changeLines(c, 'de').map((l) => `${l.label}: ${l.value}`);
  assert.deepEqual(v({ before: { role: 'USER' }, after: { role: 'HELP_DESK' } }), ['Rolle: USER → HELP_DESK']);
  assert.deepEqual(v({ switches: { mapi: { before: 'off', after: 'on' } }, changedUsers: 0 }), ['mapi: aus → ein', 'Betroffene Postfächer: 0']);
  assert.deepEqual(v({ allowLegacyTls: { to: true, from: false } }), ['allowLegacyTls: nein → ja']);
  assert.deepEqual(v({ storageBudgetBytes: 16106127360 }), ['Speicherplatz: 15 GB']);
  assert.deepEqual(v({ from: [{ id: 'a', name: 'alt' }], to: { id: 'b', name: 'neu' } }), ['Vorher: alt (a)', 'Nachher: neu (b)']);
  assert.deepEqual(v({ before: null, after: { a: 1 } }), ['before: –', 'after: {"a":1}']);
  assert.deepEqual(v({ from: 'x@y.test' }), ['Absender: x@y.test'], 'a sender is not an old value');
  assert.deepEqual(v({ sizeBytes: 3 * 1024 ** 2, port: 2525 }), ['sizeBytes: 3 MB', 'port: 2525']);
  assert.deepEqual(v({ list: [] }), ['list: –']);
  for (const c of [null, undefined, 'x', []]) assert.deepEqual(v(c), []);
});
