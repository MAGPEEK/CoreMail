/**
 * IMAP SEARCH (RFC 9051 §6.4.4, RFC 4731 ESEARCH, RFC 7162 §3.1.5 MODSEQ).
 *
 * Pure module: parses the search program into an AST and evaluates it
 * against message rows. No database access.
 */
import { ImapParseError, tokenString, type Token } from '../server/tokenizer.js';

export type DateField = 'internal' | 'sent';
export type DateCmp = 'before' | 'on' | 'since';
export type TextField = 'from' | 'to' | 'cc' | 'bcc' | 'subject' | 'body' | 'text';

export type SearchKey =
  | { op: 'all' }
  | { op: 'and'; keys: SearchKey[] }
  | { op: 'or'; left: SearchKey; right: SearchKey }
  | { op: 'not'; key: SearchKey }
  | { op: 'flag'; flag: string; set: boolean }
  | { op: 'text'; field: TextField; value: string }
  | { op: 'header'; name: string; value: string }
  | { op: 'date'; field: DateField; cmp: DateCmp; day: number }
  | { op: 'size'; cmp: 'larger' | 'smaller'; octets: number }
  | { op: 'uid'; set: string }
  | { op: 'seq'; set: string }
  | { op: 'modseq'; value: bigint }
  // RFC 5182 SEARCHRES: "$" — the result saved by an earlier SEARCH RETURN (SAVE)
  | { op: 'saved' };

export type ReturnOption = 'MIN' | 'MAX' | 'COUNT' | 'ALL' | 'SAVE';

export interface SearchProgram {
  /** null = classic SEARCH response; otherwise ESEARCH with these options. */
  returnOptions: ReturnOption[] | null;
  charset: string | null;
  key: SearchKey;
}

export class SearchSyntaxError extends ImapParseError {}

const SEQUENCE_SET = /^(?:[1-9]\d*|\*)(?::(?:[1-9]\d*|\*))?(?:,(?:[1-9]\d*|\*)(?::(?:[1-9]\d*|\*))?)*$/;
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

const FLAG_KEYS: Record<string, [string, boolean]> = {
  ANSWERED: ['\\Answered', true], UNANSWERED: ['\\Answered', false],
  DELETED: ['\\Deleted', true], UNDELETED: ['\\Deleted', false],
  DRAFT: ['\\Draft', true], UNDRAFT: ['\\Draft', false],
  FLAGGED: ['\\Flagged', true], UNFLAGGED: ['\\Flagged', false],
  SEEN: ['\\Seen', true], UNSEEN: ['\\Seen', false],
};

// \Recent is not tracked (removed in IMAP4rev2): SELECT reports "0 RECENT", so
// no message is ever recent — RECENT and NEW (= RECENT UNSEEN) match nothing,
// OLD (= NOT RECENT) matches every message (RFC 3501 §6.4.4).
const NOTHING: SearchKey = { op: 'not', key: { op: 'all' } };

const TEXT_KEYS: Record<string, TextField> = {
  FROM: 'from', TO: 'to', CC: 'cc', BCC: 'bcc', SUBJECT: 'subject', BODY: 'body', TEXT: 'text',
};

const DATE_KEYS: Record<string, [DateField, DateCmp]> = {
  BEFORE: ['internal', 'before'], ON: ['internal', 'on'], SINCE: ['internal', 'since'],
  SENTBEFORE: ['sent', 'before'], SENTON: ['sent', 'on'], SENTSINCE: ['sent', 'since'],
};

export function isSequenceSet(value: string): boolean {
  return SEQUENCE_SET.test(value);
}

/** Parses an IMAP date ("1-Feb-2026" / "01-Feb-2026") into a UTC day number. */
export function parseSearchDate(value: string): number | null {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(value);
  if (!m) return null;
  const month = MONTHS.indexOf((m[2] as string).toUpperCase());
  const day = Number(m[1]);
  if (month < 0 || day < 1 || day > 31) return null;
  return Date.UTC(Number(m[3]), month, day) / 86_400_000;
}

/** UTC day number of a timestamp (time and timezone are disregarded, RFC 9051 §6.4.4). */
export function dayOf(date: Date): number {
  return Math.floor(date.getTime() / 86_400_000);
}

