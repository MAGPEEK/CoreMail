/**
 * Email/query — filter (RFC 8621 §4.4.1) → Prisma WHERE, sorting, thread collapse.
 *
 * Address conditions (to/cc/bcc and the address part of "text") need a substring
 * match over the elements of a String[] column, which Prisma cannot express. They
 * are compiled to an {@link ADDR_MATCH} placeholder that queryEmailIds() resolves
 * — all placeholders of one filter together, in one SQL query — into
 * `id IN (…)` conditions before the main query runs.
 *
 * Filter size is bounded: at most {@link MAX_FILTER_CONDITIONS} nodes
 * (FilterOperators plus FilterConditions) and {@link MAX_FILTER_DEPTH} levels of
 * nesting; larger filters are refused with unsupportedFilter (RFC 8620 §5.5).
 */
import { prisma } from '@coremail/storage';
import { unsupportedFilter, unsupportedSort, MethodError } from '../errors.js';
import { flagVariants, hasKeywordFlag } from '../mail/keywords.js';
import { deriveMissingThreads } from '../mail/thread.js';
import { compareBy } from './common.js';
import type { AccountContext, JsonObject } from '../types.js';

type Where = Record<string, unknown>;

/** Placeholder key: `{ [ADDR_MATCH]: { fields, value } }` → `{ id: { in: […] } }`. */
export const ADDR_MATCH = '$addressContains';
export type AddressField = 'toAddrs' | 'ccAddrs' | 'bccAddrs';

function contains(field: string, value: unknown): Where {
  return { [field]: { contains: String(value), mode: 'insensitive' } };
}

function addressContains(fields: AddressField[], value: unknown): Where {
  return { [ADDR_MATCH]: { fields, value: String(value) } };
}

function dateArg(k: string, v: unknown): Date {
  const d = typeof v === 'string' ? new Date(v) : new Date(NaN);
  if (isNaN(d.getTime())) throw new MethodError('invalidArguments', `${k} must be a UTCDate`);
  return d;
}

function sizeArg(k: string, v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new MethodError('invalidArguments', `${k} must be an UnsignedInt`);
  return v;
}

function hasKeywordWhere(v: unknown): Where {
  if (typeof v !== 'string') throw new MethodError('invalidArguments', 'keyword must be a String');
  const variants = flagVariants(v);
  return variants.length === 1 ? { flags: { has: variants[0] } } : { flags: { hasSome: variants } };
}

/** Most FilterOperator + FilterCondition nodes in one Email/query filter (a 10-word search as OR over from/to/subject/body needs ~51). */
export const MAX_FILTER_CONDITIONS = 200;
/** Deepest nesting of filter nodes (the top-level filter is depth 1). */
export const MAX_FILTER_DEPTH = 10;

interface FilterBudget { nodes: number }

const tooManyConditions = (): MethodError => unsupportedFilter(`Filter has more than ${MAX_FILTER_CONDITIONS} conditions`);

export function filterToWhere(filter: unknown): Where {
  return compileFilter(filter, 1, { nodes: 0 });
}

