/**
 * Process-wide SMTP memory budget (audit finding 15): reservations against the
 * budget, idempotent release, hand-over between holders.
 * Run: node --import tsx --test src/core/memory-budget.test.ts  (in packages/smtp-server)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] ??= 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] ??= 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';
process.env['SMTP_INBOUND_MEMORY_BUDGET_BYTES'] = '100';
const { MemoryLease, inboundMemoryUsed, inboundMemoryBudget, resetInboundMemoryBudget, ensureInboundMemoryBudgetFor, INBOUND_MEMORY_BUDGET_DEFAULT } = await import('./memory-budget.js');

test('reservations stop at the process budget; a refused reservation reserves nothing', () => {
  const a = new MemoryLease();
  const b = new MemoryLease();
  assert.equal(a.take(60), true);
  assert.equal(b.take(50), false, 'over the budget');
  assert.equal(b.bytes, 0);
  assert.equal(inboundMemoryUsed(), 60);
  assert.equal(b.take(40), true, 'exactly up to the budget');
  a.release();
  b.release();
  assert.equal(inboundMemoryUsed(), 0);
});

test('release can never be double-applied; moving keeps the total', () => {
  const chunk = new MemoryLease();
  const tx = new MemoryLease();
  chunk.take(30);
  tx.take(10);
  chunk.moveTo(tx);
  assert.equal(chunk.bytes, 0);
  assert.equal(tx.bytes, 40);
  assert.equal(inboundMemoryUsed(), 40);
  chunk.release();
  assert.equal(inboundMemoryUsed(), 40, 'the emptied chunk lease releases nothing');
  tx.release();
  tx.release();
  assert.equal(inboundMemoryUsed(), 0, 'a second release changes nothing');
  assert.equal(tx.take(0), true);
});

test('the env variable sets the budget; unset or invalid = 512 MiB', () => {
  assert.equal(INBOUND_MEMORY_BUDGET_DEFAULT, 512 * 1024 * 1024);
  process.env['SMTP_INBOUND_MEMORY_BUDGET_BYTES'] = 'nonsense';
  resetInboundMemoryBudget();
  const big = new MemoryLease();
  assert.equal(big.take(100 * 1024 * 1024), true);
  big.release();
  process.env['SMTP_INBOUND_MEMORY_BUDGET_BYTES'] = '100';
  resetInboundMemoryBudget();
  assert.equal(big.take(101), false);
});

// Review S4: a budget below the message size would refuse every large message forever.
test('the budget is raised to twice the maximum message size, never lowered', () => {
  assert.equal(inboundMemoryBudget(), 100);
  ensureInboundMemoryBudgetFor(80);
  assert.equal(inboundMemoryBudget(), 160);
  const lease = new MemoryLease();
  assert.equal(lease.take(80), true, 'a maximum-size message fits');
  lease.release();
  ensureInboundMemoryBudgetFor(10);
  assert.equal(inboundMemoryBudget(), 160, 'a smaller size does not lower it');
  process.env['SMTP_INBOUND_MEMORY_BUDGET_BYTES'] = '1000';
  resetInboundMemoryBudget();
  assert.equal(inboundMemoryBudget(), 1000, 'a larger configured budget stays');
});
