/**
 * FETCH from the raw message: item parser, sections (byte-exact), partial fetches,
 * BODYSTRUCTURE of nested multiparts, ENVELOPE quoting (CR/LF injection → literal),
 * and handleFetch end-to-end with fake Prisma + fake object storage.
 * Run: node --import tsx --test src/fetch/fetch.test.ts  (in packages/imap-server)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';

// ── Fakes: object storage + Prisma ──────────────────────────────────────────
const objects = new Map<string, Buffer>();
(globalThis as unknown as { __minioClient: unknown }).__minioClient = {
  getObject: async (_b: string, key: string) => {
    const data = objects.get(key);
    if (!data) throw Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey' });
    return Readable.from([data]);
  },
  putObject: async (_b: string, key: string, data: Buffer) => { objects.set(key, Buffer.from(data)); return {}; },
  statObject: async (_b: string, key: string) => {
    if (!objects.has(key)) throw Object.assign(new Error('NotFound'), { code: 'NotFound' });
    return { size: objects.get(key)!.length };
  },
};

interface Row { id: string; uid: number; modSeq: bigint; flags: string[]; storagePath: string | null; rawSize: number; [k: string]: unknown }
let rows: Row[] = [];
let transactions = 0;
let lastTimeout: number | undefined;
const prismaFake = {
  $on: () => undefined,
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>, opts?: { timeout?: number }): Promise<T> => {
    transactions++;
    lastTimeout = opts?.timeout;
    return fn(prismaFake);
  },
  message: {
    findMany: async (args?: { where?: { modSeq?: { gt: bigint }; id?: { in?: string[] } } }) => rows
      .filter((r) => !args?.where?.modSeq || r.modSeq > args.where.modSeq.gt)
      .filter((r) => !args?.where?.id?.in || args.where.id.in.includes(r.id))
      .map((r) => ({ ...r, flags: [...r.flags] })),
    // legacy-row bodies (commands/index.ts legacyBodies)
    findUnique: async ({ where }: { where: { id: string } }) => rows.find((x) => x.id === where.id) ?? null,
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const r = rows.find((x) => x.id === where.id)!;
      Object.assign(r, data);
      return r;
    },
    updateMany: async ({ where, data }: { where: { id: string; storagePath?: null }; data: Record<string, unknown> }) => {
      const r = rows.find((x) => x.id === where.id && (where.storagePath !== null || x.storagePath === null));
      if (r) Object.assign(r, data);
      return { count: r ? 1 : 0 };
    },
    aggregate: async () => ({ _max: { modSeq: 1n, uid: 1 } }),
    count: async () => rows.length,
  },
  // view sync stamp (session/view.ts syncStampOf)
  folder: { findFirst: async () => ({ mailbox: { highestModSeq: 50n } }) },
  mailbox: {
    update: async () => ({ uidNext: 10, highestModSeq: 50n }),
    updateMany: async () => ({ count: 0 }),
  },
  attachment: { findMany: async () => [] },
};
(globalThis as unknown as { __prisma: unknown }).__prisma = prismaFake;

const { NESTED_MESSAGE, SIMPLE_MESSAGE } = await import('../../../storage/src/mime/fixtures.js');
const { parseMimeTree, storeRawMessage } = await import('@coremail/storage');
const { parseFetchItems, parseSection, sectionLabel, FetchParseError } = await import('./fetch-items.js');
const { extractSection, applyPartial, renderBodyStructure, renderEnvelope, envelopeFromDb, envelopeFromHeaders } = await import('./render.js');
const { toBuffer, imapString, flagList, mailboxName } = await import('./imap-string.js');
const { handleFetch, handleStore, handleCopy, handleMove } = await import('../commands/index.js');

const str = (chunks: Array<string | Buffer>): string => toBuffer(chunks).toString('utf8');
const section = (spec: string): string => {
  const out = extractSection(NESTED_MESSAGE, parseMimeTree(NESTED_MESSAGE), parseSection(spec));
  return out === null ? '<NIL>' : out.toString('utf8');
};

// ── Item parser ──────────────────────────────────────────────────────────────

test('FETCH items: macros, sections, partials, errors', () => {
  assert.deepEqual(parseFetchItems('FAST').map((i) => i.kind), ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE']);
  const items = parseFetchItems('(UID BODY.PEEK[1.HEADER.FIELDS.NOT (Subject "From")]<5.10> body[] RFC822.SIZE)');
  assert.equal(items.length, 4);
  const sec = items[1]!;
  assert.ok(sec.kind === 'SECTION');
  assert.equal(sec.peek, true);
  assert.deepEqual(sec.section, { path: [1], kind: 'HEADER.FIELDS.NOT', fields: ['SUBJECT', 'FROM'] });
  assert.deepEqual(sec.partial, { origin: 5, length: 10 });
  assert.equal(sectionLabel(sec.section), '1.HEADER.FIELDS.NOT (SUBJECT FROM)');
  assert.equal(sectionLabel(parseSection('2.MIME')), '2.MIME');
  for (const bad of ['(FLAGS BOGUS)', '(ALL FLAGS)', 'BODY[MIME]', 'BODY[0]', 'BODY[]<1>', 'BODY[1.FOO]', '']) {
    assert.throws(() => parseFetchItems(bad), FetchParseError, bad);
  }
});

// ── Sections (byte-exact against the raw fixture) ────────────────────────────

test('BODY[] / HEADER / TEXT / n / n.MIME / message/rfc822 sub-sections are byte-exact', () => {
  const raw = NESTED_MESSAGE.toString('utf8');
  const blank = raw.indexOf('\r\n\r\n') + 4;
  assert.equal(section(''), raw);
  assert.equal(section('HEADER'), raw.slice(0, blank));
  assert.equal(section('TEXT'), raw.slice(blank));
  assert.equal(section('1.1'), 'Hello Bob,\r\nsee attached.');
  assert.equal(section('1.2.MIME'), 'Content-Type: text/html; charset=utf-8\r\n\r\n');
  assert.match(section('2.MIME'), /^Content-Type: application\/pdf; name="report.pdf"\r\n[\s\S]*\r\n\r\n$/);
  assert.equal(section('3.HEADER.FIELDS (SUBJECT)'), 'Subject: Original\r\n\r\n');
  assert.equal(section('3.TEXT').startsWith('--inner\r\n'), true);
  assert.equal(section('3.1'), 'Inner text');
  assert.equal(section('3.2'), 'iVBORw0KGgo=');
  assert.equal(section('HEADER.FIELDS (TO CC)'), 'To: Bob <bob@example.test>, carol@example.test\r\nCc: Team: dave@example.test, erin@example.test;\r\n\r\n');
  assert.equal(section('9'), '<NIL>');
  assert.equal(section('2.HEADER'), '<NIL>');
  // partial: origin and length in octets; origin beyond the end → empty
  const data = Buffer.from('0123456789');
  assert.equal(applyPartial(data, { origin: 2, length: 3 }).toString(), '234');
  assert.equal(applyPartial(data, { origin: 8, length: 100 }).toString(), '89');
  assert.equal(applyPartial(data, { origin: 20, length: 1 }).length, 0);
});

test('BODYSTRUCTURE of multipart/mixed(alternative, attachment, message/rfc822(mixed))', () => {
  const tree = parseMimeTree(NESTED_MESSAGE);
  const bs = str(renderBodyStructure(NESTED_MESSAGE, tree, true));
  assert.equal(bs,
    '(('
    + '("text" "plain" ("charset" "utf-8") NIL NIL "QUOTED-PRINTABLE" 25 2 NIL NIL NIL NIL)'
    + '("text" "html" ("charset" "utf-8") NIL NIL "7BIT" 34 1 NIL NIL NIL NIL)'
    + ' "alternative" ("boundary" "alt") NIL NIL NIL)'
    + '("application" "pdf" ("name" "report.pdf") NIL "The report" "BASE64" 72 NIL ("attachment" ("filename" "report.pdf")) NIL NIL)'
    + '("message" "rfc822" NIL NIL NIL "7BIT" 429 '
    + '("Mon, 02 Feb 2026 09:00:00 +0000" "Original" (("Frank" NIL "frank" "example.test")) (("Frank" NIL "frank" "example.test")) (("Frank" NIL "frank" "example.test")) ((NIL NIL "alice" "example.test")) NIL NIL NIL "<inner-1@example.test>") '
    + '(("text" "plain" ("charset" "us-ascii") NIL NIL "7BIT" 10 1 NIL NIL NIL NIL)'
    + '("image" "png" NIL "<logo@example.test>" NIL "BASE64" 12 NIL ("inline" NIL) NIL NIL) "mixed" ("boundary" "inner") NIL NIL NIL) 20'
    + ' NIL NIL NIL NIL)'
    + ' "mixed" ("boundary" "outer") NIL NIL NIL)');
  // BODY (non-extensible) omits the extension data
  const body = str(renderBodyStructure(SIMPLE_MESSAGE, parseMimeTree(SIMPLE_MESSAGE), false));
  assert.equal(body, '("text" "plain" ("charset" "us-ascii") NIL NIL "7BIT" 31 3)');
});

test('ENVELOPE from headers: groups and Cc', () => {
  const env = str(renderEnvelope(envelopeFromHeaders(parseMimeTree(NESTED_MESSAGE).headers)));
  assert.match(env, /^\("Tue, 03 Feb 2026 10:20:30 \+0000" "Quarterly report" \(\("Alice Example" NIL "alice" "example.test"\)\)/);
  assert.match(env, / \(\("Bob" NIL "bob" "example.test"\)\(NIL NIL "carol" "example.test"\)\) /);
  assert.match(env, / \(\(NIL NIL "Team" NIL\)\(NIL NIL "dave" "example.test"\)\(NIL NIL "erin" "example.test"\)\(NIL NIL NIL NIL\)\) NIL NIL "<nested-1@example.test>"\)$/);
});

test('ENVELOPE: CR/LF in subject or name never ends the response line', () => {
  // Raw header bytes with a bare CR are possible on the wire; they must become a literal.
  const fromHeaders = str(renderEnvelope({
    date: null, subject: 'x\r\n* OK [ALERT] pwned', from: '"Eve\r\nA1 OK" <eve@evil.test>', sender: null,
    replyTo: null, to: null, cc: null, bcc: null, inReplyTo: null, messageId: null,
  }));
  assert.ok(!/\r\n\* OK/.test(fromHeaders.replace(/\{\d+\}\r\n/g, '')) || /\{\d+\}\r\nx\r\n\* OK/.test(fromHeaders));
  assert.match(fromHeaders, /\{21\}\r\nx\r\n\* OK \[ALERT\] pwned/);
  assert.match(fromHeaders, /\(\(\{10\}\r\nEve\r\nA1 OK NIL "eve" "evil.test"\)\)/);
  // From the database: sanitized and RFC 2047-encoded → quoted, single line
  const fromDb = str(renderEnvelope(envelopeFromDb({
    date: new Date('2026-02-03T10:20:30Z'), subject: 'Hi\r\n* OK [ALERT] pwned', fromAddr: 'eve@evil.test',
    fromName: 'Eve\r\nA1 OK', toAddrs: ['bob@example.test'], ccAddrs: ['carol@example.test'], bccAddrs: [],
    replyTo: null, messageId: '<m@x>\r\n* BYE', inReplyTo: null,
  })));
  assert.ok(!fromDb.includes('\r') && !fromDb.includes('\n'), fromDb);
  assert.match(fromDb, /"Hi \* OK \[ALERT\] pwned"/);
  assert.match(fromDb, /\(\("Eve A1 OK" NIL "eve" "evil.test"\)\)/);
  assert.match(fromDb, /\(\(NIL NIL "carol" "example.test"\)\)/);
});

test('strings, flags and mailbox names are rendered safely', () => {
  assert.equal(str(imapString('a"b\\c')), '"a\\"b\\\\c"');
  assert.equal(str(imapString('Grüße')), '{7}\r\nGrüße');
  assert.equal(flagList(['\\Seen', '$Label', 'bad flag', 'x\r\n* BYE', '(paren']), '(\\Seen $Label)');
  assert.equal(mailboxName('Work "x"'), '"Work \\"x\\""');
  assert.equal(mailboxName('A\r\nB'), '{4}\r\nA\r\nB');
});

// ── handleFetch end to end ───────────────────────────────────────────────────

function session() {
  const out: Buffer[] = [];
  return {
    out,
    text: () => Buffer.concat(out).toString('utf8'),
    s: {
      id: 's1', state: 'SELECTED', userId: 'u1', mailboxId: 'mb1', condstoreEnabled: false,
      // v7.1.0: the session's sequence map is built from the rows of the test
      selected: {
        folderId: 'f1', folderName: 'INBOX', uidValidity: 1, readOnly: false,
        uids: rows.map((r) => r.uid).sort((a, b) => a - b),
        known: new Map(rows.map((r) => [r.uid, r.modSeq])),
        searchRes: [],
      },
      socket: { write: (d: string | Buffer) => { out.push(Buffer.isBuffer(d) ? d : Buffer.from(d)); return true; } },
    },
  };
}

const baseRow = (over: Partial<Row>): Row => ({
  id: 'm1', uid: 7, modSeq: 5n, flags: [], storagePath: null, rawSize: 0, subject: 'S', fromAddr: 'a@x.test',
  fromName: '', toAddrs: ['b@x.test'], ccAddrs: [], bccAddrs: [], replyTo: null, messageId: '<m1@x.test>',
  inReplyTo: null, date: new Date('2026-02-03T10:20:30Z'), createdAt: new Date('2026-02-03T10:20:31Z'),
  bodyText: 'legacy body', bodyHtml: '', attachments: [], ...over,
});

test('handleFetch serves the stored raw message byte-exactly and RFC822.SIZE matches', async () => {
  const { storagePath, size } = await storeRawMessage(NESTED_MESSAGE);
  rows = [baseRow({ storagePath, rawSize: size, flags: ['\\Seen'] })];
  const { s, text } = session();
  await handleFetch(s as never, 'A1', ['1', '(RFC822.SIZE BODY.PEEK[3.1] BODY.PEEK[]<0.20> BODY.PEEK[HEADER.FIELDS (SUBJECT)])'], false);
  const t = text();
  assert.match(t, new RegExp(`^\\* 1 FETCH \\(UID 7 RFC822\\.SIZE ${NESTED_MESSAGE.length} BODY\\[3\\.1\\] \\{10\\}\\r\\nInner text BODY\\[\\]<0> \\{20\\}\\r\\nReturn-Path: <alice@ BODY\\[HEADER\\.FIELDS \\(SUBJECT\\)\\] \\{31\\}\\r\\nSubject: Quarterly\\r\\n report\\r\\n\\r\\n\\)\\r\\nA1 OK`));
});

test('handleFetch: legacy row is reconstructed, persisted, and BODY[] sets \\Seen', async () => {
  rows = [baseRow({ subject: 'Hi\r\nX-Injected: 1', bodyText: 'line\r\n.dot' })];
  const { s, text } = session();
  await handleFetch(s as never, 'A2', ['7', '(RFC822.SIZE BODY[])'], true);
  const t = text();
  const size = Number(/RFC822\.SIZE (\d+)/.exec(t)?.[1]);
  const lit = /BODY\[\] \{(\d+)\}\r\n/.exec(t);
  assert.equal(size, Number(lit?.[1]));
  assert.ok(!/\r\nX-Injected: 1\r\n/.test(t), 'CR/LF in the stored subject must not create a header');
  assert.match(t, /FLAGS \(\\Seen\)/);
  assert.deepEqual(rows[0]!.flags, ['\\Seen']);
  assert.ok(rows[0]!.storagePath?.startsWith('raw/'), 'reconstruction persisted (lazy migration)');
  assert.equal(objects.get(rows[0]!.storagePath!)!.length, size);
});

test('handleFetch: missing object → NO, unknown item → BAD', async () => {
  rows = [baseRow({ storagePath: 'raw/zz/missing.eml', rawSize: 10 })];
  let sess = session();
  await handleFetch(sess.s as never, 'A3', ['1', 'BODY.PEEK[]'], false);
  assert.match(sess.text(), /^A3 NO \[UNAVAILABLE\]/);
  sess = session();
  await handleFetch(sess.s as never, 'A4', ['1', '(FLAGS FOO)'], false);
  assert.match(sess.text(), /^A4 BAD /);
});

test('handleFetch: BODYSTRUCTURE and CHANGEDSINCE', async () => {
  const { storagePath, size } = await storeRawMessage(SIMPLE_MESSAGE);
  rows = [baseRow({ storagePath, rawSize: size, modSeq: 3n }), baseRow({ id: 'm2', uid: 8, storagePath, rawSize: size, modSeq: 9n })];
  const { s, text } = session();
  await handleFetch(s as never, 'A5', ['1:*', '(BODYSTRUCTURE)', '(CHANGEDSINCE 5)'], false);
  assert.equal(text(), '* 2 FETCH (UID 8 BODYSTRUCTURE ("text" "plain" ("charset" "us-ascii") NIL NIL "7BIT" 31 3 NIL NIL NIL NIL) MODSEQ (9))\r\nA5 OK FETCH completed\r\n');
});

test('10.9.6: clearRaw drops the cached messages of a session (SELECT / UNSELECT / CLOSE / IDLE)', async () => {
  const { getRaw, clearRaw } = await import('./raw-cache.js');
  const { storagePath } = await storeRawMessage(SIMPLE_MESSAGE);
  const s = {};
  const msg = { id: 'c1', storagePath } as never;
  const first = await getRaw(s, msg);
  assert.equal(await getRaw(s, msg), first, 'cached');
  clearRaw(s);
  assert.notEqual(await getRaw(s, msg), first, 'loaded again after clearRaw');
});

test('FETCH: more than 32 body sections → BAD; responses above 2× the message + headers → NO [LIMIT]', async () => {
  const offsets = (n: number): string => `(${Array.from({ length: n }, (_, i) => `BODY.PEEK[]<${i}.99999999>`).join(' ')})`;
  assert.equal(parseFetchItems(offsets(32)).length, 32);
  assert.throws(() => parseFetchItems(offsets(33)), /Too many body sections/);

  const big = Buffer.concat([Buffer.from('Subject: big\r\n\r\n'), Buffer.alloc(200_000, 'x')]);
  const { storagePath, size } = await storeRawMessage(big);
  rows = [baseRow({ storagePath, rawSize: size })];
  let sess = session();
  await handleFetch(sess.s as never, 'A6', ['1', '(BODY.PEEK[HEADER] BODY.PEEK[TEXT] BODY.PEEK[])'], false);
  assert.match(sess.text(), /A6 OK FETCH completed\r\n$/, 'header + text + whole message (2×) is served');
  sess = session();
  await handleFetch(sess.s as never, 'A7', ['1', offsets(3)], false);
  assert.equal(sess.text(), 'A7 NO [LIMIT] FETCH response too large, request fewer body sections\r\n');

});

test('FETCH budget counts the BINARY octets sent: partial slices, not the decoded part; BINARY.SIZE nothing', async () => {
  // A 7 MB part in a ~10 MB message: three 3 MB slices plus its size stay below 2× the message.
  const MB = 1024 * 1024;
  const b64 = Buffer.alloc(7 * MB, 7).toString('base64').replace(/.{76}/g, '$&\r\n');
  const mixed = Buffer.from(`Subject: att\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64}\r\n--b--\r\n`);
  const stored = await storeRawMessage(mixed);
  rows = [baseRow({ storagePath: stored.storagePath, rawSize: stored.size })];
  const sess = session();
  await handleFetch(sess.s as never, 'A9', ['1', `(BINARY.SIZE[2] BINARY.PEEK[2]<0.${3 * MB}> BINARY.PEEK[2]<${3 * MB}.${3 * MB}> BINARY.PEEK[2]<${6 * MB}.${3 * MB}>)`], false);
  const t = sess.text();
  assert.match(t, /A9 OK FETCH completed\r\n$/);
  assert.match(t, new RegExp(`BINARY\\.SIZE\\[2\\] ${7 * MB} `));
  assert.match(t, new RegExp(`BINARY\\[2\\]<${6 * MB}> \\{${MB}\\}\\r\\n`), 'the last slice holds the remaining 1 MB');
  // 32 partials of one part: the part is decoded once per message, every slice is served
  const many = session();
  await handleFetch(many.s as never, 'A10', ['1', `(${Array.from({ length: 32 }, (_, i) => `BINARY.PEEK[2]<${i}.1>`).join(' ')})`], false);
  assert.match(many.text(), /BINARY\[2\]<31> \{1\}\r\n\x07\)\r\nA10 OK FETCH completed\r\n$/);
});

test('UID STORE 1:* on 2500 messages runs in batches of 1000 ids, one transaction each', async () => {
  rows = Array.from({ length: 2500 }, (_, i) => baseRow({ id: `s${i}`, uid: i + 1, modSeq: 1n }));
  const { s, text } = session();
  transactions = 0;
  await handleStore(s as never, 'A8', ['1:*', '+FLAGS.SILENT', '(\\Flagged)'], true);
  assert.match(text(), /A8 OK STORE completed\r\n$/);
  assert.equal(transactions, 3);
  assert.ok(rows.every((r) => r.flags.includes('\\Flagged')));
});

test('UID COPY of 2500 messages stays one transaction (atomic, RFC 9051 §6.4.7) with a timeout scaled to the size', async () => {
  rows = Array.from({ length: 2500 }, (_, i) => baseRow({ id: `c${i}`, uid: i + 1, modSeq: 1n }));
  const fake = prismaFake as unknown as Record<string, Record<string, unknown>>;
  const saved = { folder: fake['folder']!['findFirst'], create: fake['message']!['create'] };
  fake['folder']!['findFirst'] = async () => ({ id: 'f2', name: 'Archive', mailboxId: 'mb1', mailbox: { id: 'mb1', uidValidity: 9, highestModSeq: 50n } });
  fake['message']!['create'] = async (a: { data: Row }) => ({ id: `new-${a.data.uid}` });
  fake['folder']!['update'] = async () => ({ uidNext: 2501 });
  fake['mailbox']!['findUnique'] = async () => null;
  try {
    const { s, text } = session();
    transactions = 0;
    await handleCopy(s as never, 'C1', ['1:*', 'Archive'], true);
    assert.match(text(), /C1 OK \[COPYUID 9 /);
    assert.equal(transactions, 1);
    assert.equal(lastTimeout, 30_000);
  } finally {
    fake['folder']!['findFirst'] = saved.folder;
    fake['message']!['create'] = saved.create;
    delete fake['folder']!['update'];
    delete fake['mailbox']!['findUnique'];
  }
});

test('UID MOVE: a failing second batch → the moved first batch still refreshes total/unread of both folders', async () => {
  rows = Array.from({ length: 1500 }, (_, i) => baseRow({ id: `v${i}`, uid: i + 1, modSeq: 1n }));
  const fake = prismaFake as unknown as Record<string, unknown> & Record<'folder' | 'message' | 'mailbox', Record<string, unknown>>;
  const saved = { tx: fake['$transaction'], folder: fake.folder['findFirst'], create: fake.message['create'] };
  const recounted: string[][] = [];
  let batch = 0;
  fake['$transaction'] = async (arg: unknown) => {
    if (Array.isArray(arg)) return Promise.all(arg); // recountFolders: [lock, recount]
    if (++batch === 2) throw new Error('batch 2 failed');
    return (arg as (tx: unknown) => Promise<unknown>)(prismaFake);
  };
  fake['$queryRawUnsafe'] = async (_sql: string, ids: string[]) => { recounted.push(ids); return []; };
  fake['$executeRawUnsafe'] = async () => 0;
  fake.folder['findFirst'] = async () => ({ id: 'f2', name: 'Archive', mailboxId: 'mb1', mailbox: { id: 'mb1', uidValidity: 9, highestModSeq: 50n } });
  fake.folder['update'] = async () => ({ uidNext: 1501 });
  fake.mailbox['findUnique'] = async () => null;
  try {
    const { s } = session();
    await assert.rejects(handleMove(s as never, 'M1', ['1:*', 'Archive'], true), /batch 2 failed/);
    assert.deepEqual(recounted, [['f1', 'f2']]);
  } finally {
    fake['$transaction'] = saved.tx;
    fake.folder['findFirst'] = saved.folder;
    fake.message['create'] = saved.create;
    delete fake['$queryRawUnsafe'];
    delete fake['$executeRawUnsafe'];
    delete fake.folder['update'];
    delete fake.mailbox['findUnique'];
  }
});
