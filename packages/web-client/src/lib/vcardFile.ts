/** .vcf files: recognise, name, and the result line of an import. Pure. */
import type { TranslationKey } from '../i18n/translations.ts';

/** A vCard file: name ends in .vcf or one of the three media types in use. */
export function isVcardFile(f: { name?: string | null | undefined; type?: string | null | undefined }): boolean {
  return /\.vcf$/i.test(f.name?.trim() ?? '') || /^text\/(?:x-vcard|vcard|directory)\b/i.test(f.type?.trim() ?? '');
}

/** File name of an exported contact (the server names its download the same way: api-gateway lib/vcard-export.ts). */
export function vcardFileName(name: string): string {
  return exportFileName(name, 'Kontakt', 'vcf');
}

/** `name.ext` without what a file name must not hold (`fallback`: nothing is left). */
export function exportFileName(name: string, fallback: string, ext: string): string {
  const clean = [...name.replace(/[\p{C}<>:"/\\|?*]/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, 80).join('').replace(/^[. ]+|[. ]+$/g, '');
  return `${clean || fallback}.${ext}`;
}

/** One card of POST /contacts/import/preview. */
export interface VcardPreview { name: string; company: string; emails: string[]; phones: string[]; duplicate: boolean }
export interface VcardPreviewResponse { cards: VcardPreview[]; unreadable: number; groups: number }

/** Answer of POST /contacts/import. */
export interface VcardImportResult { created: number; updated: number; unchanged: number; unreadable: number; failed: number; groups: number }

const PARTS: ReadonlyArray<readonly [keyof VcardImportResult, TranslationKey]> = [
  ['created', 'vcf_created'], ['updated', 'vcf_updated'], ['unchanged', 'vcf_unchanged'],
  ['unreadable', 'vcf_unreadable'], ['failed', 'vcf_failed'], ['groups', 'vcf_groups'],
];

/** "12 neu, 3 aktualisiert, 1 nicht lesbar"; `ok` false when a contact was not stored. */
export function vcardImportMessage(r: VcardImportResult, t: (key: TranslationKey) => string): { text: string; ok: boolean } {
  const parts = PARTS.filter(([k]) => r[k] > 0).map(([k, key]) => t(key).replace('{n}', String(r[k])));
  return { text: parts.join(', '), ok: r.unreadable + r.failed === 0 };
}