function compileFilter(filter: unknown, depth: number, budget: FilterBudget): Where {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return {};
  if (depth > MAX_FILTER_DEPTH) throw unsupportedFilter(`Filter is nested deeper than ${MAX_FILTER_DEPTH} levels`);
  if (++budget.nodes > MAX_FILTER_CONDITIONS) throw tooManyConditions();
  const f = filter as JsonObject;
  if (typeof f['operator'] === 'string') {
    const raw = Array.isArray(f['conditions']) ? (f['conditions'] as unknown[]) : [];
    // checked before recursing, so a huge array is refused without walking it
    if (budget.nodes + raw.length > MAX_FILTER_CONDITIONS) throw tooManyConditions();
    const conds = raw.map((c) => compileFilter(c, depth + 1, budget));
    switch (f['operator']) {
      case 'AND': return { AND: conds };
      case 'OR': return { OR: conds };
      case 'NOT': return { NOT: conds };
      default: throw unsupportedFilter(`Unknown operator ${f['operator']}`);
    }
  }
  const and: Where[] = [];
  for (const [k, v] of Object.entries(f)) {
    if (v === undefined || v === null) continue;
    switch (k) {
      case 'inMailbox': and.push({ folderId: String(v) }); break;
      case 'inMailboxOtherThan': and.push({ folderId: { notIn: (Array.isArray(v) ? v : [v]).map(String) } }); break;
      case 'before': and.push({ createdAt: { lt: dateArg(k, v) } }); break;
      case 'after': and.push({ createdAt: { gte: dateArg(k, v) } }); break;
      case 'minSize': and.push({ rawSize: { gte: sizeArg(k, v) } }); break;
      case 'maxSize': and.push({ rawSize: { lt: sizeArg(k, v) } }); break;
      case 'hasKeyword': and.push(hasKeywordWhere(v)); break;
      case 'notKeyword': and.push({ NOT: hasKeywordWhere(v) }); break;
      // RFC 8621 §4.4.1: text = From, To, Cc, Bcc, Subject and any text/* body part
      case 'text': and.push({ OR: [
        contains('subject', v), contains('fromAddr', v), contains('fromName', v),
        addressContains(['toAddrs', 'ccAddrs', 'bccAddrs'], v),
        contains('bodyText', v), contains('bodyHtml', v),
      ] }); break;
      case 'from': and.push({ OR: [contains('fromAddr', v), contains('fromName', v)] }); break;
      case 'to': and.push(addressContains(['toAddrs'], v)); break;
      case 'cc': and.push(addressContains(['ccAddrs'], v)); break;
      case 'bcc': and.push(addressContains(['bccAddrs'], v)); break;
      case 'subject': and.push(contains('subject', v)); break;
      case 'body': and.push({ OR: [contains('bodyText', v), contains('bodyHtml', v)] }); break;
      case 'hasAttachment': and.push(v ? { attachments: { some: {} } } : { attachments: { none: {} } }); break;
      case 'header':
      case 'allInThreadHaveKeyword':
      case 'someInThreadHaveKeyword':
      case 'noneInThreadHaveKeyword':
        throw unsupportedFilter(`Filter "${k}" is not supported`);
      default:
        throw unsupportedFilter(`Unknown filter condition "${k}"`);
    }
  }
  return and.length === 1 ? and[0]! : { AND: and };
}

const SORT_FIELDS: Record<string, keyof SortRow> = {
  receivedAt: 'createdAt', sentAt: 'date', size: 'rawSize', subject: 'subject', from: 'fromAddr',
};

export interface SortSpec { field: string; asc: boolean; keyword?: string }

/** Only the sort properties advertised in emailQuerySortOptions (session.ts) are accepted. */
export function parseSort(sort: unknown): SortSpec[] {
  if (!Array.isArray(sort) || sort.length === 0) return [{ field: 'createdAt', asc: false }];
  const out: SortSpec[] = [];
  for (const s of sort as Array<JsonObject>) {
    const prop = String(s['property'] ?? '');
    const asc = s['isAscending'] !== false;
    if (prop === 'hasKeyword') {
      if (typeof s['keyword'] !== 'string') throw new MethodError('invalidArguments', 'keyword required');
      out.push({ field: 'hasKeyword', asc, keyword: s['keyword'] });
      continue;
    }
    const field = SORT_FIELDS[prop];
    if (!field) throw unsupportedSort(`Cannot sort by ${prop}`);
    out.push({ field, asc });
  }
  return out;
}

export interface SortRow {
  id: string; threadId: string | null; flags: string[];
  createdAt: Date; date: Date; rawSize: number; subject: string; fromAddr: string;
}

const cmpValue = (a: unknown, b: unknown): number => {
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { sensitivity: 'base' });
};

