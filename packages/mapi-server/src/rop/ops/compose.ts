/**
 * From a message server object to the message CoreMail stores or sends:
 * subject, plain/HTML body (PidTagHtml decoded with PidTagInternetCodepage),
 * recipients by type, the chosen From address and the saved attachments.
 * 10.11.2: an attached message (afEmbeddedMessage) becomes a message/rfc822 part
 * (MS-OXCMAIL): its original octets while unchanged, else built from the embedded
 * message's properties — with its own attached messages, MAX_EMBED_DEPTH deep.
 */
import { buildRfc822FromFields } from '@coremail/storage';
import { lookupProperty, stringProp, type PropertyBag } from '../../props/bag.js';
import { RecipientKind, Tag } from '../../props/tags.js';
import { rtfBodyOf } from '../../props/rtf/reader.js';
import { isEmbeddedAttachment, MAX_EMBED_DEPTH, MESSAGE_RFC822, originalOf } from '../../objects/embedded.js';
import { isMeetingClass } from '../../objects/meeting.js';
import { Ec, RopError } from '../codes.js';
import type { AttachmentState, MessageState } from '../../objects/state.js';
import type { ComposedMessage, MailStore } from '../../store/types.js';

const CODEPAGE_UTF8 = 65001;
const CODEPAGE_LATIN1 = 28591;

export function decodeHtml(html: Buffer, codepage: number | undefined): string {
  if (codepage === undefined || codepage === CODEPAGE_UTF8) return html.toString('utf8');
  if (codepage === CODEPAGE_LATIN1) return html.toString('latin1');
  try {
    return new TextDecoder(`windows-${codepage}`).decode(html);
  } catch {
    return html.toString('latin1');
  }
}

function htmlBody(message: MessageState): string {
  const html = lookupProperty(message.props, Tag.Html);
  if (!html.found || !('value' in html) || !Buffer.isBuffer(html.value)) return '';
  const cp = lookupProperty(message.props, Tag.InternetCodepage);
  return decodeHtml(html.value, cp.found && 'value' in cp && typeof cp.value === 'number' ? cp.value : undefined);
}

/** 10.11.1: a draft written only as PidTagRtfCompressed (no PidTagBody, no PidTagHtml) keeps its body. */
function rtfOnlyBody(message: MessageState): { bodyText: string; bodyHtml: string } | null {
  if (lookupProperty(message.props, Tag.Body).found || lookupProperty(message.props, Tag.Html).found) return null;
  const rtf = lookupProperty(message.props, Tag.RtfCompressed);
  if (!rtf.found || !('value' in rtf) || !Buffer.isBuffer(rtf.value)) return null;
  const r = rtfBodyOf(rtf.value);
  return { bodyText: r && r.html === null ? r.text : '', bodyHtml: r?.html ?? '' };
}

function subjectOf(message: MessageState): string {
  const subject = stringProp(message.props, Tag.Subject);
  if (subject !== undefined) return subject;
  return (stringProp(message.props, Tag.SubjectPrefix) ?? '') + (stringProp(message.props, Tag.NormalizedSubject) ?? '');
}

/** An SMTP address of the message's properties (never an EX DN). */
function smtpAddress(props: PropertyBag, smtpTag: number, typeTag: number, addrTag: number): string | null {
  const smtp = stringProp(props, smtpTag);
  if (smtp) return smtp;
  const type = stringProp(props, typeTag);
  const addr = stringProp(props, addrTag);
  return type?.toUpperCase() === 'SMTP' && addr ? addr : null;
}

function requestedFrom(message: MessageState): string | null {
  return smtpAddress(message.props, Tag.SentRepresentingSmtpAddress, Tag.SentRepresentingAddressType, Tag.SentRepresentingEmailAddress);
}

function dateProp(props: PropertyBag, t: number): Date | null {
  const v = lookupProperty(props, t);
  return v.found && 'value' in v && v.value instanceof Date ? v.value : null;
}

