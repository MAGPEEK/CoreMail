/**
 * 10.12: the availability endpoint (POST /EWS/Exchange.asmx, MS-OXWAVLS GetUserAvailability):
 * the SOAP parser (DTD / XXE refused, size and nesting caps, only GetUserAvailability,
 * request limits), the request time zone, the merged free/busy string (spec example 4.3),
 * authentication (401 / 403 switch off / plain HTTP / 503), privacy (PRIVATE masked),
 * the per-mailbox errors (no address oracle), the response shape of spec examples 4.1/4.2,
 * and the mount in the MAPI app (other paths and methods 404, errors stay SOAP).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { create } from 'xmlbuilder2';
import { CredentialCache, createFixedWindowLimiter, type CounterStore } from '@coremail/core';
import type { BusySlot, MailAuthResult, UserBusy } from '@coremail/storage';
import { createAuthenticator, type AuthOutcome, type Authenticator, type CachedAuth } from '../http/auth.js';
import { createApp, type AppDeps } from '../app.js';
import { ewsRouter, MAX_BUSY_BLOCKS, type FreeBusySource } from './handler.js';
import { mergedFreeBusy } from './availability.js';
import { EWS_MAX_BODY, nestingDepth, NS_M, scanMarkup, NS_SOAP, NS_T, parseAvailabilityRequest, SoapFault } from './soap.js';
import { formatLocal, parseRequestDateTime, toLocalMs, UTC_ZONE, type RequestTimeZone } from './time-zone.js';

// ─── fixtures ────────────────────────────────────────────────────────────────

/** MS-OXWAVLS 4.1: Pacific time with the rule of the example (last Sunday Oct / first Sunday Apr). */
const PACIFIC_XML = `<TimeZone xmlns="${NS_T}"><Bias>480</Bias>
  <StandardTime><Bias>0</Bias><Time>02:00:00</Time><DayOrder>5</DayOrder><Month>10</Month><DayOfWeek>Sunday</DayOfWeek></StandardTime>
  <DaylightTime><Bias>-60</Bias><Time>02:00:00</Time><DayOrder>1</DayOrder><Month>4</Month><DayOfWeek>Sunday</DayOfWeek></DaylightTime></TimeZone>`;
const UTC_XML = `<TimeZone xmlns="${NS_T}"><Bias>0</Bias>
  <StandardTime><Bias>0</Bias><Time>00:00:00</Time><DayOrder>0</DayOrder><Month>0</Month><DayOfWeek>Sunday</DayOfWeek></StandardTime>
  <DaylightTime><Bias>0</Bias><Time>00:00:00</Time><DayOrder>0</DayOrder><Month>0</Month><DayOfWeek>Sunday</DayOfWeek></DaylightTime></TimeZone>`;

function mailbox(address: string): string {
  return `<MailboxData xmlns="${NS_T}"><Email><Name></Name><Address>${address}</Address><RoutingType>SMTP</RoutingType></Email>`
    + '<AttendeeType>Required</AttendeeType><ExcludeConflicts>false</ExcludeConflicts></MailboxData>';
}

function envelope(inner: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="${NS_SOAP}">
  <soap:Header><wsa:MessageID xmlns:wsa="http://www.w3.org/2005/08/addressing/">urn:uuid:1</wsa:MessageID></soap:Header>
  <soap:Body>${inner}</soap:Body>
</soap:Envelope>`;
}

function availabilityXml(o: {
  addresses: string[]; tz?: string; start?: string; end?: string; interval?: string | null; view?: string | null; suggestions?: boolean; options?: boolean;
}): string {
  const opts = o.options === false ? '' : `<FreeBusyViewOptions xmlns="${NS_T}"><TimeWindow><StartTime>${o.start ?? '2008-01-20T00:00:00'}</StartTime>`
    + `<EndTime>${o.end ?? '2008-01-21T00:00:00'}</EndTime></TimeWindow>`
    + (o.interval === null ? '' : `<MergedFreeBusyIntervalInMinutes>${o.interval ?? '30'}</MergedFreeBusyIntervalInMinutes>`)
    + (o.view === null ? '' : `<RequestedView>${o.view ?? 'Detailed'}</RequestedView>`) + '</FreeBusyViewOptions>';
  const sugg = o.suggestions ? `<SuggestionsViewOptions xmlns="${NS_T}"><GoodThreshold>25</GoodThreshold></SuggestionsViewOptions>` : '';
  return envelope(`<GetUserAvailabilityRequest xmlns="${NS_M}">${o.tz ?? PACIFIC_XML}<MailboxDataArray>${o.addresses.map(mailbox).join('')}</MailboxDataArray>${opts}${sugg}</GetUserAvailabilityRequest>`);
}

function faultOf(fn: () => unknown): SoapFault {
  try { fn(); } catch (err) { if (err instanceof SoapFault) return err; throw err; }
  assert.fail('expected a SOAP fault');
}

// ─── parser ──────────────────────────────────────────────────────────────────

test('parser: DTDs (external entity / XXE, entity expansion) are refused before parsing', () => {
  const xxe = `<?xml version="1.0"?><!DOCTYPE soap:Envelope [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>${availabilityXml({ addresses: ['&xxe;'] }).replace(/^<\?xml[^>]*\?>/, '')}`;
  const laughs = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;">]><soap:Envelope xmlns:soap="${NS_SOAP}"><soap:Body>&lol2;</soap:Body></soap:Envelope>`;
  for (const body of [xxe, laughs, availabilityXml({ addresses: ['a@b.c'] }).replace('<soap:Envelope', '<!doctype x><soap:Envelope')]) {
    const f = faultOf(() => parseAvailabilityRequest(body));
    assert.equal(f.responseCode, 'ErrorInvalidRequest');
    assert.match(f.message, /Document type declarations/);
  }
});

