/**
 * 9.4 per-mailbox mail flow on the SMTP paths: port 25 RCPT TO (envelope
 * sender), DATA (every recipient refuses), local delivery ('policy' result →
 * NDR 5.7.1 from every path), admin forwarding plan (loops, bounces),
 * per-mailbox send limits on submission and the once-per-job foreign-send step.
 * Run: node --import tsx --test src/handlers/mail-flow-enforcement.test.ts  (in packages/smtp-server)
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';

type W = Record<string, unknown>;
const none = async () => null;
const user = {
  id: 'u1', email: 'bob@corp.test', displayName: 'Bob', active: true,
  quotaBytes: BigInt(100 * 1024 * 1024), usedBytes: 0n, quotaWarningBytes: null, quotaProhibitSendBytes: null,
};
const mailbox = { id: 'mb1', folders: [{ id: 'f-in', name: 'INBOX' }, { id: 'f-junk', name: 'Junk' }] };
let policyRow: W | null = null;
let created = 0;
let transportRules: W[] = [];
let itipReads = 0;
let attendeePartstat = 'NEEDS-ACTION';

(globalThis as unknown as { __prisma: unknown }).__prisma = {
  $on: () => undefined,
  smtpSettings: { findUnique: async () => ({ localDeliveryEnabled: true }) },
  domain: { findFirst: async () => ({ id: 'd1', name: 'corp.test' }) },
  user: {
    findFirst: async ({ where, include }: { where: W; include?: W }) => {
      const email = where['email'];
      const emails = (email && typeof email === 'object' ? (email as { in: string[] }).in : [String(email ?? '')]).map((e) => e.toLowerCase());
      const hit = where['id'] === 'u1' || emails.includes('bob@corp.test');
      if (!hit) return null;
      return include ? { ...user, mailbox } : { ...user };
    },
    findUnique: async ({ where }: { where: W }) => (where['id'] === 'u1' ? { ...user, mailbox: { id: 'mb1' } } : null),
  },
  sharedMailbox: { findFirst: none, findUnique: none },
  emailAlias: { findFirst: none, findMany: async () => [] },
  sharedMailboxPerm: { findMany: async () => [] },
  mailFlowPolicy: { findUnique: async ({ where }: { where: W }) => (where['userId'] === 'u1' ? policyRow : null) },
  serverSettings: { findUnique: async () => ({ quotaWarningPercent: 80, quotaProhibitSendPercent: 90, publicHostname: 'mail.corp.test' }) },
  message: { aggregate: async () => ({ _sum: { rawSize: 0 } }), create: async () => { created++; return {}; } },
  systemLog: { create: async () => ({}) },
  transportRule: { findMany: async () => transportRules },
  smimeSettings: { findUnique: none },
  blacklist: { findFirst: none },
  // finding 14: the organizer's event an attendee REPLY would update
  calendarEvent: {
    // counts the REPLY's event lookups (by UID), not the store's read-back of the written row
    findFirst: async ({ where }: { where: W }) => { if (where['uid'] !== undefined) itipReads++; return { id: 'e1', calendarId: 'c1', sequence: 0, organizer: 'mailto:bob@corp.test', icalData: null, updatedAt: new Date(0), attendees: [{ email: 'carol@ext.test', partstat: attendeePartstat }] }; },
    updateMany: async ({ data }: { data: { attendees: Array<{ partstat: string }> } }) => { attendeePartstat = data.attendees[0]!.partstat; return { count: 1 }; },
  },
};

{
  const db = (globalThis as unknown as { __prisma: W }).__prisma;
  db['$transaction'] = async (fn: (tx: unknown) => unknown) => fn(db);
}

const storage = await import('@coremail/storage');
const { inboundHandlers, refusalForAllRecipients } = await import('../inbound/handler.js');
const { submissionLimitReply } = await import('../submission/handler.js');
const { storeInboundMessage, toLocalOutcome } = await import('./message.js');
const { planAdminForward, forwardSource, inboxRuleForwardOpts, enqueueRuleForward, loopSafeRuleForwards, ownReceivedCount, forwardLoopsThroughUs, MAX_OWN_HOPS_FOR_FORWARD } = await import('./rule-forward.js');
const { outcomesByOriginal, ledgerEntry, ledgerOutcome } = await import('./delivery.js');
const { notifyLocalOutcomes } = await import('./local-notify.js');
const { deliverOutboundJob, runForeignSendOnce } = await import('../outbound/queue.js');
const { policyRefusedDsn, bouncePolicyLocal, POLICY_REFUSED_DIAGNOSTIC } = await import('./local-delivery.js');

beforeEach(() => {
  policyRow = null;
  created = 0;
  transportRules = [];
  storage.resetQuotaCache();
});

const authUser = { id: 'u1', email: 'bob@corp.test' };

test('port 25 RCPT TO: reject-from / accept-only-from refuse the envelope sender with 550 5.7.1', async () => {
  assert.equal(await inboundHandlers.onRcptTo('bob@corp.test', 'x@ext.test', authUser), null, 'no policy → accepted');
  policyRow = { rejectFrom: ['ext.test'] };
  assert.match(String(await inboundHandlers.onRcptTo('bob@corp.test', 'x@ext.test', authUser)), /^550 5\.7\.1 /);
  assert.equal(await inboundHandlers.onRcptTo('bob@corp.test', 'x@other.test', authUser), null);
  policyRow = { acceptFrom: ['partner.test'] };
  assert.match(String(await inboundHandlers.onRcptTo('bob@corp.test', 'x@ext.test', authUser)), /^550 5\.7\.1 /);
  assert.equal(await inboundHandlers.onRcptTo('bob@corp.test', '', authUser), null, 'null sender: judged at DATA with the header From:');
  assert.equal(await inboundHandlers.onRcptTo('bob@corp.test', 'a@partner.test', authUser), null);
});

test('local delivery: a refused sender (header From:) or an oversized message is not stored → "policy"', async () => {
  const raw = Buffer.from('From: spoof@evil.test\r\nTo: bob@corp.test\r\nSubject: s\r\n\r\nbody\r\n');
  policyRow = { rejectFrom: ['evil.test'] };
  assert.equal(await storeInboundMessage(raw, { fromAddr: 'ok@ext.test', rcptTo: 'bob@corp.test', toJunk: false }), 'policy');
  policyRow = { maxReceiveSizeMb: 1 };
  const big = Buffer.concat([raw, Buffer.alloc(1024 * 1024 + 10, 0x61)]);
  assert.equal(await storeInboundMessage(big, { fromAddr: 'ok@ext.test', rcptTo: 'bob@corp.test', toJunk: false }), 'policy');
  assert.equal(created, 0, 'nothing written');
  assert.equal(toLocalOutcome('policy'), 'policy');
  assert.equal(toLocalOutcome('stored'), 'delivered');
  assert.equal(toLocalOutcome(undefined), 'delivered');
});

// Audit: a transport-rule reject (or quarantine) returned 'stored' and counted as
// delivered — a NOTIFY=SUCCESS sender got a "delivered" DSN for a dropped message.
test('a transport-rule reject is not delivered: no success DSN and no NDR', async () => {
  transportRules = [{ id: 'r1', name: 'block', conditions: [], actions: [{ type: 'reject', value: '' }], priority: 0, enabled: true }];
  const raw = Buffer.from('From: x@ext.test\r\nTo: bob@corp.test\r\nSubject: s\r\n\r\nbody\r\n');
  const result = await storeInboundMessage(raw, { fromAddr: '', rcptTo: 'bob@corp.test', toJunk: false });
  assert.equal(created, 0, 'nothing written');
  const outcome = toLocalOutcome(result);
  assert.notEqual(outcome, 'delivered');
  const outcomes = new Map([['bob@corp.test', outcome]]);
  assert.equal(ledgerOutcome(new Set([ledgerEntry('bob@corp.test', outcome)]), 'bob@corp.test'), outcome, 'a retry does not run the rule again');
  const sent: string[] = [];
  const record = (kind: string) => (async () => { sent.push(kind); return []; }) as never;
  await notifyLocalOutcomes({
    from: 'alice@corp.test', originals: ['bob@corp.test'], origins: new Map(), outcomes,
    dsn: { rcpts: { 'bob@corp.test': { notify: ['SUCCESS'] } } }, hostname: 'mx', deliveredRaw: raw, ndrRaw: raw,
  }, { successDsn: record('success'), bounceUnknown: record('unknown'), bounceQuota: record('quota'), bouncePolicy: record('policy') });
  assert.deepEqual(sent, []);

  // the outbound worker's local delivery (webmail, rule forwards, quarantine release)
  type Deps = Parameters<typeof deliverOutboundJob>[2];
  type Job = Parameters<typeof deliverOutboundJob>[0];
  const bounces: unknown[] = [];
  const deps: Deps = {
    isLocalAddress: async (a) => a.endsWith('@corp.test'),
    expand: async (a) => a,
    storeLocal: async (_raw, _from, rcpt) => (rcpt === 'bob@corp.test' ? 'withheld' : 'stored'),
    resolveDkim: async () => ({}),
    relay: async () => ({ delivered: [], failures: [] }),
    bounce: async (o) => { bounces.push(o); },
    hostname: async () => 'mail.corp.test',
  };
  const j: Job = {
    id: 'j-withheld', data: { messageId: 'm2', from: 'alice@corp.test', to: ['bob@corp.test', 'eve@corp.test'], rawMessage: '' },
    attemptsMade: 0, opts: { attempts: 5 }, updateData: async (d) => { j.data = d; },
  };
  await deliverOutboundJob(j, Buffer.from('Subject: hi\r\n\r\nx'), deps);
  assert.deepEqual(bounces, [], 'no NDR from the worker');
  assert.deepEqual(j.data.deliveredRcpts, ['eve@corp.test'], 'bob is not counted as delivered');
  assert.deepEqual(j.data.bouncedRcpts, ['bob@corp.test'], 'bob is done (no retry, no give-up NDR)');
});

// Audit finding 14: the iTIP REPLY updated the attendee before the transport rules
// could reject (or quarantine) the message.
test('a calendar REPLY rejected by a transport rule does not change the attendee status', async () => {
  const db = (globalThis as unknown as { __prisma: Record<string, W> }).__prisma;
  const domainLookup = db['domain']!['findFirst'];
  db['domain']!['findFirst'] = none; // external sender: the reject sends no DSN (backscatter guard)
  const objects = new Map<string, Buffer>();
  (globalThis as unknown as { __objectStore: unknown }).__objectStore = {
    driver: 'memory', location: 'memory', exists: async (k: string) => objects.has(k),
    get: async (k: string) => objects.get(k) ?? Buffer.alloc(0), put: async (k: string, b: Buffer) => { objects.set(k, b); },
  };
  const reply = Buffer.from([
    'From: carol@ext.test', 'To: bob@corp.test', 'Subject: Accepted', 'MIME-Version: 1.0',
    'Content-Type: text/calendar; method=REPLY; charset=utf-8', '',
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REPLY', 'BEGIN:VEVENT', 'UID:ev1', 'SEQUENCE:0',
    'DTSTAMP:20261202T100000Z', 'ORGANIZER:mailto:bob@corp.test',
    'ATTENDEE;PARTSTAT=ACCEPTED:mailto:carol@ext.test', 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n'));
  const opts = { fromAddr: 'carol@ext.test', rcptTo: 'bob@corp.test', toJunk: false, senderAuth: { verifiedDomains: ['ext.test'] } };
  itipReads = 0;
  attendeePartstat = 'NEEDS-ACTION';
  try {
    transportRules = [{ id: 'r1', name: 'block', conditions: [], actions: [{ type: 'reject', value: '' }], priority: 0, enabled: true }];
    assert.equal(await storeInboundMessage(reply, opts), 'withheld');
    assert.equal(itipReads, 0, 'the event is not even read');
    assert.equal(attendeePartstat, 'NEEDS-ACTION');

    // control: the same REPLY without the rule updates the attendee (the store after it is not faked here)
    transportRules = [];
    await storeInboundMessage(reply, opts).catch(() => undefined);
    assert.equal(itipReads, 1);
    assert.equal(attendeePartstat, 'ACCEPTED');

    // 12.7.1: a failing calendar never stops the mail — the delivery gets exactly as far as with a working one
    const reached = () => storeInboundMessage(reply, opts).then(String, (e: Error) => e.message);
    const working = await reached();
    const lookup = db['calendarEvent']!['findFirst'];
    let failed = 0;
    db['calendarEvent']!['findFirst'] = async () => { failed++; throw new Error('calendar down'); };
    try { assert.equal(await reached(), working); } finally { db['calendarEvent']!['findFirst'] = lookup; }
    assert.equal(failed, 1);
  } finally {
    db['domain']!['findFirst'] = domainLookup;
    delete (globalThis as unknown as { __objectStore?: unknown }).__objectStore;
  }
});

// 12.7.1: the event never vanishes without a mail the user sees
test('a calendar CANCEL that ends in Junk, Trash or nowhere leaves the event alone', async () => {
  const db = (globalThis as unknown as { __prisma: Record<string, W> }).__prisma;
  const g = globalThis as unknown as { __objectStore?: unknown; __authRedis?: unknown };
  const objects = new Map<string, Buffer>();
  g.__objectStore = {
    driver: 'memory', location: 'memory', exists: async (k: string) => objects.has(k),
    get: async (k: string) => objects.get(k) ?? Buffer.alloc(0), put: async (k: string, b: Buffer) => { objects.set(k, b); },
  };
  g.__authRedis = { get: none, setex: none };
  const vevent = ['BEGIN:VEVENT', 'UID:ev1', 'SEQUENCE:0', 'DTSTAMP:20261202T100000Z', 'DTSTART:20270111T100000Z', 'DTEND:20270111T110000Z',
    'ORGANIZER:mailto:carol@ext.test', 'ATTENDEE:mailto:bob@corp.test', 'END:VEVENT', 'END:VCALENDAR', ''];
  const cancel = Buffer.from(['From: carol@ext.test', 'To: bob@corp.test', 'Subject: Abgesagt', 'MIME-Version: 1.0', 'Content-Type: text/calendar; method=CANCEL', '',
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:CANCEL', ...vevent].join('\r\n'));
  const event = { id: 'e1', calendarId: 'c1', uid: 'ev1', classification: 'PUBLIC', sequence: 0, organizer: 'carol@ext.test', updatedAt: new Date(0), icalData: ['BEGIN:VCALENDAR', 'VERSION:2.0', ...vevent].join('\r\n') };
  let removed = 0;
  let inboxRules: W[] = [];
  const before = { ...db };
  const folders = mailbox.folders;
  db['calendarEvent'] = { findFirst: async () => ({ ...event }), deleteMany: async () => { removed++; return { count: 1 }; } };
  db['calendar'] = { findMany: async () => [] };
  db['calendarShare'] = { findMany: async () => [] };
  db['davTombstone'] = { createMany: async () => ({ count: 1 }), deleteMany: async () => ({ count: 0 }) };
  db['mailRule'] = { findMany: async () => inboxRules };
  mailbox.folders = [...folders, { id: 'f-trash', name: 'Trash' }];
  const opts = { fromAddr: 'carol@ext.test', rcptTo: 'bob@corp.test', toJunk: false, senderAuth: { verifiedDomains: ['ext.test'] } };
  // the store after it is not faked here
  const removes = async (over: object = {}): Promise<number> => { removed = 0; await storeInboundMessage(cancel, { ...opts, ...over }).catch(() => undefined); return removed; };
  const rule = (type: string): W[] => [{ id: 'r', name: 'r', enabled: true, priority: 0, matchAll: true, conditions: [], exceptions: [], actions: [{ type }], stopProcessing: false }];
  try {
    assert.equal(await removes({ toJunk: true }), 0, 'Junk');
    for (const type of ['markJunk', 'delete', 'hardDelete']) { inboxRules = rule(type); assert.equal(await removes(), 0, type); }
    inboxRules = rule('markRead');
    assert.equal(await removes(), 1, 'another rule');
    inboxRules = [];
    assert.equal(await removes(), 1, 'control: the inbox');
  } finally {
    for (const k of Object.keys(db)) if (!(k in before)) delete db[k];
    Object.assign(db, before);
    mailbox.folders = folders;
    delete g.__objectStore;
    delete g.__authRedis;
  }
});

test('DATA: refused only when EVERY local recipient refuses and there is no external one', async () => {
  const facts = { envelopeFrom: 'x@ext.test', headerFrom: 'x@ext.test', sizeBytes: 10 };
  const refusing = { policy: storage.mailFlowFromRow({ rejectFrom: ['ext.test'] }) };
  const open = { policy: storage.mailFlowFromRow(null) };
  const lookup = async (r: string) => (r.startsWith('no') ? refusing : r.startsWith('postmaster') ? null : open);
  assert.equal(await refusalForAllRecipients(['no1@corp.test', 'no2@corp.test'], [], facts, lookup), storage.SENDER_REFUSED_REPLY);
  assert.equal(await refusalForAllRecipients(['no1@corp.test', 'yes@corp.test'], [], facts, lookup), null, 'one accepts → NDR path');
  assert.equal(await refusalForAllRecipients(['no1@corp.test'], ['x@ext2.test'], facts, lookup), null, 'external targets are delivered');
  assert.equal(await refusalForAllRecipients(['postmaster@corp.test'], [], facts, lookup), null, 'a target without a policy-bearing mailbox accepts');
  assert.equal(await refusalForAllRecipients([], [], facts, lookup), null);
});

test('delivery ledger + reports: "policy" outcomes survive a retry and are reported under the alias', () => {
  const entries = new Set([ledgerEntry('bob@corp.test', 'policy')]);
  assert.equal(ledgerOutcome(entries, 'bob@corp.test'), 'policy');
  const origins = new Map([['bob@corp.test', ['sales@corp.test']]]);
  const r = outcomesByOriginal(origins, new Map([['bob@corp.test', 'policy' as const]]));
  assert.deepEqual(r.policy, ['sales@corp.test']);
});

test('outbound worker: a "policy" local recipient gets one 5.7.1 NDR, never for a null sender', async () => {
  type Deps = Parameters<typeof deliverOutboundJob>[2];
  type Job = Parameters<typeof deliverOutboundJob>[0];
  const bounces: Array<{ recipients: Array<{ status: string; diagnostic: string }> }> = [];
  const deps: Deps = {
    isLocalAddress: async (a) => a.endsWith('@corp.test'),
    expand: async (a) => a,
    storeLocal: async (_raw, _from, rcpt) => (rcpt === 'bob@corp.test' ? 'policy' : 'stored'),
    resolveDkim: async () => ({}),
    relay: async () => ({ delivered: [], failures: [] }),
    bounce: async (o) => { bounces.push(o as never); },
    hostname: async () => 'mail.corp.test',
  };
  const j: Job = {
    id: 'j1', data: { messageId: 'm1', from: 'alice@corp.test', to: ['bob@corp.test', 'eve@corp.test'], rawMessage: '' },
    attemptsMade: 0, opts: { attempts: 5 }, updateData: async (d) => { j.data = d; },
  };
  await deliverOutboundJob(j, Buffer.from('Subject: hi\r\n\r\nx'), deps);
  assert.equal(bounces.length, 1);
  assert.deepEqual(bounces[0]!.recipients.map((r) => [r.status, r.diagnostic]), [['5.7.1', POLICY_REFUSED_DIAGNOSTIC]]);
  assert.deepEqual(j.data.bouncedRcpts, ['bob@corp.test']);
  assert.deepEqual(j.data.deliveredRcpts, ['eve@corp.test']);

  const dsn = policyRefusedDsn(Buffer.from('Subject: Hi\r\n\r\nx'), 'a@x.test', ['bob@corp.test'], 'h', true);
  assert.equal(dsn.smtpCode, 550);
  const sent: unknown[] = [];
  await bouncePolicyLocal(Buffer.from('x'), '', ['bob@corp.test'], { bounce: async (o) => { sent.push(o); } });
  assert.equal(sent.length, 0, 'no bounce of a bounce');
});

test('admin forwarding plan: forward + keep copy, forward only, loop protection and bounces stay local', () => {
  assert.equal(planAdminForward({ forwardTo: null, forwardKeepCopy: true }, { envelopeFrom: 'a@x.test', alreadyForwarded: false }), 'none');
  assert.deepEqual(planAdminForward({ forwardTo: 'b@y.test', forwardKeepCopy: true }, { envelopeFrom: 'a@x.test', alreadyForwarded: false }), { to: 'b@y.test', keepCopy: true });
  assert.deepEqual(planAdminForward({ forwardTo: 'b@y.test', forwardKeepCopy: false }, { envelopeFrom: 'a@x.test', alreadyForwarded: false }), { to: 'b@y.test', keepCopy: false });
  assert.equal(planAdminForward({ forwardTo: 'b@y.test', forwardKeepCopy: false }, { envelopeFrom: 'a@x.test', alreadyForwarded: true }), 'skipped-loop', 'already forwarded → kept locally');
  assert.equal(planAdminForward({ forwardTo: 'b@y.test', forwardKeepCopy: false }, { envelopeFrom: '', alreadyForwarded: false }), 'skipped-loop', 'null sender → kept locally');
});

test('inbox-rule forwards: bounces and automatic mail keep only redirects (no forward loop)', () => {
  const rules = [{ address: 'a@typo.test', mode: 'forward' as const }, { address: 'b@y.test', mode: 'redirect' as const }];
  const plain = Buffer.from('From: x@y.test\r\nSubject: hi\r\n\r\nbody');
  const auto = Buffer.from('From: x@y.test\r\nAuto-Submitted: auto-replied\r\n\r\nbody');
  const autoNo = Buffer.from('From: x@y.test\r\nAuto-Submitted: no\r\n\r\nbody');
  assert.deepEqual(loopSafeRuleForwards(rules, { envelopeFrom: 'x@y.test', rawBuffer: plain }), { forwards: rules, dropped: 0 });
  assert.deepEqual(loopSafeRuleForwards(rules, { envelopeFrom: '', rawBuffer: plain }), { forwards: [rules[1]], dropped: 1 }, 'our own NDR (null sender) is not forwarded again');
  assert.deepEqual(loopSafeRuleForwards(rules, { envelopeFrom: 'x@y.test', rawBuffer: auto }), { forwards: [rules[1]], dropped: 1 });
  assert.equal(loopSafeRuleForwards(rules, { envelopeFrom: 'x@y.test', rawBuffer: autoNo }).dropped, 0);
  const bodyOnly = Buffer.from('From: x@y.test\r\n\r\nAuto-Submitted: auto-replied');
  assert.equal(loopSafeRuleForwards(rules, { envelopeFrom: 'x@y.test', rawBuffer: bodyOnly }).dropped, 0, 'only the top-level header counts');
});

// Audit finding 17: the loop header is stripped on receipt, so a forward to a foreign
// server that forwards back ping-ponged until the hop limit.
test('forwards stop after more than 3 Received fields of this server (loop through a foreign server)', async () => {
  const ours = (n: number) => `Received: from ext.test ([192.0.2.${n}])\r\n\tby MAIL.corp.test (CoreMail) with ESMTPS id A${n}; Mon, 1 Dec 2026 10:00:00 +0000\r\n`;
  const theirs = 'Received: from mail.corp.test by mx.ext.test with ESMTP; Mon, 1 Dec 2026 10:00:00 +0000\r\n';
  const msg = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => ours(i) + theirs).join('') + 'From: x@ext.test\r\nSubject: s\r\n\r\nReceived: by mail.corp.test in the body\r\n');
  assert.equal(ownReceivedCount(msg(4), ['mail.corp.test']), 4, 'folded "by" clause, host case-insensitive, foreign stamps and body ignored');
  assert.equal(ownReceivedCount(msg(4), ['corp.test']), 0, 'exact host name only');
  assert.equal(ownReceivedCount(msg(4), []), 0);
  assert.equal(MAX_OWN_HOPS_FOR_FORWARD, 3);
  // publicHostname of the ServerSettings fake = mail.corp.test
  assert.equal(await forwardLoopsThroughUs(msg(3)), false, 'three passes: still forwarded');
  assert.equal(await forwardLoopsThroughUs(msg(4)), true);
  const rules = [{ address: 'a@ext.test', mode: 'forward' as const }, { address: 'b@ext.test', mode: 'redirect' as const }];
  assert.deepEqual(loopSafeRuleForwards(rules, { envelopeFrom: 'x@ext.test', rawBuffer: msg(4), ownHopLoop: true }), { forwards: [], dropped: 2 },
    'redirects stop too; dropped > 0 keeps the local copy');
  assert.equal(planAdminForward({ forwardTo: 'b@y.test', forwardKeepCopy: false }, { envelopeFrom: 'x@ext.test', alreadyForwarded: await forwardLoopsThroughUs(msg(4)) }), 'skipped-loop', 'admin forwarding: kept locally');
});

test('submission send limits: size → 552 5.3.4, recipients → 550 5.5.3, within limits → null', () => {
  assert.equal(submissionLimitReply({ ok: true }), null);
  assert.match(String(submissionLimitReply({ ok: false, kind: 'size', limit: 5 * 1024 * 1024 })), /^552 5\.3\.4 .*\(5 MB\)/);
  assert.match(String(submissionLimitReply({ ok: false, kind: 'recipients', limit: 3 })), /^550 5\.5\.3 .*max 3/);
});

test('foreign-send step runs once per job and only for marked jobs with a sender', async () => {
  const runs: unknown[] = [];
  const run = async (i: unknown) => { runs.push(i); return null; };
  const job = { data: { messageId: 'm', from: 'a@x.test', to: ['b@y.test'], senderUserId: 'u1', foreignSendSource: 'webmail' as const }, updateData: async (d: never) => { job.data = d; } };
  assert.equal(await runForeignSendOnce(job, Buffer.from('x'), run), true);
  assert.equal(await runForeignSendOnce(job, Buffer.from('x'), run), false, 'a retry does not repeat it');
  assert.equal(runs.length, 1);
  assert.deepEqual((runs[0] as { source: string; userId: string }), { userId: 'u1', raw: Buffer.from('x'), source: 'webmail' });
  const auditOnly = {
    data: { messageId: 'm', from: 'a@x.test', to: ['b@y.test'], senderUserId: 'u1', foreignSendSource: 'jmap' as const, foreignSendAuditOnly: true },
    updateData: async (d: never) => { auditOnly.data = d; },
  };
  assert.equal(await runForeignSendOnce(auditOnly, Buffer.from('x'), run), true);
  assert.deepEqual(runs[1], { userId: 'u1', raw: Buffer.from('x'), source: 'jmap', sentCopy: false }, 'JMAP Shared Mailbox account: audit only');
  const unmarked = { data: { messageId: 'm', from: 'a@x.test', to: ['b@y.test'], senderUserId: 'u1' }, updateData: async () => undefined };
  assert.equal(await runForeignSendOnce(unmarked, Buffer.from('x'), run), false);
});

test('NDRs and dead-letter notices of this server reach a mailbox with accept-only-from / a receive limit', async () => {
  const ndr = Buffer.from('From: Mail Delivery System <mailer-daemon@mail.corp.test>\r\nTo: bob@corp.test\r\nSubject: Undelivered\r\n\r\nx\r\n');
  policyRow = { acceptFrom: ['partner.test'] };
  assert.equal(await storeInboundMessage(ndr, { fromAddr: '', rcptTo: 'bob@corp.test', toJunk: false }), 'policy', 'an outside bounce is judged by its From:');
  const own = await storeInboundMessage(ndr, { fromAddr: '', rcptTo: 'bob@corp.test', toJunk: false, systemNotice: true }).catch(() => 'past-the-policy-check');
  assert.notEqual(own, 'policy', 'our own notice passes the sender list');
});

test('forward source (admin forwarding + inbox rules): the S/MIME plaintext never leaves — the received message with header edits instead', () => {
  const received = Buffer.from('From: a@x.test\r\nSubject: secret\r\nContent-Type: application/pkcs7-mime\r\n\r\nMIAGCSqG\r\n');
  const stored = Buffer.from('From: a@x.test\r\nSubject: secret\r\n\r\nplain text\r\n');
  assert.equal(forwardSource(stored, received, false, null), stored, 'not decrypted → as stored');
  assert.equal(forwardSource(stored, received, true, null), received, 'decrypted → as received');
  const edits = {
    headerAdds: [{ name: 'X-Tag', value: 'ext' }], headerRemoves: [], subjectPrefix: '[EXT] ', subjectSuffix: '',
    disclaimerHtml: '<p>disclaimer</p>',
  } as unknown as Parameters<typeof forwardSource>[3];
  const out = forwardSource(stored, received, true, edits).toString();
  assert.match(out, /^Subject: \[EXT\] secret/m);
  assert.match(out, /^X-Tag: ext/m);
  assert.doesNotMatch(out, /plain text|disclaimer/, 'neither plaintext nor a disclaimer in the encrypted body');
  assert.match(out, /MIAGCSqG/);
});

test('admin forwarding of a Shared Mailbox: envelope = the box, no senderUserId (the id is no user)', async () => {
  const jobs: Array<Record<string, unknown>> = [];
  const deps = { claim: async () => true, release: async () => undefined, enqueue: async (j: unknown) => { jobs.push(j as Record<string, unknown>); } };
  const raw = Buffer.from('From: a@x.test\r\nSubject: s\r\n\r\nx\r\n');
  await enqueueRuleForward({ rawBuffer: raw, toAddress: 'boss@ext.test', forwardingUser: { id: 'sm1', email: 'team@corp.test', shared: true }, mode: 'forward', originalFrom: 'a@x.test' }, deps);
  await enqueueRuleForward({ rawBuffer: raw, toAddress: 'boss@ext.test', forwardingUser: { id: 'u1', email: 'bob@corp.test' }, mode: 'forward', originalFrom: 'a@x.test' }, deps);
  assert.equal(jobs[0]!['from'], 'team@corp.test');
  assert.equal('senderUserId' in jobs[0]!, false);
  assert.equal(jobs[1]!['from'], 'bob@corp.test');
  assert.equal(jobs[1]!['senderUserId'], 'u1');
});

test('9.4 review: inbox-rule forwards and redirects of a decrypted S/MIME message send the encrypted original', async () => {
  const received = Buffer.from('From: a@x.test\r\nSubject: secret\r\nContent-Type: application/pkcs7-mime; smime-type=enveloped-data\r\n\r\nMIAGCSqG\r\n');
  const stored = Buffer.from('From: a@x.test\r\nSubject: secret\r\n\r\nplain text\r\n');
  const source = forwardSource(stored, received, true, null);
  const requests = inboxRuleForwardOpts(
    [{ address: 'home@ext.test', mode: 'forward' }, { address: 'list@ext.test', mode: 'redirect' }],
    { source, user: { id: 'u1', email: 'bob@corp.test' }, originalFrom: 'a@x.test', dedupKey: 'k1', recipient: 'bob@corp.test' },
  );
  assert.equal(requests.length, 2);
  const jobs: Array<Record<string, unknown>> = [];
  const deps = { claim: async () => true, release: async () => undefined, enqueue: async (j: unknown) => { jobs.push(j as Record<string, unknown>); } };
  for (const r of requests) await enqueueRuleForward(r, deps);
  for (const job of jobs) {
    const sent = Buffer.from(String(job['rawMessage']), 'base64').toString();
    assert.doesNotMatch(sent, /plain text/, 'the decrypted plaintext never leaves');
    assert.match(sent, /MIAGCSqG/);
    assert.equal(job['ruleForward'], true, 'marked as rule forward (its local delivery keeps the loop header)');
  }
  assert.equal(jobs[1]!['ruleRedirect'], true);
  assert.equal(jobs[1]!['from'], 'a@x.test', 'redirect keeps the original envelope sender');
});

test('10.5 review: inbox-rule forwards count against the user\'s send rate; over the limit they are skipped (claim released)', async () => {
  const raw = Buffer.from('From: a@x.test\r\nSubject: s\r\n\r\nx\r\n');
  const jobs: unknown[] = [];
  const released: string[] = [];
  const rates: Array<{ userId: string; recipients: number; protocol: string }> = [];
  let budget = 1;
  const deps = {
    claim: async () => true,
    release: async (k: string) => { released.push(k); },
    enqueue: async (j: unknown) => { jobs.push(j); },
    consumeRate: async (req: { userId: string; recipients: number; protocol: 'rule' }) => {
      rates.push(req);
      return budget-- > 0 ? { allowed: true as const } : { allowed: false as const, reason: 'messages' as const, limit: 1, retryAfterSec: 60 };
    },
  };
  const requests = inboxRuleForwardOpts(
    [{ address: 'one@ext.test', mode: 'forward' }, { address: 'two@ext.test', mode: 'redirect' }],
    { source: raw, user: { id: 'u1', email: 'bob@corp.test' }, originalFrom: 'a@x.test', dedupKey: 'k9', recipient: 'bob@corp.test' },
  );
  const statuses = [];
  for (const r of requests) statuses.push(await enqueueRuleForward(r, deps));
  assert.deepEqual(statuses, ['queued', 'rate-limited']);
  assert.equal(jobs.length, 1);
  assert.deepEqual(rates.map((r) => [r.userId, r.recipients, r.protocol]), [['u1', 1, 'rule'], ['u1', 1, 'rule']]);
  assert.equal(released.length, 1, 'a skipped forward releases its dedup claim');
  // the admin forwarding (MailFlowPolicy) is no account action: not counted
  rates.length = 0;
  assert.equal(await enqueueRuleForward({ rawBuffer: raw, toAddress: 'boss@ext.test', forwardingUser: { id: 'u1', email: 'bob@corp.test' }, mode: 'forward', originalFrom: 'a@x.test' }, deps), 'queued');
  assert.equal(rates.length, 0);
});

test('9.4 review IDN: RCPT TO refuses a sender in either spelling of an internationalized reject-from entry', async () => {
  policyRow = { rejectFrom: ['bücher.example'] };
  assert.match(String(await inboundHandlers.onRcptTo('bob@corp.test', 'x@xn--bcher-kva.example', authUser)), /^550 5\.7\.1 /);
  policyRow = { rejectFrom: ['xn--bcher-kva.example'] };
  assert.match(String(await inboundHandlers.onRcptTo('bob@corp.test', 'x@Bücher.Example', authUser)), /^550 5\.7\.1 /);
  policyRow = { acceptFrom: ['partner@bücher.example'] };
  assert.equal(await inboundHandlers.onRcptTo('bob@corp.test', 'partner@xn--bcher-kva.example', authUser), null);
});
