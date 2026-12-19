/**
 * Table ROPs (MS-OXCTABL 2.2.2): RopSetColumns, RopSortTable, RopRestrict,
 * RopQueryRows, RopSeekRow, RopQueryPosition — over hierarchy, contents and
 * attachment tables.
 *
 * A table is a snapshot taken when it is first used and re-taken after
 * RopSortTable / RopRestrict. Rows are filtered and sorted in memory.
 * Categorized sorts are answered flat (no header rows; the debug log names such a sort). In rows, strings are
 * cut to 255 characters and binaries to 510 bytes (the full value is read
 * from the object). QueryRows returns as many rows as fit into the output
 * buffer; when not even one fits, RopBufferTooSmall asks for more room.
 */
import { Ec, RopError, RopId } from '../codes.js';
import { assertMemory, defineRop, NeedsMoreSpace, objectOf, okResponse, type RopContext, type RopDef } from '../context.js';
import { lookupProperty, type LookupResult, type PropertyBag } from '../../props/bag.js';
import { compareValues, describeRestriction, evaluateRestriction, parseRestriction, restrictionNodeCount } from '../../props/restriction.js';
import { writePropertyRow } from '../../props/row.js';
import { PropType, propTypeOf, Tag } from '../../props/tags.js';
import { BufferReader } from '../../wire/reader.js';
import { BufferWriter } from '../../wire/writer.js';
import { folderBag, messageSummaryBag } from '../../objects/props.js';
import { rowsBytes } from '../../objects/footprint.js';
import { folderNode, refreshView } from './common.js';
import { appointmentWritable, calendarItems } from './calendar.js';
import { contactTableRows } from './contacts.js';
import { messageBagWithRecipients, outboxRows } from './message.js';
import { messageCounter } from '../../ics/keys.js';
import { appointmentOf } from '../../objects/appointment.js';
import { associatedBag } from '../../objects/associated.js';
import { FREEBUSY_ITEMS_KEY } from '../../ids.js';
import type { LogonState, SortOrder, TableState } from '../../objects/state.js';
import type { PropValue } from '../../props/values.js';
import { describeSource, describeTag, ropLog as log } from './debug.js';

/**
 * 10.14.1 (debug): the columns the rows just sent do not have, with how many rows miss each —
 * such a column is an error value inside the row, never a failed ROP.
 */
function logRows(rop: string, logon: LogonState, table: TableState, sent: readonly PropertyBag[], total: number, read: Record<string, unknown> = {}): void {
  if (!log.isLevelEnabled('debug')) return;
  const missing: Record<string, number> = {};
  for (const bag of sent) {
    for (const c of table.columns) {
      const r = lookupProperty(bag, c);
      if (r.found && 'value' in r) continue;
      const k = describeTag(logon.named, c);
      missing[k] = (missing[k] ?? 0) + 1;
    }
  }
  log.debug({ table: describeSource(table.source), sent: sent.length, total, ...read, missing }, `${rop}: rows`);
}

const TABLE_STATUS_COMPLETE = 0x00;
const ORIGIN_BEGINNING = 0x00;
const ORIGIN_CURRENT = 0x01;
const ORIGIN_END = 0x02;
const QUERY_NO_ADVANCE = 0x01;
const MAX_TABLE_STRING = 255;
const MAX_TABLE_BINARY = 510;
const MAX_COLUMNS = 512;
export const MAX_RESTRICTION_NODES = 1024;
/** RopId + index + ReturnValue + Origin + RowCount. */
const QUERY_HEADER = 9;

/**
 * 10.15.0: the reserved entries of every permissions list (MS-OXCPERM 2.2.5 / 2.2.6): the default
 * user (0, name "") and the anonymous user (all ones, "Anonymous"). Neither gets a right here:
 * folder permissions are managed in webmail and this path must never show more than they grant.
 */
function reservedPermissionRows(): PropertyBag[] {
  const row = (id: bigint, name: string): PropertyBag => new Map<number, PropValue>([
    [Tag.MemberId, id], [Tag.MemberName, name], [Tag.MemberRights, 0], [Tag.EntryId, Buffer.alloc(0)],
  ]);
  return [row(0n, ''), row(-1n, 'Anonymous')];
}

/**
 * 10.15.0: what every row of a contents table has. Without categories the depth of a row is 0
 * (MS-OXCTABL 2.2.1.4); a message always has a status (MS-OXCMSG 2.2.1.8), 0 as no bit is kept.
 */
function contentsRow(bag: PropertyBag): PropertyBag {
  if (!bag.has(Tag.Depth)) bag.set(Tag.Depth, 0);
  if (!bag.has(Tag.MessageStatus)) bag.set(Tag.MessageStatus, 0);
  return bag;
}