test('parser: malformed XML, another envelope, another or a second operation → fault ErrorInvalidRequest', () => {
  for (const body of [
    '', 'not xml', '<soap:Envelope xmlns:soap="x"><unclosed>',
    availabilityXml({ addresses: ['a@b.c'] }).replace(NS_SOAP, 'http://www.w3.org/2003/05/soap-envelope'),
    envelope(`<FindItem xmlns="${NS_M}" Traversal="Shallow"/>`),
    envelope(`<GetFolder xmlns="${NS_M}"/>`),
    envelope(`<GetUserOofSettingsRequest xmlns="${NS_M}"/>`),
    envelope(`<GetUserAvailabilityRequest xmlns="urn:other">${PACIFIC_XML}</GetUserAvailabilityRequest>`),
    envelope(`<GetUserAvailabilityRequest xmlns="${NS_M}">${PACIFIC_XML}<MailboxDataArray>${mailbox('a@b.c')}</MailboxDataArray></GetUserAvailabilityRequest><GetFolder xmlns="${NS_M}"/>`),
  ]) {
    assert.equal(faultOf(() => parseAvailabilityRequest(body)).responseCode, 'ErrorInvalidRequest', body.slice(0, 80));
  }
  const deep = envelope(`<GetUserAvailabilityRequest xmlns="${NS_M}">${'<a>'.repeat(40)}${'</a>'.repeat(40)}</GetUserAvailabilityRequest>`);
  assert.match(faultOf(() => parseAvailabilityRequest(deep)).message, /nested too deeply/);
});

test('parser: only XML is parsed — YAML (alias bomb), JSON and other text refused before the parser, fast', () => {
  // a small alias bomb (6 levels): if the guard ever regresses this fails on time, not on memory
  const bomb = ['---', 'a: &a ["x","x","x","x","x","x","x","x","x"]', ...['b', 'c', 'd', 'e', 'f', 'g'].map((k, i, all) =>
    `${k}: &${k} [${Array(9).fill(`*${i === 0 ? 'a' : all[i - 1]}`).join(',')}]`)].join('\n');
  const cases: Array<[string, string]> = [
    [bomb, 'YAML alias bomb'],
    ['\uFEFF  \n---\nEnvelope: {}', 'YAML after a BOM'],
    ['{"Envelope":{"Body":{}}}', 'JSON object'],
    [' [1,2,3]', 'JSON array'],
    [`${' '.repeat(30_000)}${'#\n'.repeat(15_000)}x`, 'whitespace / comment lines (the YAML sniff pattern) without ---'],
    ['%YAML 1.2\n---\na: 1', 'YAML directive'],
  ];
  for (const [body, what] of cases) {
    const t0 = performance.now();
    const f = faultOf(() => parseAvailabilityRequest(body));
    const ms = performance.now() - t0;
    assert.equal(f.responseCode, 'ErrorInvalidRequest', what);
    assert.match(f.message, /not well-formed XML/, what);
    assert.ok(ms < 50, `${what}: ${ms.toFixed(1)} ms`);
  }
  // a BOM and leading whitespace before an XML document are fine
  assert.deepEqual(parseAvailabilityRequest(`\uFEFF \n${availabilityXml({ addresses: ['a@b.c'] })}`).mailboxes, ['a@b.c']);
});

test('parser: nesting is measured before parsing — deep bodies refused fast, quoted "/>" and CDATA do not hide levels', () => {
  const op = (inner: string) => envelope(`<GetUserAvailabilityRequest xmlns="${NS_M}">${inner}</GetUserAvailabilityRequest>`);
  const n = 4000; // ~31 KB
  const bodies: Array<[string, string]> = [
    [op(`${'<a>'.repeat(n)}${'</a>'.repeat(n)}`), 'plain'],
    [op(`${'<a b="/>">'.repeat(n / 2)}${'</a>'.repeat(n / 2)}`), 'quoted />'],
    [op(`${"<a b='>'>".repeat(n / 2)}`), 'quoted > in single quotes, never closed'],
    [op('<a><![CDATA[</x></x></x>]]>'.repeat(n / 4)), 'CDATA with close tags'],
    [op('<a><!-- </x></x> -->'.repeat(n / 4)), 'comments with close tags'],
    [op('<a><?p </b></b>?>'.repeat(1500)), 'processing instructions with ">" and close tags'],
  ];
  for (const [body, what] of bodies) {
    assert.ok(body.length < EWS_MAX_BODY, what);
    const t0 = performance.now();
    const f = faultOf(() => parseAvailabilityRequest(body));
    const ms = performance.now() - t0;
    assert.match(f.message, /nested too deeply/, what);
    assert.ok(ms < 50, `${what}: ${ms.toFixed(1)} ms`);
  }
  assert.equal(nestingDepth('<?xml version="1.0"?><a x="1"><b/><c><!-- <d> --><![CDATA[<e>]]></c></a>'), 2);
  assert.equal(nestingDepth('<a b="/>"><c/></a>'), 1);
  assert.equal(nestingDepth('<a><?p </b>?><b/></a>'), 1);
  assert.equal(nestingDepth(`<a b="/>" c='>'><c></c></a>`), 2);
});

