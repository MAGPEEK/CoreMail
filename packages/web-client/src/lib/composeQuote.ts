/**
 * 9.4: subject and quoted original of a reply / forward. The original sits
 * below a separator with a header block (Von / Gesendet / An / Cc / Betreff),
 * inside one `<blockquote data-cm-quote>` so the signature goes above it, the
 * forgotten-attachment check ignores it and a long quote can be folded.
 * Pure — unit-tested with `node --test`. Every value from the original is escaped;
 * the original body must already be sanitised (lib/mailHtml.ts quoteMailHtml).
 */
import { escapeHtml } from './mailHtmlCss.ts';
import type { ForwardQuote, ReplyQuote } from './preferences.ts';

export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward';

/** Marker attribute of the quoted original (editor: global attribute on blockquote). */
export const QUOTE_ATTR = 'data-cm-quote';

export const isReplyMode = (mode: ComposeMode | undefined): boolean => mode === 'reply' || mode === 'replyAll';

/** "Re: " / "Fwd: " in front of the original subject, unless it already has a reply/forward prefix. */
export function subjectFor(mode: ComposeMode | undefined, subject: string | undefined): string {
  if (!subject) return '';
  if (/^(Re|Fwd|Fw|AW|WG):/i.test(subject)) return subject;
  if (isReplyMode(mode)) return `Re: ${subject}`;
  if (mode === 'forward') return `Fwd: ${subject}`;
  return subject;
}

export interface QuoteSource {
  fromAddr: string;
  fromName?: string | undefined;
  /** ISO date of the original (absent: no "Gesendet" line). */
  date?: string | undefined;
  toAddrs?: readonly string[] | undefined;
  ccAddrs?: readonly string[] | undefined;
  subject?: string | undefined;
}

export interface QuoteLabels { from: string; sent: string; to: string; cc: string; subject: string }

const person = (addr: string, name?: string) => (name && name !== addr ? `${name} <${addr}>` : addr);

/** Header lines of the quoted original, label → value (empty values left out). */
export function quoteHeaderLines(src: QuoteSource, labels: QuoteLabels, formatDate: (d: Date) => string): Array<[string, string]> {
  const date = src.date ? new Date(src.date) : null;
  const lines: Array<[string, string]> = [
    [labels.from, person(src.fromAddr, src.fromName)],
    [labels.sent, date && !Number.isNaN(date.getTime()) ? formatDate(date) : ''],
    [labels.to, (src.toAddrs ?? []).join('; ')],
    [labels.cc, (src.ccAddrs ?? []).join('; ')],
    [labels.subject, src.subject ?? ''],
  ];
  return lines.filter(([, v]) => v.trim().length > 0);
}

/** 10.10.12: how the quote is drawn; the value of data-cm-quote (include = empty). */
export type QuoteStyle = 'include' | 'indent' | 'prefix';

/** Inline styles, so recipients without our CSS (Outlook, Gmail) see the same indent / line. */
export const QUOTE_STYLE_CSS: Record<Exclude<QuoteStyle, 'include'>, string> = {
  indent: 'margin:0 0 0 2em',
  prefix: 'margin:0;padding-left:1em;border-left:2px solid #b5c4df',
};

/** The style of a data-cm-quote value (unknown value: include). */
export const quoteStyleOf = (attr: string | null): QuoteStyle => (attr === 'indent' || attr === 'prefix' ? attr : 'include');

/** The quoted original: separator, header block, then the (sanitised) original body. */
export function buildQuoteHtml(
  src: QuoteSource, sanitizedBody: string, labels: QuoteLabels, formatDate: (d: Date) => string, style: QuoteStyle = 'include',
): string {
  const header = quoteHeaderLines(src, labels, formatDate)
    .map(([k, v]) => `<strong>${escapeHtml(k)}:</strong> ${escapeHtml(v)}`)
    .join('<br>');
  const attrs = style === 'include' ? `${QUOTE_ATTR}=""` : `${QUOTE_ATTR}="${style}" style="${QUOTE_STYLE_CSS[style]}"`;
  return `<blockquote ${attrs}><hr><p>${header}</p>${sanitizedBody || '<p></p>'}</blockquote>`;
}

