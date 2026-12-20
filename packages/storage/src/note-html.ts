/**
 * 10.20: rich text of notes (docs/notes.md). The webmail editor sends HTML; the server keeps
 * only an allow-list (sanitize-html) and derives the plain-text copy (`Note.body`, search and
 * ActiveSync) from the sanitized result. Pure module.
 *
 * Kept: p, br, h1-h3, strong/b, em/i, u, s, ul/ol/li, checklists
 * (`ul[data-type="taskList"] > li[data-type="taskItem"][data-checked]`), blockquote, pre/code,
 * hr, a[href] (http/https/mailto, rel/target forced), tables (colspan/rowspan), img with an
 * inline `data:image/(png|jpeg|gif|webp);base64` source of at most MAX_NOTE_IMAGE_CHARS,
 * span/mark with a colour / background colour style. Everything else is dropped: scripts and
 * styles with their content, event handlers, other URL schemes, external images (a
 * read-tracking vector), any other attribute or style.
 */
import sanitizeHtml from 'sanitize-html';
import { htmlToText } from '@coremail/core/html-to-text';

/** Max. size of a note's HTML in bytes (UTF-8), before and after sanitizing. */
export const MAX_NOTE_HTML_BYTES = 2 * 1024 * 1024;
/** Max. length of one inline image (the whole data: URL). */
export const MAX_NOTE_IMAGE_CHARS = 1_500_000;

const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;
const COLOUR = [
  /^#[0-9a-f]{3,8}$/i,
  /^rgba?\(\s*\d{1,3}%?\s*,\s*\d{1,3}%?\s*,\s*\d{1,3}%?\s*(,\s*(0|1|0?\.\d+)\s*)?\)$/i,
  /^[a-z]{3,20}$/i,
];
const COLOUR_STYLES = { color: COLOUR, 'background-color': COLOUR };

const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'p', 'br', 'h1', 'h2', 'h3', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'blockquote',
    'pre', 'code', 'hr', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'img', 'span', 'mark',
  ],
  allowedAttributes: {
    a: ['href', 'rel', 'target'],
    ul: [{ name: 'data-type', values: ['taskList'] }],
    li: [{ name: 'data-type', values: ['taskItem'] }, { name: 'data-checked', values: ['true', 'false'] }],
    th: ['colspan', 'rowspan'],
    td: ['colspan', 'rowspan'],
    img: ['src', 'alt'],
    span: ['style'],
    mark: ['style'],
  },
  allowedStyles: { span: COLOUR_STYLES, mark: COLOUR_STYLES },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesByTag: { img: ['data'] },
  allowedSchemesAppliedToAttributes: ['href', 'src'],
  allowProtocolRelative: false,
  disallowedTagsMode: 'discard',
  nestingLimit: 100,
  transformTags: {
    a: (tagName, attribs) => ({
      tagName,
      attribs: { ...(attribs['href'] ? { href: attribs['href'] } : {}), rel: 'noopener noreferrer nofollow', target: '_blank' },
    }),
  },
  // an image without an allowed inline source goes completely (no external image URLs)
  exclusiveFilter: (frame) => frame.tag === 'img' && !isAllowedImageSource(frame.attribs['src']),
};

function isAllowedImageSource(src: string | undefined): boolean {
  return !!src && src.length <= MAX_NOTE_IMAGE_CHARS && DATA_IMAGE.test(src);
}

export class NoteHtmlTooLargeError extends Error {
  constructor() {
    super(`Note HTML larger than ${MAX_NOTE_HTML_BYTES} bytes`);
    this.name = 'NoteHtmlTooLargeError';
  }
}

/** The allow-listed HTML of a note (throws NoteHtmlTooLargeError above MAX_NOTE_HTML_BYTES). */
export function sanitizeNoteHtml(html: string): string {
  if (Buffer.byteLength(html, 'utf8') > MAX_NOTE_HTML_BYTES) throw new NoteHtmlTooLargeError();
  const out = sanitizeHtml(html, OPTIONS);
  if (Buffer.byteLength(out, 'utf8') > MAX_NOTE_HTML_BYTES) throw new NoteHtmlTooLargeError();
  return out;
}

/** Plain-text copy of sanitized note HTML (`Note.body`). */
export function noteHtmlToText(sanitized: string): string {
  // nested blocks (a paragraph inside a list item) end twice: one line break per block
  return htmlToText(sanitized).replace(/\n{2,}/g, '\n');
}

/** Done / total items of the checklists in sanitized note HTML; null without a checklist. */
export function noteChecklist(sanitized: string | null): { done: number; total: number } | null {
  if (!sanitized) return null;
  // sanitize-html keeps the attribute order the client sent (Tiptap writes data-checked first)
  const items = sanitized.match(/<li\b[^>]*\bdata-type="taskItem"[^>]*>/g);
  if (!items) return null;
  return { done: items.filter((t) => t.includes('data-checked="true"')).length, total: items.length };
}

/** True when sanitized note HTML holds an image. */
export function noteHasImage(sanitized: string | null): boolean {
  return !!sanitized && sanitized.includes('<img ');
}

/** List snippet: the first ~160 characters of the plain text, whitespace collapsed. */
export function noteSnippet(body: string): string {
  const text = body.replace(/\s+/g, ' ').trim();
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
}