/** The octets of an attached message: unchanged ones as read, others built from the embedded message (null: nothing to send). */
async function attachedMessage(store: MailStore, a: AttachmentState, depth: number): Promise<Buffer | null> {
  const original = await originalOf(store, a);
  if (original) return original;
  const m = a.embedded;
  if (!m) return null;
  // ROP-created chains stop at MAX_EMBED_DEPTH; an uploaded stream below one may add as many again
  if (depth >= 2 * MAX_EMBED_DEPTH) throw new RopError(Ec.TooComplex, 'attached messages nested too deep');
  const c = await composeMessage(store, m, depth + 1);
  const fromAddr = c.from ?? smtpAddress(m.props, Tag.SenderSmtpAddress, Tag.SenderAddressType, Tag.SenderEmailAddress) ?? '';
  return buildRfc822FromFields({
    subject: c.subject, fromAddr,
    fromName: stringProp(m.props, Tag.SentRepresentingName) ?? stringProp(m.props, Tag.SenderName) ?? '',
    toAddrs: c.to, ccAddrs: c.cc, replyTo: null,
    messageId: stringProp(m.props, Tag.InternetMessageId) ?? null, inReplyTo: c.inReplyTo,
    date: dateProp(m.props, Tag.ClientSubmitTime) ?? dateProp(m.props, Tag.MessageDeliveryTime) ?? new Date(),
    bodyText: c.bodyText, bodyHtml: c.bodyHtml,
  }, c.attachments);
}

/**
 * File name of an attached message: PidTagAttachLongFilename, PidTagDisplayName, else its subject;
 * 10.12.1: always ending in ".eml" (the display name is usually the subject, which has no extension
 * or one that only looks like it, such as "news from example.com"), so the receiving side opens it as a mail.
 */
export function attachedMessageName(a: AttachmentState): string {
  const subject = a.embedded ? subjectOf(a.embedded).trim() : '';
  const name = (stringProp(a.props, Tag.AttachLongFilename) || stringProp(a.props, Tag.DisplayName) || subject || 'message').replace(/[\\/]/g, '_');
  return /\.eml$/i.test(name) ? name : `${name}.eml`;
}

/** `depth` = nesting level of `message` (0: the message stored or sent). */
export async function composeMessage(store: MailStore, message: MessageState, depth = 0): Promise<ComposedMessage> {
  const byType = (t: number): string[] => message.recipients.filter((r) => r.type === t && r.email).map((r) => r.email);
  // a meeting message's exceptions travel in its iCalendar object, not as attached messages
  const meeting = isMeetingClass(stringProp(message.props, Tag.MessageClass) ?? '');
  const attachments: ComposedMessage['attachments'] = [];
  for (const a of message.attachments.filter((x) => x.saved)) {
    if (isEmbeddedAttachment(a)) {
      const content = meeting ? null : await attachedMessage(store, a, depth);
      if (content) attachments.push({ filename: attachedMessageName(a), mimeType: MESSAGE_RFC822, contentId: null, inline: false, content, embeddedMessage: true });
      continue;
    }
    const content = a.data ?? (a.record ? await store.loadAttachment(a.record.id) : null);
    if (!content) continue;
    const filename = stringProp(a.props, Tag.AttachLongFilename) ?? stringProp(a.props, Tag.AttachFilename) ?? `attachment-${a.num}`;
    const contentId = stringProp(a.props, Tag.AttachContentId) ?? null;
    const mimeType = stringProp(a.props, Tag.AttachMimeTag) ?? 'application/octet-stream';
    attachments.push({
      filename,
      mimeType,
      contentId,
      inline: contentId !== null,
      content,
      // an .eml attached as a file is a message/rfc822 part too: unencoded
      ...(mimeType.toLowerCase() === MESSAGE_RFC822 ? { embeddedMessage: true } : {}),
    });
  }
  const rtf = rtfOnlyBody(message);
  // 10.16.0: the stored row's or the one RopCreateMessage assigned, never a client-written PidTagInternetMessageId
  // (a copied value would send a duplicate): the search key stays (objects/props.ts). ropSubmitMessage sends
  // it only when this logon assigned it and has not sent it yet.
  const messageId = message.summary?.messageIdHeader ?? message.messageId;
  return {
    ...(messageId ? { messageId } : {}),
    subject: subjectOf(message),
    bodyText: rtf ? rtf.bodyText : stringProp(message.props, Tag.Body) ?? '',
    bodyHtml: rtf ? rtf.bodyHtml : htmlBody(message),
    from: requestedFrom(message),
    to: byType(RecipientKind.To),
    cc: byType(RecipientKind.Cc),
    bcc: byType(RecipientKind.Bcc),
    inReplyTo: stringProp(message.props, Tag.InReplyToId) ?? null,
    attachments,
  };
}
