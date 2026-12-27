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

export type LockMode = 'GOVERNANCE' | 'COMPLIANCE';
export interface ObjectLockSettings { enabled: boolean; mode: LockMode; days: number }
export interface ObjectLockState {
  settings: ObjectLockSettings;
  bucket: { available: true } | { available: false; reason: 'not-enabled' | 'unreachable'; detail?: string; unreadable?: boolean };
}

export const LOCK_MAX_DAYS = 3650;
export const lockDaysValid = (days: number): boolean => Number.isInteger(days) && days >= 1 && days <= LOCK_MAX_DAYS;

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

export interface LockView {
  /**
   * none: bucket without Object Lock · unreadable: state of the bucket not readable (storage down or rights missing)
   * off: bucket can lock, setting off · on: locking · broken: setting on, bucket cannot lock (backups fail)
   */
  state: 'none' | 'unreadable' | 'off' | 'on' | 'broken';
  pill: { tone: Tone; key: TranslationKey };
  notice: { tone: 'warn' | 'error'; key: TranslationKey } | null;
  /** The form cannot be changed. Switching the lock off always works for the organisation management. */
  disabled: boolean;
  /** Why it is disabled, in words. */
  disabledReason: TranslationKey | null;
}

export function lockView(s: ObjectLockState, canWrite: boolean): LockView {
  const on = s.settings.enabled;
  const b = s.bucket;
  const state: LockView['state'] = b.available ? (on ? 'on' : 'off')
    : b.reason === 'unreachable' || b.unreadable ? (on ? 'broken' : 'unreadable')
      : on ? 'broken' : 'none';
  const unreadable = !b.available && (b.reason === 'unreachable' || b.unreadable === true);
  const disabled = !canWrite || (!b.available && !on);
  return {
    state,
    pill: state === 'on' ? { tone: 'ok', key: s.settings.mode === 'COMPLIANCE' ? 'bpr_lock_pill_on_compliance' : 'bpr_lock_pill_on_governance' }
      : state === 'off' ? { tone: 'muted', key: 'bpr_lock_pill_off' }
        : state === 'broken' ? { tone: 'error', key: 'bpr_lock_pill_broken' }
          : state === 'unreadable' ? { tone: 'warn', key: 'bpr_lock_pill_unreadable' } : { tone: 'muted', key: 'bpr_lock_pill_none' },
    notice: state === 'none' ? { tone: 'warn', key: 'bpr_lock_none' }
      : state === 'unreadable' ? { tone: 'warn', key: 'bpr_lock_unreadable' }
        : state === 'broken' ? { tone: 'error', key: unreadable ? 'bpr_lock_broken_unreadable' : 'bpr_lock_broken_none' } : null,
    disabled,
    disabledReason: !canWrite ? 'rte_lock_readonly' : !disabled ? null : state === 'unreadable' ? 'bpr_lock_disabled_unreadable' : 'bpr_lock_disabled_none',
  };
}

/** Changes that make the lock stricter and therefore ask first. */
export type LockRisk = 'enable' | 'longer' | 'compliance';

export function lockRisks(stored: ObjectLockSettings, form: ObjectLockSettings): LockRisk[] {
  if (!form.enabled) return [];
  const wasCompliance = stored.enabled && stored.mode === 'COMPLIANCE';
  return [
    ...(!stored.enabled ? ['enable' as const] : form.days > stored.days ? ['longer' as const] : []),
    ...(form.mode === 'COMPLIANCE' && !wasCompliance ? ['compliance' as const] : []),
  ];
}