class Cursor {
  private i = 0;
  constructor(private readonly tokens: Token[]) {}
  get done(): boolean { return this.i >= this.tokens.length; }
  peek(): Token | undefined { return this.tokens[this.i]; }
  next(): Token | undefined { return this.tokens[this.i++]; }
  string(what: string): string {
    const value = tokenString(this.next());
    if (value === null) throw new SearchSyntaxError(`${what} expects a string argument`);
    return value;
  }
  atom(what: string): string {
    const t = this.next();
    if (!t || t.type !== 'atom') throw new SearchSyntaxError(`${what} expects an atom argument`);
    return t.value;
  }
}

/** Bounds of a search program: parsing, evaluation and the hasModseq/needsBody walks recurse per level. */
export const MAX_SEARCH_KEYS = 1000;
export const MAX_SEARCH_DEPTH = 64;
interface Budget { keys: number }

function parseKey(c: Cursor, budget: Budget, depth: number): SearchKey {
  if (++budget.keys > MAX_SEARCH_KEYS) throw new SearchSyntaxError(`Too many search keys (at most ${MAX_SEARCH_KEYS})`);
  if (depth > MAX_SEARCH_DEPTH) throw new SearchSyntaxError(`Search program nested too deeply (at most ${MAX_SEARCH_DEPTH})`);
  const token = c.next();
  if (!token) throw new SearchSyntaxError('Missing search key');
  if (token.type === 'list') {
    if (token.items.length === 0) throw new SearchSyntaxError('Empty search key list');
    return andOf(parseKeys(new Cursor(token.items), budget, depth + 1));
  }
  if (token.type !== 'atom') throw new SearchSyntaxError('Unexpected string in search program');

  const name = token.value.toUpperCase();
  if (name === 'ALL' || name === 'OLD') return { op: 'all' };
  if (name === 'RECENT' || name === 'NEW') return NOTHING;
  if (token.value === '$') return { op: 'saved' };
  const flag = FLAG_KEYS[name];
  if (flag) return { op: 'flag', flag: flag[0], set: flag[1] };
  const textField = TEXT_KEYS[name];
  if (textField) return { op: 'text', field: textField, value: c.string(name) };
  const dateKey = DATE_KEYS[name];
  if (dateKey) {
    const day = parseSearchDate(c.string(name));
    if (day === null) throw new SearchSyntaxError(`${name} expects a date (d-Mon-yyyy)`);
    return { op: 'date', field: dateKey[0], cmp: dateKey[1], day };
  }
  switch (name) {
    // NOT/OR do not count as nesting: clients send long `OR a OR b …` chains; the key cap bounds them.
    case 'NOT': return { op: 'not', key: parseKey(c, budget, depth) };
    case 'OR': { const left = parseKey(c, budget, depth); const right = parseKey(c, budget, depth); return { op: 'or', left, right }; }
    case 'KEYWORD':
    case 'UNKEYWORD':
      return { op: 'flag', flag: c.atom(name), set: name === 'KEYWORD' };
    case 'HEADER': {
      const field = c.string(name);
      return { op: 'header', name: field.toLowerCase(), value: c.string(name) };
    }
    case 'LARGER':
    case 'SMALLER': {
      const n = c.atom(name);
      if (!/^\d+$/.test(n)) throw new SearchSyntaxError(`${name} expects a number`);
      return { op: 'size', cmp: name === 'LARGER' ? 'larger' : 'smaller', octets: Number(n) };
    }
    case 'UID': {
      const set = c.atom(name);
      if (set === '$') return { op: 'saved' };
      if (!isSequenceSet(set)) throw new SearchSyntaxError('UID expects a sequence set');
      return { op: 'uid', set };
    }
    case 'MODSEQ': {
      // MODSEQ [<entry-name> <entry-type-req>] <mod-sequence-valzer>
      let value = c.string(name);
      if (!/^\d+$/.test(value)) {
        // value was the entry-name; skip entry-type-req (priv/shared/all)
        c.atom(name);
        value = c.atom(name);
      }
      if (!/^\d+$/.test(value)) throw new SearchSyntaxError('MODSEQ expects a number');
      return { op: 'modseq', value: BigInt(value) };
    }
  }
  if (isSequenceSet(token.value)) return { op: 'seq', set: token.value };
  throw new SearchSyntaxError(`Unknown search key ${token.value}`);
}

function parseKeys(c: Cursor, budget: Budget, depth: number): SearchKey[] {
  const keys: SearchKey[] = [];
  while (!c.done) keys.push(parseKey(c, budget, depth));
  return keys;
}

function andOf(keys: SearchKey[]): SearchKey {
  return keys.length === 1 ? (keys[0] as SearchKey) : { op: 'and', keys };
}

