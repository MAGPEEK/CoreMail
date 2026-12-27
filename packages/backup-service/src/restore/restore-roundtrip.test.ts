/**
 * 9.3 end-to-end-ish restore test: a mailbox (two folder levels, attachment,
 * flags, a legacy row without raw object) is exported through the REAL export
 * code (ZIP with manifest / MBOX), optionally encrypted, and restored through
 * the REAL restore code into an empty mailbox. Checks: byte-exact raw messages,
 * folders + flags, attachment rows, UIDs/modSeqs from the message store, and
 * that a second restore adds nothing (idempotent).
 * In-memory Prisma (storage test-support) + in-memory object store.
 * Run: node --import tsx --test src/restore/restore-roundtrip.test.ts  (in packages/backup-service)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import archiver from 'archiver';
import { createWriteStream } from 'node:fs';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';

// ── in-memory object store (getObjectStore() seam) ──────────────────────────
const objects = new Map<string, Buffer>();
const notFound = (key: string) => Object.assign(new Error(`NoSuchKey: ${key}`), { code: 'NoSuchKey' });
(globalThis as Record<string, unknown>)['__objectStore'] = {
  driver: 'filesystem',
  location: 'memory',
  init: async () => ({ lifecycle: false }),
  put: async (key: string, data: Buffer) => { objects.set(key, Buffer.from(data)); },
  putStream: async (key: string, s: Readable) => { const parts: Buffer[] = []; for await (const c of s) parts.push(c as Buffer); objects.set(key, Buffer.concat(parts)); },
  get: async (key: string) => { const d = objects.get(key); if (!d) throw notFound(key); return Buffer.from(d); },
  getStream: async (key: string) => { const d = objects.get(key); if (!d) throw notFound(key); return Readable.from([d]); },
  stat: async (key: string) => (objects.has(key) ? { size: objects.get(key)!.length, lastModified: new Date() } : null),
  exists: async (key: string) => objects.has(key),
  delete: async (key: string) => { objects.delete(key); },
  list: async function* (prefix: string) { for (const [key, d] of objects) if (key.startsWith(prefix)) yield { key, size: d.length, lastModified: new Date() }; },
};

// ── in-memory Prisma ────────────────────────────────────────────────────────
const { createFake, emptyDb } = await import('../../../storage/src/test-support/mailbox-fake.js');
const db = emptyDb();
const fake = createFake(db) as Record<string, unknown>;
const jobs: Array<Record<string, unknown>> = [];
// address book tables: just enough of the Prisma surface the export + restore use
type Row = Record<string, unknown>;
const contactRows: Row[] = [];
const groupRows: Row[] = [];
function whereMatches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([k, c]) => {
    if (k === 'OR') return (c as Row[]).some((w) => whereMatches(row, w));
    if (c && typeof c === 'object' && 'contains' in (c as Row)) return String(row[k]).includes(String((c as Row)['contains']));
    return row[k] === c;
  });
}
const pick = (row: Row, select?: Row): Row => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row);
let addrSeq = 0;
const addressTable = (rows: Row[], prefix: string) => ({
  findMany: async (a: { where: Row; select?: Row }) => rows.filter((r) => whereMatches(r, a.where)).map((r) => pick(r, a.select)),
  findFirst: async (a: { where: Row; select?: Row }) => { const r = rows.find((x) => whereMatches(x, a.where)); return r ? pick(r, a.select) : null; },
  create: async (a: { data: Row; select?: Row }) => { const row = { id: `${prefix}${++addrSeq}`, ...a.data }; rows.push(row); return pick(row, a.select); },
});
fake['contact'] = addressTable(contactRows, 'ct');
fake['contactGroup'] = addressTable(groupRows, 'cg');
fake['calendar'] = { findMany: async () => [] };
// 10.20: notebooks + notes (storage note-store through the in-memory table of the gateway tests)
// (a variable specifier: the file lies outside this project, its types are not needed here)
const memoryTablePath = '../../../api-gateway/src/test-support/memory-table.js';
const { memoryTable, NOTE_DEFAULTS, NOTEBOOK_DEFAULTS } = await import(memoryTablePath) as {
  memoryTable: (prefix: string, defaults: () => Row, unique?: string[]) => { rows: Row[] };
  NOTE_DEFAULTS: () => Row;
  NOTEBOOK_DEFAULTS: () => Row;
};
const noteTable = memoryTable('note', NOTE_DEFAULTS);
const notebookTable = memoryTable('nb', NOTEBOOK_DEFAULTS, ['defaultFor']);
fake['note'] = noteTable;
fake['notebook'] = notebookTable;
// 10.23: notebook shares travel as addresses; restored only for users of the owner's domain
const notebookShareTable = memoryTable('ns', () => ({}));
fake['notebookShare'] = notebookShareTable;
// task lists, tasks, task attachments, list shares (storage task-store / task-lists / task-attachments)
const { TASK_DEFAULTS, TASK_LIST_DEFAULTS } = await import(memoryTablePath) as { TASK_DEFAULTS: () => Row; TASK_LIST_DEFAULTS: () => Row };
const taskTable = memoryTable('task', TASK_DEFAULTS);
const taskListTable = memoryTable('tl', TASK_LIST_DEFAULTS, ['defaultFor']);
const taskAttachmentTable = memoryTable('ta', () => ({}));
const taskListShareTable = memoryTable('ts', () => ({}));
fake['task'] = taskTable;
fake['taskList'] = taskListTable;
fake['taskAttachment'] = taskAttachmentTable;
fake['taskListShare'] = taskListShareTable;
db.users.push(
  { id: 'alice', email: 'alice@x.test', domainId: 'd1', active: true }, { id: 'bob', email: 'bob@x.test', domainId: 'd1', active: true },
  { id: 'carol', email: 'carol@x.test', domainId: 'd1', active: true }, { id: 'eve', email: 'eve@other.test', domainId: 'd2', active: true },
  { id: 'off', email: 'off@x.test', domainId: 'd1', active: false }, { id: 'hid', email: 'hid@x.test', domainId: 'd1', active: true, hidden: true },
);
// the grantee lookup (storage folder-grantees.ts): AND [named addresses, directory OR alwaysIds]
const userModel = fake['user'] as Record<string, (a: { where: Row }) => Promise<unknown>>;
const plainUserFindMany = userModel['findMany']!;
userModel['findMany'] = async (a: { where: Row }) => {
  const and = a.where['AND'] as Row[] | undefined;
  if (!and) return plainUserFindMany(a);
  const emails = ((and[0]!['OR'] as Row[])[0]!['email'] as { in: string[] }).in;
  const dir = (and[1]!['OR'] as Row[])[0]!;
  return db.users.filter((u) => emails.includes(u['email'] as string) && u['domainId'] === dir['domainId'] && u['active'] === true && !u['hidden'])
    .map((u) => ({ id: u['id'], email: u['email'] }));
};
notebookShareTable.rows.push(
  { id: 'sh1', notebookId: 'nb-proj', ownerId: 'alice', granteeId: 'carol', permission: 'WRITE', createdAt: new Date() },
  { id: 'sh2', notebookId: 'nb-proj', ownerId: 'alice', granteeId: 'eve', permission: 'READ', createdAt: new Date() },
  { id: 'sh3', notebookId: 'nb-proj', ownerId: 'alice', granteeId: 'bob', permission: 'READ', createdAt: new Date() },
  { id: 'sh5', notebookId: 'nb-proj', ownerId: 'alice', granteeId: 'off', permission: 'READ', createdAt: new Date() },
  { id: 'sh6', notebookId: 'nb-proj', ownerId: 'alice', granteeId: 'hid', permission: 'READ', createdAt: new Date() },
  { id: 'sh4', notebookId: 'nb-def', ownerId: 'alice', granteeId: 'carol', permission: 'READ', createdAt: new Date() },
);
fake['backupJob'] = {
  create: async ({ data }: { data: Record<string, unknown> }) => { const row = { id: `job${jobs.length + 1}`, createdAt: new Date(), ...data }; jobs.push(row); return row; },
  update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
    const row = jobs.find((j) => j['id'] === where.id);
    if (!row) throw new Error('job not found');
    Object.assign(row, data);
    return row;
  },
};
(globalThis as Record<string, unknown>)['__prisma'] = fake;

const { storeRawMessage, reconstructRawMessage, resetMessageStoreCache } = await import('@coremail/storage');
const { exportZip } = await import('../export/zip.js');
const { exportMbox } = await import('../export/mbox.js');
const { restoreOutcome, restorePrepared, detectFormat, executeRestoreJob, writeCapped, restoreConfig, zipBackupDate, decryptErrorMessage, RestoreTooLargeError } = await import('./job.js');
const { prepareUploadedFile } = await import('./import-file.js');
const { MAX_VCARD_BYTES } = await import('./address-book.js');
const { encryptFile, loadKeyring, BackupDecryptError } = await import('../crypto/backup-crypto.js');

const ROOT = 'Wiederhergestellt 2026-11-16';
const crlf = (...l: string[]) => Buffer.from(`${l.join('\r\n')}\r\n`, 'latin1');

// Attachment with every byte value (base64), a quoted-printable body with a lone CR
const binary = Buffer.from(Array.from({ length: 600 }, (_, i) => (i * 131 + 7) % 256));
const WITH_ATTACHMENT = crlf(
  'From: "Alice" <alice@x.test>', 'To: bob@x.test', 'Subject: Quarterly figures', 'Date: Mon, 02 Nov 2026 10:00:00 +0000',
  'Message-ID: <att-1@x.test>', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b1"', '',
  '--b1', 'Content-Type: text/plain; charset=utf-8', '', 'see attachment', '',
  '--b1', 'Content-Type: application/octet-stream; name="data.bin"', 'Content-Transfer-Encoding: base64',
  'Content-Disposition: attachment; filename="data.bin"', '', binary.toString('base64').replace(/.{1,76}/g, '$&\r\n').trimEnd(), '--b1--',
);
const WITH_FROM_LINES = Buffer.concat([crlf(
  'From: carol@x.test', 'To: bob@x.test', 'Subject: quoting', 'Date: Tue, 03 Nov 2026 10:00:00 +0000', 'Message-ID: <q-2@x.test>', '',
  'From here on', '>From quoted', 'lone CR follows:'), Buffer.from('a\rb\r\n'), crlf('', '')]); // ends with an empty line
const IN_SUBFOLDER = crlf('From: dave@x.test', 'To: bob@x.test', 'Subject: Projekt 2026', 'Date: Wed, 04 Nov 2026 10:00:00 +0000', 'Message-ID: <p-3@x.test>', '', 'Plan');

let seq = 0;
function addMailbox(userId: string, folders: Array<{ name: string; parent?: string }>): { id: string; folders: Record<string, string> } {
  const id = `mb-${userId}`;
  db.mailboxes.push({ id, userId, uidNext: 1, highestModSeq: 0n });
  const out: Record<string, string> = {};
  for (const f of folders) {
    const fid = `f-${userId}-${++seq}`;
    db.folders.push({ id: fid, mailboxId: id, name: f.name, displayName: f.name.split('.').pop(), parentId: f.parent ? out[f.parent] ?? null : null, totalCount: 0, unreadCount: 0 });
    out[f.name] = fid;
  }
  return { id, folders: out };
}

const SOURCE_MESSAGES: Array<{ folder: string; raw: Buffer | null; flags: string[]; legacy?: boolean }> = [
  { folder: 'INBOX', raw: WITH_ATTACHMENT, flags: ['\\Seen', '\\Flagged'] },
  { folder: 'INBOX', raw: WITH_FROM_LINES, flags: ['$Forwarded'] },
  { folder: 'Projekte.2026', raw: IN_SUBFOLDER, flags: ['\\Answered', '\\Deleted', '\\Seen'] },
  { folder: 'Projekte', raw: null, flags: ['\\Seen'], legacy: true },
];

const src = addMailbox('alice', [{ name: 'INBOX' }, { name: 'Projekte' }, { name: 'Projekte.2026', parent: 'Projekte' }]);
const expectedRaw = new Map<string, Buffer>(); // message subject → raw octets
const expectedInternal = new Map<string, Date>(); // message subject → internal date (createdAt)
let uid = 0;
for (const m of SOURCE_MESSAGES) {
  const row: Record<string, unknown> = {
    id: `src-${++uid}`, folderId: src.folders[m.folder], uid, modSeq: BigInt(uid), flags: m.flags,
    toAddrs: ['bob@x.test'], ccAddrs: [], bccAddrs: [], replyTo: null, inReplyTo: null,
    bodyText: '', bodyHtml: '', deletedAt: null, createdAt: new Date(Date.UTC(2026, 9, uid, 9, 30, 15)),
  };
  if (m.legacy) {
    Object.assign(row, { storagePath: null, subject: 'Legacy row', fromAddr: 'old@x.test', fromName: 'Old', messageId: '<legacy-4@x.test>', date: new Date('2025-01-01T00:00:00Z'), bodyText: 'legacy text', rawSize: 0 });
    db.messages.push(row);
    expectedRaw.set('Legacy row', await reconstructRawMessage({ ...row, attachments: [] } as never));
    expectedInternal.set('Legacy row', row['createdAt'] as Date);
  } else {
    const stored = await storeRawMessage(m.raw!);
    const subject = /Subject: (.*)\r\n/.exec(m.raw!.toString('latin1'))![1]!;
    Object.assign(row, { storagePath: stored.storagePath, subject, fromAddr: 'x@x.test', fromName: '', messageId: null, date: new Date('2026-11-02T10:00:00Z'), rawSize: m.raw!.length });
    db.messages.push(row);
    expectedRaw.set(subject, m.raw!);
    expectedInternal.set(subject, row['createdAt'] as Date);
  }
}

// alice's address book: contacts (vCard 3 with UID, vCard 4, one without UID) and a group
const CONTACT_A = 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:urn:uuid:card-a\r\nN:Muster;Erika;;;\r\nFN:Erika Muster\r\nEMAIL;TYPE=INTERNET:erika@x.test\r\nCATEGORIES:Kunden\r\nEND:VCARD\r\n';
const CONTACT_B = 'BEGIN:VCARD\r\nVERSION:4.0\r\nUID:card-b\r\nFN:Bernd Beispiel\r\nN:Beispiel;Bernd;;;\r\nTEL;TYPE=cell:+49 170 1\r\nEND:VCARD\r\n';
const CONTACT_NO_UID = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ohne Uid\r\nEMAIL:ohne@x.test\r\nEND:VCARD\r\n';
const GROUP = [
  'BEGIN:VCARD', 'VERSION:3.0', 'N:Team', 'FN:Team', 'X-ADDRESSBOOKSERVER-KIND:group', 'UID:group-1',
  'X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:card-a', 'X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:card-b',
  'X-ADDRESSBOOKSERVER-MEMBER:mailto:info@lieferant.test', 'END:VCARD', '',
].join('\r\n');
for (const vcardData of [CONTACT_A, CONTACT_B, CONTACT_NO_UID]) contactRows.push({ id: `src-ct-${contactRows.length}`, userId: 'alice', vcardData });
groupRows.push({
  id: 'src-group-1', userId: 'alice', vcardData: GROUP, uid: 'group-1', name: 'Team',
  members: [{ kind: 'card', uid: 'card-a' }, { kind: 'card', uid: 'card-b' }, { kind: 'address', address: 'info@lieferant.test', name: 'Info Lieferant' }],
});
// alice's notes: default notebook, "Arbeit" with "Projekt" inside; rich text, plain text, trashed + pinned
const NOTE_T = (d: string) => new Date(`2026-10-${d}T08:00:00Z`);
notebookTable.rows.push(
  { ...NOTEBOOK_DEFAULTS(), id: 'nb-def', userId: 'alice', name: 'Notizen', isDefault: true, defaultFor: 'alice', createdAt: NOTE_T('01') },
  { ...NOTEBOOK_DEFAULTS(), id: 'nb-work', userId: 'alice', name: 'Arbeit', color: '#006d77', sortOrder: 1000, createdAt: NOTE_T('02') },
  { ...NOTEBOOK_DEFAULTS(), id: 'nb-proj', userId: 'alice', name: 'Projekt', parentId: 'nb-work', sortOrder: 2000, createdAt: NOTE_T('03') },
);
noteTable.rows.push(
  { ...NOTE_DEFAULTS(), id: 'note-rich', userId: 'alice', subject: 'Plan', notebookId: 'nb-proj', categories: ['Arbeit'],
    bodyHtml: '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Start</p></li></ul>', body: 'Start', createdAt: NOTE_T('04'), updatedAt: NOTE_T('05') },
  { ...NOTE_DEFAULTS(), id: 'note-plain', userId: 'alice', subject: 'Einkauf', body: 'Brot', color: 'GREEN', notebookId: 'nb-def', createdAt: NOTE_T('06'), updatedAt: NOTE_T('06') },
  { ...NOTE_DEFAULTS(), id: 'note-bin', userId: 'alice', subject: 'Alt', body: 'weg', notebookId: null, pinnedAt: NOTE_T('07'), deletedAt: NOTE_T('08'), createdAt: NOTE_T('07'), updatedAt: NOTE_T('08') },
);
// alice's tasks: default list + "Projekt" (shared with carol); a recurring parent with an
// attachment (every byte value), a completed subtask, a task without UID; carol's list shared
// with alice must stay out of alice's backup
const TASK_T = (d: string) => new Date(`2026-11-${d}T09:00:00Z`);
const taskFile = Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256));
const taskFileSha = createHash('sha256').update(taskFile).digest('hex');
const taskFileKey = `task-attachments/${taskFileSha.slice(0, 2)}/${taskFileSha}`;
objects.set(taskFileKey, taskFile);
taskListTable.rows.push(
  { ...TASK_LIST_DEFAULTS(), id: 'tl-def', userId: 'alice', name: 'Aufgaben', isDefault: true, defaultFor: 'alice', createdAt: TASK_T('01') },
  { ...TASK_LIST_DEFAULTS(), id: 'tl-proj', userId: 'alice', name: 'Projekt', color: '#006d77', icon: 'star', sortOrder: 1000, createdAt: TASK_T('01') },
  { ...TASK_LIST_DEFAULTS(), id: 'tl-carol', userId: 'carol', name: 'Carols Liste', createdAt: TASK_T('01') },
);
taskListShareTable.rows.push(
  { id: 'tls1', listId: 'tl-proj', ownerId: 'alice', granteeId: 'carol', permission: 'WRITE', createdAt: new Date() },
  { id: 'tls2', listId: 'tl-proj', ownerId: 'alice', granteeId: 'eve', permission: 'READ', createdAt: new Date() },
  { id: 'tls4', listId: 'tl-def', ownerId: 'alice', granteeId: 'carol', permission: 'WRITE', createdAt: new Date() },
  { id: 'tls3', listId: 'tl-carol', ownerId: 'carol', granteeId: 'alice', permission: 'WRITE', createdAt: new Date() },
);
taskTable.rows.push(
  { ...TASK_DEFAULTS(), id: 'tk-parent', userId: 'alice', uid: 'release-uid', subject: 'Release', body: 'Plan', bodyHtml: '<p>Plan</p>',
    priority: 'HIGH', status: 'IN_PROGRESS', percentComplete: 40, dueDate: TASK_T('20'), startDate: TASK_T('10'), reminder: TASK_T('19'),
    reminderByMail: true, rrule: 'FREQ=WEEKLY;BYDAY=MO', listId: 'tl-proj', sortOrder: 2000, categories: ['Arbeit'], myDayDate: '2026-11-15',
    createdAt: TASK_T('02'), updatedAt: TASK_T('03') },
  { ...TASK_DEFAULTS(), id: 'tk-sub', userId: 'alice', subject: 'Notes schreiben', status: 'COMPLETED', percentComplete: 100,
    completedAt: TASK_T('05'), listId: 'tl-proj', parentId: 'tk-parent', sortOrder: 1000, createdAt: TASK_T('03'), updatedAt: TASK_T('05') },
  { ...TASK_DEFAULTS(), id: 'tk-plain', userId: 'alice', subject: 'Einkaufen', isPrivate: true, totalWorkMinutes: 30, actualWorkMinutes: 20,
    mileage: '12 km', billingInfo: 'intern', companies: 'ACME', listId: 'tl-def', sortOrder: 1000, createdAt: TASK_T('04'), updatedAt: TASK_T('04') },
  { ...TASK_DEFAULTS(), id: 'tk-carol', userId: 'carol', subject: 'Carols Aufgabe', listId: 'tl-carol', createdAt: TASK_T('04'), updatedAt: TASK_T('04') },
);
taskAttachmentTable.rows.push({
  id: 'ta-src', taskId: 'tk-parent', userId: 'alice', filename: 'plan.bin', mimeType: 'application/octet-stream',
  size: taskFile.length, sha256: taskFileSha, storageKey: taskFileKey, createdAt: TASK_T('02'),
});
db.mailboxes[0]!['uidNext'] = uid + 1;
db.mailboxes[0]!['highestModSeq'] = BigInt(uid);

const dir = mkdtempSync(join(tmpdir(), 'cm-restore-rt-'));
const keyring = loadKeyring({ BACKUP_ENCRYPTION_KEY: 'c'.repeat(64) });
const cfg = { maxMessageBytes: 10 * 1024 * 1024 };

const foldersOf = (mailboxId: string) => db.folders.filter((f) => f['mailboxId'] === mailboxId);
const messagesOf = (mailboxId: string) => {
  const ids = new Set(foldersOf(mailboxId).map((f) => f['id']));
  return db.messages.filter((m) => ids.has(m['folderId']));
};
const folderName = (id: unknown) => db.folders.find((f) => f['id'] === id)?.['name'];

test('ZIP: export → encrypt → restore into an empty mailbox (original folders): byte-exact, folders, flags, attachments; re-run adds nothing', async () => {
  resetMessageStoreCache();
  const zipPath = join(dir, 'alice.zip');
  const { messageCount } = await exportZip('alice', null, zipPath);
  assert.equal(messageCount, 4);
  assert.equal(await detectFormat(zipPath), 'zip');
  assert.ok(await zipBackupDate(zipPath), 'manifest carries the backup date');

  // stored backups are encrypted: decrypt like an upload of a .zip.enc
  const encPath = join(dir, 'alice.zip.enc');
  await encryptFile(zipPath, encPath, keyring.current);
  assert.equal(await detectFormat(encPath), 'encrypted');
  const plain = await prepareUploadedFile(encPath, dir, () => keyring);
  assert.equal(plain.encrypted, true);
  assert.equal(await detectFormat(plain.path), 'zip');

  const dst = addMailbox('bob', [{ name: 'INBOX' }]);
  const counts = await restorePrepared({ path: plain.path, format: 'zip', mailboxId: dst.id, mode: 'original', folderId: null, rootName: ROOT }, cfg);
  assert.deepEqual(counts, {
    total: 4, imported: 4, duplicates: 0, failed: 0, otherEntries: 0, foldersCreated: 2,
    contactsImported: 3, contactsDuplicates: 0, contactGroupsImported: 1, contactGroupsDuplicates: 0, addressBookFailed: 0,
    notesImported: 3, notesDuplicates: 0, notesFailed: 0,
    tasksImported: 3, tasksDuplicates: 0, tasksFailed: 0,
  });

  // folders: hierarchy with parentId + displayName of the last segment
  const names = foldersOf(dst.id).map((f) => f['name']).sort();
  assert.deepEqual(names, ['INBOX', 'Projekte', 'Projekte.2026']);
  const sub = foldersOf(dst.id).find((f) => f['name'] === 'Projekte.2026')!;
  assert.equal(sub['displayName'], '2026');
  assert.equal(folderName(sub['parentId']), 'Projekte');

  const restored = messagesOf(dst.id);
  assert.equal(restored.length, 4);
  for (const m of restored) {
    const want = expectedRaw.get(m['subject'] as string);
    assert.ok(want, `unexpected message ${m['subject']}`);
    assert.ok(objects.get(m['storagePath'] as string)!.equals(want), `raw of "${m['subject']}" byte-exact`);
    assert.equal(m['rawSize'], want.length);
    // 9.5: the internal date comes from the manifest, not the restore time
    assert.equal((m['createdAt'] as Date).toISOString(), expectedInternal.get(m['subject'] as string)!.toISOString(), `internal date of "${m['subject']}"`);
    // Review 9.5: the restore marker (retention grace period) is the restore time
    assert.ok(m['restoredAt'] instanceof Date && Date.now() - (m['restoredAt'] as Date).getTime() < 60_000, `restoredAt of "${m['subject']}"`);
  }
  const bySubject = (s: string) => restored.find((m) => m['subject'] === s)!;
  assert.equal(folderName(bySubject('Quarterly figures')['folderId']), 'INBOX');
  assert.deepEqual(bySubject('Quarterly figures')['flags'], ['\\Seen', '\\Flagged']);
  assert.deepEqual(bySubject('quoting')['flags'], ['$Forwarded'], 'keyword kept, unread');
  assert.equal(folderName(bySubject('Projekt 2026')['folderId']), 'Projekte.2026');
  assert.deepEqual(bySubject('Projekt 2026')['flags'], ['\\Answered', '\\Seen'], '\\Deleted dropped');
  assert.equal(folderName(bySubject('Legacy row')['folderId']), 'Projekte');

  // attachment row + object of the restored message
  const att = db.attachments.filter((a) => a['messageId'] === bySubject('Quarterly figures')['id']);
  assert.equal(att.length, 1);
  assert.equal(att[0]!['filename'], 'data.bin');
  assert.ok(objects.get(att[0]!['storagePath'] as string)!.equals(binary), 'attachment content byte-exact');

  // message store: unique consecutive UIDs, modSeqs from the mailbox counter
  const uids = restored.map((m) => m['uid'] as number).sort((a, b) => a - b);
  assert.deepEqual(uids, [1, 2, 3, 4]);
  const mbx = db.mailboxes.find((m) => m['id'] === dst.id)!;
  assert.equal(mbx['uidNext'], 5);
  assert.ok(restored.every((m) => typeof m['modSeq'] === 'bigint' && (m['modSeq'] as bigint) <= (mbx['highestModSeq'] as bigint)));
  // unread counter: only "quoting" is unread
  assert.equal(foldersOf(dst.id).find((f) => f['name'] === 'INBOX')!['unreadCount'], 1);

  // 9.5: address book — contacts verbatim with derived columns, the group after them,
  // members by UID, the address member's name from the manifest
  const bobContacts = contactRows.filter((c) => c['userId'] === 'bob');
  assert.deepEqual(bobContacts.map((c) => c['vcardData']).sort(), [CONTACT_A, CONTACT_B, CONTACT_NO_UID].sort());
  const erika = bobContacts.find((c) => c['uid'] === 'card-a')!;
  assert.equal(erika['givenName'], 'Erika');
  assert.deepEqual(erika['categories'], ['Kunden']);
  assert.match(String(erika['searchText']), /erika@x\.test/);
  const bobGroups = groupRows.filter((g) => g['userId'] === 'bob');
  assert.equal(bobGroups.length, 1);
  assert.equal(bobGroups[0]!['vcardData'], GROUP, 'group vCard verbatim');
  assert.equal(bobGroups[0]!['uid'], 'group-1');
  assert.deepEqual(bobGroups[0]!['members'], [
    { kind: 'card', uid: 'card-a' }, { kind: 'card', uid: 'card-b' }, { kind: 'address', address: 'info@lieferant.test', name: 'Info Lieferant' },
  ]);
  const memberUids = (bobGroups[0]!['members'] as Array<{ uid?: string }>).flatMap((m) => (m.uid ? [m.uid] : []));
  assert.ok(memberUids.every((u) => bobContacts.some((c) => c['uid'] === u)), 'every card member resolves to a restored contact');

  // 10.20: notebooks by name and parent (fresh ids), notes with their state; the HTML sanitized again
  const bobBooks = notebookTable.rows.filter((b) => b['userId'] === 'bob');
  assert.deepEqual(bobBooks.map((b) => [b['name'], b['isDefault'], b['parentId'] ? 'child' : 'top']).sort(), [['Arbeit', false, 'top'], ['Notizen', true, 'top'], ['Projekt', false, 'child']]);
  assert.ok(bobBooks.every((b) => !String(b['id']).startsWith('nb-')), 'fresh notebook ids');
  // 10.23: carol (same domain) gets her share back; eve (other domain), off (deactivated), hid (hidden) and bob himself are skipped
  const projShares = notebookShareTable.rows.filter((r) => r['notebookId'] === bobBooks.find((b) => b['name'] === 'Projekt')!['id']);
  assert.deepEqual(projShares.map((r) => [r['ownerId'], r['granteeId'], r['permission']]), [['bob', 'carol', 'WRITE']]);
  const defShares = notebookShareTable.rows.filter((r) => r['notebookId'] === bobBooks.find((b) => b['isDefault'])!['id']);
  assert.deepEqual(defShares, [], "alice's default-notebook share never lands on bob's own default notebook");
  const bobNotes = noteTable.rows.filter((n) => n['userId'] === 'bob');
  const byName = (s: string) => bobNotes.find((n) => n['subject'] === s)!;
  const proj = bobBooks.find((b) => b['name'] === 'Projekt')!;
  assert.deepEqual([byName('Plan')['notebookId'], byName('Plan')['body'], byName('Plan')['categories']], [proj['id'], 'Start', ['Arbeit']]);
  assert.ok(String(byName('Plan')['bodyHtml']).includes('data-checked="true"'));
  assert.equal((byName('Plan')['createdAt'] as Date).toISOString(), '2026-10-04T08:00:00.000Z');
  assert.deepEqual([byName('Einkauf')['color'], byName('Einkauf')['bodyHtml'], byName('Einkauf')['notebookId']], ['GREEN', null, bobBooks.find((b) => b['isDefault'])!['id']]);
  // a trashed note comes back in the trash with a fresh trash date, so the purger keeps it 30 more days
  assert.ok(Date.now() - (byName('Alt')['deletedAt'] as Date).getTime() < 60_000);
  assert.equal((byName('Alt')['pinnedAt'] as Date).toISOString(), '2026-10-07T08:00:00.000Z');

  // task lists by name (fresh ids, the default list is bob's default list), carol's share back, eve's not;
  // carol's own list (shared with alice) is not part of alice's backup
  const bobLists = taskListTable.rows.filter((l) => l['userId'] === 'bob');
  assert.deepEqual(bobLists.map((l) => [l['name'], l['isDefault']]).sort(), [['Aufgaben', true], ['Projekt', false]]);
  assert.ok(bobLists.every((l) => !String(l['id']).startsWith('tl-')), 'fresh list ids');
  const bobProj = bobLists.find((l) => l['name'] === 'Projekt')!;
  const bobDef = bobLists.find((l) => l['isDefault'])!;
  assert.deepEqual([bobProj['color'], bobProj['icon']], ['#006d77', 'star']);
  assert.deepEqual(taskListShareTable.rows.filter((r) => r['listId'] === bobProj['id']).map((r) => [r['ownerId'], r['granteeId'], r['permission']]), [['bob', 'carol', 'WRITE']]);
  assert.deepEqual(taskListShareTable.rows.filter((r) => r['listId'] === bobDef['id']), [], "alice's default-list share never lands on bob's own default list");
  const bobTasks = taskTable.rows.filter((t) => t['userId'] === 'bob');
  assert.deepEqual(bobTasks.map((t) => t['subject']).sort(), ['Einkaufen', 'Notes schreiben', 'Release']);
  const task = (s: string) => bobTasks.find((t) => t['subject'] === s)!;
  const iso = (v: unknown) => (v as Date | null)?.toISOString() ?? null;
  const rel = task('Release');
  assert.deepEqual(
    [rel['listId'], rel['uid'], rel['body'], rel['bodyHtml'], rel['priority'], rel['status'], rel['percentComplete'], iso(rel['dueDate']), iso(rel['startDate']),
      iso(rel['reminder']), rel['reminderByMail'], rel['rrule'], rel['sortOrder'], rel['categories'], rel['myDayDate'], rel['parentId']],
    [bobProj['id'], 'release-uid', 'Plan', '<p>Plan</p>', 'HIGH', 'IN_PROGRESS', 40, '2026-11-20T09:00:00.000Z', '2026-11-10T09:00:00.000Z',
      '2026-11-19T09:00:00.000Z', true, 'FREQ=WEEKLY;BYDAY=MO', 2000, ['Arbeit'], '2026-11-15', null],
  );
  const subTask = task('Notes schreiben');
  assert.deepEqual([subTask['parentId'], subTask['listId'], subTask['status'], subTask['percentComplete'], iso(subTask['completedAt']), subTask['uid'], subTask['sortOrder']],
    [rel['id'], bobProj['id'], 'COMPLETED', 100, '2026-11-05T09:00:00.000Z', 'tk-sub', 1000]);
  const plainTask = task('Einkaufen');
  assert.deepEqual([plainTask['listId'], plainTask['isPrivate'], plainTask['totalWorkMinutes'], plainTask['actualWorkMinutes'], plainTask['mileage'], plainTask['billingInfo'], plainTask['companies']],
    [bobDef['id'], true, 30, 20, '12 km', 'intern', 'ACME']);
  const bobFiles = taskAttachmentTable.rows.filter((a) => a['userId'] === 'bob');
  assert.deepEqual(bobFiles.map((a) => [a['taskId'], a['filename'], a['mimeType'], a['size'], a['sha256']]), [[rel['id'], 'plan.bin', 'application/octet-stream', 512, taskFileSha]]);
  assert.ok(objects.get(bobFiles[0]!['storageKey'] as string)!.equals(taskFile), 'task attachment bytes exact');

  // idempotent: the same archive again restores nothing
  const again = await restorePrepared({ path: plain.path, format: 'zip', mailboxId: dst.id, mode: 'original', folderId: null, rootName: ROOT }, cfg);
  assert.deepEqual(again, {
    total: 4, imported: 0, duplicates: 4, failed: 0, otherEntries: 0, foldersCreated: 0,
    contactsImported: 0, contactsDuplicates: 3, contactGroupsImported: 0, contactGroupsDuplicates: 1, addressBookFailed: 0,
    notesImported: 0, notesDuplicates: 3, notesFailed: 0,
    tasksImported: 0, tasksDuplicates: 3, tasksFailed: 0,
  });
  assert.equal(taskTable.rows.filter((t) => t['userId'] === 'bob').length, 3, 'no task twice');
  assert.equal(taskAttachmentTable.rows.filter((a) => a['userId'] === 'bob').length, 1, 'no attachment twice');
  assert.equal(taskListTable.rows.filter((l) => l['userId'] === 'bob').length, 2, 'no list twice');
  assert.equal(messagesOf(dst.id).length, 4);
  assert.equal(contactRows.filter((c) => c['userId'] === 'bob').length, 3);
  assert.equal(groupRows.filter((g) => g['userId'] === 'bob').length, 1);
});

test('ZIP restore into existing lists / notebooks of the same name adds no share to them', async () => {
  const zipPath = join(dir, 'alice-existing.zip');
  await exportZip('alice', null, zipPath);
  const dst = addMailbox('nadia', [{ name: 'INBOX' }]);
  taskListTable.rows.push({ ...TASK_LIST_DEFAULTS(), id: 'nadia-proj', userId: 'nadia', name: 'Projekt', createdAt: new Date() });
  notebookTable.rows.push(
    { ...NOTEBOOK_DEFAULTS(), id: 'nadia-work', userId: 'nadia', name: 'Arbeit', createdAt: new Date() },
    { ...NOTEBOOK_DEFAULTS(), id: 'nadia-nb-proj', userId: 'nadia', name: 'Projekt', parentId: 'nadia-work', createdAt: new Date() },
  );
  const counts = await restorePrepared({ path: zipPath, format: 'zip', mailboxId: dst.id, mode: 'subfolder', folderId: null, rootName: ROOT }, cfg);
  assert.equal(counts.tasksImported, 3);
  assert.equal(counts.notesImported, 3);
  assert.deepEqual(taskListShareTable.rows.filter((r) => r['ownerId'] === 'nadia'), [], 'no task-list share for nadia');
  assert.deepEqual(notebookShareTable.rows.filter((r) => r['ownerId'] === 'nadia'), [], 'no notebook share for nadia');
  assert.equal(taskTable.rows.find((t) => t['userId'] === 'nadia' && t['subject'] === 'Release')!['listId'], 'nadia-proj', 'tasks land in the existing list');
  assert.equal(taskListTable.rows.filter((l) => l['userId'] === 'nadia').length, 2, 'existing list reused + default list');
});

test('ZIP restore into a restore folder keeps the structure below "Wiederhergestellt <date>"', async () => {
  const zipPath = join(dir, 'alice-sub.zip');
  await exportZip('alice', null, zipPath);
  const dst = addMailbox('carol', [{ name: 'INBOX' }]);
  const counts = await restorePrepared({ path: zipPath, format: 'zip', mailboxId: dst.id, mode: 'subfolder', folderId: null, rootName: ROOT }, cfg);
  assert.equal(counts.imported, 4);
  const names = foldersOf(dst.id).map((f) => f['name']).sort();
  assert.deepEqual(names, ['INBOX', ROOT, `${ROOT}.INBOX`, `${ROOT}.Projekte`, `${ROOT}.Projekte.2026`]);
  assert.equal(messagesOf(dst.id).filter((m) => folderName(m['folderId']) === 'INBOX').length, 0, 'the live INBOX is untouched');
  const again = await restorePrepared({ path: zipPath, format: 'zip', mailboxId: dst.id, mode: 'subfolder', folderId: null, rootName: ROOT }, cfg);
  assert.equal(again.imported, 0);
  assert.equal(again.duplicates, 4);
});

test('10.9.6: an attachment failing after the message commit keeps the message imported, counters in step', async () => {
  const zipPath = join(dir, 'alice-att.zip');
  await exportZip('alice', null, zipPath);
  const dst = addMailbox('att-user', [{ name: 'INBOX' }]);
  const attachment = fake['attachment'] as Record<string, unknown>;
  const create = attachment['create'];
  attachment['create'] = async () => { throw new Error('object store hiccup'); };
  try {
    const counts = await restorePrepared({ path: zipPath, format: 'zip', mailboxId: dst.id, mode: 'subfolder', folderId: null, rootName: ROOT }, cfg);
    assert.equal(counts.imported, 4);
    assert.equal(counts.failed, 0, 'a re-run would skip it as a duplicate: never reported as failed');
    assert.ok(counts.attachmentsFailed! > 0, 'counted, not only logged');
    assert.match(restoreOutcome(counts).errorMsg ?? '', /Anhänge konnten nicht gespeichert werden/);
  } finally {
    attachment['create'] = create;
  }
  const restored = messagesOf(dst.id);
  assert.equal(restored.length, 4);
  const total = foldersOf(dst.id).reduce((n, f) => n + Number(f['totalCount']), 0);
  assert.equal(total, 4, 'folder counters committed with the messages');
});

test('MBOX: export → restore (restore folder, \\Seen) byte-exact; second run deduplicated', async () => {
  const mboxPath = join(dir, 'alice.mbox');
  const { messageCount } = await exportMbox('alice', null, mboxPath);
  assert.equal(messageCount, 4);
  assert.equal(await detectFormat(mboxPath), 'mbox');
  const dst = addMailbox('dave', [{ name: 'INBOX' }]);
  const counts = await restorePrepared({ path: mboxPath, format: 'mbox', mailboxId: dst.id, mode: 'subfolder', folderId: null, rootName: ROOT }, cfg);
  assert.deepEqual({ ...counts, foldersCreated: 0 }, {
    total: 4, imported: 4, duplicates: 0, failed: 0, otherEntries: 0, foldersCreated: 0,
    contactsImported: 0, contactsDuplicates: 0, contactGroupsImported: 0, contactGroupsDuplicates: 0, addressBookFailed: 0,
    notesImported: 0, notesDuplicates: 0, notesFailed: 0,
    tasksImported: 0, tasksDuplicates: 0, tasksFailed: 0,
  });
  const restored = messagesOf(dst.id);
  assert.ok(restored.every((m) => folderName(m['folderId']) === ROOT), 'MBOX has no folders: everything in the restore folder');
  assert.ok(restored.every((m) => (m['flags'] as string[]).join() === '\\Seen'));
  for (const m of restored) {
    // 9.3 review: also a message without a final line break (here: the legacy
    // reconstruction) comes back byte-exact (separator marker cm-noeol).
    const want = expectedRaw.get(m['subject'] as string)!;
    assert.ok(objects.get(m['storagePath'] as string)!.equals(want), `mbox raw of "${m['subject']}" byte-exact`);
    // 9.5: the separator line carries the internal date (second precision)
    assert.equal((m['createdAt'] as Date).toISOString(), expectedInternal.get(m['subject'] as string)!.toISOString(), `mbox internal date of "${m['subject']}"`);
  }
  assert.equal(restored.filter((m) => m['subject'] !== 'Legacy row').length, 3);
  const again = await restorePrepared({ path: mboxPath, format: 'mbox', mailboxId: dst.id, mode: 'subfolder', folderId: null, rootName: ROOT }, cfg);
  assert.equal(again.imported, 0);
  assert.equal(again.duplicates, 4);
  // mode "folder" (pre-9.3 ?folderId= import) shares the engine: idempotent too
  const inbox = foldersOf(dst.id).find((f) => f['name'] === ROOT)!;
  const folderRun = await restorePrepared({ path: mboxPath, format: 'mbox', mailboxId: dst.id, mode: 'folder', folderId: inbox['id'] as string, rootName: '' }, cfg);
  assert.deepEqual([folderRun.imported, folderRun.failed, folderRun.duplicates], [0, 0, 4]);
});

test('regression: a CoreMail ZIP backup is never imported as one garbage MBOX message', async () => {
  const zipPath = join(dir, 'alice-regress.zip');
  await exportZip('alice', null, zipPath);
  const dst = addMailbox('erin', [{ name: 'INBOX' }]);
  const inbox = foldersOf(dst.id)[0]!;
  // Before 9.3 the upload restore parsed every file as MBOX: a ZIP became ONE message
  // (empty subject, binary body) and the BCP reported "1 importiert".
  const res = await restorePrepared({ path: zipPath, format: 'mbox', mailboxId: dst.id, mode: 'folder', folderId: inbox['id'] as string, rootName: '' }, cfg);
  assert.equal(res.imported, 0);
  assert.equal(messagesOf(dst.id).length, 0);
  // the upload route detects the format first and restores the ZIP properly
  assert.equal(await detectFormat(zipPath), 'zip');
  writeFileSync(join(dir, 'random.bin'), Buffer.from('PK? no zip, no mbox'));
  assert.equal(await detectFormat(join(dir, 'random.bin')), null);
});

test('pre-9.3 ZIP without manifest: folders from the paths, flags \\Seen, contacts/calendar counted', async () => {
  const zipPath = join(dir, 'old.zip');
  await new Promise<void>((resolve, reject) => {
    const out = createWriteStream(zipPath);
    const a = archiver('zip', { zlib: { level: 6 } });
    out.on('close', () => resolve());
    a.on('error', reject);
    a.pipe(out);
    a.append(IN_SUBFOLDER, { name: 'mail/Projekte.2026/7.eml' });
    a.append(WITH_ATTACHMENT, { name: 'mail/INBOX/8.eml' });
    a.append(CONTACT_A, { name: 'contacts/c1.vcf' });
    a.append(`${CONTACT_A}${CONTACT_B}`, { name: 'contacts/two-in-one.vcf' }); // not exactly one vCard → failed
    a.append('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', { name: 'calendar/Kalender/e1.ics' });
    void a.finalize();
  });
  assert.equal(await zipBackupDate(zipPath), null);
  const dst = addMailbox('frank', [{ name: 'INBOX' }]);
  const counts = await restorePrepared({ path: zipPath, format: 'zip', mailboxId: dst.id, mode: 'original', folderId: null, rootName: ROOT }, cfg);
  assert.equal(counts.imported, 2);
  assert.equal(counts.otherEntries, 1, 'only the calendar file is left unrestored');
  assert.equal(counts.contactsImported, 1);
  assert.equal(counts.addressBookFailed, 1);
  const restored = messagesOf(dst.id);
  assert.equal(folderName(restored.find((m) => m['subject'] === 'Projekt 2026')!['folderId']), 'Projekte.2026');
  assert.ok(restored.every((m) => (m['flags'] as string[]).join() === '\\Seen'));
  // no manifest, no Received header: the internal date falls back to the Date header
  assert.equal((restored.find((m) => m['subject'] === 'Projekt 2026')!['createdAt'] as Date).toISOString(), '2026-11-04T10:00:00.000Z');
});

test('address book: groups after contacts whatever the entry order; an existing UID is kept (duplicate) and still resolves', async () => {
  const zipPath = join(dir, 'groups-first.zip');
  await new Promise<void>((resolve, reject) => {
    const out = createWriteStream(zipPath);
    const a = archiver('zip', { zlib: { level: 6 } });
    out.on('close', () => resolve());
    a.on('error', reject);
    a.pipe(out);
    a.append(GROUP, { name: 'contacts/a-group.vcf' });
    a.append(CONTACT_A, { name: 'contacts/b-contact.vcf' });
    a.append(CONTACT_B, { name: 'contacts/c-contact.vcf' });
    void a.finalize();
  });
  const dst = addMailbox('kim', [{ name: 'INBOX' }]);
  // kim already has a (changed) contact with card-a's UID: it is not overwritten
  const own = 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:card-a\r\nFN:Erika (eigene)\r\nEND:VCARD\r\n';
  contactRows.push({ id: 'kim-own', userId: 'kim', vcardData: own, uid: 'card-a' });
  const counts = await restorePrepared({ path: zipPath, format: 'zip', mailboxId: dst.id, mode: 'subfolder', folderId: null, rootName: ROOT }, cfg);
  assert.equal(counts.contactsImported, 1);
  assert.equal(counts.contactsDuplicates, 1);
  assert.equal(counts.contactGroupsImported, 1);
  const kimContacts = contactRows.filter((c) => c['userId'] === 'kim');
  assert.equal(kimContacts.find((c) => c['id'] === 'kim-own')!['vcardData'], own, 'existing contact untouched');
  const group = groupRows.find((g) => g['userId'] === 'kim')!;
  // no manifest: the address member has no name, card members resolve by UID
  assert.deepEqual(group['members'], [
    { kind: 'card', uid: 'card-a' }, { kind: 'card', uid: 'card-b' }, { kind: 'address', address: 'info@lieferant.test', name: '' },
  ]);
  for (const uid of ['card-a', 'card-b']) assert.ok(kimContacts.some((c) => c['uid'] === uid), `member ${uid} resolves`);
});

// Review 9.5: hostile address book entries — nothing is written outside the target's
// address book, entry names are never used as ids or paths, oversized / garbage cards fail.
test('address book: oversized, garbage and path-like entries; ids are fresh, never taken from the archive', async () => {
  const zipPath = join(dir, 'hostile-contacts.zip');
  const huge = `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:huge-1\r\nFN:Huge\r\nNOTE:${'x'.repeat(MAX_VCARD_BYTES)}\r\nEND:VCARD\r\n`;
  const traversal = 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:trav-1\r\nFN:Trav\r\nEND:VCARD\r\n';
  await new Promise<void>((resolve, reject) => {
    const out = createWriteStream(zipPath);
    const a = archiver('zip', { zlib: { level: 6 } });
    out.on('close', () => resolve());
    a.on('error', reject);
    a.pipe(out);
    a.append(huge, { name: 'contacts/huge.vcf' });
    a.append('not a vcard at all', { name: 'contacts/garbage.vcf' });
    a.append(traversal, { name: 'contacts/../../kim-own.vcf' });
    void a.finalize();
  });
  const dst = addMailbox('lena', [{ name: 'INBOX' }]);
  const before = contactRows.filter((c) => c['userId'] !== 'lena').map((c) => ({ ...c }));
  const counts = await restorePrepared({ path: zipPath, format: 'zip', mailboxId: dst.id, mode: 'subfolder', folderId: null, rootName: ROOT }, cfg);
  assert.equal(counts.addressBookFailed, 2, 'oversized + garbage');
  assert.equal(counts.contactsImported, 1);
  const lena = contactRows.filter((c) => c['userId'] === 'lena');
  assert.equal(lena.length, 1);
  assert.equal(lena[0]!['uid'], 'trav-1');
  assert.ok(!String(lena[0]!['id']).includes('kim-own') && !String(lena[0]!['id']).includes('/'), 'fresh id');
  assert.deepEqual(contactRows.filter((c) => c['userId'] !== 'lena'), before, 'other address books untouched');
});

test('mode folder: the folder must belong to the target mailbox', async () => {
  const dst = addMailbox('gina', [{ name: 'INBOX' }]);
  const other = addMailbox('hank', [{ name: 'INBOX' }]);
  const zipPath = join(dir, 'alice.zip');
  await assert.rejects(
    restorePrepared({ path: zipPath, format: 'zip', mailboxId: dst.id, mode: 'folder', folderId: other.folders['INBOX']!, rootName: ROOT }, cfg),
    /Target folder not found/,
  );
  const counts = await restorePrepared({ path: zipPath, format: 'zip', mailboxId: dst.id, mode: 'folder', folderId: dst.folders['INBOX']!, rootName: ROOT }, cfg);
  assert.equal(counts.imported, 4);
  assert.ok(messagesOf(dst.id).every((m) => m['folderId'] === dst.folders['INBOX']));
});

test('restore job: download phase + counts in progressMeta, COMPLETED, temp dir removed; size cap → FAILED', async () => {
  const zip = readFileSync(join(dir, 'alice.zip'));
  const dst = addMailbox('ivan', [{ name: 'INBOX' }]);
  const jobDir = mkdtempSync(join(tmpdir(), 'cm-restore-job-'));
  jobs.push({ id: 'rj1', status: 'RUNNING' });
  const prepared = {
    path: join(jobDir, 'archive.zip'), dir: jobDir, format: 'zip' as const, sizeBytes: 0, targetUserId: 'ivan',
    mailboxId: dst.id, mode: 'subfolder' as const, folderId: null, rootName: ROOT, source: { kind: 'archive', key: 'mailbox/alice/1.zip.enc' },
  };
  const counts = await executeRestoreJob('rj1', prepared, restoreConfig({}), () => writeCapped(Readable.from([zip]), prepared.path, 1024 * 1024));
  assert.equal(counts?.imported, 4);
  const job = jobs.find((j) => j['id'] === 'rj1')!;
  assert.equal(job['status'], 'COMPLETED');
  assert.equal(job['messageCount'], 4);
  assert.equal(job['sizeBytes'], BigInt(zip.length));
  const meta = job['progressMeta'] as Record<string, unknown>;
  assert.equal(meta['phase'], 'done');
  assert.equal(meta['imported'], 4);
  assert.equal(meta['targetFolder'], ROOT);
  assert.equal(existsSync(jobDir), false, 'temp dir removed');

  const dir2 = mkdtempSync(join(tmpdir(), 'cm-restore-job-'));
  jobs.push({ id: 'rj2', status: 'RUNNING' });
  const p2 = { ...prepared, dir: dir2, path: join(dir2, 'archive.zip') };
  assert.equal(await executeRestoreJob('rj2', p2, restoreConfig({}), () => writeCapped(Readable.from([zip]), p2.path, 100)), null);
  const j2 = jobs.find((j) => j['id'] === 'rj2')!;
  assert.equal(j2['status'], 'FAILED');
  assert.match(String(j2['errorMsg']), /zu groß/);
  assert.equal(existsSync(dir2), false);
  assert.ok(new RestoreTooLargeError(1) instanceof Error);
});

test('wrong / missing key: decryption fails before anything is restored, with a clear German message', async () => {
  const other = loadKeyring({ BACKUP_ENCRYPTION_KEY: 'd'.repeat(64) });
  const encPath = join(dir, 'foreign.zip.enc');
  await encryptFile(join(dir, 'alice.zip'), encPath, other.current);
  const err = await prepareUploadedFile(encPath, dir, () => keyring).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof BackupDecryptError);
  assert.match(decryptErrorMessage(err), /anderen Schlüssel verschlüsselt \(Schlüssel-ID [0-9a-f]{16}\)/);
  assert.match(decryptErrorMessage(Object.assign(new Error('No backup encryption key'), { name: 'BackupKeyConfigError' })), /BACKUP_ENCRYPTION_KEY setzen/);
  assert.match(decryptErrorMessage(new BackupDecryptError('backup is corrupted, truncated or was modified')), /beschädigt/);

  // a damaged ZIP fails the job with a readable message, nothing is restored
  const dst = addMailbox('judy', [{ name: 'INBOX' }]);
  const jobDir = mkdtempSync(join(tmpdir(), 'cm-restore-job-'));
  writeFileSync(join(jobDir, 'archive.zip'), Buffer.from('PK\u0003\u0004 truncated'));
  jobs.push({ id: 'rj3', status: 'RUNNING' });
  const res = await executeRestoreJob('rj3', {
    path: join(jobDir, 'archive.zip'), dir: jobDir, format: 'zip', sizeBytes: 0, targetUserId: 'judy',
    mailboxId: dst.id, mode: 'original', folderId: null, rootName: ROOT, source: { kind: 'upload' },
  }, restoreConfig({}));
  assert.equal(res, null);
  const j = jobs.find((x) => x['id'] === 'rj3')!;
  assert.equal(j['status'], 'FAILED');
  assert.match(String(j['errorMsg']), /beschädigt oder kein gültiges ZIP/);
  assert.equal(messagesOf(dst.id).length, 0);
});

test('10.13: ZIP export evidence — every entry hashed in the manifest, manifest hash file, case reference', async () => {
  resetMessageStoreCache();
  const { openZip } = await import('./zip-reader.js');
  const { MANIFEST_NAME, MANIFEST_HASH_NAME, sha256Hex, parseCaseReference } = await import('../export/manifest.js');
  const zipPath = join(dir, 'alice-evidence.zip');
  await exportZip('alice', null, zipPath, undefined, { caseReference: 'AZ 2026/17' });
  const zip = await openZip(zipPath);
  try {
    const read = async (name: string) => zip.read(zip.entries.find((e) => e.name === name)!, 64 * 1024 * 1024);
    const manifestBuf = await read(MANIFEST_NAME);
    const hashLine = (await read(MANIFEST_HASH_NAME)).toString('utf8');
    assert.equal(hashLine, `${sha256Hex(manifestBuf)}  ${MANIFEST_NAME}\n`, 'sha256sum format');
    const m = JSON.parse(manifestBuf.toString('utf8')) as { caseReference?: string; messages: Array<{ path: string; sha256?: string }>; files?: Array<{ path: string; sha256: string; size: number }> };
    assert.equal(m.caseReference, 'AZ 2026/17');
    assert.ok(m.messages.length > 0);
    for (const msg of m.messages) assert.equal(msg.sha256, sha256Hex(await read(msg.path)), msg.path);
    assert.ok((m.files ?? []).length > 0, 'contacts are listed');
    for (const f of m.files ?? []) {
      const buf = await read(f.path);
      assert.equal(f.sha256, sha256Hex(buf));
      assert.equal(f.size, buf.length);
    }
    const listed = new Set([MANIFEST_NAME, MANIFEST_HASH_NAME, ...m.messages.map((x) => x.path), ...(m.files ?? []).map((x) => x.path)]);
    assert.deepEqual(zip.entries.filter((e) => !e.name.endsWith('/') && !listed.has(e.name)).map((e) => e.name), [], 'every entry is hashed');
  } finally {
    await zip.close();
  }
  assert.deepEqual(parseCaseReference('  x  '), { ok: true, value: 'x' });
  assert.deepEqual(parseCaseReference(''), { ok: true, value: null });
  assert.equal(parseCaseReference('a'.repeat(101)).ok, false);
  assert.equal(parseCaseReference('a\nb').ok, false);
  assert.equal(parseCaseReference(5).ok, false);
});

// ── incremental backup (format "snapshot", deduplicated store) ───────────────
test('snapshot: restore byte-exact with folders, flags, dates, address book, notes, tasks and task attachment; the ZIP built from it equals a classic ZIP', async () => {
  resetMessageStoreCache();
  const { runMailboxSnapshot, snapshotKeys } = await import('../store/snapshot.js');
  const { openSnapshot, fetchPim, sendSnapshotZip } = await import('../store/snapshot-read.js');
  const { openZip } = await import('./zip-reader.js');
  const { MANIFEST_NAME, MANIFEST_HASH_NAME, sha256Hex } = await import('../export/manifest.js');
  const { finished } = await import('node:stream/promises');

  const bucket = new Map<string, Buffer>();
  const store = {
    keyring,
    io: {
      head: async (k: string) => bucket.get(k)?.length ?? null,
      extendLock: async () => null,
      put: async (k: string, d: Buffer) => { bucket.set(k, d); },
      get: async (k: string) => { const d = bucket.get(k); if (!d) throw notFound(k); return d; },
      list: async function* (prefix: string) { for (const [key, d] of bucket) if (key.startsWith(prefix)) yield { key, size: d.length }; },
      indexKeys: async () => [],
    },
  };
  const target = { mailboxId: src.id, userId: 'alice', email: 'alice@x.test' };
  const keys = snapshotKeys('mailbox/alice/1.zip');
  const run = await runMailboxSnapshot(target, keys, store, { caseReference: 'AZ 1' });
  // 4 messages (one legacy row without a raw object) + the task attachment
  assert.deepEqual([run.messages, run.newObjects, run.warnings], [4, 5, []]);
  assert.equal(run.logicalBytes, [...expectedRaw.values()].reduce((n, b) => n + b.length, 0));
  assert.ok([...bucket.values()].every((d) => d.subarray(0, 4).toString('ascii') === 'CMBK'), 'nothing readable in the bucket');
  const again = await runMailboxSnapshot(target, snapshotKeys('mailbox/alice/2.zip'), store);
  assert.equal(again.newObjects, 0, 'the legacy row and the task attachment as well');

  db.users.push({ id: 'zed', email: 'zed@x.test', domainId: 'd1', active: true });
  const dst = addMailbox('zed', [{ name: 'INBOX' }]);
  const snapDir = mkdtempSync(join(dir, 'snap-'));
  const snap = await openSnapshot(keys.index, store, snapDir);
  const plan = { path: snap.path, format: 'snapshot' as const, mailboxId: dst.id, mode: 'original' as const, folderId: null, rootName: ROOT };
  const counts = await restorePrepared(plan, cfg, undefined, undefined, store);
  assert.deepEqual(counts, {
    total: 4, imported: 4, duplicates: 0, failed: 0, otherEntries: 0, foldersCreated: 2,
    contactsImported: 3, contactsDuplicates: 0, contactGroupsImported: 1, contactGroupsDuplicates: 0, addressBookFailed: 0,
    notesImported: 3, notesDuplicates: 0, notesFailed: 0,
    tasksImported: 3, tasksDuplicates: 0, tasksFailed: 0,
  });
  const restored = messagesOf(dst.id);
  assert.equal(restored.length, 4);
  for (const m of restored) {
    const subject = m['subject'] as string;
    assert.ok(objects.get(m['storagePath'] as string)!.equals(expectedRaw.get(subject)!), `raw of "${subject}" byte-exact`);
    assert.equal((m['createdAt'] as Date).toISOString(), expectedInternal.get(subject)!.toISOString());
  }
  assert.deepEqual(restored.find((m) => m['subject'] === 'Quarterly figures')!['flags'], ['\\Seen', '\\Flagged']);
  assert.equal(folderName(restored.find((m) => m['subject'] === 'Projekt 2026')!['folderId']), 'Projekte.2026');
  assert.ok(taskAttachmentTable.rows.some((a) => a['userId'] === 'zed' && a['sha256'] === taskFileSha), 'task attachment restored');
  const second = await restorePrepared(plan, cfg, undefined, undefined, store);
  assert.deepEqual([second.imported, second.duplicates], [0, 4]);

  // download: the same entries as a classic ZIP backup, every one hashed in the manifest
  const pimPath = join(snapDir, 'pim.zip');
  assert.equal(await fetchPim(snap.header, store, pimPath), true);
  const outPath = join(dir, 'alice-from-snapshot.zip');
  const out = createWriteStream(outPath);
  await sendSnapshotZip(snap, pimPath, store, out);
  await finished(out);
  const classicPath = join(dir, 'alice-classic.zip');
  await exportZip('alice', null, classicPath, undefined, { caseReference: 'AZ 1' });
  const [fromSnap, classic] = [await openZip(outPath), await openZip(classicPath)];
  try {
    const names = (z: typeof classic) => z.entries.map((e) => e.name).filter((n) => !n.endsWith('/')).sort();
    assert.deepEqual(names(fromSnap), names(classic));
    const read = (z: typeof classic, name: string) => z.read(z.entries.find((e) => e.name === name)!, 64 * 1024 * 1024);
    for (const name of names(classic)) {
      if (name === MANIFEST_NAME || name === MANIFEST_HASH_NAME) continue;
      assert.ok((await read(fromSnap, name)).equals(await read(classic, name)), `${name} byte-identical`);
    }
    const manifestBuf = await read(fromSnap, MANIFEST_NAME);
    assert.equal((await read(fromSnap, MANIFEST_HASH_NAME)).toString('utf8'), `${sha256Hex(manifestBuf)}  ${MANIFEST_NAME}\n`);
    const comparable = (b: Buffer) => {
      const { createdAt: _time, messages, files, folders, ...rest } = JSON.parse(b.toString('utf8')) as Row & { messages: Array<{ path: string; folder: number }>; files: Array<{ path: string }>; folders: string[] };
      const byPath = <T extends { path: string }>(l: T[]) => [...l].sort((x, y) => x.path.localeCompare(y.path));
      return { ...rest, folders: [...folders].sort(), files: byPath(files), messages: byPath(messages.map((m) => ({ ...m, folder: folders[m.folder] }))) };
    };
    assert.deepEqual(comparable(manifestBuf), comparable(await read(classic, MANIFEST_NAME)), 'same manifest content');
  } finally {
    await fromSnap.close();
    await classic.close();
  }

  // a damaged pim archive fails the restore, but after the messages are back
  const pim = bucket.get(keys.pim)!;
  bucket.set(keys.pim, bucket.get(snapshotKeys('mailbox/alice/2.zip').index)!);
  db.users.push({ id: 'yan', email: 'yan@x.test', domainId: 'd1', active: true });
  const yan = addMailbox('yan', [{ name: 'INBOX' }]);
  await assert.rejects(restorePrepared({ ...plan, mailboxId: yan.id }, cfg, undefined, undefined, store), /Nachrichten wurden wiederhergestellt/);
  assert.equal(messagesOf(yan.id).length, 4);
  bucket.set(keys.pim, pim);
});
