/**
 * 10.13.0 log forwarding: syslog framing, redaction (stable HMAC, subject off),
 * ECS document, audit row mapping, the bounded queue (drop-oldest counter, retry
 * with backoff), settings validation, the forwarder's routing and the status read.
 * Run: node --import tsx --test src/log-forwarding/log-forwarding.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
delete process.env['MFA_ENCRYPTION_KEY'];
(globalThis as Record<string, unknown>)['__prisma'] ??= { $on: () => undefined };

const contract = await import('./index.js');
const ecs = await import('./ecs.js');
const tr = await import('./transports.js');
const q = await import('./queue.js');
const st = await import('./settings.js');
const fwd = await import('./forwarder.js');

const ctx = { service: 'smtp-server', host: 'mx1', version: '10.13.0' };
const KEY = Buffer.alloc(32, 7);
const at = new Date('2026-12-18T10:00:00.000Z');

// ─── syslog framing ──────────────────────────────────────────────────────────

test('syslog frame: octet count in bytes (umlauts), RFC 5424 header, PRI', () => {
  const doc = ecs.buildEcsDoc({ category: 'audit', action: 'x', at, fields: { message: 'Größe überprüft' } }, ctx, { addresses: 'clear', subject: true }, null);
  const frame = tr.syslogFrame(doc, 'audit', tr.syslogSeverity('failure'), { facility: 13, appName: 'core mail', hostname: 'mx1', procId: '42' });
  const sp = frame.indexOf(' ');
  const len = Number(frame.slice(0, sp));
  const msg = frame.slice(sp + 1);
  assert.equal(len, Buffer.byteLength(msg, 'utf8'));
  assert.ok(len > msg.length, 'byte length differs from character length for umlauts');
  assert.ok(msg.startsWith('<108>1 2026-12-18T10:00:00.000Z mx1 coremail 42 audit - {'), msg.slice(0, 80)); // 13*8+4, space stripped
  assert.deepEqual(JSON.parse(msg.slice(msg.indexOf('{'))), doc);
});

test('syslog frame: header fields are limited and never empty', () => {
  const doc = ecs.buildEcsDoc({ category: 'mailflow', action: 'x', at, fields: {} }, ctx, { addresses: 'clear', subject: true }, null);
  const frame = tr.syslogFrame(doc, 'mailflow', 6, { facility: 16, appName: 'a'.repeat(80), hostname: '', procId: '1' });
  const parts = frame.split(' ');
  assert.equal(parts[1], '<134>1');
  assert.equal(parts[3], '-'); // empty hostname
  assert.equal(parts[4]!.length, 48);
});

// ─── redaction / ECS ─────────────────────────────────────────────────────────

test('hmac redaction: stable per address (case/space-insensitive), everywhere in the document', () => {
  const r = { addresses: 'hmac' as const, subject: true };
  const a = ecs.redactValue({ user: { email: 'Alice@Example.org' }, list: 'Bob <bob@example.org>, alice@example.org ' }, r, KEY) as Record<string, any>;
  const h = ecs.hmacAddress('alice@example.org', KEY);
  assert.match(h, /^hmac:[0-9a-f]{32}$/);
  assert.equal(a['user'].email, h);
  assert.equal(a['list'], `Bob <${ecs.hmacAddress('bob@example.org', KEY)}>, ${h} `);
  assert.notEqual(ecs.hmacAddress('bob@example.org', KEY), h);
  assert.notEqual(ecs.hmacAddress('alice@example.org', Buffer.alloc(32, 8)), h, 'another key gives other values');
});

test('redaction: message ids exempt, subject dropped when off, no key → [redacted], clear untouched', () => {
  const v = { email: { message_id: '<abc@mx.example.org>', subject: 'Hallo', to: { address: ['x@y.de'] } } };
  const off = ecs.redactValue(v, { addresses: 'hmac', subject: false }, null) as any;
  assert.equal(off.email.message_id, '<abc@mx.example.org>');
  assert.equal('subject' in off.email, false);
  assert.deepEqual(off.email.to.address, [ecs.REDACTED_ADDRESS]);
  assert.equal(ecs.redactValue(v, { addresses: 'clear', subject: true }, KEY), v);
  const keep = ecs.redactValue(v, { addresses: 'clear', subject: false }, KEY) as any;
  assert.equal(keep.email.to.address[0], 'x@y.de');
  assert.equal('subject' in keep.email, false);
});

test('ECS document: core fields win over event fields; dataset from the category', () => {
  const doc = ecs.buildEcsDoc({
    category: 'security', action: 'smtp.rcpt.rejected', outcome: 'failure', at,
    fields: { event: { action: 'spoofed', reason: 'dnsbl' }, service: { name: 'fake' }, source: { ip: '192.0.2.1' } },
  }, ctx, { addresses: 'clear', subject: true }, null) as any;
  assert.equal(doc['@timestamp'], at.toISOString());
  assert.deepEqual(doc.event, { action: 'smtp.rcpt.rejected', reason: 'dnsbl', category: 'security', outcome: 'failure', dataset: 'coremail.security' });
  assert.equal(doc.service.name, 'smtp-server');
  assert.equal(doc.host.name, 'mx1');
  assert.deepEqual(doc.observer, { vendor: 'CoreMail', product: 'CoreMail', version: '10.13.0' });
  assert.equal(doc.source.ip, '192.0.2.1');
});

test('audit row → log event: actor, request id, target, outcome', () => {
  const e = ecs.auditRowToLogEvent({
    action: 'mailboxes.delete', actorId: 'u1', actorEmail: 'admin@example.org', targetType: 'mailboxes', targetId: 'm1',
    ipAddress: '198.51.100.2', userAgent: 'curl', requestId: 'req-12345678', success: false, errorMsg: 'HTTP 404', timestamp: at,
    changes: null,
  });
  assert.equal(e.category, 'audit');
  assert.equal(e.outcome, 'failure');
  assert.equal(e.at, at);
  assert.deepEqual(e.fields, {
    user: { id: 'u1', name: 'admin@example.org', email: 'admin@example.org' },
    source: { ip: '198.51.100.2' }, user_agent: { original: 'curl' }, http: { request: { id: 'req-12345678' } },
    error: { message: 'HTTP 404' }, coremail: { target: { type: 'mailboxes', id: 'm1' } },
  });
});

// ─── queue ───────────────────────────────────────────────────────────────────

test('queue: bounded, drops the oldest and counts them', async () => {
  const sent: number[][] = [];
  const queue = new q.TargetQueue<number>(null, { max: 3, batchSize: 10 });
  for (let i = 1; i <= 5; i++) queue.push(i);
  assert.deepEqual(queue.snapshot(), { queued: 3, sent: 0, dropped: 2, failed: 0, lastError: null, lastErrorAt: null, lastSuccessAt: null });
  queue.setSender(async (b) => { sent.push(b); });
  await queue.flush();
  assert.deepEqual(sent, [[3, 4, 5]]);
  assert.equal(queue.snapshot().sent, 3);
  assert.equal(queue.snapshot().queued, 0);
});

test('queue: a failed batch is retried with backoff and keeps its order', async () => {
  let calls = 0;
  const got: number[] = [];
  const queue = new q.TargetQueue<number>(async (b) => {
    calls += 1;
    if (calls === 1) throw new tr.ForwardError('refused');
    got.push(...b);
  }, { batchSize: 2, baseDelayMs: 1, maxDelayMs: 5, random: () => 0 });
  queue.push(1); queue.push(2); queue.push(3);
  for (let i = 0; i < 50 && got.length < 3; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(got, [1, 2, 3]);
  const s = queue.snapshot();
  assert.equal(s.failed, 1);
  assert.equal(s.lastError, 'refused');
  assert.equal(s.sent, 3);
  assert.ok(s.lastSuccessAt);
});

test('backoff: doubles, capped, jitter between 50 % and 100 %', () => {
  assert.equal(q.backoffDelay(1, 1000, 300_000, () => 1), 1000);
  assert.equal(q.backoffDelay(3, 1000, 300_000, () => 1), 4000);
  assert.equal(q.backoffDelay(40, 1000, 300_000, () => 1), 300_000);
  assert.equal(q.backoffDelay(3, 1000, 300_000, () => 0), 2000);
});

// ─── settings validation ─────────────────────────────────────────────────────

const base = st.DEFAULT_LOG_FORWARDING;
const ok = (body: unknown, cur = base) => {
  const r = st.validateLogForwardingInput(body, cur);
  assert.ok(r.ok, JSON.stringify(r));
  return r as Extract<typeof r, { ok: true }>;
};
const bad = (body: unknown, field: string, cur = base) => {
  const r = st.validateLogForwardingInput(body, cur);
  assert.equal(r.ok, false, JSON.stringify(body));
  assert.equal((r as { field: string }).field, field);
};

test('settings: webhook https only, http only for loopback, no userinfo', () => {
  bad({ webhook: { enabled: true, url: 'http://siem.example.org/in' } }, 'webhook.url');
  bad({ webhook: { enabled: true, url: 'https://u:p@siem.example.org/in' } }, 'webhook.url');
  bad({ webhook: { enabled: true, url: 'ftp://siem.example.org/' } }, 'webhook.url');
  ok({ webhook: { enabled: true, url: 'https://siem.example.org/in' } });
  ok({ webhook: { enabled: true, url: 'http://127.0.0.1:8080/in' } });
  ok({ webhook: { enabled: true, url: 'http://[::1]:8080/in' } });
  ok({ webhook: { enabled: true, url: 'http://localhost/in' } });
});

test('settings: plain syslog needs allowInsecure; host required when enabled', () => {
  bad({ syslog: { tls: false } }, 'syslog.allowInsecure');
  ok({ syslog: { tls: false, allowInsecure: true } });
  bad({ syslog: { enabled: true } }, 'syslog.host');
  bad({ syslog: { enabled: true, host: 'bad host!' } }, 'syslog.host');
  const r = ok({ syslog: { enabled: true, host: 'siem.example.org', port: 6514, categories: ['audit', 'security'] } });
  assert.deepEqual(r.config.syslog.categories, ['audit', 'security']);
  assert.equal(r.config.syslog.tls, true);
  ok({ syslog: { enabled: true, host: '2001:db8::1' } });
  bad({ syslog: { port: 70000 } }, 'syslog.port');
  bad({ syslog: { facility: 24 } }, 'syslog.facility');
  bad({ syslog: { categories: ['audit', 'debug'] } }, 'syslog.categories');
  bad({ syslog: { caPem: 'not a pem' } }, 'syslog.caPem');
  bad({ syslog: { caPem: '-----BEGIN CERTIFICATE-----\ngarbage\n-----END CERTIFICATE-----' } }, 'syslog.caPem');
  bad({ other: 1 }, 'other');
  bad({ syslog: { colour: 'red' } }, 'syslog.colour');
});

test('settings: secret write-only — undefined keeps, null clears, string sets; enc:v1 refused', () => {
  const cur = { ...structuredClone(base), webhook: { ...base.webhook, secret: 'old' } };
  const keep = ok({ webhook: { categories: ['audit'] } }, cur);
  assert.equal(keep.secretChanged, false);
  assert.equal(keep.config.webhook.secret, 'old');
  const clear = ok({ webhook: { secret: null } }, cur);
  assert.equal(clear.secretChanged, true);
  assert.equal(clear.config.webhook.secret, null);
  assert.equal(ok({ webhook: { secret: 'Bearer abc' } }, cur).config.webhook.secret, 'Bearer abc');
  bad({ webhook: { secret: 'enc:v1:a:b:c' } }, 'webhook.secret', cur);
  bad({ webhook: { secret: 'a\r\nX-Evil: 1' } }, 'webhook.secret', cur);
  bad({ webhook: { authHeader: 'Host' } }, 'webhook.authHeader', cur);
  bad({ redaction: { addresses: 'hash' } }, 'redaction.addresses');
  assert.equal(ok({ redaction: { addresses: 'hmac', subject: true } }).config.redaction.addresses, 'hmac');
});

test('settings (10.13 review): a new URL origin or header name clears the secret unless a new one is sent', () => {
  const cur = { ...structuredClone(base), webhook: { ...base.webhook, enabled: true, url: 'https://siem.example.org/in', authHeader: 'X-Api-Key', secret: 'old' } };
  // same origin, other path / header case → kept
  const path = ok({ webhook: { url: 'https://siem.example.org/other', authHeader: 'x-api-key' } }, cur);
  assert.equal(path.secretChanged, false);
  assert.equal(path.config.webhook.secret, 'old');
  // other host, scheme or port → cleared (webhook may stay enabled without a secret)
  for (const url of ['https://evil.example/in', 'https://siem.example.org:8443/in', 'http://127.0.0.1/in']) {
    const r = ok({ webhook: { url } }, cur);
    assert.equal(r.secretChanged, true, url);
    assert.equal(r.config.webhook.secret, null, url);
    assert.equal(r.config.webhook.enabled, true);
  }
  // other header name → cleared
  const hdr = ok({ webhook: { authHeader: 'Authorization' } }, cur);
  assert.equal(hdr.config.webhook.secret, null);
  assert.equal(ok({ webhook: { authHeader: null } }, cur).config.webhook.secret, null);
  // a new secret in the same change wins
  assert.equal(ok({ webhook: { url: 'https://evil.example/in', secret: 'new' } }, cur).config.webhook.secret, 'new');
  // an unreadable stored secret is cleared (and the flag reset) the same way
  const unreadable = { ...cur, webhook: { ...cur.webhook, secret: null }, secretUnreadable: true };
  const u = ok({ webhook: { url: 'https://evil.example/in' } }, unreadable);
  assert.equal(u.secretChanged, true);
  assert.equal(u.config.secretUnreadable, false);
  // no secret stored → nothing to clear
  assert.equal(ok({ webhook: { url: 'https://evil.example/in' } }, { ...cur, webhook: { ...cur.webhook, secret: null } }).secretChanged, false);
});

test('forwarder (10.13 review): an unreadable secret never posts — batches fail as secret_unreadable', async () => {
  const f = fakeTransports();
  const fw = new fwd.Forwarder('api-gateway', f.t, { baseDelayMs: 60_000 }, () => KEY);
  const cfg = ok({ webhook: { enabled: true, url: 'https://siem.example.org/in', categories: ['audit'] } }).config;
  fw.apply({ ...cfg, secretUnreadable: true });
  contract.emitLogEvent({ category: 'audit', action: 'a', fields: {} });
  await fw.webhookQueue.flush();
  assert.equal(f.docs.length, 0, 'nothing posted');
  assert.equal(fw.status().webhook?.lastError, 'secret_unreadable');
  assert.ok((fw.status().webhook?.failed ?? 0) >= 1);
  fw.apply(structuredClone(st.DEFAULT_LOG_FORWARDING));
});

test('settings: stored secret is decrypted; an unreadable one is flagged, never returned', () => {
  const row = {
    id: 'singleton', syslogEnabled: false, syslogHost: '', syslogPort: 6514, syslogTls: true, syslogAllowInsecure: false,
    syslogCaPem: null, syslogFacility: 13, syslogAppName: 'coremail', syslogCategories: ['audit', 'bogus'],
    webhookEnabled: true, webhookUrl: 'https://x.example', webhookAuthHeader: null, webhookSecret: 'enc:v1:x',
    webhookCategories: ['mailflow'], redactAddresses: 'hmac', forwardSubject: false, updatedAt: at, updatedBy: null,
  };
  const c = st.configFromRow(row, () => { throw new Error('wrong key'); });
  assert.equal(c.secretUnreadable, true);
  assert.equal(c.webhook.secret, null);
  assert.deepEqual(c.syslog.categories, ['audit']);
  const view = st.viewOf(c, { updatedAt: at, updatedBy: null });
  assert.equal(view.webhook.hasSecret, true);
  assert.equal(JSON.stringify(view).includes('secret"'), false);
  assert.equal(st.configFromRow(row, () => 'plain').webhook.secret, 'plain');
});

// ─── webhook transport ───────────────────────────────────────────────────────

test('webhook: JSON array, auth header, redirects refused, non-2xx = http_<status>', async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  const fake = async (url: string, init: RequestInit) => { seen = { url, init }; return new Response('', { status: 202 }); };
  await tr.postWebhook({ url: 'https://siem.example/in', authHeader: 'X-Api-Key', secret: 's3cret' }, [{ a: 1 }], 1000, fake);
  assert.equal(seen!.init.redirect, 'error');
  assert.equal((seen!.init.headers as Record<string, string>)['x-api-key'], 's3cret');
  assert.equal(seen!.init.body, '[{"a":1}]');
  await assert.rejects(
    tr.postWebhook({ url: 'https://siem.example/in', authHeader: null, secret: null }, [], 1000, async () => new Response('secret detail', { status: 500 })),
    (err: unknown) => err instanceof tr.ForwardError && err.code === 'http_500' && !err.message.includes('secret detail'),
  );
  await assert.rejects(
    tr.postWebhook({ url: 'https://siem.example/in', authHeader: null, secret: null }, [], 1000,
      async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }),
    (err: unknown) => (err as InstanceType<typeof tr.ForwardError>).code === 'refused',
  );
});

// ─── forwarder ───────────────────────────────────────────────────────────────

function fakeTransports() {
  const frames: string[] = [];
  const docs: unknown[] = [];
  return {
    frames, docs,
    t: {
      syslog: () => ({ send: async (f: string[]) => { frames.push(...f); }, close: () => undefined }),
      webhook: () => async (d: unknown[]) => { docs.push(...d); },
    },
  };
}

test('forwarder: routes by category per target, redacts, sink off when nothing is enabled', async () => {
  const f = fakeTransports();
  const fw = new fwd.Forwarder('api-gateway', f.t, {}, () => KEY);
  const cfg = ok({
    syslog: { enabled: true, host: 'siem.example.org', categories: ['audit'] },
    webhook: { enabled: true, url: 'https://siem.example.org/in', categories: ['mailflow'] },
    redaction: { addresses: 'hmac', subject: false },
  }).config;
  fw.apply(cfg);
  contract.emitLogEvent({ category: 'audit', action: 'a', fields: { user: { email: 'a@example.org' } } });
  contract.emitLogEvent({ category: 'mailflow', action: 'm', fields: { email: { subject: 'Hi', from: { address: 'b@example.org' } } } });
  contract.emitLogEvent({ category: 'security', action: 's', fields: {} });
  await fw.syslogQueue.flush();
  await fw.webhookQueue.flush();
  assert.equal(f.frames.length, 1);
  assert.ok(f.frames[0]!.includes(ecs.hmacAddress('a@example.org', KEY)));
  assert.ok(!f.frames[0]!.includes('a@example.org'));
  assert.equal(f.docs.length, 1);
  const d = f.docs[0] as any;
  assert.equal(d.event.action, 'm');
  assert.equal(d.email.from.address, ecs.hmacAddress('b@example.org', KEY));
  assert.equal('subject' in d.email, false);
  assert.equal(fw.status().syslog?.sent, 1);

  fw.apply(structuredClone(st.DEFAULT_LOG_FORWARDING));
  assert.equal(fw.active, false);
  contract.emitLogEvent({ category: 'audit', action: 'b', fields: {} });
  await fw.syslogQueue.flush();
  assert.equal(f.frames.length, 1);
  assert.equal(fw.status().syslog, null);
});

test('test send: every enabled target, coarse error classes', async () => {
  const cfg = ok({
    syslog: { enabled: true, host: 'siem.example.org' },
    webhook: { enabled: true, url: 'https://siem.example.org/in' },
  }).config;
  const f = fakeTransports();
  const failing = { ...f.t, webhook: () => async () => { throw new tr.ForwardError('http_401'); } };
  const r = await fwd.sendLogForwardingTest(cfg, { user: { name: 'admin@example.org' } }, 'api-gateway', failing);
  assert.deepEqual(r, { syslog: { ok: true }, webhook: { ok: false, error: 'http_401' } });
  assert.ok(f.frames[0]!.includes('log-forwarding.test'));
  assert.deepEqual(await fwd.sendLogForwardingTest(st.DEFAULT_LOG_FORWARDING, {}, 'x', f.t), {});
});

test('status: fresh entries of every process, stale ones removed', async () => {
  const now = Date.parse('2026-12-18T10:00:00Z');
  const entry = (service: string, ageMs: number) => JSON.stringify({ service, host: 'h', pid: 1, updatedAt: new Date(now - ageMs).toISOString(), syslog: null, webhook: null });
  const removed: string[] = [];
  const redis = {
    hgetall: async () => ({ 'smtp@h:1': entry('smtp-server', 5_000), 'imap@h:1': entry('imap-server', 600_000), 'x': '{bad' }),
    hdel: async (_k: string, ...f: string[]) => { removed.push(...f); return f.length; },
  };
  const s = await fwd.readLogForwardingStatus(redis, now);
  assert.deepEqual(s.map((x) => x.service), ['smtp-server']);
  assert.deepEqual(removed.sort(), ['imap@h:1', 'x']);
});
