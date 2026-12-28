import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  countryName, countrySuffix, displayCidr, escalationText, mergeBlocked, protocolLabel, unlockProblem, unlockRow, untilView, windowView,
  type ActiveLockView, type BlockedRow, type IpRuleView, type UnlockApi,
} from './attackProtection.ts';

test('protocolLabel: known protocols and fallbacks', () => {
  assert.equal(protocolLabel('imap'), 'IMAP');
  assert.equal(protocolLabel('web'), 'Webmail/API');
  assert.equal(protocolLabel('caldav'), 'CalDAV/CardDAV');
  assert.equal(protocolLabel('activesync'), 'ActiveSync');
  assert.equal(protocolLabel('xyz'), 'XYZ');
  assert.equal(protocolLabel(null), '—');
});

test('10.14.0 country: German names, ISO-only input, unknown / private → nothing', () => {
  assert.equal(countryName('DE'), 'Deutschland');
  assert.equal(countryName('US'), 'Vereinigte Staaten');
  assert.equal(countryName('DE', 'en'), 'Germany');
  assert.equal(`203.0.113.5${countrySuffix('DE')}`, '203.0.113.5 · Deutschland');
  for (const bad of [null, undefined, '', 'de', 'DEU', 'D1', 'ZZ', 'XQ']) {
    assert.equal(countrySuffix(bad), '', String(bad));
  }
  assert.equal(countryName(null), null);
});

// ─── One list, unlocking, texts ─────────────────────────────────────────────

const NOW = Date.parse('2026-12-28T12:00:00Z');
const lock = (scope: 'ip' | 'account', id: string, over: Partial<ActiveLockView> = {}): ActiveLockView => ({
  scope, id, ip: scope === 'ip' ? id : null, account: null, remainingSec: 540, strikes: 1, failures: 50, protocol: 'imap',
  lockedAt: null, lockSec: 900, locksInWindow: 1, ...over,
});
const rule = (cidr: string, over: Partial<IpRuleView> = {}): IpRuleView => ({
  id: `id-${cidr}`, kind: 'BLOCK', cidr, note: '', auto: false, expiresAt: null, createdBy: null, createdAt: '2026-12-01T00:00:00Z', expired: false, ...over,
});
const merge = (ips: ActiveLockView[], rules: IpRuleView[], accounts: ActiveLockView[] = []) =>
  mergeBlocked({ ips, accounts, truncated: false, repeatWindowDays: 7 }, rules, NOW, NOW);

test('displayCidr: only the prefix of a single address goes', () => {
  assert.equal(displayCidr('203.0.113.7/32'), '203.0.113.7');
  assert.equal(displayCidr('2001:db8::5/128'), '2001:db8::5');
  assert.equal(displayCidr('2001:db8::/32'), '2001:db8::/32');
  assert.equal(displayCidr('203.0.113.0/24'), '203.0.113.0/24');
});

test('mergeBlocked: an address in both lists is one row, a range that holds it is its own', () => {
  const rows = merge(
    [lock('ip', '203.0.113.7'), lock('ip', '2001:db8:1:2::/64')],
    [rule('203.0.113.7/32'), rule('203.0.113.0/24'), rule('2001:db8:1:2::/64'), rule('2001:db8:1:2::5/128')],
    [lock('account', 'hash-a', { account: 'anna@example.test' }), lock('account', 'hash-b')],
  );
  assert.deepEqual(rows.map((r) => [r.who, r.kind, !!r.lock, !!r.rule]), [
    ['anna@example.test', 'account', true, false], [null, 'account', true, false],
    ['203.0.113.7', 'ip', true, true], ['2001:db8:1:2::/64', 'range', true, true],
    ['203.0.113.0/24', 'range', false, true], ['2001:db8:1:2::5', 'ip', false, true],
  ]);
});

test('mergeBlocked: the later end counts, expired entries do not', () => {
  const at = (min: number) => new Date(NOW + min * 60_000).toISOString();
  const until = (expiresAt: string | null) => merge([lock('ip', '203.0.113.7')], [rule('203.0.113.7/32', { expiresAt })])[0]!.until;
  assert.equal(until(at(5)), NOW + 9 * 60_000);
  assert.equal(until(at(90)), NOW + 90 * 60_000);
  assert.equal(until(null), null);
  assert.equal(merge([], [rule('192.0.2.1/32', { expired: true }), rule('192.0.2.2/32', { expiresAt: at(-1) })]).length, 0);
});