/**
 * Parses the arguments of SEARCH / UID SEARCH:
 *   [RETURN (<options>)] [CHARSET <charset>] <search-key>+
 */
export function parseSearch(tokens: Token[]): SearchProgram {
  const c = new Cursor(tokens);
  let returnOptions: ReturnOption[] | null = null;
  let charset: string | null = null;

  const first = c.peek();
  if (first?.type === 'atom' && first.value.toUpperCase() === 'RETURN') {
    c.next();
    const list = c.next();
    if (!list || list.type !== 'list') throw new SearchSyntaxError('RETURN expects a list');
    returnOptions = [];
    for (const item of list.items) {
      const opt = item.type === 'atom' ? item.value.toUpperCase() : '';
      if (opt !== 'MIN' && opt !== 'MAX' && opt !== 'COUNT' && opt !== 'ALL' && opt !== 'SAVE') {
        throw new SearchSyntaxError(`Unsupported RETURN option ${opt || '?'}`);
      }
      if (!returnOptions.includes(opt)) returnOptions.push(opt);
    }
    // RFC 4731 §3.1: "RETURN ()" is equivalent to "RETURN (ALL)".
    if (returnOptions.length === 0) returnOptions.push('ALL');
  }

  const maybeCharset = c.peek();
  if (maybeCharset?.type === 'atom' && maybeCharset.value.toUpperCase() === 'CHARSET') {
    c.next();
    charset = c.string('CHARSET').toUpperCase();
  }

  const keys = parseKeys(c, { keys: 0 }, 0);
  if (keys.length === 0) throw new SearchSyntaxError('Missing search key');
  return { returnOptions, charset, key: andOf(keys) };
}

/** True when the program contains a MODSEQ criterion (RFC 7162 §3.1.5). */
export function hasModseq(key: SearchKey): boolean {
  switch (key.op) {
    case 'modseq': return true;
    case 'and': return key.keys.some(hasModseq);
    case 'or': return hasModseq(key.left) || hasModseq(key.right);
    case 'not': return hasModseq(key.key);
    default: return false;
  }
}

// Header fields that are stored in their own columns (fast path for HEADER).
const STORED_HEADERS = new Set(['subject', 'from', 'to', 'cc', 'bcc', 'reply-to', 'message-id', 'in-reply-to', 'date']);

/**
 * True when a HEADER criterion has to be evaluated against the raw header of
 * the message: a field without its own column, or an empty string (which
 * matches every message that has the field — RFC 9051 §6.4.4).
 */
export function needsRawHeaders(key: SearchKey): boolean {
  switch (key.op) {
    case 'header': return key.value === '' || !STORED_HEADERS.has(key.name);
    case 'and': return key.keys.some(needsRawHeaders);
    case 'or': return needsRawHeaders(key.left) || needsRawHeaders(key.right);
    case 'not': return needsRawHeaders(key.key);
    default: return false;
  }
}

/** True when evaluating the key needs bodyText/bodyHtml. */
export function needsBody(key: SearchKey): boolean {
  switch (key.op) {
    case 'text': return key.field === 'body' || key.field === 'text';
    case 'and': return key.keys.some(needsBody);
    case 'or': return needsBody(key.left) || needsBody(key.right);
    case 'not': return needsBody(key.key);
    default: return false;
  }
}

export interface SearchableMessage {
  uid: number;
  modSeq: bigint;
  flags: string[];
  subject: string;
  fromAddr: string;
  fromName: string;
  toAddrs: string[];
  ccAddrs: string[];
  bccAddrs: string[];
  replyTo?: string | null;
  messageId?: string | null;
  inReplyTo?: string | null;
  date: Date;
  createdAt?: Date | null;
  rawSize: number;
  bodyText?: string;
  bodyHtml?: string;
}

export interface SearchContext {
  /** 1-based message sequence number of the message being evaluated. */
  seq: number;
  /** Number of messages in the mailbox (value of "*" for sequence sets). */
  maxSeq: number;
  /** Highest UID in the mailbox (value of "*" for UID sets). */
  maxUid: number;
  /** UIDs of the saved search result ("$", RFC 5182). */
  saved?: ReadonlySet<number>;
  /** Raw header fields of the message (loaded when needsRawHeaders()). */
  headers?: ReadonlyArray<{ name: string; value: string }>;
}

/** Inclusive number range of a sequence set. */
export type SeqRange = readonly [number, number];

