/**
 * SOAP 1.1 parsing and serialisation of the availability endpoint (MS-OXWAVLS):
 * only GetUserAvailabilityRequest is understood, every other body is a SOAP fault.
 *
 * Hardening: the body is capped (EWS_MAX_BODY, enforced by the body parser), a
 * document type declaration is refused before parsing (SOAP 1.1 §3 forbids one;
 * no DTD, no entities), only a body starting with `<` is parsed (no JSON / YAML
 * format sniffing), the parser (xmlbuilder2) expands no entities, nesting is capped
 * (MAX_DEPTH) and so is the number of attributes (MAX_ATTRIBUTES), both measured before parsing,
 * and the request limits (mailboxes, time window, merge
 * interval) are checked before any data is read.
 */
import { create } from 'xmlbuilder2';
import { DAY_NAMES, parseRequestDateTime, type RequestTimeZone, type ZoneChange } from './time-zone.js';

/** A GetUserAvailability request for 50 mailboxes is about 15 KB. */
export const EWS_MAX_BODY = 32 * 1024;
export const NS_SOAP = 'http://schemas.xmlsoap.org/soap/envelope/';
export const NS_M = 'http://schemas.microsoft.com/exchange/services/2006/messages';
export const NS_T = 'http://schemas.microsoft.com/exchange/services/2006/types';
export const NS_E = 'http://schemas.microsoft.com/exchange/services/2006/errors';

/** Most MailboxData entries per request (REST free/busy: 50; MS-OXWAVLS default 100). */
export const MAX_MAILBOXES = 50;
/** Longest time window (MS-OXWAVLS 3.1.4.1.3.13: 42 or 62 days; REST free/busy: 90). */
export const MAX_WINDOW_DAYS = 42;
const MAX_DEPTH = 32;
/** Attributes (namespace declarations included) per document; a real request has a few dozen. */
const MAX_ATTRIBUTES = 2000;

export type FreeBusyView = 'MergedOnly' | 'FreeBusy' | 'FreeBusyMerged' | 'Detailed' | 'DetailedMerged';
const VIEWS: readonly FreeBusyView[] = ['MergedOnly', 'FreeBusy', 'FreeBusyMerged', 'Detailed', 'DetailedMerged'];

export interface AvailabilityRequest {
  timeZone: RequestTimeZone;
  /** Requested addresses in request order (as sent, trimmed). */
  mailboxes: string[];
  /** Absent when only meeting suggestions were asked for. */
  freeBusy: { start: number; end: number; intervalMinutes: number; view: FreeBusyView } | null;
  suggestions: boolean;
}

/** A request the service refuses as a whole (SOAP fault, HTTP 500). */
export class SoapFault extends Error {
  constructor(readonly responseCode: string, message: string, readonly errorCode?: number) { super(message); }
}

interface El { ns: string; name: string; children: El[]; text: string }

interface DomNode {
  nodeType: number;
  namespaceURI: string | null;
  localName: string | null;
  textContent: string | null;
  childNodes: Iterable<DomNode>;
}

function toEl(node: DomNode, depth: number): El {
  if (depth > MAX_DEPTH) throw new SoapFault('ErrorInvalidRequest', 'The request is nested too deeply.');
  const children: El[] = [];
  for (const c of node.childNodes) if (c.nodeType === 1) children.push(toEl(c, depth + 1));
  return { ns: node.namespaceURI ?? '', name: node.localName ?? '', children, text: children.length ? '' : (node.textContent ?? '').trim() };
}

/** Index of the last character of `end` at or after `from` (the end of `xml` when absent). */
const skipTo = (xml: string, from: number, end: string): number => {
  const at = xml.indexOf(end, from);
  return at < 0 ? xml.length : at + end.length - 1;
};

/**
 * Deepest element nesting of `xml` (root = 1) and number of attributes by one linear scan,
 * without parsing: a start tag opens a level (quoted attribute values are skipped, so
 * `<a b="/>">` is no empty-element tag), `</` closes one; empty-element tags, comments, CDATA,
 * PIs and declarations do not count. An attribute is an `=` outside quotes in a start tag.
 * Returns as soon as either limit is passed.
 */
