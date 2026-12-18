/** 9.4: Settings → Ansicht — sort order of message lists and order inside conversations. */
import { usePreferences } from '../../store/preferences.js';
import type { ConversationOrder, SortDir, SortField } from '../../lib/preferences.js';
import { Group, SelectField } from './controls.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';

const FIELDS: ReadonlyArray<{ value: SortField; label: TranslationKey }> = [
  { value: 'date', label: 'stg_sort_date' }, { value: 'from', label: 'stg_sort_from' },
  { value: 'subject', label: 'stg_sort_subject' }, { value: 'size', label: 'stg_sort_size' },
];
const DIRS: ReadonlyArray<{ value: SortDir; label: TranslationKey }> = [
  { value: 'desc', label: 'stg_sort_desc' },
  { value: 'asc', label: 'stg_sort_asc' },
];
const CONVERSATION: ReadonlyArray<{ value: ConversationOrder; label: TranslationKey }> = [
  { value: 'newestFirst', label: 'stg_conv_newest' },
  { value: 'oldestFirst', label: 'stg_conv_oldest' },
];

export function MailSortSettings() {
  const view = usePreferences((s) => s.prefs.view);
  const update = usePreferences((s) => s.update);
  const t = useT();
  const tr = <T extends string>(opts: ReadonlyArray<{ value: T; label: TranslationKey }>) => opts.map((o) => ({ value: o.value, label: t(o.label) }));
  return (
    <Group title={t('stg_sort')}>
      <div className="grid grid-cols-2 gap-3">
        <SelectField label={t('stg_sort_by')} value={view.sortBy} options={tr(FIELDS)} onChange={(sortBy) => update({ view: { sortBy } })} />
        <SelectField label={t('stg_sort_dir')} value={view.sortDir} options={tr(DIRS)} onChange={(sortDir) => update({ view: { sortDir } })} />
      </div>
      <SelectField label={t('stg_conv_order')} value={view.conversationOrder} options={tr(CONVERSATION)}
        onChange={(conversationOrder) => update({ view: { conversationOrder } })}
        hint={t('stg_conv_order_hint')} />
    </Group>
  );
}