/** Plain-text format: "> " in front of every line (empty lines: just ">"). */
export const prefixQuoteLines = (text: string): string =>
  text.split(/\r?\n/).map((l) => (l ? `> ${l}` : '>')).join('\n');

/** A top-level block of the editor: node type, its quote attribute, its text. */
export interface TextBlock { type: string; quote?: unknown; text: string }

/**
 * Text of the body (plain-text mail and the HTML mail's text alternative): a "prefix"
 * quote gets "> " in front of every line, without the empty lines of its <hr> / empty first block.
 */
export const composeBodyText = (blocks: readonly TextBlock[]): string =>
  blocks.map((b) => (b.type === 'blockquote' && b.quote === 'prefix'
    ? prefixQuoteLines(b.text.replace(/^(?:[ \t]*\r?\n)+/, ''))
    : b.text)).join('\n');

/** The preference that applies to a mode (anything but reply / forward: include). */
export function quotePrefFor(mode: ComposeMode | undefined, prefs: { replyQuote: ReplyQuote; forwardQuote: ForwardQuote }): ReplyQuote {
  return mode === 'forward' ? prefs.forwardQuote : isReplyMode(mode) ? prefs.replyQuote : 'include';
}

/** The quote style for the text; none / attach: no quote in the text. */
export const quoteStyleFor = (pref: ReplyQuote): QuoteStyle | null => (pref === 'none' || pref === 'attach' ? null : pref);

/** Safe file name of the attached original: subject without path / control / bidi direction characters, plus .eml. */
export function originalEmlName(subject: string | undefined): string {
  const base = (subject ?? '').replace(/[\x00-\x1f\x7f‎‏‪-‮⁦-⁩\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').replace(/^[.\s]+/, '').slice(0, 100).trim();
  return `${base || 'message'}.eml`;
}

/** A forward fetches the original's single attachments unless the original itself is attached (they are inside the .eml). */
export const forwardsSingleAttachments = (mode: ComposeMode | undefined, pref: ReplyQuote): boolean =>
  mode === 'forward' && pref !== 'attach';

/**
 * Body of a new compose: an empty line to type in (10.1: or the body of the
 * template the mail starts from), the signature block, then the quote.
 */
export function initialBodyHtml(signatureBlock: string, quoteHtml: string, leadHtml = ''): string {
  if (!signatureBlock && !quoteHtml && !leadHtml) return '';
  return `${leadHtml || '<p></p>'}${signatureBlock}${quoteHtml ? `<p></p>${quoteHtml}` : ''}`;
}

/** Plain text → one escaped paragraph per line (plain-text drafts, switching to plain text). */
export function textToParagraphsHtml(text: string): string {
  return text.split(/\r?\n/).map((l) => `<p>${escapeHtml(l)}</p>`).join('');
}

/** Visible text length / block count from which a reply quote starts folded behind "…". */
export const LONG_QUOTE_CHARS = 600;
export const LONG_QUOTE_BLOCKS = 12;

export function isLongQuote(html: string): boolean {
  const text = html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
  const blocks = (html.match(/<(p|div|li|tr|blockquote|h[1-6]|pre)\b/gi) ?? []).length;
  return text.length > LONG_QUOTE_CHARS || blocks > LONG_QUOTE_BLOCKS;
}

/** The marked quote of a saved body ('' without one) — a reopened reply draft folds it too. */
export function quotedPart(html: string): string {
  const i = html.indexOf(`<blockquote ${QUOTE_ATTR}`);
  return i < 0 ? '' : html.slice(i);
}

/** Replies fold a long quote (the forwarded mail is the point of a forward: shown). */
export function quoteStartsFolded(mode: ComposeMode | undefined, quoteHtml: string): boolean {
  return isReplyMode(mode) && !!quoteHtml && isLongQuote(quoteHtml);
}