test('parser: attributes are counted before parsing — an attribute flood is refused fast', () => {
  const op = (inner: string) => envelope(`<GetUserAvailabilityRequest xmlns="${NS_M}">${inner}</GetUserAvailabilityRequest>`);
  const floods: Array<[string, string]> = [
    [op(`<a ${Array.from({ length: 2500 }, (_, i) => `a${i.toString(36)}=""`).join(' ')}/>`), 'one element, many attributes'],
    [op('<a b="" c=""/>'.repeat(2000)), 'many elements'],
  ];
  for (const [body, what] of floods) {
    assert.ok(body.length < EWS_MAX_BODY, `${what}: ${body.length}`);
    const t0 = performance.now();
    const f = faultOf(() => parseAvailabilityRequest(body));
    const ms = performance.now() - t0;
    assert.equal(f.responseCode, 'ErrorInvalidRequest', what);
    assert.match(f.message, /too many attributes/, what);
    assert.ok(ms < 50, `${what}: ${ms.toFixed(1)} ms`);
  }
  // quoted "=" is no attribute; PIs, comments and CDATA are skipped
  assert.equal(scanMarkup('<?xml version="1.0"?><a x="a=b" y=\'=\'><!-- c=d --><![CDATA[e=f]]><b z="1"/></a>').attributes, 3);
  // a real request is far below the limit
  const fifty = availabilityXml({ addresses: Array.from({ length: 50 }, (_, i) => `user${i}@example.com`) });
  assert.ok(scanMarkup(fifty).attributes < 200);
  assert.ok(fifty.length < EWS_MAX_BODY / 2, `50 mailboxes: ${fifty.length} bytes`);
});

test('parser: the MS-OXWAVLS 4.1 example request', () => {
  const r = parseAvailabilityRequest(availabilityXml({ addresses: ['user1@example.com', 'user2@example.com'] }));
  assert.deepEqual(r.mailboxes, ['user1@example.com', 'user2@example.com']);
  assert.deepEqual(r.freeBusy, {
    start: Date.UTC(2008, 0, 20, 8), end: Date.UTC(2008, 0, 21, 8), intervalMinutes: 30, view: 'Detailed',
  });
  assert.equal(r.suggestions, false);
  assert.equal(r.timeZone.bias, 480);
  assert.deepEqual(r.timeZone.standard, { bias: 0, minute: 120, dayOrder: 5, month: 10, dayOfWeek: 0, year: null });
  const defaults = parseAvailabilityRequest(availabilityXml({ addresses: ['a@b.c'], interval: null, view: null }));
  assert.deepEqual([defaults.freeBusy!.intervalMinutes, defaults.freeBusy!.view], [30, 'FreeBusy']);
});

test('parser limits: empty array (5001), > 50 mailboxes, > 42 days, bad window / interval / view, missing time zone', () => {
  const empty = faultOf(() => parseAvailabilityRequest(availabilityXml({ addresses: [] })));
  assert.deepEqual([empty.errorCode, empty.message], [5001, 'The MailboxData array is empty.']);
  const many = Array.from({ length: 51 }, (_, i) => `u${i}@example.com`);
  assert.equal(faultOf(() => parseAvailabilityRequest(availabilityXml({ addresses: many }))).responseCode, 'ErrorMailboxDataArrayTooBig');
  assert.equal(parseAvailabilityRequest(availabilityXml({ addresses: many.slice(0, 50) })).mailboxes.length, 50);
  const tz = UTC_XML;
  assert.ok(parseAvailabilityRequest(availabilityXml({ addresses: ['a@b.c'], tz, start: '2026-01-01T00:00:00', end: '2026-02-12T00:00:00' })).freeBusy, '42 days');
  const cases: Array<[Partial<Parameters<typeof availabilityXml>[0]>, string]> = [
    [{ start: '2026-01-01T00:00:00', end: '2026-02-12T00:01:00' }, 'ErrorTimeIntervalTooBig'],
    [{ start: '2026-01-01T00:00:00', end: '2027-01-01T00:00:00' }, 'ErrorTimeIntervalTooBig'],
    [{ start: '2026-01-02T00:00:00', end: '2026-01-01T00:00:00' }, 'ErrorInvalidTimeInterval'],
    [{ start: 'yesterday', end: '2026-01-01T00:00:00' }, 'ErrorInvalidTimeInterval'],
    [{ start: '2026-02-31T00:00:00', end: '2026-03-02T00:00:00' }, 'ErrorInvalidTimeInterval'],
    [{ interval: '4' }, 'ErrorInvalidMergedFreeBusyInterval'],
    [{ interval: '1441' }, 'ErrorInvalidMergedFreeBusyInterval'],
    [{ interval: 'x' }, 'ErrorInvalidMergedFreeBusyInterval'],
    [{ view: 'None' }, 'ErrorInvalidFreeBusyViewType'],
    [{ view: 'Everything' }, 'ErrorInvalidFreeBusyViewType'],
    [{ options: false }, 'ErrorInvalidRequest'],
    [{ tz: '' }, 'ErrorInvalidRequest'],
    [{ tz: UTC_XML.replace('<Bias>0</Bias>', '<Bias>99999</Bias>') }, 'ErrorInvalidRequest'],
    [{ tz: UTC_XML.replace('<DayOfWeek>Sunday</DayOfWeek>', '<DayOfWeek>Day</DayOfWeek>') }, 'ErrorInvalidRequest'],
  ];
  for (const [o, code] of cases) {
    assert.equal(faultOf(() => parseAvailabilityRequest(availabilityXml({ addresses: ['a@b.c'], tz, ...o }))).responseCode, code, JSON.stringify(o));
  }
});

