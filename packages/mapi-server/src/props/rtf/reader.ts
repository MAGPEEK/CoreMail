/**
 * 10.11.1: the text inside an RTF body (MS-OXRTFEX 2.2.3).
 *
 *  - `\fromhtml1` in the first 10 tokens: the encapsulated HTML (HTMLTAG contents in the
 *    default code page, other text unless \htmlrtf suppresses it).
 *  - `\fromtext`: the original plain text. Any other RTF: its readable text, the same way.
 *
 * Text: \par / \line (and \sect, \page, \row) → CRLF, \tab / \cell → TAB, \'hh in the code page
 * of the current font (\fcharset / \cpg of the font table, else \ansicpg), \uN with \ucN
 * fallback skipping, the symbol words. Skipped: the font/colour/style tables and the other
 * destinations without visible text, every \* group (but \*\htmltag in HTML mode), \fldinst
 * (\fldrslt stays), \bin data. Pure module, iterative (no recursion), nesting capped.
 */
import { htmlToText } from '@coremail/core/html-to-text';
import { decompressRtf } from './compressed.js';

export type RtfKind = 'html' | 'text' | 'rtf';
export interface RtfDocument { kind: RtfKind; content: string }

/** Deeper nesting is treated as corrupt. */
const MAX_DEPTH = 512;
/** MS-OXRTFEX 2.2.3.1: tokens inspected for the encapsulation marker. */
const HEADER_TOKENS = 10;

/** Destinations without visible text (standard ones; every \* destination is skipped too). */
const SKIPPED = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'objdata', 'fldinst', 'listtable',
  'listoverridetable', 'revtbl', 'rsidtbl', 'filetbl', 'header', 'headerl', 'headerr', 'headerf',
  'footer', 'footerl', 'footerr', 'footerf', 'footnote', 'xmlnstbl', 'themedata', 'colorschememapping',
  'latentstyles', 'datastore', 'generator', 'mmathPr', 'pgdsctbl', 'protusertbl',
]);

const TEXT_WORDS: Record<string, string> = {
  par: '\r\n', line: '\r\n', sect: '\r\n', page: '\r\n', row: '\r\n', tab: '\t', cell: '\t',
  lquote: '\u2018', rquote: '\u2019', ldblquote: '\u201c', rdblquote: '\u201d', bullet: '\u2022',
  endash: '\u2013', emdash: '\u2014', enspace: '\u2002', emspace: '\u2003', qmspace: '\u2005',
};

const TEXT_SYMBOLS: Record<string, string> = {
  '\\': '\\', '{': '{', '}': '}', '~': '\u00a0', '_': '\u00ad', '\r': '\r\n', '\n': '\r\n',
};

/** RTF \fcharset → Windows code page (MS-OXRTFEX 2.2.3.2: the font's code page). */
const CHARSET_CODEPAGE: Record<number, number> = {
  0: 1252, 77: 10000, 128: 932, 129: 949, 134: 936, 136: 950, 161: 1253, 162: 1254, 163: 1258,
  177: 1255, 178: 1256, 186: 1257, 204: 1251, 222: 874, 238: 1250,
};

const ENCODING_OF: Record<number, string> = {
  65001: 'utf-8', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5', 10000: 'macintosh', 20866: 'koi8-r',
};

function decodeBytes(bytes: number[], codepage: number): string {
  const label = ENCODING_OF[codepage] ?? (codepage === 874 || (codepage >= 1250 && codepage <= 1258) ? `windows-${codepage}`
    : codepage >= 28591 && codepage <= 28605 ? `iso-8859-${codepage - 28590}` : 'windows-1252');
  try {
    return new TextDecoder(label).decode(Uint8Array.from(bytes));
  } catch {
    return Buffer.from(bytes).toString('latin1');
  }
}

type Token =
  | { t: 'open' } | { t: 'close' }
  | { t: 'word'; name: string; param: number | null }
  | { t: 'symbol'; ch: string }
  | { t: 'byte'; value: number; hex: boolean }
  | { t: 'end' };

