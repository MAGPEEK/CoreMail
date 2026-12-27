/** Storage tab of the backup settings: the parts of the usage bar and the limit an admin may set. No React, no DOM. */
import type { TranslationKey } from '../i18n/translations.js';
import { parseBudget, type StorageRoom } from './backupImport.ts';

export type SegmentId = 'used' | 'copy' | 'reserve' | 'free';
export interface BarSegment { id: SegmentId; bytes: number; percent: number }

export const SEGMENT_KEYS: Record<SegmentId, TranslationKey> = {
  used: 'bkst_seg_used', copy: 'bkst_seg_copy', reserve: 'bkst_seg_reserve', free: 'bkst_seg_free',
};

export const SOURCE_KEYS: Record<StorageRoom['detection']['source'], TranslationKey> = {
  endpoint: 'bkst_src_endpoint', volume: 'bkst_src_volume', manual: 'bkst_src_manual', unknown: 'bkst_src_unknown',
};

/**
 * The bar: used now, the next monthly copy, the reserve of the daily backups, and what is left. Without a known
 * budget only the first two, scaled to their sum. The percentages add up to 100; `overBytes` = what does not fit.
 */
export function barSegments(room: Pick<StorageRoom, 'budgetBytes' | 'usedBytes' | 'reserveBytes'> & { copy: { expectedBytes: number } }): { segments: BarSegment[]; overBytes: number } {
  const budget = room.budgetBytes;
  const parts: Array<[SegmentId, number]> = [['used', room.usedBytes], ['copy', room.copy.expectedBytes]];
  if (budget !== null) parts.push(['reserve', room.reserveBytes]);
  const needed = parts.reduce((n, [, bytes]) => n + Math.max(0, bytes), 0);
  if (budget !== null && budget > needed) parts.push(['free', budget - needed]);
  const whole = Math.max(needed, budget ?? 0);
  return {
    segments: whole > 0 ? parts.map(([id, bytes]) => ({ id, bytes: Math.max(0, bytes), percent: (Math.max(0, bytes) / whole) * 100 })) : [],
    overBytes: budget === null ? 0 : Math.max(0, needed - budget),
  };
}

/** The limit as typed: `bytes` null = no limit, undefined = not a number from 1 GB up; `belowUsed` = less than what is stored now. */
export function limitInput(on: boolean, text: string, usedBytes: number): { bytes: number | null | undefined; belowUsed: boolean } {
  if (!on) return { bytes: null, belowUsed: false };
  const bytes = parseBudget(text) ?? undefined; // switched on, an empty field is no limit
  return { bytes, belowUsed: bytes !== undefined && bytes < usedBytes };
}