/** Comparator chain for the sort specs (first spec is primary), id as final tie-break. */
export function sortComparator(sort: SortSpec[]): (a: SortRow, b: SortRow) => number {
  return compareBy<SortRow>([
    ...sort.map((s) => {
      const dir = s.asc ? 1 : -1;
      if (s.field === 'hasKeyword') {
        // RFC 8621 §4.4.2: ascending = messages without the keyword first
        return (a: SortRow, b: SortRow) => dir * ((hasKeywordFlag(a.flags, s.keyword!) ? 1 : 0) - (hasKeywordFlag(b.flags, s.keyword!) ? 1 : 0));
      }
      const f = s.field as keyof SortRow;
      return (a: SortRow, b: SortRow) => dir * cmpValue(a[f], b[f]);
    }),
    (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  ]);
}

interface AddressMatch { fields: AddressField[]; value: string }

const ADDRESS_FIELDS: readonly AddressField[] = ['toAddrs', 'ccAddrs', 'bccAddrs'];

/** Every ADDR_MATCH placeholder of a compiled filter, depth first. */
function collectAddressMatches(where: unknown, out: AddressMatch[] = []): AddressMatch[] {
  if (Array.isArray(where)) { for (const w of where) collectAddressMatches(w, out); return out; }
  if (!where || typeof where !== 'object' || where instanceof Date) return out;
  const ph = (where as Where)[ADDR_MATCH] as AddressMatch | undefined;
  if (ph) { out.push(ph); return out; }
  for (const v of Object.values(where)) collectAddressMatches(v, out);
  return out;
}

/** Replace each placeholder by `{ id: { in: ids } }` with the ids found for it. */
function substituteAddressMatches(where: unknown, ids: Map<AddressMatch, string[]>): unknown {
  if (Array.isArray(where)) return where.map((w) => substituteAddressMatches(w, ids));
  if (!where || typeof where !== 'object' || where instanceof Date) return where;
  const ph = (where as Where)[ADDR_MATCH] as AddressMatch | undefined;
  if (ph) return { id: { in: ids.get(ph) ?? [] } };
  const out: Where = {};
  for (const [k, v] of Object.entries(where)) out[k] = substituteAddressMatches(v, ids);
  return out;
}

const likePattern = (value: string): string => `%${value.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Bit mask of the address columns a placeholder searches (bit i = ADDRESS_FIELDS[i]). */
const fieldMask = (fields: AddressField[]): number => fields.reduce((m, f) => m | (1 << ADDRESS_FIELDS.indexOf(f)), 0);

/**
 * Replace all ADDR_MATCH placeholders by `id IN (…)` using ONE SQL query: patterns
 * and column masks are passed as arrays and joined via unnest … WITH ORDINALITY,
 * so the query returns (message id, 1-based placeholder index) pairs.
 */
export async function resolveAddressMatches(where: unknown, mailboxId: string): Promise<unknown> {
  const matches = collectAddressMatches(where);
  if (matches.length === 0) return where;
  const cols = ADDRESS_FIELDS
    .map((f, i) => `(p."mask" & ${1 << i} <> 0 AND array_to_string(m."${f}", E'\\n') ILIKE p."pattern")`)
    .join(' OR ');
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string; idx: bigint | number }>>(
    `SELECT m."id", p."idx" FROM "messages" m JOIN "folders" f ON f."id" = m."folderId"
     JOIN unnest($2::text[], $3::int[]) WITH ORDINALITY AS p("pattern", "mask", "idx") ON (${cols})
     WHERE f."mailboxId" = $1`,
    mailboxId, matches.map((m) => likePattern(m.value)), matches.map((m) => fieldMask(m.fields)),
  );
  const ids = new Map<AddressMatch, string[]>(matches.map((m) => [m, []]));
  for (const r of rows) ids.get(matches[Number(r.idx) - 1]!)?.push(r.id);
  return substituteAddressMatches(where, ids);
}

/**
 * All matching ids in sort order (RFC 8620 §5.5: total and position cover the whole
 * result — no server-side cap). Sorting is done in the database unless a hasKeyword
 * comparator is involved; then the whole comparator chain runs in memory.
 */
export async function queryEmailIds(account: AccountContext, filter: unknown, sort: SortSpec[], collapseThreads: boolean): Promise<string[]> {
  const filterWhere = await resolveAddressMatches(filterToWhere(filter), account.mailboxId);
  const where: Where = { AND: [{ folder: { mailboxId: account.mailboxId } }, { deletedAt: null }, filterWhere] };
  const inMemory = sort.some((s) => s.field === 'hasKeyword');
  if (collapseThreads) await deriveMissingThreads(account.mailboxId);
  const rows = await prisma.message.findMany({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    where: where as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    orderBy: (inMemory ? [{ id: 'asc' }] : [...sort.map((s) => ({ [s.field]: s.asc ? 'asc' : 'desc' })), { id: 'asc' }]) as any,
    select: inMemory
      ? { id: true, threadId: true, flags: true, createdAt: true, date: true, rawSize: true, subject: true, fromAddr: true }
      : { id: true, threadId: true },
  }) as Array<Pick<SortRow, 'id' | 'threadId'> & Partial<SortRow>>;
  if (inMemory) (rows as SortRow[]).sort(sortComparator(sort));

  if (!collapseThreads) return rows.map((r) => r.id);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of rows) {
    const t = r.threadId ?? r.id;
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(r.id);
  }
  return out;
}