const isLetter = (c: number): boolean => (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a);
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const hexValue = (c: number): number => (isDigit(c) ? c - 0x30 : c >= 0x61 && c <= 0x66 ? c - 0x57 : c >= 0x41 && c <= 0x46 ? c - 0x37 : -1);

/** RTF tokens of `s`: one byte of text at a time; CR/LF outside control symbols are ignored. */
function tokenizer(s: Buffer): () => Token {
  let pos = 0;
  return () => {
    for (;;) {
      if (pos >= s.length) return { t: 'end' };
      const c = s[pos++]!;
      if (c === 0x7b) return { t: 'open' };
      if (c === 0x7d) return { t: 'close' };
      if (c === 0x0d || c === 0x0a) continue;
      if (c !== 0x5c) return { t: 'byte', value: c, hex: false };
      if (pos >= s.length) return { t: 'end' };
      const d = s[pos]!;
      if (d === 0x27) { // \'hh
        const hi = hexValue(s[pos + 1] ?? 0);
        const lo = hexValue(s[pos + 2] ?? 0);
        pos += 3;
        if (hi < 0 || lo < 0) continue;
        return { t: 'byte', value: hi * 16 + lo, hex: true };
      }
      if (!isLetter(d)) {
        pos++;
        return { t: 'symbol', ch: String.fromCharCode(d) };
      }
      const start = pos;
      while (pos < s.length && pos - start < 32 && isLetter(s[pos]!)) pos++;
      const name = s.toString('latin1', start, pos);
      let param: number | null = null;
      const negative = s[pos] === 0x2d && isDigit(s[pos + 1] ?? 0);
      if (negative) pos++;
      if (isDigit(s[pos] ?? 0)) {
        const digits = pos;
        while (pos < s.length && pos - digits < 10 && isDigit(s[pos]!)) pos++;
        param = Number(s.toString('latin1', digits, pos)) * (negative ? -1 : 1);
      }
      if (s[pos] === 0x20) pos++; // the delimiting space belongs to the control word
      if (name === 'bin') { // \binN: N bytes of binary data (braces inside are no groups)
        pos = Math.min(s.length, pos + Math.max(0, param ?? 0));
        continue;
      }
      return { t: 'word', name, param };
    }
  };
}

/** MS-OXRTFEX 2.2.3.1: what the first tokens say the document encapsulates. */
function kindOf(s: Buffer): RtfKind {
  const next = tokenizer(s);
  for (let i = 0; i < HEADER_TOKENS; i++) {
    const tok = next();
    if (tok.t === 'open') continue;
    if (tok.t !== 'word') return 'rtf';
    if (tok.name === 'fromhtml' && tok.param === 1) return 'html';
    if (tok.name === 'fromtext') return 'text';
  }
  return 'rtf';
}

interface Group {
  skip: boolean;
  /** \* seen: the next control word decides whether the group is skipped. */
  star: boolean;
  htmlTag: boolean;
  htmlRtf: boolean;
  fontTable: boolean;
  uc: number;
  font: number | null;
}

