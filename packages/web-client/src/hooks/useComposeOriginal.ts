/**
 * Original message of a reply / forward: its Message-ID for threading, its
 * header and body for the quote (when the compose context carries none, e.g.
 * the list context menu), and — forward — its attachments, fetched with the
 * Authorization header and attached again as files (the user can remove them).
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { api, fetchBlob } from '../api/client.js';
import type { Message } from '../api/types.js';
import { mailApiBase, type MailboxRef } from '../lib/mailboxContext.js';
import { attachmentPath } from '../lib/smime.js';
import { isReplyMode, originalEmlName, type ComposeMode } from '../lib/composeQuote.js';
import { fmt, translate } from '../i18n/useT.js';

export function useComposeOriginal(o: { mode: ComposeMode; id: string | undefined; mailbox: MailboxRef }) {
  const originalId = isReplyMode(o.mode) || o.mode === 'forward' ? o.id : undefined;
  const query = useQuery({
    queryKey: ['message', originalId],
    queryFn: () => api.get<Message>(`${mailApiBase(o.mailbox)}/messages/${originalId}?markRead=false`),
    enabled: !!originalId,
    retry: false,
  });
  return { originalId, original: query.data, loading: !!originalId && query.isLoading };
}

/** Forward: the original's attachments as files, once (`enabled` false for a restored mail). */
export function useForwardAttachments(o: {
  enabled: boolean;
  original: Message | undefined;
  mailbox: MailboxRef;
  add: (files: File[]) => void;
}): boolean {
  const [loading, setLoading] = useState(false);
  const attached = useRef(false);
  const add = useRef(o.add);
  add.current = o.add;
  useEffect(() => {
    if (!o.enabled || !o.original || attached.current) return;
    attached.current = true;
    const list = o.original.attachments ?? [];
    const { id: messageId } = o.original;
    if (list.length === 0) return;
    let cancelled = false;
    let done = false;
    setLoading(true);
    void Promise.all(list.map(async (a) => {
      try {
        const blob = await fetchBlob(attachmentPath(mailApiBase(o.mailbox), messageId, a.id));
        return new File([blob], a.filename || 'attachment', { type: a.mimeType || blob.type || 'application/octet-stream' });
      } catch {
        return null;
      }
    })).then((files) => {
      if (cancelled) return;
      done = true;
      const ok = files.filter((f): f is File => f !== null);
      if (ok.length < list.length) toast.error(fmt(translate('compose_forward_attach_failed'), { n: list.length - ok.length }));
      add.current(ok);
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => {
      if (done) return;
      // Unmounted / re-run before the files arrived → allow a fresh attempt
      cancelled = true;
      attached.current = false;
      setLoading(false);
    };
  }, [o.enabled, o.original]);
  return loading;
}

/**
 * 10.10.12 "Ursprüngliche Nachricht anfügen": the original as `<subject>.eml`
 * (message/rfc822), once. A failed fetch is a toast; composing goes on.
 */
export function useOriginalAsAttachment(o: {
  enabled: boolean;
  original: Message | undefined;
  mailbox: MailboxRef;
  add: (files: File[]) => void;
}): boolean {
  const [loading, setLoading] = useState(false);
  const attached = useRef(false);
  const add = useRef(o.add);
  add.current = o.add;
  useEffect(() => {
    if (!o.enabled || !o.original || attached.current) return;
    attached.current = true;
    const { id, subject, smime } = o.original;
    let cancelled = false;
    let done = false;
    setLoading(true);
    // 12.8: an encrypted mail as it was opened, the recipients have no key for it; sending that unencrypted is asked first
    fetchBlob(`${mailApiBase(o.mailbox)}/messages/${id}/raw${smime?.decrypted ? '?opened=1' : ''}`)
      .then((blob) => {
        if (cancelled) return;
        done = true;
        add.current([new File([blob], originalEmlName(subject), { type: 'message/rfc822' })]);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        done = true;
        const blocked = translate('attachment_type_blocked');
        toast.error(err instanceof Error && err.message === blocked ? blocked : translate('settings_quote_attach_failed'));
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => {
      if (done) return;
      cancelled = true;
      attached.current = false;
      setLoading(false);
    };
  }, [o.enabled, o.original]);
  return loading;
}