// ─── time zone, merged string ────────────────────────────────────────────────

test('time zone: the request rule decides local ↔ UTC (incl. both changes, DayOrder 5 = last, southern hemisphere)', () => {
  const pacific = parseAvailabilityRequest(availabilityXml({ addresses: ['a@b.c'] })).timeZone;
  const z = (iso: string): number => Date.parse(iso);
  assert.equal(parseRequestDateTime('2008-07-01T12:00:00', pacific), z('2008-07-01T19:00:00Z'), 'daylight time: UTC-7');
  assert.equal(formatLocal(pacific, z('2008-07-01T19:00:00Z')), '2008-07-01T12:00:00');
  // first Sunday of April 2008 = 6 April, 02:00 PST = 10:00Z; last Sunday of October 2008 = 26 October, 02:00 PDT = 09:00Z
  assert.equal(formatLocal(pacific, z('2008-04-06T09:59:00Z')), '2008-04-06T01:59:00');
  assert.equal(formatLocal(pacific, z('2008-04-06T10:00:00Z')), '2008-04-06T03:00:00');
  assert.equal(formatLocal(pacific, z('2008-10-26T08:59:00Z')), '2008-10-26T01:59:00');
  assert.equal(formatLocal(pacific, z('2008-10-26T09:00:00Z')), '2008-10-26T01:00:00');
  // explicit UTC / offset are absolute
  assert.equal(parseRequestDateTime('2008-07-01T12:00:00Z', pacific), z('2008-07-01T12:00:00Z'));
  assert.equal(parseRequestDateTime('2008-07-01T12:00:00+02:00', pacific), z('2008-07-01T10:00:00Z'));
  // southern hemisphere (UTC+10, daylight +11 from the first Sunday of October to the first Sunday of April)
  const sydney: RequestTimeZone = {
    bias: -600,
    standard: { bias: 0, minute: 180, dayOrder: 1, month: 4, dayOfWeek: 0, year: null },
    daylight: { bias: -60, minute: 120, dayOrder: 1, month: 10, dayOfWeek: 0, year: null },
  };
  assert.equal((toLocalMs(sydney, z('2026-01-15T00:00:00Z')) - z('2026-01-15T00:00:00Z')) / 3_600_000, 11);
  assert.equal((toLocalMs(sydney, z('2026-07-15T00:00:00Z')) - z('2026-07-15T00:00:00Z')) / 3_600_000, 10);
  assert.equal(formatLocal(UTC_ZONE, z('2026-07-15T08:30:00Z')), '2026-07-15T08:30:00');
  // with Year, DayOrder is the day of the month
  const dated: RequestTimeZone = { ...sydney, daylight: { ...sydney.daylight, dayOrder: 20, year: 2026 } };
  assert.equal((toLocalMs(dated, z('2026-10-10T00:00:00Z')) - z('2026-10-10T00:00:00Z')) / 3_600_000, 10, 'before 20 October');
  assert.equal((toLocalMs(dated, z('2026-10-21T00:00:00Z')) - z('2026-10-21T00:00:00Z')) / 3_600_000, 11);
});

const slot = (start: string, end: string, kind: BusySlot['kind'], extra: Partial<BusySlot> = {}): BusySlot => ({
  start: new Date(start), end: new Date(end), kind, private: false, recurring: false, exception: false, meeting: false, ...extra,
});

test('merged free/busy: the MS-OXWAVLS 4.3 example (OOF wins over Busy in the shared slot)', () => {
  const slots = [slot('2008-01-30T12:00:00Z', '2008-01-30T14:00:00Z', 'oof'), slot('2008-01-30T13:30:00Z', '2008-01-30T14:30:00Z', 'busy')];
  assert.equal(mergedFreeBusy(slots, Date.parse('2008-01-30T00:00:00Z'), Date.parse('2008-01-31T00:00:00Z'), 60), '000000000000332000000000');
  assert.equal(mergedFreeBusy([slot('2008-01-30T00:10:00Z', '2008-01-30T00:20:00Z', 'tentative')], Date.parse('2008-01-30T00:00:00Z'), Date.parse('2008-01-30T01:00:00Z'), 30), '10');
});

/** The pre-10.12-review merge (intervals × slots), kept as the oracle of the linear one. */
function mergedFreeBusyOracle(slots: readonly BusySlot[], start: number, end: number, intervalMinutes: number): string {
  const rank = { tentative: 1, busy: 2, oof: 3 } as const;
  const step = intervalMinutes * 60_000;
  const out: number[] = [];
  for (let from = start; from < end; from += step) {
    const to = Math.min(from + step, end);
    let r = 0;
    for (const s of slots) if (s.start.getTime() < to && s.end.getTime() > from) r = Math.max(r, rank[s.kind]);
    out.push(r);
  }
  return out.join('');
}

