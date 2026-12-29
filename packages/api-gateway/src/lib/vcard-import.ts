/**
 * .vcf import (contacts page, "In Kontakte übernehmen" on a mail attachment): splits a file
 * into single cards, brings vCard 2.1 into the 3.0 spelling the address book stores, finds
 * contacts the user already has and merges into them. Pure; the routes are in
 * routes/contact-transfer.ts, tests in vcard-import.test.ts.
 */
import {
  CONTACT_LIMITS, contactCardFromVcard, contactListsFromRow, vcardUidKey,
  type ContactAddress, type ContactCard,
} from '@coremail/storage';

export const VCF_MAX_BYTES = 10 * 1024 * 1024;
export const VCF_MAX_CARDS = 2000;
const MAX_LINES = 200_000;
const MAX_CARD_LINES = 1000;
const MAX_CARD_CHARS = 1_000_000;
const MAX_HEAD = 1000;
/** Base64 characters of one PHOTO / LOGO / SOUND / KEY (512 KB of data); a larger one is left out, the card stays. */
const MAX_BINARY_CHARS = 700_000;

const BINARY = new Set(['PHOTO', 'LOGO', 'SOUND', 'KEY']);
const STRUCTURED = new Set(['N', 'ORG', 'ADR']);
const PLAIN_TEXT = new Set(['FN', 'TITLE', 'ROLE', 'NICKNAME', 'NOTE', 'LABEL']);

export interface ImportCard { vcard: string; card: ContactCard; uid: string }
export interface ParsedVcf { cards: ImportCard[]; unreadable: number; groups: number }

const UTF8 = new TextDecoder('utf-8', { fatal: true });
const CP1252 = new TextDecoder('windows-1252');

/** Bytes (one per character) → text: the declared charset, else UTF-8, else Windows-1252. */
function decodeText(bytes: string, charset: string): string {
  // eslint-disable-next-line no-control-regex
  if (!charset && !/[\x80-\xff]/.test(bytes)) return bytes;
  const buf = Buffer.from(bytes, 'latin1');
  if (charset) try { return new TextDecoder(charset).decode(buf); } catch { /* unknown label: guess below */ }
  try { return UTF8.decode(buf); } catch { return CP1252.decode(buf); }
}

/** vCard 2.1 text: only `\;` is an escape there, 3.0 also escapes commas, line breaks and backslashes. */
function escape21(text: string, structured: boolean): string {
  return text.replace(/\\[;,\\nN]|\r\n|[\\,;\r\n]/g, (m) => {
    if (m === '\\' || m === ',') return `\\${m}`;
    if (m === ';') return structured ? m : '\\;';
    return m.startsWith('\\') ? m : '\\n';
  });
}

