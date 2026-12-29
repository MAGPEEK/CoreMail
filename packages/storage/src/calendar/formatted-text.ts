/**
 * 12.7.1: the formatted text of an event that comes from a mail. Meeting servers write only plain text into
 * DESCRIPTION, the formatting exists only in the mail's HTML; it is kept in the calendar object as X-ALT-DESC
 * (core `descriptionHtml` of patchVEvent / upsertOccurrence, dropped there when DESCRIPTION changes).
 * The HTML is untrusted and stored as received: every reader sanitizes it.
 */
import { MAX_DESCRIPTION_HTML } from '@coremail/core/calendar';
import { parseRawMessage } from '../mime/index.js';

/** HTML of a mail as text of an event; embedded pictures go first when it is too long, undefined = plain text only. */
export function mailHtmlAsDescription(html: string): string | undefined {
  if (!html.trim()) return undefined;
  if (html.length <= MAX_DESCRIPTION_HTML) return html;
  const lean = html.replace(/\bsrc\s*=\s*(["'])data:[^"']*\1/gi, '');
  return lean.length <= MAX_DESCRIPTION_HTML ? lean : undefined;
}

export async function descriptionHtmlOfMail(raw: Buffer): Promise<string | undefined> {
  return mailHtmlAsDescription((await parseRawMessage(raw)).bodyHtml);
}
