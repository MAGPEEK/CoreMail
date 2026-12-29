/**
 * Text of an event ("notes") for display. Meeting invitations carry their text as plain
 * iCalendar DESCRIPTION: links are written `label<https://…>` and sections are divided by
 * lines of underscores. Some senders put HTML into it instead (the view sanitizes that).
 */
export type EventTextPart =
  | { kind: 'text'; text: string }
  | { kind: 'link'; text: string; href: string }
  | { kind: 'rule' };

const HTML_TAG = /<\/?(?:br|p|div|span|a|b|i|u|strong|em|ul|ol|li|table|h[1-6])(?:\s[^<>]*)?\/?>/i;
const RULE_LINE = /^[ \t]*(?:_{5,}|-{10,}|─{5,})[ \t]*$/;
const LINK = /<((?:https?:\/\/|mailto:|tel:)[^<>\s]+)>|\bhttps?:\/\/[^\s<>"]+/gi;

export function isRuleLine(line: string): boolean {
  return RULE_LINE.test(line);
}

export function isHtmlEventText(text: string): boolean {
  return HTML_TAG.test(text);
}

/** HTML text with its bare line breaks kept (only when it brings no breaks of its own). */
export function eventTextHtml(text: string): string {
  return /<(?:br|p|div|li|table)\b/i.test(text) ? text : text.replace(/\r?\n/g, '<br>');
}

/** The label in front of `<https://…>`: the text after the last separator on the line. */
function splitLabel(before: string): [string, string] {
  const cut = /^(.*(?:\||:\s|\t))?(.*)$/s.exec(before);
  const lead = cut?.[1] ?? '';
  const rest = cut?.[2] ?? '';
  const label = rest.trim();
  return label ? [lead + rest.slice(0, rest.indexOf(label)), label] : [before, ''];
}

function lineParts(line: string): EventTextPart[] {
  const parts: EventTextPart[] = [];
  const text = (s: string) => { if (s) parts.push({ kind: 'text', text: s }); };
  let at = 0;
  for (const m of line.matchAll(LINK)) {
    const before = line.slice(at, m.index);
    if (m[1]) {
      const [lead, label] = splitLabel(before);
      text(lead);
      parts.push({ kind: 'link', text: label || m[1].replace(/^(?:mailto|tel):/i, ''), href: m[1] });
      at = m.index + m[0].length;
    } else {
      // a full stop or bracket behind an address belongs to the sentence
      let cut = m[0].length;
      while ('.,;:!?)]'.includes(m[0][cut - 1]!)) cut--;
      const href = m[0].slice(0, cut);
      const end = m.index + href.length;
      const next = line.slice(end);
      const same = /^<([^<>\s]+)>/.exec(next);
      // "https://x<https://x>": the address in brackets is the target, handled as its label
      if (same && /^https?:\/\//i.test(same[1]!)) continue;
      text(before);
      parts.push({ kind: 'link', text: href, href });
      at = end;
    }
  }
  text(line.slice(at));
  return parts;
}

/** Plain event text as text, links and dividers; line breaks stay in the text parts. */
export function eventTextParts(text: string): EventTextPart[] {
  const out: EventTextPart[] = [];
  const lines = text.replace(/\r\n?/g, '\n').trim().split('\n');
  lines.forEach((line, i) => {
    if (RULE_LINE.test(line)) { out.push({ kind: 'rule' }); return; }
    out.push(...lineParts(line));
    // a divider is a block of its own: no extra line break before it
    if (i < lines.length - 1 && !RULE_LINE.test(lines[i + 1]!)) out.push({ kind: 'text', text: '\n' });
  });
  return out;
}

/** Whether the formatted view shows more than the plain field does. */
export function hasFormattedEventText(text: string): boolean {
  return isHtmlEventText(text) || eventTextParts(text).some((p) => p.kind !== 'text');
}
