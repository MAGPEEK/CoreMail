/** 12.8: why a mail was not sent with the chosen protection, and what can be done. */
import { Modal } from '../Modal.js';
import { isSafeStopAction, stopActions, type SmimeStop, type StopAction } from '../../lib/smime.js';
import { clean } from '../../lib/smimeLine.js';
import { fmt, useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';

const ACTION_KEY: Record<StopAction, TranslationKey> = {
  signOnly: 'smx_stop_sign_only', removeMissing: 'smx_stop_remove', sendPlain: 'smx_stop_send_plain', sendEncrypted: 'smx_stop_send_encrypted', sendUnprotected: 'smx_stop_unprotected',
};

export function SmimeStopDialog({ stop, othersLeft, onAction, onClose }: { stop: SmimeStop; othersLeft: boolean; onAction: (a: StopAction) => void; onClose: () => void }) {
  const t = useT();
  const list = stop.missing.map((a) => clean(a)).filter(Boolean).join(', ');
  const message = {
    SMIME_NO_OWN_CERT: t('smx_stop_no_own'),
    SMIME_RECIPIENT_CERT_MISSING: list ? fmt(t('smx_stop_missing'), { list }) : t('smx_stop_missing_unknown'),
    SMIME_BCC: t('smx_stop_bcc'),
    SMIME_REPLY_PLAIN: t('smx_stop_reply_plain'),
    SMIME_KEYS_UNREADABLE: t('smx_stop_keys'),
  }[stop.code];
  return (
    <Modal onClose={onClose} label={t('smx_stop_title')} overlayClassName="fixed inset-0 z-[200] flex items-center justify-center bg-scrim/40 p-4"
      className="bg-surface text-fg rounded-xl border border-line shadow-2xl w-[36rem] max-w-full max-h-full overflow-y-auto p-5">
      <h2 className="text-base font-semibold">{t('smx_stop_title')}</h2>
      <p className="mt-2 text-sm break-words">{message}</p>
      {stop.code === 'SMIME_RECIPIENT_CERT_MISSING' && list && <p className="mt-2 text-sm text-fg-muted">{t('smx_stop_missing_hint')}</p>}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onClose} className="btn-secondary">{t('cancel')}</button>
        {stopActions(stop, othersLeft).map((a) => (
          <button key={a} type="button" onClick={() => onAction(a)} className={isSafeStopAction(a) ? 'btn-primary' : 'btn-secondary'}>
            {t(ACTION_KEY[a])}
          </button>
        ))}
      </div>
    </Modal>
  );
}
