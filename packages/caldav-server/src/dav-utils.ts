/**
 * Shared WebDAV helpers for CalDAV + CardDAV: ETag / CTag / sync-token derivation,
 * conditional-request handling (RFC 7232 If-Match / If-None-Match), a
 * namespace-aware XML request parser, the REPORT request classifier and the
 * multistatus / DAV:error response builders.
 */
import { createHash } from 'node:crypto';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { create } from 'xmlbuilder2';
import { createLogger } from '@coremail/core/logger';

const log = createLogger('dav');

export const NS_DAV = 'DAV:';
export const NS_CALDAV = 'urn:ietf:params:xml:ns:caldav';
export const NS_CARDDAV = 'urn:ietf:params:xml:ns:carddav';
export const NS_CS = 'http://calendarserver.org/ns/';
export const NS_APPLE = 'http://apple.com/ns/ical/';

/**
 * RFC 4918 §10.1 compliance classes. Class 2 (LOCK) and `access-control` (the RFC
 * 3744 ACL method) are NOT implemented and therefore not advertised (v7.1.0).
 */
export const DAV_COMPLIANCE = '1, 3, calendar-access, addressbook';
export const DAV_ALLOW = 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCALENDAR, REPORT';

/** Strong ETag of a resource: changes whenever the row changes (updatedAt) or the id differs. */
export function etagFor(id: string, updatedAt: Date): string {
  const h = createHash('sha1').update(`${id}\0${updatedAt.getTime()}`).digest('hex').slice(0, 20);
  return `"${h}"`;
}

/**
 * Collection tag (CS:getctag, DAV:sync-token): derived from the member count and the
 * newest updatedAt — an edit bumps updatedAt, a delete changes the count, a create both.
 */
export function collectionTag(count: number, maxUpdatedAt: Date | null): string {
  return `${count}-${maxUpdatedAt ? maxUpdatedAt.getTime() : 0}`;
}

export const SYNC_TOKEN_PREFIX = 'http://coremail.invalid/ns/sync/';

/**
 * 10.10.7: `v2-<count>-<newest change or deletion>` — a later REPORT answers the token with
 * the delta since that time (tombstones, storage dav-tombstones.ts). Tokens without `v2-`
 * (before 10.10.7) are never current, so they get DAV:valid-sync-token → full resync.
 */
export function syncTokenFor(ctag: string): string {
  return `${SYNC_TOKEN_PREFIX}v2-${ctag}`;
}

/** Tokens are answered with a delta for this long (tombstones are kept 30 days). */
export const SYNC_TOKEN_MAX_AGE_MS = 29 * 86_400_000;
/** A write whose updatedAt lies up to this much before a token may commit after it was issued. */
export const SYNC_SLACK_MS = 5_000;

/**
 * What a sync-collection REPORT with `token` must answer: `full` (no token), `none` (the
 * token is current), `delta` (changes and deletions after `since`) or `invalid` (unknown,
 * pre-10.10.7 or older than SYNC_TOKEN_MAX_AGE_MS → 403 DAV:valid-sync-token).
 */
export function syncRequest(token: string | null, current: string, now = Date.now()):
  { kind: 'full' } | { kind: 'none' } | { kind: 'delta'; since: Date } | { kind: 'invalid' } {
  if (!token) return { kind: 'full' };
  if (token === current) return { kind: 'none' };
  const m = token.startsWith(SYNC_TOKEN_PREFIX) ? /^v2-\d+-(\d+)$/.exec(token.slice(SYNC_TOKEN_PREFIX.length)) : null;
  const t = m ? Number(m[1]) : NaN;
  if (!Number.isSafeInteger(t) || t < now - SYNC_TOKEN_MAX_AGE_MS) return { kind: 'invalid' };
  return { kind: 'delta', since: new Date(t - SYNC_SLACK_MS) };
}

/** Newest of the given dates (null when none). */
export function newest(...dates: Array<Date | null | undefined>): Date | null {
  return dates.reduce<Date | null>((m, d) => (d && (!m || d > m) ? d : m), null);
}

