import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchAndSort } from './taskListView.ts';

const items = [
  { subject: 'Zahnarzt', detail: '', dueAt: '2026-12-20' },
  { subject: 'angebot', detail: 'Anna · Posteingang', dueAt: null },
  { subject: 'Bericht', detail: '', dueAt: '2026-12-01' },
  { subject: 'Abrechnung', detail: '', dueAt: '2026-12-01' },
];

test('due: earliest first, ties by title, items without a due date last', () => {
  assert.deepEqual(searchAndSort(items, '', 'due').map((i) => i.subject), ['Abrechnung', 'Bericht', 'Zahnarzt', 'angebot']);
});

test('title: alphabetical, case-insensitive', () => {
  assert.deepEqual(searchAndSort(items, '', 'title').map((i) => i.subject), ['Abrechnung', 'angebot', 'Bericht', 'Zahnarzt']);
});

test('search matches subject and detail, case-insensitive; input is not changed', () => {
  assert.deepEqual(searchAndSort(items, ' ANNA ', 'due').map((i) => i.subject), ['angebot']);
  assert.deepEqual(searchAndSort(items, 'ber', 'title').map((i) => i.subject), ['Bericht']);
  assert.equal(items[0]!.subject, 'Zahnarzt');
});
