/**
 * The body of an open message — attachments (webmail policy, ICS import) and
 * the sanitized body with the external-image consent (MailBody) — plus the
 * reply / forward action. Shared by the reading pane (MessageReader) and the
 * cards of the conversation pane (10.10, ConversationReader).
 */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Ban, CalendarPlus, Download, Paperclip, ShieldCheck, UserPlus } from 'lucide-react';
import { api, downloadFile, fetchBlob } from '../api/client.js';
import type { Message } from '../api/types.js';
import { importIcsAttachment, importIcsFile, showIcsImport } from '../api/calendarImport.js';
import { useActiveMailbox } from '../hooks/useActiveMailbox.js';
import { useInvitation } from '../hooks/useInvitation.js';
import { useWebmailFeatures } from '../hooks/useWebmailFeatures.js';
import { isIcsFile } from '../lib/icsImport.js';
import { isVcardFile } from '../lib/vcardFile.js';
import { attachmentPath, isCertificateFile } from '../lib/smime.js';
import { ContactCertDialog, type CertSource } from './smime/ContactCertDialog.js';
import { VcardImportDialog, type VcardSource } from './contacts/VcardImportDialog.js';
import { textToQuotedHtml } from '../lib/mailHtml.js';
import { attachmentAccess, imageDecisionFor } from '../lib/webmailFeatures.js';
import { toastError } from '../lib/errors.js';
import { useT } from '../i18n/useT.js';
import { useUiStore } from '../store/ui.js';
import type { MailboxRef } from '../lib/mailboxContext.js';
import { MailBody } from './MailBody.js';
import { formatSize } from '../lib/composeRules.js';

/** Opens the compose for a reply / reply all / forward with the quoted original (also used for a hand-off from a message window). */
export function openReply(msg: Message, mode: 'reply' | 'replyAll' | 'forward', mailbox: MailboxRef, imagesShown: boolean): void {
  useUiStore.getState().openCompose({
    mode, id: msg.id, subject: msg.subject, fromAddr: msg.fromAddr, bodyHtml: msg.bodyHtml || textToQuotedHtml(msg.bodyText ?? ''),
    mailbox, showExternalImages: imagesShown && imageDecisionFor(msg) !== 'never',
    ...(msg.smime?.encrypted ? { originalEncrypted: true } : {}),
    ...(mode === 'replyAll' ? { toAddrs: msg.toAddrs, ccAddrs: msg.ccAddrs } : {}),
  });
}

/** Reply / reply all / forward with the quoted original; sets \Answered on a reply. */
export function useReplyTo(msg: Message | undefined, imagesShown: boolean): (mode: 'reply' | 'replyAll' | 'forward') => boolean {
  const qc = useQueryClient();
  const mailbox = useActiveMailbox();
  const { base, readOnly } = mailbox;
  const patch = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.patch(`${base}/messages/${msg?.id}`, body),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['messages'] });
      void qc.invalidateQueries({ queryKey: ['folders'] });
      void qc.invalidateQueries({ queryKey: ['message', msg?.id] });
    },
  });
  return (mode) => {
    if (!msg) return false;
    if (mode !== 'forward' && !readOnly && !msg.flags.includes('\\Answered')) {
      // Set \Answered flag when Reply/Reply all is used
      patch.mutate({ flags: [...msg.flags, '\\Answered'] });
    }
    openReply(msg, mode, mailbox.ref, imagesShown);
    return true;
  };
}