function parseEtagList(header: string): string[] {
  return header.split(',').map((s) => s.trim().replace(/^W\//, '')).filter(Boolean);
}

/**
 * Evaluate If-Match / If-None-Match for a write (PUT/DELETE) or read (GET).
 * `currentEtag` is null when the resource does not exist.
 * Returns the status to answer with (412, or 304 for a GET If-None-Match hit), or null to proceed.
 */
export function checkPreconditions(
  method: string,
  headers: { ifMatch?: string | undefined; ifNoneMatch?: string | undefined },
  currentEtag: string | null,
): 304 | 412 | null {
  if (headers.ifMatch !== undefined) {
    const list = parseEtagList(headers.ifMatch);
    if (currentEtag === null) return 412;
    if (!list.includes('*') && !list.includes(currentEtag)) return 412;
  }
  if (headers.ifNoneMatch !== undefined) {
    const list = parseEtagList(headers.ifNoneMatch);
    const hit = currentEtag !== null && (list.includes('*') || list.includes(currentEtag));
    if (hit) return method === 'GET' || method === 'HEAD' ? 304 : 412;
  }
  return null;
}

export function preconditionHeaders(req: Request): { ifMatch?: string; ifNoneMatch?: string } {
  const ifMatch = req.get('If-Match');
  const ifNoneMatch = req.get('If-None-Match');
  return {
    ...(ifMatch !== undefined ? { ifMatch } : {}),
    ...(ifNoneMatch !== undefined ? { ifNoneMatch } : {}),
  };
}

// ─── XML request parsing ─────────────────────────────────────────────────────

/** Namespace-resolved XML element (CDATA, entities and attributes on any element handled). */
export interface XmlEl {
  ns: string;
  name: string;
  attrs: Record<string, string>;
  children: XmlEl[];
  /** Text content of a leaf element; '' for an element with child elements. */
  text: string;
}

interface DomNode {
  nodeType: number;
  namespaceURI: string | null;
  localName: string | null;
  textContent: string | null;
  childNodes: Iterable<DomNode>;
  attributes?: Iterable<{ localName: string; value: string }>;
}

/** Deepest element nesting a DAV request body may have (real bodies stay below 10). */
export const MAX_XML_DEPTH = 64;

/** A request body nested deeper than MAX_XML_DEPTH — asyncHandler answers 400. */
export class XmlTooDeepError extends Error {}

function toXmlEl(node: DomNode, depth: number): XmlEl {
  if (depth > MAX_XML_DEPTH) throw new XmlTooDeepError(`XML nested deeper than ${MAX_XML_DEPTH}`);
  const attrs: Record<string, string> = {};
  for (const a of node.attributes ?? []) attrs[a.localName] = a.value;
  const children: XmlEl[] = [];
  for (const c of node.childNodes) if (c.nodeType === 1) children.push(toXmlEl(c, depth + 1));
  // textContent walks the whole subtree: read it on leaves only (linear, not quadratic)
  const text = children.length === 0 ? node.textContent ?? '' : '';
  return { ns: node.namespaceURI ?? '', name: node.localName ?? '', attrs, children, text };
}

/**
 * Parse an XML request body. Null for an empty or malformed body. No entity expansion.
 * Throws XmlTooDeepError for a body nested deeper than MAX_XML_DEPTH.
 */
export function parseXml(body: unknown): XmlEl | null {
  if (typeof body !== 'string' || !body.trim()) return null;
  let root: DomNode;
  try {
    root = create(body).root().node as unknown as DomNode;
  } catch {
    return null;
  }
  return root.nodeType === 1 ? toXmlEl(root, 1) : null;
}

export function xmlChild(el: XmlEl | null | undefined, ns: string, name: string): XmlEl | undefined {
  return el?.children.find((c) => c.ns === ns && c.name === name);
}

export function xmlChildren(el: XmlEl | null | undefined, ns: string, name: string): XmlEl[] {
  return el ? el.children.filter((c) => c.ns === ns && c.name === name) : [];
}

function walk(el: XmlEl, visit: (e: XmlEl) => void): void {
  visit(el);
  for (const c of el.children) walk(c, visit);
}

export type ReportKind = 'calendar-query' | 'calendar-multiget' | 'addressbook-query' | 'addressbook-multiget' | 'sync-collection' | 'unknown';

export interface ReportRequest {
  kind: ReportKind;
  hrefs: string[];
  syncToken: string | null;
  timeRange: { start: Date | null; end: Date | null } | null;
  /** true when the client asked for calendar-data / address-data (or sent no prop list). */
  wantsData: boolean;
  /** Component names in comp-filters (e.g. VCALENDAR, VEVENT, VTODO). */
  compFilters: string[];
  /** CALDAV:filter / CARDDAV:filter element (null when absent). */
  filter: XmlEl | null;
  /** CALDAV:calendar-data / CARDDAV:address-data element of the prop list (expand, limit-recurrence-set). */
  dataElement: XmlEl | null;
  /** CARDDAV:limit/nresults (RFC 6352 §8.6.1). */
  limit: number | null;
}

export function parseCaldavUtc(v: string | undefined): Date | null {
  if (!v) return null;
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(v.trim());
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])));
}

