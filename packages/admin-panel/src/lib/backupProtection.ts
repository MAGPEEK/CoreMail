/** Tab "Schutz" of the backup settings: what the server reports → what the tab shows (pure). */
import type { TranslationKey } from '../i18n/translations.js';
import type { Tone } from './backupOverview.js';

export interface StoredShare { total: number; unencrypted: number; newestUnencryptedAt: string | null }

/** GET /admin/backups/encryption: the state of the key, never the key. */
export interface EncryptionState {
  encrypted: boolean;
  cipher?: string;
  keySource: 'env' | 'derived' | null;
  /** The id every archive header records (hex). */
  keyId?: string;
  error?: string;
  stored?: StoredShare;
}

export interface EncryptionView {
  /** own: BACKUP_ENCRYPTION_KEY is set; fallback: derived key; off: no usable key, backups fail. */
  state: 'own' | 'fallback' | 'off';
  tone: Tone;
  pill: TranslationKey;
  /** One sentence below the heading. */
  text: TranslationKey;
  source: TranslationKey | null;
  /** What to know or do about the key. */
  advice: TranslationKey | null;
}

export function encryptionView(s: EncryptionState): EncryptionView {
  if (!s.encrypted) return { state: 'off', tone: 'error', pill: 'bpr_enc_pill_off', text: 'bpr_enc_text_off', source: null, advice: null };
  // only a key of its own counts as "Aktiviert": the derived one breaks when JWT_SECRET or PEPPER change
  if (s.keySource === 'env') return { state: 'own', tone: 'ok', pill: 'bpr_enc_pill_own', text: 'bpr_enc_text_on', source: 'bpr_enc_source_env', advice: 'bpr_enc_advice_own' };
  return { state: 'fallback', tone: 'warn', pill: 'bpr_enc_pill_fallback', text: 'bpr_enc_text_on', source: 'bpr_enc_source_derived', advice: 'bpr_enc_advice_fallback' };
}

/** Share of the stored backups that are encrypted, rounded down (99.9 % is not 100 %); null = nothing stored or not counted. */
export function encryptedPercent(stored: StoredShare | undefined): number | null {
  if (!stored || stored.total <= 0) return null;
  return Math.floor(((stored.total - stored.unencrypted) / stored.total) * 100);
}
