/**
 * TransportRule engine — server-wide rules (admin-configured).
 *
 * Unlike MailRule (per user), TransportRules are evaluated on EVERY incoming
 * and outgoing mail. They modify the mail before delivery
 * (headers, subject, disclaimer) or control routing (reject, redirect,
 * addRecipient, quarantine).
 *
 * Usage: `applyTransportRules(parsed, opts)` returns a TransportOutcome.
 *   The caller (smtp-server/handlers/message.ts or api-gateway send)
 *   must then interpret the outcome:
 *     - `rejected`         → mail is discarded (5xx bounce)
 *     - `quarantined`      → mail goes to the quarantine table, no mailbox delivery
 *     - `redirectedTo`     → recipient is replaced
 *     - `additionalRcpts`  → additional recipients (BCC-like)
 *     - `headerChanges`    → headers added to the RFC 822 buffer
 *     - `subjectPrefix/Suffix` → prepended/appended to `parsed.subject`
 *     - `disclaimer`       → appended to the text/plain and text/html body parts (decoded, re-encoded)
 */

import { prisma } from './prisma/index.js';
import type { ParsedMessage } from './mime/index.js';
import { hasAttachment } from './smime-content.js';
import { createLogger } from '@coremail/core';
import {
  matchRulePattern, createRulePatternBudget, evaluateRulePattern, withRuleBudget, ruleMessageStepBudget, type RulePatternBudget,
} from './rule-pattern.js';
import { parseMimeTree, paramValue, type MimeNode } from './mime/tree.js';
import { encodeWord, encodeWords } from 'nodemailer/lib/mime-funcs';
import * as qp from 'nodemailer/lib/qp';
import * as b64 from 'nodemailer/lib/base64';

const log = createLogger('storage:transport-rules');

export type TransportField = 'from' | 'to' | 'cc' | 'subject' | 'body' | 'hasAttachment' | 'size' | 'spamScore';
export type TransportOp    = 'contains' | 'notContains' | 'equals' | 'startsWith' | 'endsWith' | 'regex'
                            | 'greaterThan' | 'lessThan' | 'is';

export interface TransportCondition { field: TransportField; op: TransportOp; value: string }
export interface TransportAction    {
  type:  'addHeader' | 'removeHeader' | 'redirect' | 'reject' | 'addRecipient' | 'removeRecipient'
       | 'setSubjectPrefix' | 'setSubjectSuffix' | 'quarantine' | 'addDisclaimer';
  value: string;
}

export interface TransportOutcome {
  rejected:          boolean;
  rejectReason?:     string;
  quarantined:       boolean;
  redirectedTo:      string[];   // replaces original recipients
  additionalRcpts:   string[];   // additional, BCC-like
  removedRcpts:      string[];   // remove from original
  headerAdds:        { name: string; value: string }[];
  headerRemoves:     string[];
  subjectPrefix:     string;
  subjectSuffix:     string;
  disclaimerHtml:    string;
  appliedRuleIds:    string[];
}

interface TransportEvalContext {
  /** Who the original recipient is (relevant for `to`/`cc` fields in the match) */
  envelopeRcpt?: string;
  /** rspamd score (if available) */
  spamScore?:   number;
  /** Regex step budget shared by all rules of this message (default: a fresh one). */
  patternBudget?: RulePatternBudget;
}

// ─────────────────────────────────────────────────────────────────────────────

function getFieldValue(field: TransportField, parsed: ParsedMessage, ctx: TransportEvalContext): string | number | boolean {
  switch (field) {
    case 'from':          return parsed.fromAddr.toLowerCase();
    case 'to':            return parsed.toAddrs.join(', ').toLowerCase();
    case 'cc':            return parsed.ccAddrs.join(', ').toLowerCase();
    case 'subject':       return (parsed.subject ?? '').toLowerCase();
    case 'body':          return ((parsed.bodyText ?? '') + ' ' + (parsed.bodyHtml ?? '')).toLowerCase();
    case 'hasAttachment': return hasAttachment(parsed);
    case 'size':          return parsed.size;
    case 'spamScore':     return ctx.spamScore ?? 0;
  }
}