test('merged free/busy: the linear merge equals the interval × slot one (seeded random slots, boundaries, zero length, outside the window)', () => {
  let seed = 12345;
  const rnd = (n: number): number => { seed = (seed * 48_271) % 2_147_483_647; return seed % n; }; // MINSTD, exact in doubles
  const kinds: BusySlot['kind'][] = ['tentative', 'busy', 'oof'];
  const start = Date.parse('2026-03-01T00:00:00Z');
  for (let round = 0; round < 300; round++) {
    const interval = [5, 15, 30, 60, 1440][rnd(5)]!;
    const end = start + (1 + rnd(3 * 24 * 60)) * 60_000; // partial last interval often
    const slots: BusySlot[] = [];
    for (let i = rnd(30); i > 0; i--) {
      // minutes from 1 h before the window to 1 h after it; every third on an interval boundary
      const span = (end - start) / 60_000 + 120;
      let a = rnd(span) - 60;
      if (i % 3 === 0) a -= ((a % interval) + interval) % interval;
      const b = a + (rnd(4) === 0 ? 0 : rnd(6 * 60));
      slots.push(slot(new Date(start + a * 60_000).toISOString(), new Date(start + b * 60_000).toISOString(), kinds[rnd(3)]!));
    }
    assert.equal(mergedFreeBusy(slots, start, end, interval), mergedFreeBusyOracle(slots, start, end, interval), `round ${round}`);
  }
  // the attack shape: 2000 slots over a 42-day window at 5 minutes stays fast
  const longSlots = Array.from({ length: 2000 }, () => slot('2026-03-01T00:00:00Z', '2026-04-12T00:00:00Z', 'busy'));
  const t0 = performance.now();
  assert.equal(mergedFreeBusy(longSlots, start, start + 42 * 86_400_000, 5), '2'.repeat(42 * 288));
  assert.ok(performance.now() - t0 < 200);
});

// ─── HTTP ────────────────────────────────────────────────────────────────────

const USERS: Record<string, { password: string; userId: string; domainId: string; mapi: boolean }> = {
  'alice@example.com': { password: 'pw-a', userId: 'alice', domainId: 'd1', mapi: true },
  'off@example.com': { password: 'pw-o', userId: 'off', domainId: 'd1', mapi: false },
};
const basic = (login: string, pw: string): string => `Basic ${Buffer.from(`${login}:${pw}`).toString('base64')}`;
const ALICE = basic('alice@example.com', 'pw-a');

const fakeAuthenticate: Authenticator = async (header) => {
  if (!header?.startsWith('Basic ')) return { ok: false, status: 401, reason: 'credentials required' };
  const [login, password] = Buffer.from(header.slice(6), 'base64').toString().split(':');
  if (login === 'locked@example.com') return { ok: false, status: 503, reason: 'too many failed logins', retryAfterSec: 120 };
  const u = USERS[login!];
  if (!u || u.password !== password) return { ok: false, status: 401, reason: 'invalid credentials' };
  if (!u.mapi) return { ok: false, status: 403, reason: 'MAPI access is disabled for this account', userId: u.userId };
  return {
    ok: true, startedAt: Date.now(),
    auth: { user: { userId: u.userId, email: login!, displayName: login!, domainId: u.domainId }, credential: 'password', authKey: login! },
  } satisfies AuthOutcome;
};

/** The directory of domain d1 (eve lives in another domain; hidden is not in the address list). */
const DIRECTORY = [
  { id: 'alice', email: 'alice@example.com', domainId: 'd1' },
  { id: 'bob', email: 'bob@example.com', domainId: 'd1' },
  { id: 'carl', email: 'carl@example.com', domainId: 'd1' },
  { id: 'dave', email: 'dave@example.com', domainId: 'd1' },
];
/** Bob shared a calendar with alice (details); carl did not (busy time only, as storage gives it). */
const BOB: UserBusy = {
  visible: true,
  detailed: true,
  slots: [
    slot('2008-01-20T16:00:00Z', '2008-01-20T17:00:00Z', 'tentative', { subject: 'Meeting1 <b>&', location: 'Location1', meeting: true }),
    slot('2008-01-20T21:00:00Z', '2008-01-20T22:00:00Z', 'busy', { private: true }),
    slot('2008-01-20T22:30:00Z', '2008-01-20T23:00:00Z', 'oof', { subject: 'Meeting3', location: 'my office', recurring: true, exception: true }),
  ],
};
const CARL: UserBusy = {
  visible: true,
  detailed: false,
  slots: [{ start: new Date('2008-01-20T17:00:00Z'), end: new Date('2008-01-20T18:00:00Z'), kind: 'busy' }],
};
const calls = { directory: 0, busy: [] as string[] };
const source: FreeBusySource = {
  async directory(caller, emails) {
    calls.directory++;
    assert.equal(caller.domainId, 'd1');
    return DIRECTORY.filter((u) => emails.includes(u.email));
  },
  async busy(caller, target) {
    calls.busy.push(target.id);
    if (target.id === 'bob') return BOB;
    if (target.id === 'carl') return CARL;
    if (target.id === caller.userId) return { visible: true, detailed: true, slots: [] };
    return { visible: false, detailed: false, slots: [] }; // dave: nothing visible (e.g. a share revoked meanwhile)
  },
};

function memoryCounter(): CounterStore {
  const n = new Map<string, number>();
  return { incr: async (k) => { const v = (n.get(k) ?? 0) + 1; n.set(k, v); return v; }, expire: async () => 1 };
}
const unlimitedCounter = memoryCounter();
const unlimited = createFixedWindowLimiter({ scope: 'ews-t', limit: 0, windowSec: 60, store: () => unlimitedCounter });