export function scanMarkup(xml: string, depthLimit = Infinity, attributeLimit = Infinity): { depth: number; attributes: number } {
  let depth = 0;
  let max = 0;
  let attributes = 0;
  for (let i = xml.indexOf('<'); i >= 0; i = xml.indexOf('<', i + 1)) {
    const next = xml[i + 1];
    if (next === '/') { if (depth > 0) depth--; continue; }
    if (xml.startsWith('<!--', i)) { i = skipTo(xml, i + 4, '-->'); continue; }
    if (xml.startsWith('<![CDATA[', i)) { i = skipTo(xml, i + 9, ']]>'); continue; }
    if (next === '?') { i = skipTo(xml, i + 2, '?>'); continue; } // a PI may contain '>'
    if (next === '!') { i = skipTo(xml, i + 2, '>'); continue; }
    let quote = '';
    let j = i + 1;
    for (; j < xml.length; j++) {
      const c = xml[j];
      if (quote) { if (c === quote) quote = ''; } else if (c === '"' || c === "'") quote = c; else if (c === '>') break;
      else if (c === '=' && ++attributes > attributeLimit) return { depth: max, attributes };
    }
    if (xml[j - 1] !== '/' && ++depth > max) {
      max = depth;
      if (max > depthLimit) return { depth: max, attributes };
    }
    i = j;
  }
  return { depth: max, attributes };
}

/** Deepest element nesting of `xml` (see scanMarkup); returns as soon as `limit` is passed. */
export const nestingDepth = (xml: string, limit = Infinity): number => scanMarkup(xml, limit).depth;

/**
 * Parses the XML document; DTDs are refused, malformed XML is a fault. Only XML reaches the
 * parser: xmlbuilder2 `create(string)` sniffs the format (JSON, or YAML whose aliases expand)
 * and takes XML exactly when the text starts with `<` (XMLBuilderImpl.ele), so every other
 * first character is refused here. Nesting (toEl checks again) and attributes are counted
 * before parsing: an attribute flood costs the parser far more than the scan.
 */
export function parseXmlDocument(body: string): El {
  if (/<!DOCTYPE|<!ENTITY/i.test(body)) throw new SoapFault('ErrorInvalidRequest', 'Document type declarations are not allowed.');
  const xml = body.replace(/^\uFEFF/, '').trimStart();
  if (!xml.startsWith('<')) throw new SoapFault('ErrorInvalidRequest', 'The request is not well-formed XML.');
  const scan = scanMarkup(xml, MAX_DEPTH, MAX_ATTRIBUTES);
  if (scan.depth > MAX_DEPTH) throw new SoapFault('ErrorInvalidRequest', 'The request is nested too deeply.');
  if (scan.attributes > MAX_ATTRIBUTES) throw new SoapFault('ErrorInvalidRequest', 'The request has too many attributes.');
  let root: DomNode;
  try {
    root = create(xml).root().node as unknown as DomNode;
  } catch {
    throw new SoapFault('ErrorInvalidRequest', 'The request is not well-formed XML.');
  }
  if (root.nodeType !== 1) throw new SoapFault('ErrorInvalidRequest', 'The request is not well-formed XML.');
  return toEl(root, 1);
}

// Children of the request body are matched by local name: the operation element itself is
// checked for the messages namespace, its content is not (clients differ in the prefixes).
const child = (el: El | undefined, name: string): El | undefined => el?.children.find((c) => c.name === name);
const children = (el: El | undefined, name: string): El[] => el?.children.filter((c) => c.name === name) ?? [];

function int(el: El | undefined, name: string, min: number, max: number): number {
  const text = child(el, name)?.text ?? '';
  const n = /^[+-]?\d{1,6}$/.test(text) ? Number(text) : NaN;
  if (!(n >= min && n <= max)) throw new SoapFault('ErrorInvalidRequest', `TimeZone: invalid ${name}.`);
  return n;
}

function zoneChange(el: El | undefined, name: string): ZoneChange {
  const c = child(el, name);
  if (!c) throw new SoapFault('ErrorInvalidRequest', `TimeZone: ${name} is missing.`);
  const time = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(child(c, 'Time')?.text ?? '');
  const day = DAY_NAMES.indexOf((child(c, 'DayOfWeek')?.text ?? '') as typeof DAY_NAMES[number]);
  if (!time || Number(time[1]) > 23 || Number(time[2]) > 59 || day < 0) throw new SoapFault('ErrorInvalidRequest', `TimeZone: invalid ${name}.`);
  const yearText = child(c, 'Year')?.text;
  return {
    bias: int(c, 'Bias', -1440, 1440),
    minute: Number(time[1]) * 60 + Number(time[2]),
    dayOrder: int(c, 'DayOrder', 0, 31),
    month: int(c, 'Month', 0, 12),
    dayOfWeek: day,
    year: yearText && /^\d{4}$/.test(yearText) ? Number(yearText) : null,
  };
}

function timeZoneOf(el: El | undefined): RequestTimeZone {
  if (!el) throw new SoapFault('ErrorInvalidRequest', 'TimeZone is missing.');
  return { bias: int(el, 'Bias', -1440, 1440), standard: zoneChange(el, 'StandardTime'), daylight: zoneChange(el, 'DaylightTime') };
}