const REPORT_NS: Record<string, string> = {
  'calendar-query': NS_CALDAV,
  'calendar-multiget': NS_CALDAV,
  'addressbook-query': NS_CARDDAV,
  'addressbook-multiget': NS_CARDDAV,
  'sync-collection': NS_DAV,
};

/** Classify a REPORT body (namespace-aware). */
export function parseReportRequest(body: unknown): ReportRequest {
  const root = parseXml(body);
  const empty: ReportRequest = {
    kind: 'unknown', hrefs: [], syncToken: null, timeRange: null, wantsData: true,
    compFilters: [], filter: null, dataElement: null, limit: null,
  };
  if (!root) return empty;
  const kind = (REPORT_NS[root.name] === root.ns ? root.name : 'unknown') as ReportKind;

  const prop = xmlChild(root, NS_DAV, 'prop');
  const dataElement = prop?.children.find((c) =>
    (c.ns === NS_CALDAV && c.name === 'calendar-data') || (c.ns === NS_CARDDAV && c.name === 'address-data')) ?? null;
  const filter = root.children.find((c) => c.name === 'filter' && (c.ns === NS_CALDAV || c.ns === NS_CARDDAV)) ?? null;

  const compFilters: string[] = [];
  let timeRange: ReportRequest['timeRange'] = null;
  if (filter) {
    walk(filter, (e) => {
      if (e.ns !== NS_CALDAV) return;
      if (e.name === 'comp-filter' && e.attrs['name']) compFilters.push(e.attrs['name'].toUpperCase());
      if (e.name === 'comp-filter' && !timeRange) {
        const tr = xmlChild(e, NS_CALDAV, 'time-range');
        if (tr) timeRange = { start: parseCaldavUtc(tr.attrs['start']), end: parseCaldavUtc(tr.attrs['end']) };
      }
    });
  }
  const token = xmlChild(root, NS_DAV, 'sync-token');
  const nresults = xmlChild(xmlChild(root, NS_CARDDAV, 'limit'), NS_CARDDAV, 'nresults');
  const n = nresults ? Number.parseInt(nresults.text.trim(), 10) : NaN;

  return {
    kind,
    hrefs: xmlChildren(root, NS_DAV, 'href').map((h) => h.text.trim()).filter(Boolean),
    syncToken: token ? token.text.trim() : null,
    timeRange,
    wantsData: !prop || dataElement !== null,
    compFilters,
    filter,
    dataElement,
    limit: Number.isFinite(n) && n > 0 ? n : null,
  };
}