/** Rows of a hierarchy table from the logon's current view (10.16.2: also the notification bus). */
export function hierarchyBags(logon: LogonState, src: { folderCounter: bigint; depth: boolean }): PropertyBag[] {
  const view = logon.view;
  const counter = folderNode(logon, src.folderCounter).counter;
  const entries = src.depth ? view.descendants(counter) : view.children(counter).map((n) => ({ node: n, depth: 1 }));
  return entries.map(({ node: child, depth }) => {
    const bag = folderBag(logon, child);
    bag.set(Tag.Depth, depth - 1);
    return bag;
  });
}

async function sourceRows(ctx: RopContext, logon: LogonState, table: TableState): Promise<PropertyBag[]> {
  const src = table.source;
  if (src.kind === 'permissions') return reservedPermissionRows();
  if (src.kind === 'rules') return [];
  if (src.kind === 'attachments') {
    return src.message.attachments.filter((a) => a.saved).map((a) => a.props);
  }
  await refreshView(ctx.store, logon);
  const node = folderNode(logon, src.folderCounter);
  if (src.kind === 'hierarchy') return hierarchyBags(logon, src);
  if (src.associated) {
    const rows = await ctx.store.listAssociated(logon.mailbox.mailboxId, node.counter);
    return rows.map((r) => associatedBag(logon.guids, logon.named, r));
  }
  if (node.calendar) {
    const now = ctx.now();
    const calendar = node.calendar;
    // 10.14.1: a row has what the opened appointment has (recipient display strings, attachments flag, access)
    return (await calendarItems(ctx.store, logon, calendar.id)).flatMap((i) => {
      const a = appointmentOf(logon, node.counter, i.counter, i.record, now);
      return a ? [messageBagWithRecipients({ ...a, summary: null, contentLoaded: true, readOnly: !appointmentWritable(logon, calendar, i.record) })] : [];
    });
  }
  if (node.contacts) return contactTableRows(ctx.store, logon, node); // 10.16.0
  if (node.special === 'freebusy') {
    // 10.14.0: the Delegate Information object, a property bag kept like FAI messages
    const rows = await ctx.store.listAssociated(logon.mailbox.mailboxId, FREEBUSY_ITEMS_KEY);
    return rows.map((r) => associatedBag(logon.guids, logon.named, r, node.counter));
  }
  // 10.16.0: the Outbox lists the Drafts rows saved through it (rop/ops/message.ts outboxRows)
  const outbox = outboxRows(logon, node);
  const record = node.record ?? outbox?.folder;
  if (!record) return [];
  const messages = await ctx.store.listMessages(record.id);
  if (!outbox) return messages.map((m) => messageSummaryBag(logon, node.counter, m));
  const listed = messages.filter((m) => outbox.counters.has(messageCounter(m)));
  logon.outbox = new Set(listed.map(messageCounter)); // rows deleted elsewhere drop out: PidTagContentCount follows
  return listed.map((m) => messageSummaryBag(logon, node.counter, m));
}

function valueFor(bag: PropertyBag, t: number): unknown {
  const r = lookupProperty(bag, t);
  return r.found && 'value' in r ? r.value : undefined;
}

export function sortRows(rows: PropertyBag[], sort: readonly SortOrder[]): PropertyBag[] {
  if (sort.length === 0) return rows;
  return [...rows].sort((a, b) => {
    for (const s of sort) {
      const va = valueFor(a, s.tag);
      const vb = valueFor(b, s.tag);
      let c: number;
      if (va === undefined || vb === undefined) c = va === undefined ? (vb === undefined ? 0 : -1) : 1;
      else c = compareValues(va as never, vb as never) ?? 0;
      if (c !== 0) return s.descending ? -c : c;
    }
    return 0;
  });
}

/** The (cached) rows of a table after restriction and sort. */
export async function loadTableRows(ctx: RopContext, logon: LogonState, table: TableState): Promise<PropertyBag[]> {
  if (table.rows) return table.rows;
  let rows = await sourceRows(ctx, logon, table);
  if (table.source.kind === 'contents') rows = rows.map(contentsRow);
  const restriction = table.restriction;
  if (restriction) rows = rows.filter((bag) => evaluateRestriction(restriction, (t) => lookupProperty(bag, t)));
  // 10.9.6: the rows stay with the table, so they must fit the session budget (one Execute can open many tables)
  assertMemory(ctx, rowsBytes(rows));
  table.rows = sortRows(rows, table.sort);
  table.position = Math.min(table.position, table.rows.length);
  return table.rows;
}