/** The encapsulated content (or the readable text) of an RTF document; null when it is no RTF. */
export function readRtf(s: Buffer): RtfDocument | null {
  if (s.toString('latin1', 0, 5) !== '{\\rtf') return null;
  const kind = kindOf(s);
  const html = kind === 'html';
  const fontCodepage = new Map<number, number>();
  let defaultCodepage = 1252;
  let defaultFont: number | null = null;
  let tableFont: number | null = null;
  const out: string[] = [];
  let pending: number[] = [];
  let pendingCodepage = 0;
  const flush = (): void => {
    if (pending.length > 0) out.push(decodeBytes(pending, pendingCodepage));
    pending = [];
  };
  const emit = (text: string): void => { flush(); out.push(text); };

  const stack: Group[] = [];
  let g: Group = { skip: false, star: false, htmlTag: false, htmlRtf: false, fontTable: false, uc: 1, font: null };
  let skipChars = 0; // \uN fallback characters still to drop
  const next = tokenizer(s);
  let started = false;
  for (;;) {
    const tok = next();
    if (tok.t === 'end') break;
    if (tok.t === 'open') {
      if (started) {
        if (stack.length >= MAX_DEPTH) return null;
        stack.push(g);
        g = { ...g, star: false };
      }
      started = true;
      skipChars = 0;
      continue;
    }
    if (tok.t === 'close') {
      const outer = stack.pop();
      if (!outer) break; // the document's group ends
      g = outer;
      skipChars = 0;
      continue;
    }
    const counted = skipChars > 0;
    if (counted) skipChars--;
    if (tok.t === 'word') {
      const { name, param } = tok;
      if (g.star) {
        g.star = false;
        if (html && name === 'htmltag') { g.htmlTag = true; continue; }
        g.skip = true;
      }
      if (name === 'fonttbl') { g.fontTable = true; g.skip = true; continue; }
      if (g.fontTable) {
        if (name === 'f' && param !== null) tableFont = param;
        else if (name === 'fcharset' && param !== null && tableFont !== null && !fontCodepage.has(tableFont)) {
          const cp = CHARSET_CODEPAGE[param];
          if (cp !== undefined) fontCodepage.set(tableFont, cp);
        } else if (name === 'cpg' && param !== null && param > 0 && tableFont !== null) fontCodepage.set(tableFont, param);
        continue;
      }
      if (SKIPPED.has(name)) { g.skip = true; continue; }
      if (g.skip || counted) continue;
      // font and code page state is tracked even where \htmlrtf suppresses output (2.2.3.2)
      if (name === 'ansicpg' && param !== null && param > 0) { defaultCodepage = param; continue; }
      if (name === 'deff' && param !== null) { defaultFont = param; continue; }
      if (name === 'f' && param !== null) { g.font = param; continue; }
      if (name === 'uc' && param !== null && param >= 0) { g.uc = param; continue; }
      if (name === 'htmlrtf') { g.htmlRtf = param !== 0; continue; }
      if (html && g.htmlRtf && !g.htmlTag) continue;
      if (name === 'u' && param !== null) {
        if (param >= -32768 && param <= 65535) emit(String.fromCharCode(param < 0 ? param + 65536 : param));
        skipChars = g.uc;
        continue;
      }
      const text = TEXT_WORDS[name];
      if (text !== undefined) emit(text);
      continue;
    }
    if (tok.t === 'symbol') {
      if (tok.ch === '*') { g.star = true; continue; }
      if (g.skip || counted || (html && g.htmlRtf && !g.htmlTag)) continue;
      const text = TEXT_SYMBOLS[tok.ch];
      if (text !== undefined) emit(text);
      continue;
    }
    // a byte of text
    if (g.skip || counted || (html && g.htmlRtf && !g.htmlTag)) continue;
    const font = g.font ?? defaultFont;
    const cp = g.htmlTag ? defaultCodepage : (font !== null ? fontCodepage.get(font) : undefined) ?? defaultCodepage;
    if (pending.length > 0 && cp !== pendingCodepage) flush();
    pendingCodepage = cp;
    pending.push(tok.value);
  }
  flush();
  return { kind, content: out.join('') };
}

/** The body inside a PidTagRtfCompressed value; null when it is corrupt or no RTF. */
export interface RtfBody {
  /** The encapsulated HTML (\fromhtml1), else null. */
  html: string | null;
  /** The plain text (of the HTML when encapsulated). */
  text: string;
}

export function rtfBodyOf(rtfCompressed: Uint8Array): RtfBody | null {
  const rtf = decompressRtf(rtfCompressed);
  const doc = rtf ? readRtf(rtf) : null;
  if (!doc) return null;
  return doc.kind === 'html' ? { html: doc.content, text: htmlToText(doc.content) } : { html: null, text: doc.content };
}