/** Last path segment without extension (`/dav/calendars/u/c/abc.ics` → `abc`). */
export function resourceIdFromHref(href: string, ext: '.ics' | '.vcf'): string {
  let path = href;
  try { path = new URL(href, 'http://x').pathname; } catch { /* keep raw */ }
  let last: string;
  // a bad %-escape names no resource: '' matches no row → 404 for that href
  try { last = decodeURIComponent(path.replace(/\/+$/, '').split('/').pop() ?? ''); } catch { return ''; }
  return last.endsWith(ext) ? last.slice(0, -ext.length) : last;
}

// ─── Responses ───────────────────────────────────────────────────────────────

export type XmlNode = ReturnType<typeof create>;

export function xmlResponse(root: XmlNode): string {
  return root.end({ prettyPrint: false });
}

/** `<d:multistatus>` with every prefix the DAV routers use (d, c, ab, cs, ic). */
export function newMultistatus(): XmlNode {
  return create({ version: '1.0', encoding: 'utf-8' })
    .ele('d:multistatus', { 'xmlns:d': NS_DAV, 'xmlns:c': NS_CALDAV, 'xmlns:ab': NS_CARDDAV, 'xmlns:cs': NS_CS, 'xmlns:ic': NS_APPLE });
}

export function sendMultistatus(res: Response, doc: XmlNode, status = 207): void {
  res.status(status).set('Content-Type', 'application/xml; charset=utf-8').send(xmlResponse(doc));
}

/**
 * Send a DAV:error body (RFC 4918 §16) with one precondition element, e.g.
 * `sendDavError(res, 403, 'c:supported-calendar-component')`. `fill` adds children.
 */
export function sendDavError(res: Response, status: number, element: string, fill?: (el: XmlNode) => void): void {
  const el = create({ version: '1.0', encoding: 'utf-8' })
    .ele('d:error', { 'xmlns:d': NS_DAV, 'xmlns:c': NS_CALDAV, 'xmlns:ab': NS_CARDDAV })
    .ele(element);
  fill?.(el);
  res.status(status).set('Content-Type', 'application/xml; charset=utf-8').send(xmlResponse(el.up()));
}

/** Most DAV:href elements one calendar-/addressbook-multiget REPORT may name. */
export const MAX_MULTIGET_HREFS = 1000;

/**
 * Refuses a multiget naming more than MAX_MULTIGET_HREFS resources with 403 and
 * the DAV:number-of-matches-within-limits condition (RFC 5323 §5.17 / RFC 6578);
 * the client splits the request. True when the response was sent.
 */
export function refuseOversizedMultiget(res: Response, report: ReportRequest): boolean {
  if (report.hrefs.length <= MAX_MULTIGET_HREFS) return false;
  sendDavError(res, 403, 'd:number-of-matches-within-limits');
  return true;
}

/** Calendar/address data one REPORT may produce in total (expanded instances, multiget objects). */
export const EXPAND_BUDGET_BYTES = 16 * 1024 * 1024;

/** Multiget hrefs naming distinct resources (first href per id, request order kept). */
export function uniqueMultigetHrefs(hrefs: string[], ext: '.ics' | '.vcf'): Array<{ href: string; id: string }> {
  const seen = new Set<string>();
  const out: Array<{ href: string; id: string }> = [];
  for (const href of hrefs) {
    const id = resourceIdFromHref(href, ext);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ href, id });
  }
  return out;
}

/**
 * Running total of the object data a multiget writes: `spend(data)` is false once the
 * total passes the budget — the caller then answers like refuseOversizedMultiget.
 */
export function multigetBudget(bytes = EXPAND_BUDGET_BYTES): (data: string) => boolean {
  let left = bytes;
  return (data) => (left -= Buffer.byteLength(data)) >= 0;
}

export function principalHref(userId: string): string {
  return `/dav/principals/${encodeURIComponent(userId)}/`;
}

/** DAV:current-user-principal (RFC 5397) — answered on every resource. */
export function appendCurrentUserPrincipal(prop: XmlNode, req: Request): void {
  const id = req.davUser?.userId;
  const el = prop.ele('d:current-user-principal');
  if (id) el.ele('d:href').txt(principalHref(id));
  else el.ele('d:unauthenticated');
}

