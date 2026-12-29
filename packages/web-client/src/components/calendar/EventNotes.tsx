/** 12.7.0: the text of an event for reading (meeting invitations): links, dividers, sanitized HTML. */
import { useMemo } from 'react';
import { eventTextHtml, eventTextParts, isHtmlEventText } from '../../lib/eventText.js';
import { sanitizeMailHtml } from '../../lib/mailHtml.js';
import { MAIL_BODY_STYLE, MAIL_PAPER_CLASS } from '../MailBody.js';

const LINKS = '[&_a]:text-accent-fg [&_a]:underline';

export function EventNotes({ text, label }: { text: string; label: string }) {
  const html = useMemo(() => (isHtmlEventText(text) ? sanitizeMailHtml(eventTextHtml(text)) : null), [text]);
  const cls = `text-sm break-words [overflow-wrap:anywhere] max-h-96 overflow-y-auto ${LINKS}`;
  // focusable: the box scrolls
  if (html !== null) return <div role="region" aria-label={label} tabIndex={0} className={`${cls} ${MAIL_PAPER_CLASS} rounded p-3`} style={{ ...MAIL_BODY_STYLE, overflowY: 'auto' }} dangerouslySetInnerHTML={{ __html: html }} />;
  return (
    <div role="region" aria-label={label} tabIndex={0} className={`${cls} whitespace-pre-wrap`}>
      {eventTextParts(text).map((p, i) => {
        if (p.kind === 'rule') return <hr key={i} className="my-3 border-line" />;
        if (p.kind === 'text') return <span key={i}>{p.text}</span>;
        return <a key={i} href={p.href} title={p.href} target="_blank" rel="noopener noreferrer">{p.text}</a>;
      })}
    </div>
  );
}