/** Row lookup with the table truncation of long strings and binaries. */
function tableLookup(bag: PropertyBag, column: number): LookupResult {
  const r = lookupProperty(bag, column);
  if (!r.found || !('value' in r)) return r;
  const type = propTypeOf(r.tag);
  if ((type === PropType.String || type === PropType.String8) && typeof r.value === 'string' && r.value.length > MAX_TABLE_STRING) {
    return { ...r, value: r.value.slice(0, MAX_TABLE_STRING) };
  }
  if (type === PropType.Binary && Buffer.isBuffer(r.value) && r.value.length > MAX_TABLE_BINARY) {
    return { ...r, value: r.value.subarray(0, MAX_TABLE_BINARY) };
  }
  return r;
}

/** 10.16.2: a row as the table sends it (its columns, the table truncation): TableRowModified notifications. */
export function encodeTableRow(table: TableState, bag: PropertyBag): Buffer {
  const w = new BufferWriter(256);
  writePropertyRow(w, table.columns, (c) => tableLookup(bag, c));
  return w.toBuffer();
}

function invalidate(table: TableState): void {
  table.rows = null;
  table.position = 0;
}

// ── RopSetColumns ────────────────────────────────────────────────────────────

interface SetColumnsReq { inputIndex: number; columns: number[] }

export const ropSetColumns = defineRop<SetColumnsReq>({
  id: RopId.SetColumns,
  name: 'RopSetColumns',
  parse(r) {
    const inputIndex = r.u8();
    r.u8(); // SetColumnsFlags
    const n = r.u16();
    const columns: number[] = [];
    for (let i = 0; i < n; i++) columns.push(r.u32());
    return { inputIndex, columns };
  },
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, table } = objectOf(ctx, req.inputIndex, 'table');
    if (req.columns.length === 0 || req.columns.length > MAX_COLUMNS) throw new RopError(Ec.InvalidParameter, 'column count');
    table.columns = req.columns;
    if (log.isLevelEnabled('debug')) log.debug({ table: describeSource(table.source), columns: req.columns.map((c) => describeTag(logon.named, c)) }, 'RopSetColumns: columns');
    return okResponse(RopId.SetColumns, req.inputIndex).u8(TABLE_STATUS_COMPLETE).toBuffer();
  },
});

// ── RopSortTable ─────────────────────────────────────────────────────────────

interface SortReq { inputIndex: number; sort: SortOrder[]; categories: number; expanded: number }

const ORDER_DESCENDING = 0x01;

export const ropSortTable = defineRop<SortReq>({
  id: RopId.SortTable,
  name: 'RopSortTable',
  parse(r) {
    const inputIndex = r.u8();
    r.u8(); // SortTableFlags
    const n = r.u16();
    const categories = r.u16();
    const expanded = r.u16();
    const sort: SortOrder[] = [];
    for (let i = 0; i < n; i++) {
      const tag = r.u32();
      sort.push({ tag, descending: (r.u8() & ORDER_DESCENDING) !== 0 });
    }
    return { inputIndex, sort, categories, expanded };
  },
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, table } = objectOf(ctx, req.inputIndex, 'table');
    table.sort = req.sort;
    invalidate(table);
    if (log.isLevelEnabled('debug')) log.debug({ table: describeSource(table.source), sort: req.sort.map((s) => `${describeTag(logon.named, s.tag)}${s.descending ? ' desc' : ''}`), categories: req.categories, expanded: req.expanded }, 'RopSortTable: order');
    return okResponse(RopId.SortTable, req.inputIndex).u8(TABLE_STATUS_COMPLETE).toBuffer();
  },
});

// ── RopRestrict ──────────────────────────────────────────────────────────────

interface RestrictReq { inputIndex: number; restriction: Buffer }

export const ropRestrict = defineRop<RestrictReq>({
  id: RopId.Restrict,
  name: 'RopRestrict',
  parse(r) {
    const inputIndex = r.u8();
    r.u8(); // RestrictFlags
    const restriction = r.bytes(r.u16());
    if (restriction.length > 0) parseRestriction(new BufferReader(restriction)); // validated at parse time
    return { inputIndex, restriction };
  },
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { table } = objectOf(ctx, req.inputIndex, 'table');
    const restriction = req.restriction.length > 0 ? parseRestriction(new BufferReader(req.restriction)) : null;
    // Every row is tested against the whole tree: a huge filter would block the process.
    if (restriction && restrictionNodeCount(restriction) > MAX_RESTRICTION_NODES) {
      throw new RopError(Ec.TooComplex, 'restriction has too many nodes');
    }
    table.restriction = restriction;
    invalidate(table);
    if (log.isLevelEnabled('debug')) log.debug({ table: describeSource(table.source), restriction: restriction ? describeRestriction(restriction) : null }, 'RopRestrict: restriction');
    return okResponse(RopId.Restrict, req.inputIndex).u8(TABLE_STATUS_COMPLETE).toBuffer();
  },
});