/** Sorted, non-overlapping ranges of a sequence set; "*" stands for `max`. */
export function sequenceRanges(set: string, max: number): SeqRange[] {
  const ranges: Array<[number, number]> = set.split(',').map((part) => {
    const [a, b] = part.split(':') as [string, string | undefined];
    const start = a === '*' ? max : Number(a);
    const end = b === undefined ? start : b === '*' ? max : Number(b);
    return [Math.min(start, end), Math.max(start, end)];
  });
  ranges.sort((x, y) => x[0] - y[0]);
  const merged: Array<[number, number]> = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push(r);
  }
  return merged;
}

/** Binary search in sorted, non-overlapping ranges. */
function inRanges(ranges: readonly SeqRange[], n: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end] = ranges[mid]!;
    if (n < start) hi = mid - 1;
    else if (n > end) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Membership test for a sequence set; "*" stands for `max`. */
export function inSequenceSet(set: string, n: number, max: number): boolean {
  return inRanges(sequenceRanges(set, max), n);
}

/**
 * Ranges of a uid/seq key, parsed once per search: a set of 50 000 parts is
 * not split again for every message. Keyed by the AST node and the value of "*".
 */
const compiledSets = new WeakMap<SearchKey, { max: number; ranges: SeqRange[] }>();
function keyInSet(key: SearchKey & { set: string }, n: number, max: number): boolean {
  let compiled = compiledSets.get(key);
  if (!compiled || compiled.max !== max) {
    compiled = { max, ranges: sequenceRanges(key.set, max) };
    compiledSets.set(key, compiled);
  }
  return inRanges(compiled.ranges, n);
}

/** Message columns (besides uid, modSeq, flags) needed to evaluate a key. */
export type SearchColumn =
  | 'subject' | 'fromAddr' | 'fromName' | 'toAddrs' | 'ccAddrs' | 'bccAddrs' | 'replyTo' | 'messageId'
  | 'inReplyTo' | 'date' | 'createdAt' | 'rawSize' | 'bodyText' | 'bodyHtml';

const TEXT_COLUMNS: Record<TextField, SearchColumn[]> = {
  from: ['fromName', 'fromAddr'], to: ['toAddrs'], cc: ['ccAddrs'], bcc: ['bccAddrs'], subject: ['subject'],
  body: ['bodyText', 'bodyHtml'],
  text: ['subject', 'fromName', 'fromAddr', 'toAddrs', 'ccAddrs', 'bodyText', 'bodyHtml'],
};
const HEADER_COLUMNS: Record<string, SearchColumn[]> = {
  subject: ['subject'], from: ['fromName', 'fromAddr'], to: ['toAddrs'], cc: ['ccAddrs'], bcc: ['bccAddrs'],
  'reply-to': ['replyTo'], 'message-id': ['messageId'], 'in-reply-to': ['inReplyTo'], date: ['date'],
};

/** The columns evaluateSearch() reads for this key (uid, modSeq and flags are always loaded). */
export function searchColumns(key: SearchKey, out = new Set<SearchColumn>()): Set<SearchColumn> {
  switch (key.op) {
    case 'and': for (const k of key.keys) searchColumns(k, out); break;
    case 'or': searchColumns(key.left, out); searchColumns(key.right, out); break;
    case 'not': searchColumns(key.key, out); break;
    case 'text': for (const c of TEXT_COLUMNS[key.field]) out.add(c); break;
    case 'header': for (const c of HEADER_COLUMNS[key.name] ?? []) out.add(c); break;
    case 'date': out.add('date'); if (key.field === 'internal') out.add('createdAt'); break;
    case 'size': out.add('rawSize'); break;
    default: break;
  }
  return out;
}

const contains = (haystack: string, needle: string): boolean =>
  haystack.toLowerCase().includes(needle.toLowerCase());

function addressText(name: string, addr: string): string {
  return name ? `${name} <${addr}>` : addr;
}

function headerValue(msg: SearchableMessage, name: string): string | null {
  switch (name) {
    case 'subject': return msg.subject;
    case 'from': return addressText(msg.fromName, msg.fromAddr);
    case 'to': return msg.toAddrs.length ? msg.toAddrs.join(', ') : null;
    case 'cc': return msg.ccAddrs.length ? msg.ccAddrs.join(', ') : null;
    case 'bcc': return msg.bccAddrs.length ? msg.bccAddrs.join(', ') : null;
    case 'reply-to': return msg.replyTo ?? null;
    case 'message-id': return msg.messageId ?? null;
    case 'in-reply-to': return msg.inReplyTo ?? null;
    case 'date': return msg.date.toUTCString();
    // Other header fields are not stored separately and never match.
    default: return null;
  }
}

