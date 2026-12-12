/**
 * PIPELINING bound: a client that floods commands without reading the replies
 * does not grow the command queue — at most MAX_QUEUED_COMMANDS are queued and
 * input is paused until the queue shrinks. Fake socket, no network.
 * Run: node --import tsx --test src/pipeline-limit.test.ts (in packages/pop3-server)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
process.env['LOG_LEVEL'] ??= 'error';
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined };

const { POP3Session, MAX_QUEUED_COMMANDS } = await import('./session.js');

class FakeSocket extends EventEmitter {
  written = '';
  paused = false;
  pauses = 0;
  destroyed = false;
  write(data: string | Buffer): boolean { this.written += String(data); return true; }
  pause(): void { this.paused = true; this.pauses += 1; }
  resume(): void { this.paused = false; }
  setEncoding(): void { /* latin1 strings are emitted directly */ }
  setTimeout(): void { /* no idle timer */ }
  end(): void { this.destroyed = true; }
}

const settle = async (): Promise<void> => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); };

test('a flood of pipelined commands keeps at most MAX_QUEUED_COMMANDS queued and pauses input', async () => {
  const socket = new FakeSocket();
  const session = new POP3Session(socket as never, false);
  session.start();
  const COMMANDS = 10_000;
  socket.emit('data', 'CAPA\r\n'.repeat(COMMANDS));

  assert.equal(session.queuedCommands, MAX_QUEUED_COMMANDS);
  assert.equal(socket.paused, true, 'input paused while the queue is full');

  let maxQueued = 0;
  for (let i = 0; i < 2000 && (session.queuedCommands > 0 || socket.paused); i++) {
    maxQueued = Math.max(maxQueued, session.queuedCommands);
    await new Promise((r) => setImmediate(r));
  }
  await settle();
  assert.ok(maxQueued <= MAX_QUEUED_COMMANDS, `queue stayed bounded (max ${maxQueued})`);
  assert.equal(socket.paused, false, 'input resumed once the queue drained');
  assert.equal(socket.written.split('+OK Capability list follows').length - 1, COMMANDS, 'every command answered in order');
});

test('a few pipelined commands never pause input', async () => {
  const socket = new FakeSocket();
  const session = new POP3Session(socket as never, false);
  session.start();
  socket.emit('data', 'CAPA\r\nCAPA\r\n');
  await settle();
  assert.equal(socket.pauses, 0);
  assert.equal(session.queuedCommands, 0);
});
