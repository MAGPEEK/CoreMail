/** 9.4: Settings → Lesen (mark as read, read receipts, Deleted Items on logout, notifications). */
import { usePreferences } from '../../store/preferences.js';
import type { MarkReadMode, NewMailNotification, ReceiptPolicy } from '../../lib/preferences.js';
import { CheckField, Group, SectionHeader, SelectField } from './controls.js';
import { TrustedSendersSettings } from './TrustedSendersSettings.js';
import { fmt, useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';

type Opts<T> = ReadonlyArray<{ value: T; label: TranslationKey }>;

const MARK_READ: Opts<MarkReadMode> = [
  { value: 'immediately', label: 'stg_markread_now' },
  { value: 'delay', label: 'stg_markread_delay' },
  { value: 'manual', label: 'stg_markread_manual' },
];
const DELAYS = [2, 5, 10, 30, 60];
const REQUEST: Opts<ReceiptPolicy> = [
  { value: 'never', label: 'stg_receipt_req_never' },
  { value: 'ask', label: 'stg_receipt_req_ask' },
  { value: 'always', label: 'stg_receipt_req_always' },
];
const ANSWER: Opts<ReceiptPolicy> = [
  { value: 'never', label: 'stg_receipt_ans_never' },
  { value: 'ask', label: 'stg_receipt_ans_ask' },
  { value: 'always', label: 'stg_receipt_ans_always' },
];
const NOTIFY: Opts<NewMailNotification> = [
  { value: 'toast', label: 'stg_notify_toast' },
  { value: 'sound', label: 'stg_notify_sound' },
  { value: 'none', label: 'stg_notify_none' },
];

export function ReadingSettings() {
  const reading = usePreferences((s) => s.prefs.reading);
  const notification = usePreferences((s) => s.prefs.view.newMailNotification);
  const update = usePreferences((s) => s.update);
  const t = useT();
  const tr = <T extends string>(opts: Opts<T>) => opts.map((o) => ({ value: o.value, label: t(o.label) }));
  const delayOptions = (DELAYS.includes(reading.markReadDelaySec) ? DELAYS : [...DELAYS, reading.markReadDelaySec])
    .map((s) => ({ value: s, label: fmt(t('stg_seconds'), { n: s }) }));

  return (
    <section className="space-y-8">
      <SectionHeader title={t('stg_reading_title')} description={t('stg_reading_desc')} />

      <Group title={t('stg_markread_group')}>
        <SelectField label={t('stg_markread_label')} value={reading.markRead} options={tr(MARK_READ)}
          onChange={(markRead) => update({ reading: { markRead } })} />
        {reading.markRead === 'delay' && (
          <SelectField label={t('stg_delay')} value={reading.markReadDelaySec} options={delayOptions}
            onChange={(markReadDelaySec) => update({ reading: { markReadDelaySec } })} />
        )}
      </Group>

      <Group title={t('stg_receipts')}>
        <SelectField label={t('stg_receipts_sent')} value={reading.requestReceipts} options={tr(REQUEST)}
          onChange={(requestReceipts) => update({ reading: { requestReceipts } })} />
        <SelectField label={t('stg_receipts_answer')} value={reading.answerReceipts} options={tr(ANSWER)}
          onChange={(answerReceipts) => update({ reading: { answerReceipts } })}
          hint={t('stg_receipts_answer_hint')} />
      </Group>

      <TrustedSendersSettings />

      <Group title={t('stg_new_mail_notify')}>
        <SelectField label={t('stg_notify_kind')} value={notification} options={tr(NOTIFY)}
          onChange={(newMailNotification) => update({ view: { newMailNotification } })} />
      </Group>

      <Group title={t('stg_logout')}>
        <CheckField label={t('stg_empty_trash_logout')} checked={reading.emptyTrashOnLogout}
          onChange={(emptyTrashOnLogout) => update({ reading: { emptyTrashOnLogout } })}
          hint={t('stg_empty_trash_logout_hint')} />
      </Group>
    </section>
  );
}