function textValue(msg: SearchableMessage, field: TextField): string {
  switch (field) {
    case 'from': return addressText(msg.fromName, msg.fromAddr);
    case 'to': return msg.toAddrs.join(', ');
    case 'cc': return msg.ccAddrs.join(', ');
    case 'bcc': return msg.bccAddrs.join(', ');
    case 'subject': return msg.subject;
    case 'body': return `${msg.bodyText ?? ''}\n${msg.bodyHtml ?? ''}`;
    case 'text':
      return [
        `Subject: ${msg.subject}`,
        `From: ${addressText(msg.fromName, msg.fromAddr)}`,
        `To: ${msg.toAddrs.join(', ')}`,
        `Cc: ${msg.ccAddrs.join(', ')}`,
        msg.bodyText ?? '',
        msg.bodyHtml ?? '',
      ].join('\n');
  }
}

export function evaluateSearch(key: SearchKey, msg: SearchableMessage, ctx: SearchContext): boolean {
  switch (key.op) {
    case 'all': return true;
    case 'and': return key.keys.every((k) => evaluateSearch(k, msg, ctx));
    case 'or': return evaluateSearch(key.left, msg, ctx) || evaluateSearch(key.right, msg, ctx);
    case 'not': return !evaluateSearch(key.key, msg, ctx);
    case 'flag': {
      const has = msg.flags.some((f) => f.toLowerCase() === key.flag.toLowerCase());
      return has === key.set;
    }
    case 'text': return contains(textValue(msg, key.field), key.value);
    case 'header': {
      if (ctx.headers && (key.value === '' || !STORED_HEADERS.has(key.name))) {
        return ctx.headers.some((h) => h.name.toLowerCase() === key.name && contains(h.value, key.value));
      }
      const value = headerValue(msg, key.name);
      return value !== null && contains(value, key.value);
    }
    case 'date': {
      const source = key.field === 'internal' ? (msg.createdAt ?? msg.date) : msg.date;
      const day = dayOf(source);
      if (key.cmp === 'before') return day < key.day;
      if (key.cmp === 'on') return day === key.day;
      return day >= key.day;
    }
    case 'size': return key.cmp === 'larger' ? msg.rawSize > key.octets : msg.rawSize < key.octets;
    case 'uid': return keyInSet(key, msg.uid, ctx.maxUid);
    case 'seq': return keyInSet(key, ctx.seq, ctx.maxSeq);
    case 'modseq': return msg.modSeq >= key.value;
    case 'saved': return ctx.saved?.has(msg.uid) ?? false;
  }
}

/** Compresses ascending numbers into an IMAP sequence set ("1:3,7,9:10"). */
export function toSequenceSet(numbers: number[]): string {
  const sorted = [...numbers].sort((a, b) => a - b);
  const parts: string[] = [];
  let i = 0;
  while (i < sorted.length) {
    const start = sorted[i] as number;
    let end = start;
    while (i + 1 < sorted.length && sorted[i + 1] === end + 1) { end += 1; i++; }
    parts.push(start === end ? `${start}` : `${start}:${end}`);
    i++;
  }
  return parts.join(',');
}

/**
 * Builds the ESEARCH response data (RFC 4731 §3.1) without the leading "ESEARCH".
 * `modseq` adds the MODSEQ item of RFC 7162 §3.1.6 (only when there are results).
 */
export function formatEsearch(
  tag: string, byUid: boolean, results: number[], options: ReturnOption[], modseq: bigint | null = null,
): string {
  const parts = [`(TAG "${tag.replace(/[\\"]/g, '\\$&')}")`];
  if (byUid) parts.push('UID');
  const sorted = [...results].sort((a, b) => a - b);
  for (const opt of options) {
    if (opt === 'COUNT') parts.push(`COUNT ${sorted.length}`);
    else if (sorted.length === 0) continue;
    else if (opt === 'MIN') parts.push(`MIN ${sorted[0]}`);
    else if (opt === 'MAX') parts.push(`MAX ${sorted[sorted.length - 1]}`);
    else if (opt === 'ALL') parts.push(`ALL ${toSequenceSet(sorted)}`);
  }
  if (modseq !== null && sorted.length > 0) parts.push(`MODSEQ ${modseq}`);
  return parts.join(' ');
}