/**
 * The `:userId` path segment must be the authenticated user's own id (every
 * collection lives below the user's own home). Answers 403 and returns false otherwise.
 */
export function requireOwnPath(req: Request, res: Response): boolean {
  const userId = (req.params as { userId?: string }).userId;
  if (!req.davUser || req.davUser.userId !== userId) {
    res.status(403).send('Forbidden');
    return false;
  }
  return true;
}

/** Properties named in a PROPPATCH body: `set` and `remove` instructions in document order. */
export function parseProppatch(body: unknown): Array<{ op: 'set' | 'remove'; prop: XmlEl }> | null {
  const root = parseXml(body);
  if (!root || root.ns !== NS_DAV || root.name !== 'propertyupdate') return null;
  const out: Array<{ op: 'set' | 'remove'; prop: XmlEl }> = [];
  for (const c of root.children) {
    if (c.ns !== NS_DAV || (c.name !== 'set' && c.name !== 'remove')) continue;
    for (const prop of xmlChildren(c, NS_DAV, 'prop')) for (const p of prop.children) out.push({ op: c.name, prop: p });
  }
  return out;
}

const PREFIX: Record<string, string> = { [NS_DAV]: 'd', [NS_CALDAV]: 'c', [NS_CARDDAV]: 'ab', [NS_CS]: 'cs', [NS_APPLE]: 'ic' };

/**
 * Multistatus for a PROPPATCH / MKCALENDAR result: one propstat per status.
 * Properties of foreign namespaces get their own xmlns declaration.
 */
export function appendPropResults(response: XmlNode, results: Array<{ prop: XmlEl; status: number }>): void {
  const byStatus = new Map<number, XmlEl[]>();
  for (const r of results) byStatus.set(r.status, [...(byStatus.get(r.status) ?? []), r.prop]);
  for (const [status, props] of byStatus) {
    const ps = response.ele('d:propstat');
    const prop = ps.ele('d:prop');
    for (const p of props) {
      const prefix = PREFIX[p.ns];
      if (prefix) prop.ele(`${prefix}:${p.name}`);
      else prop.ele(p.ns || null, p.name);
    }
    ps.ele('d:status').txt(`HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? ''}`.trim());
  }
}

const STATUS_TEXT: Record<number, string> = { 200: 'OK', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 424: 'Failed Dependency' };

/** PROPPATCH on a resource without writable properties: 403 for each property (RFC 4918 §9.2). */
export function sendReadOnlyProppatch(req: Request, res: Response, href: string): void {
  const ops = parseProppatch(req.body);
  if (!ops) { res.status(400).send('Bad Request — DAV:propertyupdate expected'); return; }
  const doc = newMultistatus();
  const r = doc.ele('d:response');
  r.ele('d:href').txt(href);
  appendPropResults(r, ops.map((o) => ({ prop: o.prop, status: 403 })));
  sendMultistatus(res, doc);
}

/** A Prisma unique-constraint violation (concurrent create with the same key). */
export function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

/**
 * CALDAV:no-uid-conflict (RFC 4791 §5.3.2.1) naming the resource that holds the UID;
 * without `href` when the caller may not see that resource (10.15.1).
 */
export function sendUidConflict(res: Response, href?: string): void {
  sendDavError(res, 409, 'c:no-uid-conflict', href ? (el) => { el.ele('d:href').txt(href); } : undefined);
}

/** Express 4 does not catch rejected promises — answer 500 instead of crashing/hanging. */
export function asyncHandler(fn: (req: Request, res: Response, next: NextFunction) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch((err: unknown) => {
      if (err instanceof XmlTooDeepError) { if (!res.headersSent) res.status(400).send('Bad Request — XML nested too deeply'); return; }
      log.error({ err, method: req.method, path: req.path }, 'DAV handler failed');
      if (!res.headersSent) res.status(500).send('Internal Server Error');
    });
  };
}