// ── RopQueryRows ─────────────────────────────────────────────────────────────

interface QueryReq { inputIndex: number; flags: number; forward: boolean; rowCount: number }

/**
 * MS-OXCTABL 3.2.5.5, Processing RopQueryRows: no rows left in the read
 * direction after the returned ones → BOOKMARK_END (forward) /
 * BOOKMARK_BEGINNING (backward), else BOOKMARK_CURRENT. `position` is where
 * the read ended — also with NoAdvance, which only keeps the cursor where it was.
 */
function originOf(position: number, count: number, forward: boolean): number {
  if (forward) return position >= count ? ORIGIN_END : ORIGIN_CURRENT;
  return position <= 0 ? ORIGIN_BEGINNING : ORIGIN_CURRENT;
}

export const ropQueryRows = defineRop<QueryReq>({
  id: RopId.QueryRows,
  name: 'RopQueryRows',
  parse: (r) => ({ inputIndex: r.u8(), flags: r.u8(), forward: r.u8() !== 0, rowCount: r.u16() }),
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, table } = objectOf(ctx, req.inputIndex, 'table');
    // MS-OXCTABL, Processing RopQueryRows: ecNullObject when RopSetColumns was not sent.
    if (table.columns.length === 0) throw new RopError(Ec.NullObject, 'RopSetColumns first');
    const rows = await loadTableRows(ctx, logon, table);
    const start = table.position;
    // Rows nearest the cursor first; a backward read is returned in table order.
    const order: number[] = [];
    if (req.forward) for (let i = start; i < rows.length && order.length < req.rowCount; i++) order.push(i);
    else for (let i = start - 1; i >= 0 && order.length < req.rowCount; i--) order.push(i);

    const encoded: Buffer[] = [];
    let total = 0;
    for (const i of order) {
      const row = new BufferWriter(256);
      writePropertyRow(row, table.columns, (c) => tableLookup(rows[i]!, c));
      if (QUERY_HEADER + total + row.length > ctx.budget) {
        if (encoded.length === 0) throw new NeedsMoreSpace(QUERY_HEADER + row.length);
        break;
      }
      encoded.push(row.toBuffer());
      total += row.length;
    }
    if (!req.forward) encoded.reverse();
    const sent = encoded.length;
    const end = req.forward ? start + sent : start - sent;
    // NoAdvance (0x01): "the server MUST NOT change the position of the cursor"
    if ((req.flags & QUERY_NO_ADVANCE) === 0) table.position = end;
    if (log.isLevelEnabled('debug')) logRows('RopQueryRows', logon, table, order.slice(0, sent).map((i) => rows[i]!), rows.length, { from: start, asked: req.rowCount, forward: req.forward, flags: req.flags });
    return okResponse(RopId.QueryRows, req.inputIndex)
      .u8(originOf(end, rows.length, req.forward)).u16(sent).bytes(Buffer.concat(encoded)).toBuffer();
  },
});

// ── RopSeekRow / RopQueryPosition ────────────────────────────────────────────

interface SeekReq { inputIndex: number; origin: number; rowCount: number; wantMoved: boolean }

export const ropSeekRow = defineRop<SeekReq>({
  id: RopId.SeekRow,
  name: 'RopSeekRow',
  parse: (r) => ({ inputIndex: r.u8(), origin: r.u8(), rowCount: r.i32(), wantMoved: r.u8() !== 0 }),
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, table } = objectOf(ctx, req.inputIndex, 'table');
    const rows = await loadTableRows(ctx, logon, table);
    const base = req.origin === ORIGIN_BEGINNING ? 0 : req.origin === ORIGIN_END ? rows.length : table.position;
    const target = Math.max(0, Math.min(rows.length, base + req.rowCount));
    const sought = target - base;
    table.position = target;
    // 10.15.0 (debug): where a client moved the cursor before it read rows
    if (log.isLevelEnabled('debug')) log.debug({ table: describeSource(table.source), origin: req.origin, asked: req.rowCount, sought, position: target, total: rows.length }, 'RopSeekRow: position');
    return okResponse(RopId.SeekRow, req.inputIndex).u8(sought !== req.rowCount ? 1 : 0).i32(sought).toBuffer();
  },
});

// ── RopFindRow ───────────────────────────────────────────────────────────────