test('unlockRow: lifts the block entry and the lock, also a lock that is not listed', async () => {
  const run = async (row: BlockedRow, over: Partial<UnlockApi> = {}) => {
    const calls: string[] = [];
    const result = await unlockRow(row, {
      removeRule: async (id) => { calls.push(`rule ${id}`); return over.removeRule?.(id); },
      release: async (scope, id) => { calls.push(`${scope} ${id}`); return over.release?.(scope, id) ?? { stillBlockedBy: [] }; },
    });
    return { calls, problem: unlockProblem(row, result) };
  };
  const fail = (status: number) => async () => { throw Object.assign(new Error('no'), { status }); };
  const both = merge([lock('ip', '203.0.113.7')], [rule('203.0.113.7/32')])[0]!;
  assert.deepEqual(await run(both), { calls: ['rule id-203.0.113.7/32', 'ip 203.0.113.7'], problem: null });
  assert.deepEqual((await run(merge([], [rule('203.0.113.7/32')])[0]!)).calls, ['rule id-203.0.113.7/32', 'ip 203.0.113.7']);
  assert.deepEqual((await run(merge([], [rule('2001:db8:1:2::/64')])[0]!)).calls, ['rule id-2001:db8:1:2::/64', 'ip 2001:db8:1:2::/64']);
  assert.deepEqual((await run(merge([], [rule('203.0.113.0/24')])[0]!)).calls, ['rule id-203.0.113.0/24']);
  assert.deepEqual((await run(merge([], [], [lock('account', 'hash-a')])[0]!)).calls, ['account hash-a']);

  assert.deepEqual((await run(merge([], [rule('203.0.113.0/24', { coveredBy: ['203.0.0.0/16'] })])[0]!)).problem, { key: 'atk_unlock_covered', by: '203.0.0.0/16' });

  // one of the two fails: the other is still lifted and the rest is named
  const ruleLeft = await run(both, { removeRule: fail(500) });
  assert.equal(ruleLeft.calls.length, 2);
  assert.equal(ruleLeft.problem?.key, 'atk_unlock_rule_left');
  assert.equal((await run(both, { release: fail(503) })).problem?.key, 'atk_unlock_lock_left');
  assert.equal((await run(both, { removeRule: fail(500), release: fail(503) })).problem?.key, 'atk_unlock_failed');
  assert.equal((await run(both, { removeRule: fail(404) })).problem, null);
  assert.deepEqual((await run(both, { release: async () => ({ stillBlockedBy: ['203.0.113.0/24'] }) })).problem, { key: 'atk_unlock_covered', by: '203.0.113.0/24' });
});

test('untilView and windowView', () => {
  assert.equal(untilView(null, NOW), 'permanent');
  assert.deepEqual(untilView(NOW + 61_000, NOW), { minutes: 2 });
  assert.deepEqual(untilView(NOW - 5, NOW), { minutes: 1 });
  assert.deepEqual(untilView(NOW + 61 * 60_000, NOW), { at: NOW + 61 * 60_000 });
  assert.deepEqual(windowView(900), { unit: 'minutes', n: 15 });
  assert.deepEqual(windowView(90), { unit: 'seconds', n: 90 });
});

test('escalationText: one step stands alone, 0 is permanent', () => {
  const text = (steps: number[]) => escalationText(steps, {
    first: 'erst {d}', then: 'dann {d}', duration: (n) => (n === 0 ? 'dauerhaft' : n === 1 ? '1 Tag' : `${n} Tage`),
  });
  assert.equal(text([1, 7, 30]), 'erst 1 Tag, dann 7 Tage, dann 30 Tage');
  assert.equal(text([1, 7, 0]), 'erst 1 Tag, dann 7 Tage, dann dauerhaft');
  assert.equal(text([1, 5]), 'erst 1 Tag, dann 5 Tage');
  assert.equal(text([1]), '1 Tag');
});
