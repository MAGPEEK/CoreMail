import { useLanguageStore } from '../store/language.js';
import { translations, type TranslationKey } from './translations.js';

/**
 * Hook: returns a translation function t().
 * Usage: const t = useT(); t('action_save') → 'Save' / 'Speichern'
 */
export function useT() {
  const lang = useLanguageStore((s) => s.lang);
  return (key: TranslationKey): string => translations[lang][key] ?? translations.de[key];
}

/** Translation outside React render (toasts in timers). */
export function translate(key: TranslationKey): string {
  const lang = useLanguageStore.getState().lang;
  return translations[lang][key] ?? translations.de[key];
}
