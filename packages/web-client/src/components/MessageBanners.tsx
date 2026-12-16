/**
 * The banners above an open message: spam / junk, read-receipt request, draft
 * ("continue editing") and scheduled send. Shared by the reading pane and the
 * open cards of the conversation pane (10.10); the decision is
 * lib/messageBanners.ts. `folder` = the folder that decides junk / drafts
 * (reading pane: the folder shown; conversation card: the message's own).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertOctagon, CalendarClock, CheckCircle, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { api } from '../api/client.js';
import type { Folder, Message } from '../api/types.js';
import { useActiveMailbox } from '../hooks/useActiveMailbox.js';
import { useMailActions } from '../hooks/useMailActions.js';
import { useReadReceipt } from '../hooks/useReadBehaviour.js';
import { translate, useT } from '../i18n/useT.js';
import { messageBanners } from '../lib/messageBanners.js';
import { useUiStore } from '../store/ui.js';

export function MessageBanners({ msg, folder }: { msg: Message; folder: Folder | undefined }) {
  const qc = useQueryClient();
  const t = useT();
  const { openCompose, setSelectedMessage, selectedFolderId } = useUiStore();
  const mailbox = useActiveMailbox();
  const { base, readOnly, foreign } = mailbox;
  const { runWithUndo } = useMailActions();
  const { data: folders = [] } = useQuery({
    queryKey: mailbox.foldersKey,
    queryFn: () => api.get<Folder[]>(`${base}/folders`),
  });
  const receipt = useReadReceipt(msg, {
    ownMailbox: !foreign,
    // the message's own folder (search results span folders)
    inJunk: folders.find((f) => f.id === (msg.folderId ?? selectedFolderId))?.name === 'Junk',
  });
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['messages'] });
    void qc.invalidateQueries({ queryKey: ['folders'] });
    void qc.invalidateQueries({ queryKey: ['message', msg.id] });
  };
  // Errors are reported by the global MutationCache handler (main.tsx)
  const notSpam = useMutation({
    mutationFn: () => api.post(`${base}/messages/bulk`, { ids: [msg.id], action: 'notSpam' }),
    onSettled: invalidate,
  });
  const cancelScheduledMutation = useMutation({
    mutationFn: () => api.post(`/mail/messages/${msg.id}/cancel-scheduled`, {}),
    onSettled: invalidate,
  });
  const inJunkFolder = folder?.name === 'Junk';
  const loc = { id: msg.id, folderId: msg.folderId ?? selectedFolderId ?? '' };
  const banners = messageBanners({
    spamScore: msg.spamScore, inJunkFolder, inDraftsFolder: folder?.name === 'Drafts', foreign,
    scheduledAt: msg.scheduledAt, scheduledStatus: msg.scheduledStatus, receiptAction: receipt.action,
  });

  return (
    <>
      {/* Spam banner. Visible when rspamd score ≥ 3.0 OR the mail is in the junk folder */}
      {banners.spam && (() => {
        const score = msg.spamScore ?? null;
        const isHighRisk = banners.spam === 'high';
        return (
          <div className={`px-4 py-2.5 border-b shrink-0 flex items-center gap-2.5 text-sm ${
            isHighRisk
              ? 'bg-danger-bg border-danger-line text-danger-fg'
              : 'bg-warning-bg border-warning-line text-warning-fg'
          }`}>
            <ShieldAlert size={16} className={isHighRisk ? 'text-danger-fg shrink-0' : 'text-warning-fg shrink-0'} />
            <div className="flex-1 min-w-0">
              <p className="font-semibold leading-tight">
                {isHighRisk
                  ? 'Diese Nachricht wurde als Spam erkannt — möglicherweise gefährlich.'
                  : banners.spam === 'junk'
                    ? 'Diese Nachricht liegt im Junk-Ordner.'
                    : 'Diese Nachricht zeigt Spam-Signale.'}
              </p>
              <p className="text-xs leading-tight">
                {score !== null
                  ? <>rspamd-Score: <strong className="font-mono">{score.toFixed(2)}</strong> · Links nicht ohne Prüfung anklicken</>
                  : <>Klicken Sie unten auf „Kein Spam", falls diese Nachricht fälschlicherweise als Junk erkannt wurde.</>}
              </p>
            </div>
            {inJunkFolder ? (
              <button
                onClick={() => { notSpam.mutate(); setSelectedMessage(null); }}
                disabled={readOnly}
                className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-surface text-fg border border-line-strong rounded hover:bg-surface-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                title={readOnly ? t('mail_hint_read_only') : t('reader_not_spam_tip')}
              >
                <ShieldCheck size={13} /> {t('reader_not_spam')}
              </button>
            ) : (
              <button
                onClick={() => { void runWithUndo('spam', [loc]).then((done) => { if (done) setSelectedMessage(null); }); }}
                disabled={readOnly}
                className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-surface text-fg border border-line-strong rounded hover:bg-surface-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                title={readOnly ? t('mail_hint_read_only') : t('reader_as_junk_tip')}
              >
                <AlertOctagon size={13} /> {t('reader_as_junk')}
              </button>
            )}
          </div>
        );
      })()}

      {/* 9.4: read receipt requested (Settings → Lesen: "fragen") */}
      {banners.receipt && (
        <div className="px-4 py-2.5 border-b border-line shrink-0 flex items-center gap-2.5 text-sm bg-surface-2 text-fg">
          <span className="flex-1">{msg.dispositionNotificationTo} hat eine Lesebestätigung angefordert.</span>
          <button type="button" className="btn-primary text-xs" disabled={receipt.pending} onClick={receipt.send}>Senden</button>
          <button type="button" className="btn-secondary text-xs" disabled={receipt.pending} onClick={receipt.ignore}>Nicht senden</button>
        </div>
      )}

      {/* Draft (own Drafts folder): continue editing in compose (server draft) */}
      {banners.draft && (
        <div className="px-4 py-2.5 border-b shrink-0 flex items-center gap-2.5 text-sm bg-warning-bg border-warning-line text-warning-fg">
          <span className="flex-1">{translate('draft_banner')}</span>
          <button
            type="button"
            className="btn-primary text-xs"
            onClick={() => openCompose({ mode: 'new', draftId: msg.id })}
          >
            {translate('draft_edit')}
          </button>
        </div>
      )}

      {/* Scheduled send banner — visible for PENDING/SENT/CANCELLED */}
      {banners.scheduled && msg.scheduledAt && (
        <div className={`px-4 py-2.5 border-b shrink-0 flex items-center gap-2.5 text-sm ${
          msg.scheduledStatus === 'PENDING'   ? 'bg-info-bg border-info-line text-info-fg' :
          msg.scheduledStatus === 'SENT'      ? 'bg-success-bg border-success-line text-success-fg' :
                                                 'bg-surface-2 border-line text-fg-muted'
        }`}>
          {msg.scheduledStatus === 'PENDING' && <CalendarClock size={16} className="text-info-fg shrink-0" />}
          {msg.scheduledStatus === 'SENT'    && <CheckCircle  size={16} className="text-success-fg shrink-0" />}
          {msg.scheduledStatus === 'CANCELLED' && <X size={16} className="text-fg-subtle shrink-0" />}
          <div className="flex-1 min-w-0">
            <p className="font-semibold leading-tight">
              {msg.scheduledStatus === 'PENDING'   ? 'Diese Nachricht wird geplant gesendet' :
               msg.scheduledStatus === 'SENT'      ? 'Geplanter Versand abgeschlossen' :
                                                     'Geplanter Versand abgebrochen'}
            </p>
            <p className="text-xs leading-tight">
              {msg.scheduledStatus === 'PENDING' ? 'Versand am ' : 'War geplant für '}
              <strong>{new Date(msg.scheduledAt).toLocaleString('de-DE', { dateStyle: 'full', timeStyle: 'short' })}</strong>
            </p>
          </div>
          {msg.scheduledStatus === 'PENDING' && !foreign && (
            <button
              onClick={() => cancelScheduledMutation.mutate()}
              disabled={cancelScheduledMutation.isPending}
              className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-surface text-fg border border-line-strong rounded hover:bg-surface-2 transition-colors disabled:opacity-50"
              title="Planung abbrechen — Mail wird nicht gesendet"
            >
              <X size={13} /> Planung abbrechen
            </button>
          )}
        </div>
      )}
    </>
  );
}