export function MessageContent({ msg, onShowExternalChange, scrollClassName }: {
  msg: Message;
  onShowExternalChange: (shown: boolean) => void;
  /** classes of the body's container (the reading pane scrolls it, a card does not) */
  scrollClassName: string;
}) {
  const { content: policy, features } = useWebmailFeatures(); // 9.4: blocked attachment types
  const t = useT();
  // an invitation is answered (InvitationBar): importing it would leave the organizer without an answer
  const invitation = useInvitation(msg);
  const { base } = useActiveMailbox();
  const [certSource, setCertSource] = useState<CertSource | null>(null);
  const [vcardSource, setVcardSource] = useState<VcardSource | null>(null);
  // 12.8: parts of a decrypted message exist only behind the message's parts route
  const pathOf = (id: string) => attachmentPath(base, msg.id, id);
  const importIcs = async (id: string, name: string) => (id.startsWith('smime:')
    ? importIcsFile(new File([await fetchBlob(pathOf(id))], name, { type: 'text/calendar' }))
    : importIcsAttachment(id));
  return (
    <>
      {/* Attachments */}
      {msg.attachments?.length > 0 && (
        <div className="px-6 py-2 border-b border-line flex flex-wrap gap-2 shrink-0">
          {msg.attachments.map((att) => (attachmentAccess(att.filename || '', policy) === 'blocked' ? (
            // 9.4 webmail policy: this file type may not be downloaded
            <span key={att.id} title={`${att.filename} — dieser Dateityp ist gesperrt`}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-surface-2 border border-line rounded text-xs text-fg-subtle cursor-not-allowed">
              <Ban size={12} aria-hidden="true" />
              {att.filename}
              <span>(gesperrt)</span>
            </span>
          ) : (
            // Fetch-to-blob with the Authorization header (a plain <a href> would
            // reach GET /api/v1/mail/attachments/:id without a token → 401).
            <button key={att.id} type="button" title={att.filename}
              onClick={() => { downloadFile(pathOf(att.id), att.filename || 'attachment').catch(toastError); }}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-surface-2 border border-line rounded text-xs text-fg-muted hover:bg-surface-3 transition-colors">
              <Paperclip size={12} />
              {att.filename}
              <span className="text-fg-subtle">({formatSize(att.size)})</span>
              <Download size={11} className="text-fg-subtle" />
            </button>
          )))}
          {invitation === null && msg.attachments.filter((att) => isIcsFile({ name: att.filename, type: att.mimeType })
            && attachmentAccess(att.filename || '', policy) !== 'blocked').map((att) => (
            <button key={`ics-${att.id}`} type="button" title={`${att.filename} in den Standardkalender übernehmen`}
              onClick={() => { importIcs(att.id, att.filename).then(showIcsImport).catch(toastError); }}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-surface-2 border border-line rounded text-xs text-accent-fg hover:bg-surface-3 transition-colors">
              <CalendarPlus size={12} aria-hidden="true" />
              In Kalender übernehmen
            </button>
          ))}
          {features.contacts && msg.attachments.filter((att) => isVcardFile({ name: att.filename, type: att.mimeType })
            && attachmentAccess(att.filename || '', policy) !== 'blocked').map((att) => (
            <button key={`vcf-${att.id}`} type="button" title={att.filename}
              onClick={() => setVcardSource(att.id.startsWith('smime:') ? { kind: 'part', path: pathOf(att.id) } : { kind: 'attachment', attachmentId: att.id })}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-surface-2 border border-line rounded text-xs text-accent-fg hover:bg-surface-3 transition-colors">
              <UserPlus size={12} aria-hidden="true" />
              {t('vcf_import')}
            </button>
          ))}
          {msg.attachments.filter((att) => isCertificateFile(att.filename || '') && attachmentAccess(att.filename || '', policy) !== 'blocked').map((att) => (
            <button key={`cert-${att.id}`} type="button" title={att.filename}
              onClick={() => setCertSource(att.id.startsWith('smime:')
                ? { kind: 'part', path: pathOf(att.id), filename: att.filename }
                : { kind: 'attachment', attachmentId: att.id })}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-surface-2 border border-line rounded text-xs text-accent-fg hover:bg-surface-3 transition-colors">
              <ShieldCheck size={12} aria-hidden="true" />
              {t('smx_cert_use')}
            </button>
          ))}
        </div>
      )}
      {vcardSource && <VcardImportDialog source={vcardSource} onClose={() => setVcardSource(null)} />}
      {certSource && <ContactCertDialog source={certSource} onClose={() => setCertSource(null)} />}

      {/* Body — with privacy images banner */}
      {!msg.bodyHtml ? (
        <div className={scrollClassName}>
          <pre className="text-sm text-fg-muted whitespace-pre-wrap font-sans">{msg.bodyText}</pre>
        </div>
      ) : (
        <MailBody
          messageId={msg.id}
          html={msg.bodyHtml}
          attachments={msg.attachments}
          imageDecision={imageDecisionFor(msg)}
          sender={msg.fromAddr}
          onShowExternalChange={onShowExternalChange}
          scrollClassName={scrollClassName}
          bodyClassName="prose prose-sm max-w-none"
        />
      )}
    </>
  );
}