/** One unfolded line (bytes) as a clean 3.0 / 4.0 line; null = not a property, or a binary value over the limit. */
function cleanLine(line: string, v21: boolean): string | null {
  let quoted = false;
  let colon = -1;
  for (let i = 0; i < line.length && i <= MAX_HEAD; i++) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ':' && !quoted) { colon = i; break; }
  }
  if (colon < 1) return null;
  const [rawName = '', ...segments] = line.slice(0, colon).match(/(?:"[^"]*"|[^;"])+/g) ?? [];
  const name = rawName.trim();
  if (!/^(?:[\w-]+\.)?[\w-]+$/.test(name)) return null;
  const property = name.slice(name.indexOf('.') + 1).toUpperCase();

  let encoding = '';
  let charset = '';
  const types: string[] = [];
  const kept: string[] = [];
  for (const s of segments) {
    const eq = s.indexOf('=');
    const key = s.slice(0, eq < 0 ? undefined : eq).trim().toUpperCase();
    if (eq < 0 && /^(?:QUOTED-PRINTABLE|BASE64|[78]BIT)$/.test(key)) encoding = key;
    else if (eq < 0) { if (/^[\w-]+$/.test(key)) types.push(key); }
    else if (key === 'ENCODING') encoding = s.slice(eq + 1).replace(/"/g, '').trim().toUpperCase();
    else if (key === 'CHARSET') charset = s.slice(eq + 1).replace(/"/g, '').trim();
    else kept.push(decodeText(s, ''));
  }
  const base64 = encoding === 'BASE64' || encoding === 'B';
  const head = [name, ...(types.length ? [`TYPE=${types.join(',')}`] : []), ...(base64 ? ['ENCODING=b'] : []), ...kept].join(';');

  let value = line.slice(colon + 1);
  if (base64) value = value.replace(/[^A-Za-z0-9+/=]/g, '');
  if (BINARY.has(property) && value.length > MAX_BINARY_CHARS) return null;
  if (!base64) {
    if (encoding === 'QUOTED-PRINTABLE') value = value.replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    value = decodeText(value, charset);
    // a decoded line break must stay inside the value: written as it is, it would start a new property
    value = v21 && (STRUCTURED.has(property) || PLAIN_TEXT.has(property))
      ? escape21(value, STRUCTURED.has(property)) : value.replace(/\r\n|[\r\n]/g, '\\n');
  }
  // eslint-disable-next-line no-control-regex
  return `${head}:${value}`.replace(/[\x00-\x08\x0a-\x1f\x7f]/g, '');
}

/** The card of its unfolded lines; null when there is no name, address or number, or it is over a limit. */
function importCard(lines: readonly string[]): ImportCard | null {
  if (lines.length > MAX_CARD_LINES) return null;
  const version = lines.find((l) => /^VERSION:/i.test(l))?.slice(8).trim() ?? '';
  const props = lines.filter((l) => !/^VERSION:/i.test(l)).flatMap((l) => cleanLine(l, version.startsWith('2')) ?? []);
  const vcard = ['BEGIN:VCARD', `VERSION:${version === '4.0' ? '4.0' : '3.0'}`, ...props, 'END:VCARD', ''].join('\r\n');
  if (vcard.length > MAX_CARD_CHARS) return null;
  const card = contactCardFromVcard(vcard);
  const displayName = card.displayName || (card.phones[0]?.value ?? '');
  if (!displayName || displayName.length > CONTACT_LIMITS.text) return null;
  return { vcard, card: { ...card, displayName }, uid: vcardUidKey(vcard) };
}

/** null: no vCard in the file. 'too-large': too many cards or lines. A broken card is counted, the others are read. */
export function parseVcf(file: Buffer): ParsedVcf | 'too-large' | null {
  // UTF-16 (with or without a byte order mark) shows as a zero byte next to the first letter
  const utf16 = file[0] === 0xff && file[1] === 0xfe || file[1] === 0 ? 'utf-16le' : file[0] === 0xfe && file[1] === 0xff || file[0] === 0 ? 'utf-16be' : null;
  // one character per byte: a fold may split a UTF-8 character, and every property has its own charset
  const bytes = (utf16 ? Buffer.from(new TextDecoder(utf16).decode(file)) : file).toString('latin1');
  let breaks = 0;
  for (const _m of bytes.matchAll(/\r\n|[\r\n]/g)) if (++breaks > MAX_LINES) return 'too-large';

  const out: ParsedVcf = { cards: [], unreadable: 0, groups: 0 };
  let count = 0;
  let card: string[] | null = null;
  let nested = 0;       // open cards inside the card (2.1 AGENT)
  let v21 = false;
  let parts: string[] = []; // the pieces of the current line
  let quotedPrintable = false;
  let base64 = false;

  const endLine = (): void => {
    if (parts.length === 0) return;
    const line = parts.join('');
    parts = [];
    if (/^\s*BEGIN\s*:\s*VCARD\s*$/i.test(line.slice(0, 100))) {
      if (card && (nested > 0 || /^AGENT[^:]*:\s*$/i.test(card.at(-1)?.slice(0, 100) ?? ''))) { nested++; return; }
      if (card) out.unreadable++; // no END
      card = [];
      v21 = false;
      count++;
    } else if (/^\s*END\s*:\s*VCARD\s*$/i.test(line.slice(0, 100))) {
      if (nested > 0) { nested--; return; }
      if (!card) return;
      const read = card.some((l) => /^(?:X-ADDRESSBOOKSERVER-)?KIND:\s*group\s*$/i.test(l.slice(0, 100))) ? 'group' : importCard(card);
      if (read === 'group') out.groups++;
      else if (read) out.cards.push(read);
      else out.unreadable++;
      card = null;
    } else if (card && nested === 0) {
      if (/^VERSION:\s*2/i.test(line.slice(0, 20))) v21 = true;
      card.push(line);
    }
  };

  for (const physical of bytes.split(/\r\n|[\r\n]/)) {
    const line = physical.replace(/^\xef\xbb\xbf/, '');
    const last = parts.at(-1);
    if (last !== undefined && quotedPrintable && last.endsWith('=') && !/^END:VCARD/i.test(line)) {
      parts[parts.length - 1] = last.slice(0, -1);
      parts.push(line);
    } else if (last !== undefined && /^[ \t]/.test(line)) {
      parts.push(v21 ? line : line.slice(1)); // 2.1 folds at a blank that belongs to the text
    } else if (last !== undefined && base64 && /^[A-Za-z0-9+/=]+$/.test(line)) {
      parts.push(line);
    } else {
      endLine();
      if (count > VCF_MAX_CARDS) return 'too-large';
      if (!line.trim()) continue;
      parts = [line];
      const head = line.slice(0, Math.min(MAX_HEAD, line.indexOf(':') + 1));
      quotedPrintable = /QUOTED-PRINTABLE/i.test(head);
      base64 = /BASE64|ENCODING=B\b/i.test(head);
    }
  }
  endLine();
  if (count > VCF_MAX_CARDS) return 'too-large';
  if (card) out.unreadable++;
  return count === 0 ? null : out;
}

// ─── Contacts the user already has ───────────────────────────────────────────

const lower = (s: string): string => s.trim().toLowerCase();
/**
 * The last 8 digits: "030 …" and "+49 30 …" are the same number.
 * shortcut: numbers that differ only before that count as one, compare in E.164 when the country is known.
 */
const phoneKey = (s: string): string => s.replace(/\D/g, '').slice(-8) || lower(s);
const namePhoneKeys = (name: string, phones: ReadonlyArray<{ value: string }>): string[] => phones.map((p) => `${lower(name)}\n${phoneKey(p.value)}`);

type Known = Pick<ContactCard, 'displayName' | 'emails' | 'phones'>;

/** Finds the contact a card belongs to: same UID, else same address, else same name and number. */
export class ContactIndex {
  /** Every UID of the address book, contact groups included. */
  readonly uids = new Set<string>();
  private readonly ids = new Map<string, string>();

  add(id: string, uid: string, c: Known): void {
    if (uid) this.uids.add(uid);
    for (const k of this.keys(uid, c)) if (!this.ids.has(k)) this.ids.set(k, id);
  }

  find(uid: string, c: Known): string | null {
    for (const k of this.keys(uid, c)) {
      const id = this.ids.get(k);
      if (id !== undefined) return id;
    }
    return null;
  }

  private keys(uid: string, c: Known): string[] {
    return [
      ...(uid ? [`uid:${uid}`] : []),
      ...c.emails.map((e) => `mail:${lower(e.value)}`),
      ...namePhoneKeys(c.displayName, c.phones).map((k) => `phone:${k}`),
    ];
  }
}

export const INDEX_SELECT = { id: true, uid: true, displayName: true, email: true, email2: true, phone: true, mobile: true, emails: true, phones: true } as const;

type IndexRow = { id: string; uid: string; displayName: string; email: string; email2: string; phone: string; mobile: string; emails: unknown; phones: unknown };

/** What the index needs of a `contacts` row (the flat columns cover rows older than the lists). */
export function knownFromRow(row: IndexRow): Known {
  const lists = contactListsFromRow(row);
  const flat = (values: string[]) => values.filter(Boolean).map((value) => ({ type: 'other' as const, value }));
  return {
    displayName: row.displayName,
    emails: [...lists.emails, ...flat([row.email, row.email2])],
    phones: [...lists.phones, ...flat([row.phone, row.mobile])],
  };
}

function withMissing<T>(own: readonly T[], more: readonly T[], key: (v: T) => string): T[] {
  const seen = new Set(own.map(key));
  const out = [...own];
  for (const v of more) {
    if (out.length >= CONTACT_LIMITS.listEntries) break;
    if (seen.has(key(v))) continue;
    seen.add(key(v));
    out.push(v);
  }
  return out;
}

const addressKey = (a: ContactAddress): string => [a.street, a.postalCode, a.city].map(lower).join('\n');
const byValue = (e: { value: string }): string => lower(e.value);

/** `own` plus what only `more` has. A value the user already has is never changed or removed. */
export function mergeContactCard(own: ContactCard, more: ContactCard): ContactCard {
  const next: ContactCard = {
    ...own,
    emails: withMissing(own.emails, more.emails, byValue),
    phones: withMissing(own.phones, more.phones, (p) => phoneKey(p.value)),
    addresses: withMissing(own.addresses, more.addresses, addressKey),
    urls: withMissing(own.urls, more.urls, byValue),
    ims: withMissing(own.ims, more.ims, byValue),
    categories: withMissing(own.categories, more.categories, lower),
  };
  for (const k of ['displayName', 'nickname', 'company', 'department', 'jobTitle', 'birthday', 'anniversary', 'notes'] as const) {
    if (!next[k].trim()) next[k] = more[k];
  }
  if (Object.values(own.name).every((v) => !v.trim())) next.name = more.name;
  return next;
}

