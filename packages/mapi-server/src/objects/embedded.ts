/**
 * 10.11.2: attached messages — attachments with PidTagAttachMethod afEmbeddedMessage
 * (MS-OXCMSG 2.2.2.9), opened with RopOpenEmbeddedMessage. In a stored draft an attached
 * message is a message/rfc822 MIME part (MS-OXCMAIL): its original octets stay on the
 * attachment (`record` / `data`) until the client changes the embedded message, and
 * RopOpenEmbeddedMessage reads them into an embedded Message object (embeddedFromRaw).
 * An embedded message built in the session is written as such a part (rop/ops/compose.ts).
 */
import { parseRawMessage } from '@coremail/storage/mime';
import { lookupProperty, type PropertyBag } from '../props/bag.js';
import { MessageFlag, ObjectType, RecipientKind, Tag } from '../props/tags.js';
import { applyContent, attachmentBag, oneOffEntryId, smtpSearchKey, splitSubject } from './props.js';
import type { AttachmentState, MessageState, RecipientState } from './state.js';
import type { MailStore } from '../store/types.js';

export const ATTACH_EMBEDDED_MESSAGE = 5;
export const MESSAGE_RFC822 = 'message/rfc822';
/** Embedded messages inside embedded messages (RopOpenEmbeddedMessage, FastTransfer streams). */
export const MAX_EMBED_DEPTH = 8;

/** The attachment holds an embedded message (opened, or still as octets with afEmbeddedMessage). */
export function isEmbeddedAttachment(a: AttachmentState): boolean {
  if (a.embedded) return true;
  const method = lookupProperty(a.props, Tag.AttachMethod);
  return method.found && 'value' in method && method.value === ATTACH_EMBEDDED_MESSAGE;
}

/**
 * A message/rfc822 part is an attached message (afEmbeddedMessage). 10.12.1: its display name
 * drops the ".eml" the part's file name carries since (rop/ops/compose.ts attachedMessageName).
 */
export function markEmbedded(bag: PropertyBag, mimeType: string): void {
  if (mimeType.toLowerCase() !== MESSAGE_RFC822) return;
  bag.set(Tag.AttachMethod, ATTACH_EMBEDDED_MESSAGE);
  const name = lookupProperty(bag, Tag.DisplayName);
  if (name.found && 'value' in name && typeof name.value === 'string' && /.\.eml$/i.test(name.value)) bag.set(Tag.DisplayName, name.value.slice(0, -4));
}

/** Nesting level of a message: 0 top level, 1 attached to it, … */
export function embedLevelOf(m: MessageState): number {
  return m.embedLevel ?? (m.embeddedIn ? 1 : 0);
}

/** The original octets of an attached message, unchanged since they were read (null: none, or changed in the session). */
export async function originalOf(store: MailStore, a: AttachmentState): Promise<Buffer | null> {
  return a.data ?? (a.record ? await store.loadAttachment(a.record.id) : null);
}

/** An embedded message read from its octets without keeping it on the attachment (null: none). */
export async function readEmbedded(store: MailStore, a: AttachmentState, level: number): Promise<MessageState | null> {
  const raw = await originalOf(store, a);
  return raw ? embeddedFromRaw(raw, a, level) : null;
}

/**
 * The embedded Message object of an attached message's octets: subject, sender, To / Cc,
 * date, bodies and its own attachments (attached messages among them keep their octets
 * until they are opened in turn).
 */
export async function embeddedFromRaw(raw: Buffer, attachment: AttachmentState, level: number): Promise<MessageState> {
  const p = await parseRawMessage(raw);
  const props: PropertyBag = new Map();
  const { prefix, normalized } = splitSubject(p.subject);
  props.set(Tag.MessageClass, 'IPM.Note');
  props.set(Tag.ObjectType, ObjectType.Message);
  props.set(Tag.Subject, p.subject);
  props.set(Tag.SubjectPrefix, prefix);
  props.set(Tag.NormalizedSubject, normalized);
  props.set(Tag.MessageFlags, MessageFlag.Read);
  props.set(Tag.Importance, 1);
  props.set(Tag.ClientSubmitTime, p.date);
  props.set(Tag.MessageDeliveryTime, p.date);
  if (p.fromAddr) {
    const name = p.fromName || p.fromAddr;
    const entryId = oneOffEntryId(name, p.fromAddr);
    const searchKey = smtpSearchKey(p.fromAddr);
    for (const [nameTag, addrTag, typeTag, smtpTag, idTag, keyTag] of [
      [Tag.SenderName, Tag.SenderEmailAddress, Tag.SenderAddressType, Tag.SenderSmtpAddress, Tag.SenderEntryId, Tag.SenderSearchKey],
      [Tag.SentRepresentingName, Tag.SentRepresentingEmailAddress, Tag.SentRepresentingAddressType, Tag.SentRepresentingSmtpAddress,
        Tag.SentRepresentingEntryId, Tag.SentRepresentingSearchKey],
    ] as const) {
      props.set(nameTag, name);
      props.set(addrTag, p.fromAddr);
      props.set(typeTag, 'SMTP');
      props.set(smtpTag, p.fromAddr);
      props.set(idTag, entryId);
      props.set(keyTag, searchKey);
    }
  }
  if (p.messageId) props.set(Tag.InternetMessageId, p.messageId);
  if (p.inReplyTo) props.set(Tag.InReplyToId, p.inReplyTo);
  applyContent(props, { bodyText: p.bodyText, bodyHtml: p.bodyHtml, bccAddrs: [], attachments: [] });
  const recipients: RecipientState[] = [];
  const add = (type: number, addrs: readonly string[]): void => {
    for (const email of addrs) recipients.push({ rowId: recipients.length, type, displayName: email, email, props: new Map() });
  };
  add(RecipientKind.To, p.toAddrs);
  add(RecipientKind.Cc, p.ccAddrs);
  const attachments: AttachmentState[] = p.attachments.map((x, num) => {
    const bag = attachmentBag(num, {
      id: `embedded:${x.sha256}`, filename: x.filename, mimeType: x.mimeType, size: x.size, contentId: x.contentId, inline: x.inline,
    });
    markEmbedded(bag, x.mimeType);
    return { num, props: bag, record: null, data: x.buffer, saved: true };
  });
  return {
    folderCounter: 0n, counter: 0n, summary: null, props, recipients, attachments, nextAttachNum: attachments.length,
    readOnly: false, contentLoaded: true, submitted: false, associated: false, imported: null, embeddedIn: attachment, embedLevel: level,
  };
}