/** The GetUserAvailability request of a SOAP envelope; anything else is a SoapFault. */
export function parseAvailabilityRequest(body: string): AvailabilityRequest {
  const env = parseXmlDocument(body);
  if (env.ns !== NS_SOAP || env.name !== 'Envelope') throw new SoapFault('ErrorInvalidRequest', 'Not a SOAP 1.1 envelope.');
  const soapBody = env.children.find((c) => c.ns === NS_SOAP && c.name === 'Body');
  const op = soapBody?.children[0];
  if (!op || op.ns !== NS_M || op.name !== 'GetUserAvailabilityRequest' || soapBody!.children.length !== 1) {
    throw new SoapFault('ErrorInvalidRequest', 'This server only supports the GetUserAvailability operation.');
  }

  const timeZone = timeZoneOf(child(op, 'TimeZone'));
  const entries = children(child(op, 'MailboxDataArray'), 'MailboxData');
  // MS-OXWAVLS 3.1.4.1: an empty MailboxData array is a SOAP fault (ErrorCode 5001)
  if (entries.length === 0) throw new SoapFault('ErrorInvalidRequest', 'The MailboxData array is empty.', 5001);
  if (entries.length > MAX_MAILBOXES) {
    throw new SoapFault('ErrorMailboxDataArrayTooBig', `At most ${MAX_MAILBOXES} mailboxes can be queried at once.`);
  }
  const mailboxes = entries.map((m) => (child(child(m, 'Email'), 'Address')?.text ?? '').slice(0, 320));

  const options = child(op, 'FreeBusyViewOptions');
  const suggestions = child(op, 'SuggestionsViewOptions') !== undefined;
  if (!options) {
    if (!suggestions) throw new SoapFault('ErrorInvalidRequest', 'FreeBusyViewOptions is missing.');
    return { timeZone, mailboxes, freeBusy: null, suggestions };
  }
  const window = child(options, 'TimeWindow');
  const start = parseRequestDateTime(child(window, 'StartTime')?.text ?? '', timeZone);
  const end = parseRequestDateTime(child(window, 'EndTime')?.text ?? '', timeZone);
  if (start === null || end === null || end <= start) throw new SoapFault('ErrorInvalidTimeInterval', 'The time window is invalid.');
  if (end - start > MAX_WINDOW_DAYS * 86_400_000) {
    throw new SoapFault('ErrorTimeIntervalTooBig', `The time window is longer than ${MAX_WINDOW_DAYS} days.`);
  }
  const intervalText = child(options, 'MergedFreeBusyIntervalInMinutes')?.text;
  const intervalMinutes = intervalText === undefined ? 30 : /^\d{1,4}$/.test(intervalText) ? Number(intervalText) : NaN;
  if (!(intervalMinutes >= 5 && intervalMinutes <= 1440)) {
    throw new SoapFault('ErrorInvalidMergedFreeBusyInterval', 'MergedFreeBusyIntervalInMinutes must be between 5 and 1440.');
  }
  const viewText = child(options, 'RequestedView')?.text ?? 'FreeBusy';
  const view = VIEWS.find((v) => v === viewText);
  if (!view) throw new SoapFault('ErrorInvalidFreeBusyViewType', 'The requested free/busy view is not valid.');
  return { timeZone, mailboxes, freeBusy: { start, end, intervalMinutes, view }, suggestions };
}

// ─── Serialisation ───────────────────────────────────────────────────────────

export function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!)
    // characters XML 1.0 cannot carry
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '');
}

/** ServerVersionInfo header as in the MS-OXWAVLS examples (Availability schema version). */
const HEADER = `<s:Header><t:ServerVersionInfo MajorVersion="8" MinorVersion="1" MajorBuildNumber="240" MinorBuildNumber="5" xmlns:t="${NS_T}"/></s:Header>`;

export function soapEnvelope(body: string): string {
  return `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="${NS_SOAP}">${HEADER}<s:Body>${body}</s:Body></s:Envelope>`;
}

/** A SOAP 1.1 fault (sent with HTTP 500); `detail` names the response code. */
export function soapFault(fault: SoapFault, faultCode: 'Client' | 'Server' = 'Client'): string {
  const detail = fault.errorCode !== undefined
    ? `<ErrorCode xmlns="${NS_M}">${fault.errorCode}</ErrorCode>`
    : `<e:ResponseCode xmlns:e="${NS_E}">${escapeXml(fault.responseCode)}</e:ResponseCode><e:Message xmlns:e="${NS_E}">${escapeXml(fault.message)}</e:Message>`;
  return soapEnvelope(`<s:Fault><faultcode>s:${faultCode}</faultcode><faultstring>${escapeXml(fault.message)}</faultstring><detail>${detail}</detail></s:Fault>`);
}
