/**
 * The attachments of a message as the webmail lists them: without the signature of a signed
 * message, which storage recognises (signaturePartOf), and without the unnamed calendar part of an invitation. One place for list, thread and detail;
 * IMAP, POP3, ActiveSync, MAPI, JMAP and the source keep the message as it is.
 */

/** Attachment columns for an answer; shownAttachments() takes the sha256 out again. */
export const ATTACHMENT_SELECT = { id: true, filename: true, mimeType: true, size: true, contentId: true, inline: true, sha256: true } as const;

/** sha256 of the signature part in a stored `Message.smimeMeta`. */
export function signaturePartIn(smimeMeta: string | null | undefined): string | null {
  try {
    const part = (JSON.parse(smimeMeta ?? '') as { signaturePart?: unknown } | null)?.signaturePart;
    return typeof part === 'string' ? part : null;
  } catch { return null; }
}

type Listed = { sha256?: string; filename?: string | null; mimeType?: string | null };

const isCalendar = (a: Listed): boolean => /^(text\/calendar|application\/ics)$/i.test(a.mimeType ?? '') || /\.ics$/i.test(a.filename ?? '');
/** The inline text/calendar part of an invitation: no name of its own ('attachment' is what storage calls it). */
const isUnnamedCalendar = (a: Listed): boolean => a.filename === 'attachment' && /^text\/calendar$/i.test(a.mimeType ?? '');

export function shownAttachments<T extends object>(attachments: readonly T[], signaturePart: string | null | undefined): Array<Omit<T, 'sha256'>> {
  const list = attachments as ReadonlyArray<T & Listed>;
  // hidden only when the same invitation is also there as a named file, else it would be lost
  const named = list.some((a) => isCalendar(a) && !isUnnamedCalendar(a));
  return list
    .filter((a) => (!signaturePart || a.sha256 !== signaturePart) && !(named && isUnnamedCalendar(a)))
    .map(({ sha256: _internal, ...a }) => a as Omit<T, 'sha256'>);
}

/** A list row as answered: never the stored verdict, the signature part not among the attachments. */
export function withShownAttachments<T extends { attachments?: readonly object[]; smimeMeta?: string | null }>(row: T): Omit<T, 'smimeMeta'> {
  const { smimeMeta, ...m } = row;
  return m.attachments ? { ...m, attachments: shownAttachments(m.attachments, signaturePartIn(smimeMeta)) } : m;
}