/**
 * Removes every field `name` (case-insensitive, incl. folded continuation
 * lines) from an RFC 5322 header block (without the final empty line).
 */
export function removeHeaderFields(headerText: string, name: string): string {
  const target = name.trim().toLowerCase();
  if (!target) return headerText;
  const out: string[] = [];
  let skipping = false;
  for (const line of headerText.split('\r\n')) {
    if (line.startsWith(' ') || line.startsWith('\t')) {
      if (!skipping) out.push(line);
      continue;
    }
    const colon = line.indexOf(':');
    skipping = colon > 0 && line.slice(0, colon).trim().toLowerCase() === target;
    if (!skipping) out.push(line);
  }
  return out.join('\r\n');
}

/** One condition operator against a field value (exported for tests). */
export function evaluateOp(fv: string | number | boolean, op: TransportOp, expected: string, budget?: RulePatternBudget): boolean {
  if (typeof fv === 'boolean') {
    if (op === 'is' || op === 'equals') return fv === (expected === 'true' || expected === '1');
    return false;
  }
  if (typeof fv === 'number') {
    const n = Number(expected);
    if (Number.isNaN(n)) return false;
    switch (op) {
      case 'equals':      return fv === n;
      case 'greaterThan': return fv > n;
      case 'lessThan':    return fv < n;
      default: return false;
    }
  }
  const ev = expected.toLowerCase();
  switch (op) {
    case 'contains':    return fv.includes(ev);
    case 'notContains': return !fv.includes(ev);
    case 'equals':      return fv === ev;
    case 'startsWith':  return fv.startsWith(ev);
    case 'endsWith':    return fv.endsWith(ev);
    // v8.1: linear-time matcher (no backtracking) — the subject/body are
    // attacker-controlled and a backtracking RegExp could stall delivery (ReDoS).
    // Invalid/unsupported patterns never match (refused on save in the admin API).
    case 'regex': return matchRulePattern(expected, fv, budget);
    case 'is': return fv === ev;
    default: return false;
  }
}

/** Actions that protect the recipient: their rules fail CLOSED on an exhausted regex budget. */
const FAIL_CLOSED_ACTIONS = new Set(['reject', 'quarantine', 'redirect']);

/** Pure: does the rule fail closed (reject / quarantine / redirect action)? */
export function ruleFailsClosed(actions: readonly { type: string }[]): boolean {
  return actions.some((a) => FAIL_CLOSED_ACTIONS.has(a.type));
}

/**
 * Conditions are AND-combined. A regex
 * condition whose step budget ran out (a sender padded the message) counts as
 * MATCH for a fail-closed rule (reject/quarantine/redirect) and as no-match
 * otherwise — padding can no longer switch a blocking rule off.
 */
export function ruleMatches(
  conditions: TransportCondition[], parsed: ParsedMessage, ctx: TransportEvalContext,
  budget: RulePatternBudget | undefined = ctx.patternBudget, failClosed = false, onExhausted?: () => void,
): boolean {
  if (conditions.length === 0) return true;
  return conditions.every((c) => {
    const fv = getFieldValue(c.field, parsed, ctx);
    if (c.op === 'regex' && typeof fv === 'string' && budget) {
      const r = evaluateRulePattern(c.value, fv, budget);
      if (r === 'exhausted') { onExhausted?.(); return failClosed; }
      return r === 'match';
    }
    return evaluateOp(fv, c.op, c.value, budget);
  });
}

// ─────────────────────────────────────────────────────────────────────────────

