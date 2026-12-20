import { useLanguageStore } from '../store/language.js';

/** Number in the UI language (thousands separators); reads the current language unless given. */
export function fmtNum(n: number, lang: string = useLanguageStore.getState().lang): string {
  return n.toLocaleString(lang);
}

/** Date in the UI language. */
export function fmtDate(d: Date, lang: string = useLanguageStore.getState().lang): string {
  return d.toLocaleDateString(lang);
}
