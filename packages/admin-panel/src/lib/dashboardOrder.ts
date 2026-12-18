import type { WidgetId } from '../store/dashboard.js';

// One flowing 12-column grid. Natural width (at lg) per card; the default order
// with these widths reproduces the fixed rows the dashboard had up to 10.12.0.
export const CARD_SPAN: Record<WidgetId, number> = {
  'kpi-users': 3, 'kpi-domains': 3, 'kpi-messages': 3, 'kpi-storage': 3,
  'server-info': 4, 'server-resources': 4, 'security-stats': 4,
  'queue-status': 4, 'mails-chart': 8,
  'storage-ranking': 6, 'domains-chart': 6,
  'attack-events': 4, 'recent-errors': 4, 'recent-audit': 4,
  'recent-logins': 12, 'system-strip': 12,
};

export const DEFAULT_ORDER: readonly WidgetId[] = [
  'kpi-users', 'kpi-domains', 'kpi-messages', 'kpi-storage',
  'server-info', 'server-resources', 'security-stats',
  'queue-status', 'mails-chart',
  'storage-ranking', 'domains-chart',
  'attack-events', 'recent-errors', 'recent-audit',
  'recent-logins', 'system-strip',
];

// The fixed rows up to 10.12.0: an old saved order was only sorted inside each row.
const LEGACY_ROWS: readonly (readonly WidgetId[])[] = [
  ['kpi-users', 'kpi-domains', 'kpi-messages', 'kpi-storage'],
  ['server-info', 'server-resources', 'security-stats'],
  ['queue-status', 'mails-chart'],
  ['storage-ranking', 'domains-chart'],
  ['attack-events', 'recent-errors', 'recent-audit'],
  ['recent-logins'],
  ['system-strip'],
];

/** Sorts ids by their position in `order`; unknown ids go last in their given order. */
export function sortByOrder(ids: readonly WidgetId[], order: readonly WidgetId[]): WidgetId[] {
  const idx = new Map(order.map((id, i) => [id, i] as const));
  return [...ids].sort((a, b) => (idx.get(a) ?? 9999) - (idx.get(b) ?? 9999));
}

/** Turns a pre-10.12.1 saved order into the flat order that shows the same layout. */
export function migrateLegacyOrder(old: readonly WidgetId[]): WidgetId[] {
  return LEGACY_ROWS.flatMap((row) => sortByOrder(row, old));
}

/**
 * Puts `fromId` at `toId`'s position among `shown` (the cards on screen) and returns
 * the new flat order. Hidden ids keep their slots. Returns `order` itself when the
 * move is invalid or a no-op.
 */
export function moveCard(
  order: readonly WidgetId[], shown: readonly WidgetId[], fromId: WidgetId, toId: WidgetId,
): WidgetId[] {
  const members = new Set(shown);
  if (fromId === toId || !members.has(fromId) || !members.has(toId)) return order as WidgetId[];
  const slots: number[] = [];
  order.forEach((id, i) => { if (members.has(id)) slots.push(i); });
  const seq = slots.map((i) => order[i]!);
  const from = seq.indexOf(fromId);
  const to = seq.indexOf(toId);
  if (from < 0 || to < 0) return order as WidgetId[];
  seq.splice(from, 1);
  seq.splice(to, 0, fromId);
  const next = [...order];
  slots.forEach((slot, k) => { next[slot] = seq[k]!; });
  return next;
}

/** Keyboard move by `delta` (-1 earlier, +1 later) among the shown cards; stops at the ends. */
export function moveByStep(
  order: readonly WidgetId[], shown: readonly WidgetId[], id: WidgetId, delta: -1 | 1,
): WidgetId[] {
  const seq = sortByOrder(shown, order);
  const target = seq[seq.indexOf(id) + delta];
  return target ? moveCard(order, shown, id, target) : order as WidgetId[];
}

/**
 * Packs the shown cards (in order) into rows of 12 at their natural width. A row the
 * next card no longer fits into is widened to 12, one column at a time from the last
 * card back — so no order leaves a hole.
 */
export function layoutRows(shown: readonly WidgetId[]): { id: WidgetId; span: number }[][] {
  const rows: { id: WidgetId; span: number }[][] = [];
  let row: { id: WidgetId; span: number }[] = [];
  let used = 0;
  const close = () => {
    if (!row.length) return;
    // 10.13.0: spread the rest one column at a time from the last card back, so
    // the cards of a widened row stay close in width (no single stretched card)
    let rest = 12 - used;
    for (let i = row.length - 1; rest > 0; i = (i - 1 + row.length) % row.length) { row[i]!.span += 1; rest--; }
    rows.push(row); row = []; used = 0;
  };
  for (const id of shown) {
    const span = CARD_SPAN[id];
    if (used + span > 12) close();
    row.push({ id, span });
    used += span;
  }
  close();
  return rows;
}

// Static strings so Tailwind keeps them. Below md every card is full width; at md
// KPI tiles take half; the packed span applies from lg.
const LG_SPAN: Record<number, string> = {
  3: 'lg:col-span-3', 4: 'lg:col-span-4', 5: 'lg:col-span-5', 6: 'lg:col-span-6',
  7: 'lg:col-span-7', 8: 'lg:col-span-8', 9: 'lg:col-span-9', 10: 'lg:col-span-10',
  11: 'lg:col-span-11', 12: 'lg:col-span-12',
};
export function spanClass(id: WidgetId, span: number): string {
  return `col-span-12 ${id.startsWith('kpi-') ? 'md:col-span-6 ' : ''}${LG_SPAN[span] ?? 'lg:col-span-12'}`;
}