export async function applyTransportRules(
  parsed: ParsedMessage,
  ctxIn: TransportEvalContext = {},
): Promise<TransportOutcome> {
  const ctx: TransportEvalContext = {
    ...ctxIn,
    patternBudget: ctxIn.patternBudget ?? createRulePatternBudget({
      steps: ruleMessageStepBudget(),
      onExhausted: () => log.warn('Message regex step budget exhausted (RULE_PATTERN_MESSAGE_STEP_BUDGET)'),
    }),
  };
  const outcome: TransportOutcome = {
    rejected:        false,
    quarantined:     false,
    redirectedTo:    [],
    additionalRcpts: [],
    removedRcpts:    [],
    headerAdds:      [],
    headerRemoves:   [],
    subjectPrefix:   '',
    subjectSuffix:   '',
    disclaimerHtml:  '',
    appliedRuleIds:  [],
  };

  let rules: { id: string; name: string; conditions: unknown; actions: unknown; priority: number; enabled: boolean }[];
  try {
    rules = await prisma.transportRule.findMany({
      where: { enabled: true },
      orderBy: { priority: 'asc' },
    });
  } catch (err) {
    log.error({ err }, 'TransportRules load failed — mail flow continues without rule evaluation');
    return outcome;
  }

  if (rules.length === 0) return outcome;

  for (const raw of rules) {
    const conditions = Array.isArray(raw.conditions) ? raw.conditions as unknown as TransportCondition[] : [];
    const actions    = Array.isArray(raw.actions)    ? raw.actions as unknown as TransportAction[]    : [];

    // Each rule has its own step budget (bounded by the message budget).
    const failClosed = ruleFailsClosed(actions);
    const matched = withRuleBudget(ctx.patternBudget!, (budget) => ruleMatches(conditions, parsed, ctx, budget, failClosed, () =>
      log.warn({ ruleId: raw.id, failClosed }, failClosed
        ? 'Regex step budget exhausted — blocking transport rule treated as MATCH (fail-closed)'
        : 'Regex step budget exhausted — transport rule condition treated as no match')));
    if (!matched) continue;
    outcome.appliedRuleIds.push(raw.id);

    for (const action of actions) {
      switch (action.type) {
        case 'addHeader': {
          // value format: "X-Header-Name: value"  or "X-Header-Name=value"
          const sep = action.value.indexOf(':') >= 0 ? ':' : '=';
          const idx = action.value.indexOf(sep);
          if (idx > 0) {
            const name  = action.value.slice(0, idx).trim();
            const value = action.value.slice(idx + 1).trim();
            outcome.headerAdds.push({ name, value });
          }
          break;
        }
        case 'removeHeader':
          if (action.value.trim()) outcome.headerRemoves.push(action.value.trim());
          break;
        case 'redirect':
          // comma-separated list — replaces original recipients
          outcome.redirectedTo.push(...action.value.split(',').map((s) => s.trim()).filter(Boolean));
          break;
        case 'reject':
          outcome.rejected = true;
          outcome.rejectReason = action.value || `Blocked by transport rule: ${raw.name}`;
          break;
        case 'addRecipient':
          outcome.additionalRcpts.push(...action.value.split(',').map((s) => s.trim()).filter(Boolean));
          break;
        case 'removeRecipient':
          outcome.removedRcpts.push(...action.value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
          break;
        case 'setSubjectPrefix':
          outcome.subjectPrefix = outcome.subjectPrefix + action.value;
          break;
        case 'setSubjectSuffix':
          outcome.subjectSuffix = outcome.subjectSuffix + action.value;
          break;
        case 'quarantine':
          outcome.quarantined = true;
          break;
        case 'addDisclaimer':
          outcome.disclaimerHtml += `\n<div style="border-top:1px solid #ccc;margin-top:1em;padding-top:0.5em;font-size:0.85em;color:#666">${action.value}</div>`;
          break;
      }
    }

    // Reject is terminal — do not evaluate further rules
    if (outcome.rejected) {
      log.info({ ruleId: raw.id, ruleName: raw.name, reason: outcome.rejectReason }, 'Mail rejected by TransportRule');
      break;
    }
  }

  if (outcome.appliedRuleIds.length > 0) {
    log.debug({ ruleIds: outcome.appliedRuleIds }, 'TransportRules applied');
  }

  return outcome;
}

/**
 * Applies the header/subject/disclaimer modifications from the outcome to an
 * RFC 822 buffer. Local helper so the caller does not have to do
 * MIME parsing itself.
 */
export function applyOutcomeToBuffer(buffer: Buffer, outcome: TransportOutcome): Buffer {
  if (
    outcome.headerAdds.length === 0 &&
    outcome.headerRemoves.length === 0 &&
    !outcome.subjectPrefix &&
    !outcome.subjectSuffix &&
    !outcome.disclaimerHtml
  ) {
    return buffer;
  }

  if (buffer.indexOf('\r\n\r\n') < 0) return buffer; // No RFC 822 header/body separator found → do nothing

  // Body first: a single-part message may get a new charset / CTE in the top-level header.
  if (outcome.disclaimerHtml) buffer = insertDisclaimer(buffer, outcome.disclaimerHtml);

  const headerEnd = buffer.indexOf('\r\n\r\n');
  // latin1 maps every octet to one code unit: 8-bit header bytes survive the round trip unchanged.
  // Everything added below must therefore be ASCII (RFC 2047 encoded-words for non-ASCII text).
  let headerText = buffer.subarray(0, headerEnd).toString('latin1');
  const bodyBuf  = buffer.subarray(headerEnd + 4);

  // Subject manipulation ([ \t]*, not \s*: an empty Subject must not swallow the next field)
  if (outcome.subjectPrefix || outcome.subjectSuffix) {
    const prefix = singleLine(outcome.subjectPrefix);
    const suffix = singleLine(outcome.subjectSuffix);
    headerText = headerText.replace(
      /^Subject:[ \t]*(.*)$/im,
      (_m, current: string) =>
        `Subject: ${encodeAffix(prefix, 'prefix', current)}${current}${encodeAffix(suffix, 'suffix', current)}`,
    );
  }

  // Header removes (case-insensitive, all occurrences)
  // v8.1: line-based (no RegExp built from the admin-supplied name — the old
  // escaping was broken and the last header field was never removed).
  for (const name of outcome.headerRemoves) {
    headerText = removeHeaderFields(headerText, name);
  }

  // Header adds
  for (const h of outcome.headerAdds) {
    if (!/^[!-9;-~]+$/.test(h.name)) { log.warn({ name: h.name }, 'Transport rule header name is not an RFC 5322 field name — skipped'); continue; }
    const value = singleLine(h.value);
    headerText += `\r\n${h.name}: ${NON_ASCII.test(value) ? encodeWords(value, 'Q', 52) : value}`;
  }

  return Buffer.concat([Buffer.from(headerText + '\r\n\r\n', 'latin1'), bodyBuf]);
}

const NON_ASCII = /[^\x00-\x7f]/;

/** CR/LF in rule text become one space, so a rule value can never start a new header field. */
const singleLine = (s: string): string => s.replace(/[\r\n]+/g, ' ');

/**
 * A subject prefix/suffix as header text: ASCII unchanged, otherwise an RFC 2047
 * encoded-word. An encoded-word needs whitespace next to plain text, and decoders
 * drop whitespace between two encoded-words (RFC 2047 §5/§6.2), so the affix's
 * own outer whitespace stays outside the word when the neighbour is plain text.
 */
function encodeAffix(affix: string, side: 'prefix' | 'suffix', current: string): string {
  if (!NON_ASCII.test(affix)) return affix;
  const neighbourIsWord = side === 'prefix' ? /^=\?/.test(current) : /\?=[ \t]*$/.test(current);
  if (neighbourIsWord) return side === 'prefix' ? `${encodeWord(affix, 'Q', 52)} ` : ` ${encodeWord(affix, 'Q', 52)}`;
  if (side === 'prefix') {
    const [, core = '', ws = ''] = /^(.*?)([ \t]*)$/s.exec(affix) ?? [];
    return `${encodeWord(core, 'Q', 52)}${ws || ' '}`;
  }
  const [, ws = '', core = ''] = /^([ \t]*)(.*)$/s.exec(affix) ?? [];
  return `${ws || ' '}${encodeWord(core, 'Q', 52)}`;
}

// ── Disclaimer: only into a decoded text/plain and/or text/html body part ─────

interface ByteEdit { start: number; end: number; bytes: Buffer }

/** Plain-text form of the disclaimer HTML (tags stripped, entities decoded). Exported for tests. */
export function disclaimerPlainText(html: string): string {
  // shortcut: a few common named entities only (others stay literal); numeric references always decode.
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', auml: '\u00e4', ouml: '\u00f6', uuml: '\u00fc',
    Auml: '\u00c4', Ouml: '\u00d6', Uuml: '\u00dc', szlig: '\u00df', euro: '\u20ac', copy: '\u00a9', ndash: '\u2013', mdash: '\u2014',
  };
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] !== '#') return named[e] ?? named[e.toLowerCase()] ?? m;
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .split('\n').map((l) => l.trim()).filter(Boolean).join('\r\n');
}

