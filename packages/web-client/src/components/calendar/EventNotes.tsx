/** 12.7.0: the text of an event for reading (meeting invitations): links, dividers, sanitized HTML. */
import { useLayoutEffect, useMemo, useRef } from 'react';
import { eventTextHtml, eventTextParts, isHtmlEventText, isRuleLine } from '../../lib/eventText.js';
import { sanitizeMailHtml } from '../../lib/mailHtml.js';
import { MAIL_BODY_STYLE, MAIL_PAPER_CLASS } from '../MailBody.js';

const BOX = '[overflow-wrap:anywhere] max-h-[60vh] overflow-y-auto';
// like the mail reader (MessageContent / MailBody), but fixed widths shrink to the dialog and pictures that are not loaded take no room
const HTML_BOX = `${BOX} ${MAIL_PAPER_CLASS} rounded-md border border-line p-4 prose prose-sm max-w-none [&_*]:max-w-full [&_*]:!min-w-0 [&_pre]:whitespace-pre-wrap [&_[data-coremail-unresolved-cid]]:hidden [&_[data-coremail-blocked]]:hidden [&_img:not([src])]:hidden`;

/** `html`: the formatted text of the event (untrusted), else `text` is shown. */
export function EventNotes({ text, html: formatted, label }: { text: string; html?: string | null | undefined; label: string }) {
  const html = useMemo(() => {
    const source = formatted ?? (isHtmlEventText(text) ? eventTextHtml(text) : null);
    return source === null ? null : sanitizeMailHtml(source);
  }, [formatted, text]);
  const box = useRef<HTMLDivElement>(null);
  // the box is narrower than a mail: a sender's one-line texts and fixed widths would be cut off or scroll sideways
  useLayoutEffect(() => {
    for (const el of box.current?.querySelectorAll<HTMLElement>('[style], [width], [nowrap]') ?? []) {
      // a line of underscores stays one line
      if (!isRuleLine(el.textContent ?? '')) {
        if (el.style.whiteSpace === 'pre') el.style.whiteSpace = 'pre-wrap';
        else if (el.style.whiteSpace === 'nowrap' || el.hasAttribute('nowrap')) el.style.whiteSpace = 'normal';
      }
      if (el.matches('td, th, col')) continue; // a cell's width is only a wish, its table decides
      const { maxWidth } = el.style;
      const width = /^([\d.]+)([a-z]*)$/.exec(el.style.width || el.getAttribute('width') || '');
      const caps = [...(width ? [`${width[1]}${width[2] || 'px'}`] : []), ...(maxWidth && maxWidth !== 'none' ? [maxWidth] : [])];
      if (width) el.style.width = '100%';
      if (caps.length > 0) el.style.maxWidth = `min(100%, ${caps.join(', ')})`;
    }
  }, [html]);
  // focusable: the box scrolls
  if (html !== null) return <div ref={box} role="region" aria-label={label} tabIndex={0} className={HTML_BOX} style={{ ...MAIL_BODY_STYLE, overflowY: 'auto', colorScheme: 'light' }} dangerouslySetInnerHTML={{ __html: html }} />;
  return (
    <div role="region" aria-label={label} tabIndex={0} className={`${BOX} text-sm leading-relaxed whitespace-pre-wrap [&_a]:text-accent-fg [&_a]:underline`}>
      {eventTextParts(text).map((p, i) => {
        if (p.kind === 'rule') return <hr key={i} className="my-3 border-line" />;
        if (p.kind === 'text') return <span key={i}>{p.text}</span>;
        return <a key={i} href={p.href} title={p.href} target="_blank" rel="noopener noreferrer">{p.text}</a>;
      })}
    </div>
  );
}
