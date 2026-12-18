import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CARD_SPAN, DEFAULT_ORDER, layoutRows, migrateLegacyOrder, moveByStep, moveCard, sortByOrder, spanClass,
} from './dashboardOrder.ts';
import type { WidgetId } from '../store/dashboard.ts';

const rowsOf = (ids: readonly WidgetId[]) => layoutRows(ids).map((r) => r.map((c) => `${c.id}:${c.span}`));

test('the default order lays out exactly the fixed rows of 10.12.0', () => {
  assert.deepEqual(rowsOf(DEFAULT_ORDER), [
    ['kpi-users:3', 'kpi-domains:3', 'kpi-messages:3', 'kpi-storage:3'],
    ['server-info:4', 'server-resources:4', 'security-stats:4'],
    ['queue-status:4', 'mails-chart:8'],
    ['storage-ranking:6', 'domains-chart:6'],
    ['attack-events:4', 'recent-errors:4', 'recent-audit:4'],
    ['recent-logins:12'],
    ['system-strip:12'],
  ]);
});

test('every card has a width and a grid class; the default order holds each card once', () => {
  assert.equal(new Set(DEFAULT_ORDER).size, 16);
  for (const id of DEFAULT_ORDER) {
    assert.ok(CARD_SPAN[id] >= 3 && CARD_SPAN[id] <= 12, id);
    assert.match(spanClass(id, CARD_SPAN[id]), /^col-span-12 .*lg:col-span-\d+$/);
  }
  assert.equal(spanClass('kpi-users', 3), 'col-span-12 md:col-span-6 lg:col-span-3');
  assert.equal(spanClass('mails-chart', 8), 'col-span-12 lg:col-span-8');
});

test('rows never leave a hole: leftover width goes to the row (evenly when possible)', () => {
  // two of the three list cards: 6 + 6 as before
  assert.deepEqual(rowsOf(['attack-events', 'recent-errors', 'recent-logins']),
    [['attack-events:6', 'recent-errors:6'], ['recent-logins:12']]);
  // a KPI tile moved next to a chart: 3 + 8 → last card takes the rest
  assert.deepEqual(rowsOf(['kpi-users', 'mails-chart', 'kpi-domains']),
    [['kpi-users:3', 'mails-chart:9'], ['kpi-domains:12']]);
  for (const row of layoutRows(['kpi-users', 'server-info', 'storage-ranking', 'queue-status', 'system-strip'])) {
    assert.equal(row.reduce((n, c) => n + c.span, 0), 12);
  }
});

test('moveCard moves across the whole list; hidden cards keep their slots', () => {
  const order = [...DEFAULT_ORDER];
  const next = moveCard(order, order, 'system-strip', 'kpi-users');
  assert.equal(next[0], 'system-strip');
  assert.equal(next.length, order.length);
  const shown = order.filter((id) => id !== 'kpi-domains');
  const moved = moveCard(order, shown, 'kpi-users', 'kpi-messages');
  assert.equal(moved.indexOf('kpi-domains'), order.indexOf('kpi-domains'));
  assert.deepEqual(sortByOrder(['kpi-users', 'kpi-messages'], moved), ['kpi-messages', 'kpi-users']);
  assert.equal(moveCard(order, shown, 'kpi-domains', 'kpi-users'), order);
  assert.equal(moveCard(order, order, 'kpi-users', 'kpi-users'), order);
});

test('moveByStep stops at both ends of the list and skips hidden cards', () => {
  const order = [...DEFAULT_ORDER];
  assert.equal(moveByStep(order, order, 'kpi-users', -1), order);
  assert.equal(moveByStep(order, order, 'system-strip', 1), order);
  const shown = order.filter((id) => id !== 'kpi-messages');
  const next = moveByStep(order, shown, 'kpi-domains', 1);
  assert.deepEqual(sortByOrder(['kpi-domains', 'kpi-storage'], next), ['kpi-storage', 'kpi-domains']);
  assert.equal(next.indexOf('kpi-messages'), order.indexOf('kpi-messages'));
});

test('a saved pre-10.12.1 order migrates to the layout it showed', () => {
  // old catalog order with a swap inside the KPI row
  const old: WidgetId[] = ['kpi-domains', 'kpi-users', 'kpi-messages', 'kpi-storage', 'queue-status', 'mails-chart',
    'storage-ranking', 'domains-chart', 'recent-errors', 'recent-audit', 'system-strip', 'server-info',
    'server-resources', 'recent-logins', 'security-stats', 'attack-events'];
  const migrated = migrateLegacyOrder(old);
  assert.deepEqual(migrated.slice(0, 4), ['kpi-domains', 'kpi-users', 'kpi-messages', 'kpi-storage']);
  assert.deepEqual(migrated.slice(11), ['recent-errors', 'recent-audit', 'attack-events', 'recent-logins', 'system-strip']);
  assert.equal(new Set(migrated).size, 16);
});

test('a widened row spreads the rest evenly, from the last card back', () => {
  // server-info 4 + server-resources 4, then mails-chart (8) no longer fits → 6 + 6
  assert.deepEqual(rowsOf(['server-info', 'server-resources', 'mails-chart']), [
    ['server-info:6', 'server-resources:6'],
    ['mails-chart:12'],
  ]);
  // 4 + 3 + 3 (rest 2) → 4 + 4 + 4
  assert.deepEqual(rowsOf(['queue-status', 'kpi-users', 'kpi-domains', 'mails-chart'])[0], ['queue-status:4', 'kpi-users:4', 'kpi-domains:4']);
});