async function listen(app: express.Express): Promise<{ server: Server; url: string }> {
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/EWS/Exchange.asmx` };
}

let server: Server;
let url = '';
before(async () => {
  const app = express();
  app.use(ewsRouter({ authenticate: fakeAuthenticate, limiter: unlimited, freeBusy: source }));
  ({ server, url } = await listen(app));
});
after(() => server?.close());

async function post(body: string, auth: string | null = ALICE, target = url, headers: Record<string, string> = {}) {
  const res = await fetch(target, {
    method: 'POST', body,
    headers: { 'Content-Type': 'text/xml; charset=utf-8', ...(auth ? { Authorization: auth } : {}), ...headers },
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

interface Node { nodeType: number; namespaceURI: string | null; localName: string; textContent: string | null; childNodes: Iterable<Node>; getAttribute(n: string): string | null }
const kids = (n: Node): Node[] => [...n.childNodes].filter((c) => c.nodeType === 1);
const kid = (n: Node, name: string, ns?: string): Node => {
  const k = kids(n).find((c) => c.localName === name);
  assert.ok(k, `${n.localName} has no ${name}`);
  if (ns) assert.equal(k.namespaceURI, ns, `${name} namespace`);
  return k;
};
const root = (xml: string): Node => create(xml).root().node as unknown as Node;

test('authentication: no / wrong credentials 401 + Basic challenge, switch off 403, locked 503 — nothing read before', async () => {
  calls.directory = 0;
  const body = availabilityXml({ addresses: ['bob@example.com'] });
  const none = await post(body, null);
  assert.equal(none.status, 401);
  assert.equal(none.headers.get('www-authenticate'), 'Basic realm="CoreMail"');
  assert.equal((await post(body, basic('alice@example.com', 'nope'))).status, 401);
  assert.equal((await post(body, basic('off@example.com', 'pw-o'))).status, 403);
  const locked = await post(body, basic('locked@example.com', 'x'));
  assert.deepEqual([locked.status, locked.headers.get('retry-after')], [503, '120']);
  assert.equal(calls.directory, 0);
});

test('the real authenticator: protocol mapi, the switch after the password (403, also for a cached check), plain HTTP refused', async () => {
  const seen: string[] = [];
  let switchOn = false;
  const authenticate = createAuthenticator({
    async verify(login, password, ctx): Promise<MailAuthResult> {
      seen.push(ctx.protocol);
      if (password !== 'app-pw') return { status: 'invalid' };
      // verifyMailCredentials checks the switch only after the password (no oracle)
      if (!switchOn) return { status: 'protocol_disabled', userId: 'alice' } as MailAuthResult;
      return { status: 'ok', user: { id: 'alice', email: login, displayName: 'A', domainId: 'd1' } as never, method: 'app_password', appPasswordId: 'ap1' };
    },
    switchAllows: async () => switchOn,
    revokedSince: async () => false,
    allowPlainHttp: () => false,
    cache: new CredentialCache<CachedAuth>({ ttlMs: 60_000 }),
    now: () => Date.now(),
  });
  const app = express();
  app.use(ewsRouter({ authenticate, limiter: unlimited, freeBusy: source }));
  const s = await listen(app);
  try {
    const body = availabilityXml({ addresses: ['bob@example.com'] });
    const h = basic('alice@example.com', 'app-pw');
    assert.equal((await post(body, basic('alice@example.com', 'wrong'), s.url)).status, 401);
    assert.equal((await post(body, h, s.url)).status, 403, 'mapi switch off');
    switchOn = true;
    assert.equal((await post(body, h, s.url)).status, 200);
    switchOn = false;
    assert.equal((await post(body, h, s.url)).status, 403, 'switched off again: the cached check is refused too');
    switchOn = true;
    const plain = await post(body, h, s.url, { 'X-CoreMail-Proto-Verified': '1', 'X-Forwarded-Proto': 'http' });
    assert.equal(plain.status, 403);
    assert.match(plain.text, /HTTPS/);
    assert.ok(seen.length > 0 && seen.every((p) => p === 'mapi'));
  } finally { s.server.close(); }
});

test('request limit per account: over the limit → 503 + Retry-After', async () => {
  const counter = memoryCounter();
  const app = express();
  app.use(ewsRouter({ authenticate: fakeAuthenticate, limiter: createFixedWindowLimiter({ scope: 'ews-l', limit: 1, windowSec: 60, store: () => counter }), freeBusy: source }));
  const s = await listen(app);
  try {
    const body = availabilityXml({ addresses: ['bob@example.com'] });
    assert.equal((await post(body, ALICE, s.url)).status, 200);
    const over = await post(body, ALICE, s.url);
    assert.equal(over.status, 503);
    assert.ok(over.headers.get('retry-after'));
  } finally { s.server.close(); }
});

test('faults: another operation, a DTD, > 50 mailboxes, > 42 days → HTTP 500 SOAP fault before any data is read', async () => {
  calls.directory = 0;
  for (const [body, code] of [
    [envelope(`<GetUserOofSettingsRequest xmlns="${NS_M}"/>`), 'ErrorInvalidRequest'],
    [`<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>${availabilityXml({ addresses: ['bob@example.com'] }).replace(/^<\?xml[^>]*\?>/, '')}`, 'ErrorInvalidRequest'],
    [availabilityXml({ addresses: Array.from({ length: 51 }, (_, i) => `u${i}@example.com`) }), 'ErrorMailboxDataArrayTooBig'],
    [availabilityXml({ addresses: ['bob@example.com'], start: '2008-01-01T00:00:00', end: '2008-03-01T00:00:00' }), 'ErrorTimeIntervalTooBig'],
  ] as const) {
    const r = await post(body);
    assert.equal(r.status, 500, code);
    assert.match(r.headers.get('content-type') ?? '', /^text\/xml/);
    const fault = kid(kid(root(r.text), 'Body', NS_SOAP), 'Fault', NS_SOAP);
    assert.equal(kid(fault, 'faultcode').textContent, 's:Client');
    assert.equal(kid(kid(fault, 'detail'), 'ResponseCode').textContent, code);
    assert.doesNotMatch(r.text, /root:/);
  }
  const empty = await post(availabilityXml({ addresses: [] }));
  assert.equal(empty.status, 500);
  assert.match(empty.text, new RegExp(`<ErrorCode xmlns="${NS_M}">5001</ErrorCode>`));
  assert.equal(calls.directory, 0);
});

test('response (Detailed, spec 4.1/4.2 shape): request order, privacy, local times, no address oracle, busy-only colleague', async () => {
  calls.busy = [];
  const addresses = ['bob@example.com', 'nobody@example.com', 'eve@other.test', 'dave@example.com', 'BOB@example.com', 'alice@example.com', 'carl@example.com'];
  const r = await post(availabilityXml({ addresses }));
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') ?? '', /^text\/xml; charset=utf-8/);
  const env = root(r.text);
  assert.deepEqual([env.namespaceURI, env.localName], [NS_SOAP, 'Envelope']);
  assert.equal(kid(kid(env, 'Header', NS_SOAP), 'ServerVersionInfo', NS_T).getAttribute('MajorVersion'), '8');
  const resp = kid(kid(env, 'Body', NS_SOAP), 'GetUserAvailabilityResponse', NS_M);
  const items = kids(kid(resp, 'FreeBusyResponseArray', NS_M));
  assert.equal(items.length, addresses.length, 'one FreeBusyResponse per MailboxData, duplicates included');
  const cls = (n: Node): string => `${kid(n, 'ResponseMessage', NS_M).getAttribute('ResponseClass')}/${kid(kid(n, 'ResponseMessage'), 'ResponseCode', NS_M).textContent}`;
  assert.deepEqual(items.map(cls), [
    'Success/NoError', 'Error/ErrorMailRecipientNotFound', 'Error/ErrorMailRecipientNotFound',
    'Error/ErrorNoFreeBusyAccess', 'Success/NoError', 'Success/NoError', 'Success/NoError',
  ]);
  assert.deepEqual(calls.busy, ['bob', 'dave', 'alice', 'carl'], 'each target read once');

  // unknown and another domain's address: the same bytes apart from the echoed address
  const xml = (n: number): string => r.text.split('<FreeBusyResponse>')[n + 1]!.split('</FreeBusyResponse>')[0]!;
  assert.equal(xml(1).replace('nobody@example.com', 'X'), xml(2).replace('eve@other.test', 'X'));
  assert.match(xml(1), /Unable to resolve email address nobody@example\.com to an Active Directory object\./);
  for (const i of [1, 2, 3]) assert.equal(kid(kid(items[i]!, 'FreeBusyView', NS_M), 'FreeBusyViewType', NS_T).textContent, 'None');

  const view = kid(items[0]!, 'FreeBusyView', NS_M);
  assert.deepEqual(kids(view).map((n) => n.localName), ['FreeBusyViewType', 'CalendarEventArray']);
  assert.equal(kid(view, 'FreeBusyViewType', NS_T).textContent, 'Detailed');
  const evs = kids(kid(view, 'CalendarEventArray', NS_T));
  assert.deepEqual(evs.map((e) => [kid(e, 'StartTime', NS_T).textContent, kid(e, 'EndTime').textContent, kid(e, 'BusyType').textContent]), [
    ['2008-01-20T08:00:00', '2008-01-20T09:00:00', 'Tentative'],
    ['2008-01-20T13:00:00', '2008-01-20T14:00:00', 'Busy'],
    ['2008-01-20T14:30:00', '2008-01-20T15:00:00', 'OOF'],
  ]);
  assert.deepEqual(kids(kid(evs[0]!, 'CalendarEventDetails', NS_T)).map((n) => `${n.localName}=${n.textContent}`), [
    'Subject=Meeting1 <b>&', 'Location=Location1', 'IsMeeting=true', 'IsRecurring=false', 'IsException=false', 'IsReminderSet=false', 'IsPrivate=false',
  ]);
  // a masked PRIVATE event: times and busy type only, like busy time (no IsMeeting / IsRecurring / IsException)
  assert.deepEqual(kids(evs[1]!).map((n) => n.localName), ['StartTime', 'EndTime', 'BusyType']);
  assert.deepEqual(['IsRecurring', 'IsException'].map((n) => kid(kid(evs[2]!, 'CalendarEventDetails'), n).textContent), ['true', 'true']);
  assert.equal(xml(4), xml(0), 'a repeated mailbox (another case) gets the same answer');
  assert.equal(kids(kid(kid(items[5]!, 'FreeBusyView'), 'CalendarEventArray')).length, 0, 'own calendar, nothing in the window');

  // 10.12: a same-domain colleague without a shared calendar — free/busy level only (view capped, no details)
  const carl = kid(items[6]!, 'FreeBusyView', NS_M);
  assert.equal(kid(carl, 'FreeBusyViewType', NS_T).textContent, 'FreeBusy');
  const carlEvents = kids(kid(carl, 'CalendarEventArray', NS_T));
  assert.deepEqual(carlEvents.map((e) => kids(e).map((n) => `${n.localName}=${n.textContent}`)), [
    ['StartTime=2008-01-20T09:00:00', 'EndTime=2008-01-20T10:00:00', 'BusyType=Busy'],
  ]);
});

test('views: FreeBusy (no details), MergedOnly (string only), DetailedMerged (both; FreeBusyMerged without a share); suggestions are declined, free/busy still answered', async () => {
  const viewOf = async (view: string, extra: Partial<Parameters<typeof availabilityXml>[0]> = {}) => {
    const r = await post(availabilityXml({ addresses: ['bob@example.com'], view, interval: '60', ...extra }));
    assert.equal(r.status, 200, view);
    const resp = kid(kid(root(r.text), 'Body'), 'GetUserAvailabilityResponse');
    return { resp, view: kid(kid(kids(kid(resp, 'FreeBusyResponseArray'))[0]!, 'FreeBusyView'), 'FreeBusyViewType').textContent, text: r.text };
  };
  const fb = await viewOf('FreeBusy');
  assert.equal(fb.view, 'FreeBusy');
  assert.doesNotMatch(fb.text, /CalendarEventDetails|MergedFreeBusy|Meeting1/);
  const merged = await viewOf('MergedOnly');
  assert.doesNotMatch(merged.text, /CalendarEventArray/);
  // 2008-01-20 local (Pacific): 08–09 tentative, 13–14 busy, 14:30–15 OOF
  assert.match(merged.text, new RegExp(`<MergedFreeBusy xmlns="${NS_T}">000000001000023000000000</MergedFreeBusy>`));
  const carl = await post(availabilityXml({ addresses: ['carl@example.com'], view: 'DetailedMerged', interval: '60' }));
  assert.match(carl.text, /<FreeBusyViewType[^>]*>FreeBusyMerged<\/FreeBusyViewType><MergedFreeBusy[^>]*>000000000200000000000000<\/MergedFreeBusy><CalendarEventArray/);
  assert.doesNotMatch(carl.text, /CalendarEventDetails/);
  const both = await viewOf('DetailedMerged', { suggestions: true });
  assert.match(both.text, /<MergedFreeBusy[^>]*>\d{24}<\/MergedFreeBusy><CalendarEventArray/);
  assert.match(both.text, /CalendarEventDetails/);
  const sugg = kid(both.resp, 'SuggestionResponse', NS_M);
  assert.equal(kid(sugg, 'ResponseMessage').getAttribute('ResponseClass'), 'Error');
});

test(`busy blocks: at most ${MAX_BUSY_BLOCKS} per mailbox (the earliest), a repeated mailbox is read and answered once`, async () => {
  const many: UserBusy = {
    visible: true, detailed: false,
    slots: Array.from({ length: MAX_BUSY_BLOCKS + 500 }, (_, i) => ({
      // every 30 s from the window start (08:00Z = 00:00 Pacific): all inside the one-day window
      start: new Date(Date.parse('2008-01-20T08:00:00Z') + i * 30_000), end: new Date(Date.parse('2008-01-20T08:00:15Z') + i * 30_000), kind: 'busy' as const,
    })),
  };
  const reads: string[] = [];
  const app = express();
  app.use(ewsRouter({
    authenticate: fakeAuthenticate, limiter: unlimited,
    freeBusy: { directory: async (_c, emails) => DIRECTORY.filter((u) => emails.includes(u.email)), busy: async (_c, t) => { reads.push(t.id); return many; } },
  }));
  const s = await listen(app);
  try {
    const addresses = ['bob@example.com', 'Bob@Example.com', 'BOB@EXAMPLE.COM'];
    const r = await post(availabilityXml({ addresses, view: 'FreeBusy' }), ALICE, s.url);
    assert.equal(r.status, 200);
    assert.deepEqual(reads, ['bob']);
    const items = kids(kid(kid(kid(root(r.text), 'Body'), 'GetUserAvailabilityResponse'), 'FreeBusyResponseArray'));
    assert.equal(items.length, 3);
    const events = kids(kid(kid(items[0]!, 'FreeBusyView'), 'CalendarEventArray'));
    assert.equal(events.length, MAX_BUSY_BLOCKS);
    assert.equal(kid(events.at(-1)!, 'StartTime').textContent, formatLocal(parseAvailabilityRequest(availabilityXml({ addresses })).timeZone, many.slots[MAX_BUSY_BLOCKS - 1]!.start.getTime()));
    const parts = r.text.split('<FreeBusyResponse>').slice(1).map((p) => p.split('</FreeBusyResponse>')[0]);
    assert.equal(parts[1], parts[0]);
    assert.equal(parts[2], parts[0]);
  } finally { s.server.close(); }
});

test('mount in the MAPI app: only POST /EWS/Exchange.asmx; a too-large body is a SOAP answer, not MAPI framing', async () => {
  const app = createApp({ authenticate: fakeAuthenticate, limiter: unlimited } as unknown as AppDeps);
  const s = await listen(app);
  const base = s.url.replace('/EWS/Exchange.asmx', '');
  try {
    assert.equal((await post('<x/>', null, s.url)).status, 401, 'routed (credentials asked)');
    assert.equal((await post('<x/>', null, `${base}/ews/exchange.asmx`)).status, 401, 'paths are case-insensitive');
    assert.equal((await fetch(s.url)).status, 404, 'GET');
    for (const p of ['/EWS/Services.wsdl', '/EWS/Exchange.asmx/x', '/OAB/oab.xml']) assert.equal((await post('<x/>', ALICE, `${base}${p}`)).status, 404, p);
    const big = await post(`<a>${'x'.repeat(EWS_MAX_BODY)}</a>`, ALICE, s.url);
    assert.equal(big.status, 413);
    assert.equal(big.headers.get('x-responsecode'), null);
    assert.match(big.text, /<faultstring>The request is too large\.<\/faultstring>/);
    const wrong = await post(envelope(`<FindItem xmlns="${NS_M}"/>`), ALICE, s.url);
    assert.equal(wrong.status, 500);
    assert.match(wrong.text, /only supports the GetUserAvailability operation/);
  } finally { s.server.close(); }
});