const FIND_BACKWARD = 0x01;
/** Rows RopFindRow may test per Execute (all FindRows of it together). */
export const MAX_FIND_ROW_CHECKS = 200_000;
const findRowChecks = new WeakMap<object, { n: number }>();

interface FindReq { inputIndex: number; flags: number; restriction: Buffer; origin: number }

/**
 * First row from the origin (forward) or before it (backward) that matches the
 * restriction (MS-OXCTABL 3.2.5.13): the cursor moves to that row, which is returned
 * with the table's columns; no match → ecNotFound. Bookmarks other than the three
 * predefined ones are not kept, so a custom bookmark origin starts at the cursor.
 */
export const ropFindRow = defineRop<FindReq>({
  id: RopId.FindRow,
  name: 'RopFindRow',
  parse(r) {
    const inputIndex = r.u8();
    const flags = r.u8();
    const restriction = r.bytes(r.u16());
    if (restriction.length > 0) parseRestriction(new BufferReader(restriction)); // validated at parse time
    const origin = r.u8();
    r.bytes(r.u16()); // Bookmark
    return { inputIndex, flags, restriction, origin };
  },
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, table } = objectOf(ctx, req.inputIndex, 'table');
    if (table.columns.length === 0) throw new RopError(Ec.NullObject, 'RopSetColumns first');
    const restriction = req.restriction.length > 0 ? parseRestriction(new BufferReader(req.restriction)) : null;
    if (restriction && restrictionNodeCount(restriction) > MAX_RESTRICTION_NODES) {
      throw new RopError(Ec.TooComplex, 'restriction has too many nodes');
    }
    const rows = await loadTableRows(ctx, logon, table);
    const base = req.origin === ORIGIN_BEGINNING ? 0 : req.origin === ORIGIN_END ? rows.length : table.position;
    const backward = (req.flags & FIND_BACKWARD) !== 0;
    // One Execute may hold many FindRows over a cached table: the rows tested per Execute are bounded.
    const checked = findRowChecks.get(ctx.handles) ?? { n: 0 };
    findRowChecks.set(ctx.handles, checked);
    const matches = (i: number): boolean => {
      if (++checked.n > MAX_FIND_ROW_CHECKS) throw new RopError(Ec.TooComplex, 'too many rows searched in one Execute');
      return !restriction || evaluateRestriction(restriction, (t) => lookupProperty(rows[i]!, t));
    };
    let found = -1;
    if (backward) { for (let i = base - 1; i >= 0; i--) if (matches(i)) { found = i; break; } }
    else { for (let i = base; i < rows.length; i++) if (matches(i)) { found = i; break; } }
    if (found < 0) {
      // 10.14.0: which table and properties a client looked for (diagnosing client errors after a miss)
      if (log.isLevelEnabled('debug')) {
        log.debug({ table: describeSource(table.source), rows: rows.length, from: base, backward, restriction: restriction ? describeRestriction(restriction) : null }, 'RopFindRow: no matching row');
      }
      throw new RopError(Ec.NotFound, 'no matching row');
    }
    const w = okResponse(RopId.FindRow, req.inputIndex).u8(0).u8(1); // RowNoLongerVisible, HasRowData
    writePropertyRow(w, table.columns, (c) => tableLookup(rows[found]!, c));
    if (w.length > ctx.budget) throw new NeedsMoreSpace(w.length);
    table.position = found; // only once the row is sent: a retry after BufferTooSmall finds it again
    if (log.isLevelEnabled('debug')) log.debug({ table: describeSource(table.source), row: found, from: base, backward, restriction: restriction ? describeRestriction(restriction) : null }, 'RopFindRow: found');
    logRows('RopFindRow', logon, table, [rows[found]!], rows.length);
    return w.toBuffer();
  },
});

interface PositionReq { inputIndex: number }

export const ropQueryPosition = defineRop<PositionReq>({
  id: RopId.QueryPosition,
  name: 'RopQueryPosition',
  parse: (r) => ({ inputIndex: r.u8() }),
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    const { logon, table } = objectOf(ctx, req.inputIndex, 'table');
    const rows = await loadTableRows(ctx, logon, table);
    // 10.15.0 (debug): a client that only asks for the position reads the row count from it
    if (log.isLevelEnabled('debug')) log.debug({ table: describeSource(table.source), position: table.position, total: rows.length }, 'RopQueryPosition: position');
    return okResponse(RopId.QueryPosition, req.inputIndex).u32(table.position).u32(rows.length).toBuffer();
  },
});

export const tableRops: RopDef[] = [ropSetColumns, ropSortTable, ropRestrict, ropQueryRows, ropSeekRow, ropQueryPosition, ropFindRow];
