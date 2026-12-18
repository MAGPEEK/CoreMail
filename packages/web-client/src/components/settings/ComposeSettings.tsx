/** 9.4: Settings → Verfassen (format, default font, forgotten-attachment check). */
import { usePreferences } from '../../store/preferences.js';
import type { ComposeFormat, ForwardQuote, ReplyQuote } from '../../lib/preferences.js';
import { fmt, useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { CheckField, Group, SectionHeader, SelectField } from './controls.js';
import { COMPOSE_FONTS, COMPOSE_FONT_SIZES_PT, DEFAULT_FONT_LABEL, DEFAULT_FONT_SIZE, sizeLabel, sizeValue } from '../../lib/composeFonts.js';

const FORMATS: ReadonlyArray<{ value: ComposeFormat; label: TranslationKey }> = [
  { value: 'html', label: 'stg_format_html' },
  { value: 'plain', label: 'stg_format_plain' },
];
// 9.4: same fonts and sizes as the compose ribbon (lib/composeFonts.ts); "Standard" = the default font and size
const FONTS = COMPOSE_FONTS.map((f) => ({ value: f.label, label: f.label }));
const SIZE_OPTIONS = COMPOSE_FONT_SIZES_PT.map(sizeValue).map((s) => ({ value: s, label: sizeLabel(s) }));
/** A size stored before 9.4 (px) stays selectable. */
const sizesWith = (current: string) => (current === '' || SIZE_OPTIONS.some((o) => o.value === current) ? SIZE_OPTIONS : [...SIZE_OPTIONS, { value: current, label: sizeLabel(current) }]);

const QUOTE_KEYS: Record<ReplyQuote, TranslationKey> = {
  include: 'settings_quote_include', indent: 'settings_quote_indent', prefix: 'settings_quote_prefix',
  attach: 'settings_quote_attach', none: 'settings_quote_none',
};
const FORWARD_QUOTES: readonly ForwardQuote[] = ['include', 'indent', 'prefix', 'attach'];
const REPLY_QUOTES: readonly ReplyQuote[] = [...FORWARD_QUOTES, 'none'];

export function ComposeSettings() {
  const t = useT();
  const compose = usePreferences((s) => s.prefs.compose);
  const update = usePreferences((s) => s.update);
  const standard = (v: string) => ({ value: '', label: fmt(t('stg_default_value'), { v }) });
  return (
    <section className="space-y-8">
      <SectionHeader title={t('stg_compose_title')} description={t('stg_compose_desc')} />
      <Group title={t('stg_format')}>
        <SelectField label={t('stg_message_format')} value={compose.format} options={FORMATS.map((o) => ({ ...o, label: t(o.label) }))}
          onChange={(format) => update({ compose: { format } })}
          hint={t('stg_format_hint')} />
        <SelectField label={t('stg_font')} value={compose.fontFamily} options={[standard(DEFAULT_FONT_LABEL), ...FONTS]}
          onChange={(fontFamily) => update({ compose: { fontFamily } })} />
        <SelectField label={t('stg_font_size')} value={compose.fontSize} options={[standard(sizeLabel(DEFAULT_FONT_SIZE)), ...sizesWith(compose.fontSize)]}
          onChange={(fontSize) => update({ compose: { fontSize } })} />
      </Group>
      <Group title={t('settings_quote_group')}>
        <SelectField label={t('settings_quote_reply')} value={compose.replyQuote}
          options={REPLY_QUOTES.map((value) => ({ value, label: t(QUOTE_KEYS[value]) }))}
          onChange={(replyQuote) => update({ compose: { replyQuote } })}
          hint={t('settings_quote_hint')} />
        <SelectField label={t('settings_quote_forward')} value={compose.forwardQuote}
          options={FORWARD_QUOTES.map((value) => ({ value, label: t(QUOTE_KEYS[value]) }))}
          onChange={(forwardQuote) => update({ compose: { forwardQuote } })} />
      </Group>
      <Group title={t('stg_checks')}>
        <CheckField label={t('stg_attach_reminder')} checked={compose.attachmentReminder}
          onChange={(attachmentReminder) => update({ compose: { attachmentReminder } })}
          hint={t('stg_attach_reminder_hint')} />
      </Group>
    </section>
  );
}