/**
 * The body parts a disclaimer goes into: the first text/plain and the first text/html
 * of the message body (single part, or the first part of multipart/mixed / related,
 * any part of multipart/alternative). Signed, encrypted and other multiparts are
 * never entered — a disclaimer must not break a signature.
 */
function disclaimerTargets(root: MimeNode): MimeNode[] {
  const found = new Map<string, MimeNode>();
  const visit = (n: MimeNode): void => {
    if (n.type === 'multipart') {
      if (n.subtype === 'alternative') n.children.forEach(visit);
      else if ((n.subtype === 'mixed' || n.subtype === 'related') && n.children[0]) visit(n.children[0]);
      return;
    }
    const t = `${n.type}/${n.subtype}`;
    if ((t !== 'text/plain' && t !== 'text/html') || found.has(t)) return;
    if (n.disposition?.value === 'attachment' || paramValue(n.disposition?.params ?? [], 'filename') || paramValue(n.params, 'name')) return;
    found.set(t, n);
  };
  visit(root);
  return [...found.values()];
}

function decodeTransfer(encoding: string, body: Buffer): Buffer | null {
  switch (encoding) {
    case '7BIT': case '8BIT': case 'BINARY': return body;
    case 'BASE64': return Buffer.from(body.toString('latin1'), 'base64');
    case 'QUOTED-PRINTABLE':
      return Buffer.from(body.toString('latin1').replace(/=\r?\n/g, '')
        .replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1');
    default: return null;
  }
}

function encodeTransfer(encoding: string, data: Buffer): Buffer {
  if (encoding === 'BASE64') return Buffer.from(b64.wrap(b64.encode(data), 76), 'latin1');
  if (encoding === 'QUOTED-PRINTABLE') return Buffer.from(qp.wrap(qp.encode(data), 76), 'latin1');
  return data;
}

/** Text of a body in its charset; null when the charset is unknown or the bytes do not fit it. */
function decodeCharset(buf: Buffer, charset: string): string | null {
  const bytes = buf.toString('latin1');
  if (charset === 'us-ascii' || charset === 'ascii') {
    if (!/[\x80-\xff]/.test(bytes)) return bytes;
    // 8-bit bytes under an ASCII label: accept them only as strict UTF-8 (the part is relabelled utf-8), else skip.
    charset = 'utf-8';
  }
  // TextDecoder maps iso-8859-1 to windows-1252; latin1 keeps every byte as it is.
  if (['iso-8859-1', 'iso_8859-1', 'latin1'].includes(charset)) return bytes;
  try { return new TextDecoder(charset, { fatal: true }).decode(buf); } catch { return null; }
}

/** Edits that put the disclaimer into one body part; null when the part cannot be changed safely. */
function disclaimerEdits(raw: Buffer, node: MimeNode, html: string, text: string): ByteEdit[] | null {
  const charset = (paramValue(node.params, 'charset') ?? 'us-ascii').toLowerCase();
  if (/^(?:utf-?16|utf-?32|utf-?7|ucs-?2)/.test(charset)) return null;   // not ASCII-compatible
  const encoded = raw.subarray(node.bodyStart, node.end);
  const decoded = decodeTransfer(node.encoding, encoded);
  if (!decoded) return null;

  let body: Buffer;
  let toUtf8 = false;
  let added8bit = false;
  if (node.subtype === 'html') {
    // `html` is ASCII (character references): valid in every ASCII-compatible charset, so no charset decoding.
    const view = decoded.toString('latin1');
    const at = view.toLowerCase().lastIndexOf('</body>');
    // The part's own line ending (CRLF, the MIME canonical form, when it has none).
    const eol = !view.includes('\r\n') && view.includes('\n') ? '\n' : '\r\n';
    const block = html.replace(/\r?\n/g, eol);
    body = at >= 0
      ? Buffer.concat([decoded.subarray(0, at), Buffer.from(`${block}${eol}`, 'latin1'), decoded.subarray(at)])
      : Buffer.concat([decoded, Buffer.from(block, 'latin1')]);
  } else {
    if (!text) return null;
    const add = `${decoded.toString('latin1').endsWith('\n') ? '\r\n' : '\r\n\r\n'}${text}\r\n`;
    added8bit = NON_ASCII.test(add);
    if (!added8bit) body = Buffer.concat([decoded, Buffer.from(add, 'latin1')]);
    else if (charset === 'utf-8' || charset === 'utf8') body = Buffer.concat([decoded, Buffer.from(add, 'utf8')]);
    else {
      const current = decodeCharset(decoded, charset);
      if (current === null) return null;
      body = Buffer.from(current + add, 'utf8');
      toUtf8 = true;
    }
  }

  const encoding = node.encoding === '7BIT' && added8bit ? 'QUOTED-PRINTABLE' : node.encoding;
  let out = encodeTransfer(encoding, body);
  if (encoded.toString('latin1').endsWith('\n') && !out.toString('latin1').endsWith('\n')) out = Buffer.concat([out, Buffer.from('\r\n')]);

  const edits: ByteEdit[] = [{ start: node.bodyStart, end: node.end, bytes: out }];
  const insertAt = node.headers.length > 0 ? node.headers[node.headers.length - 1]!.end : node.start;
  const field = (name: string) => node.headers.find((f) => f.name.toLowerCase() === name);
  if (encoding !== node.encoding) {
    const cte = field('content-transfer-encoding');
    const line = Buffer.from('Content-Transfer-Encoding: quoted-printable\r\n', 'latin1');
    edits.push(cte ? { start: cte.start, end: cte.end, bytes: line } : { start: insertAt, end: insertAt, bytes: line });
  }
  if (toUtf8) {
    const ct = field('content-type');
    if (ct) {
      const f = raw.subarray(ct.start, ct.end).toString('latin1');
      const next = /;\s*charset\s*=/i.test(f)
        ? f.replace(/(;\s*charset\s*=\s*)(?:"[^"]*"|[^;\s]*)/i, '$1utf-8')
        : f.replace(/(\r?\n)?$/, '; charset=utf-8\r\n');
      edits.push({ start: ct.start, end: ct.end, bytes: Buffer.from(next, 'latin1') });
    } else {
      edits.push({ start: insertAt, end: insertAt, bytes: Buffer.from('Content-Type: text/plain; charset=utf-8\r\n', 'latin1') });
    }
  }
  return edits;
}

function insertDisclaimer(buffer: Buffer, disclaimerHtml: string): Buffer {
  // Non-ASCII as HTML character references: valid whatever the part's charset is.
  const html = disclaimerHtml.replace(/[^\x00-\x7f]/gu, (c) => `&#${c.codePointAt(0)};`);
  const text = disclaimerPlainText(disclaimerHtml);
  const edits = disclaimerTargets(parseMimeTree(buffer)).flatMap((n) => disclaimerEdits(buffer, n, html, text) ?? []);
  if (edits.length === 0) {
    log.info('Disclaimer not added: no decodable text/plain or text/html body part (signed, encrypted or attachments only)');
    return buffer;
  }
  // Highest offset first, so the offsets of the remaining edits stay valid; everything else stays byte-identical.
  edits.sort((a, b) => b.start - a.start);
  let out = buffer;
  for (const e of edits) out = Buffer.concat([out.subarray(0, e.start), e.bytes, out.subarray(e.end)]);
  return out;
}
