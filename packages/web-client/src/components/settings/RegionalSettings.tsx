/** 9.4: Settings → Region (time zone, date and time format). The language stays in Settings → Sprache. */
import { useMemo } from 'react';
import { usePreferences } from '../../store/preferences.js';
import type { DateFormat, TimeFormat } from '../../lib/preferences.js';
import { formatDate, formatTime, timeZoneOptions } from '../../lib/regionalFormat.js';
import { Group, SectionHeader, SelectField } from './controls.js';
import { useT } from '../../i18n/useT.js';

const DATE_FORMATS: DateFormat[] = ['dd.MM.yyyy', 'yyyy-MM-dd', 'MM/dd/yyyy', 'd. MMM yyyy'];
const TIME_FORMATS: TimeFormat[] = ['24h', '12h'];

export function RegionalSettings() {
  const t = useT();
  const regional = usePreferences((s) => s.prefs.regional);
  const update = usePreferences((s) => s.update);
  const zones = useMemo(() => [
    { value: '', label: t('stg_tz_browser') },
    ...timeZoneOptions(regional.timeZone).map((z) => ({ value: z, label: z.replace(/_/g, ' ') })),
  ], [regional.timeZone, t]);
  const sample = useMemo(() => new Date(), []);

  return (
    <section className="space-y-8">
      <SectionHeader title={t('stg_region_title')} description={t('stg_region_desc')} />
      <Group title={t('stg_time_date')}>
        <SelectField label={t('stg_time_zone')} value={regional.timeZone} options={zones}
          onChange={(timeZone) => update({ regional: { timeZone } })}
          hint={t('stg_time_zone_hint')} />
        <SelectField label={t('stg_date_format')} value={regional.dateFormat}
          options={DATE_FORMATS.map((f) => ({ value: f, label: formatDate(sample, { ...regional, dateFormat: f }) }))}
          onChange={(dateFormat) => update({ regional: { dateFormat } })} />
        <SelectField label={t('stg_time_format')} value={regional.timeFormat}
          options={TIME_FORMATS.map((f) => ({ value: f, label: `${f === '24h' ? t('stg_24h') : t('stg_12h')} (${formatTime(sample, { ...regional, timeFormat: f })})` }))}
          onChange={(timeFormat) => update({ regional: { timeFormat } })} />
      </Group>
    </section>
  );
}
