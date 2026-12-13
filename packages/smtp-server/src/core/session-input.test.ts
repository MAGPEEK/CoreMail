/**
 * 10.9.4: input parsing of SmtpSession — the CRLF search is incremental, so an
 * unterminated DATA line of many MB stays linear (no O(n²) rescans that block
 * the event loop), and line splitting across chunk boundaries is unchanged.
 * Drives onData through an in-memory socket (no network, no database).
 * Run: node --import tsx --test src/core/session-input.test.ts (in packages/smtp-server)
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type net from 'node:net';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';

const { SmtpSession } = await import('./session.js');
type Config = import('./types.js').SmtpSessionConfig;

/** Minimal socket stand-in: records writes, lets the test emit input chunks. */
class FakeSocket extends EventEmitter {
  remoteAddress = '192.0.2.10';
  writable = true;
  destroyed = false;
  out = '';
  private wake: (() => void) | null = null;
  setEncoding(): this { return this; }
  write(s: string): boolean { this.out += s; this.wake?.(); return true; }
  pause(): this { return this; }
  resume(): this { return this; }
  end(): this { this.writable = false; this.wake?.(); return this; }
  destroy(): this { this.destroyed = true; this.writable = false; this.wake?.(); return this; }
  feed(chunk: string): void { this.emit('data', chunk); }
  /** Waits until the output contains a reply line starting with `code`. */
  async waitFor(code: string, ms = 3000): Promise<void> {
    const end = Date.now() + ms;
    while (!new RegExp(`(^|\\r\\n)${code}[ -]`).test(this.out)) {
      const rest = end - Date.now();
      if (rest <= 0) throw new Error(`timeout waiting for ${code}; output ${JSON.stringify(this.out.slice(-300))}`);
      await new Promise<void>((r) => { const t = setTimeout(r, rest); this.wake = () => { clearTimeout(t); r(); }; });
    }
  }
}

function open(maxSize: number) {
  const messages: Buffer[] = [];
  const config: Config = {
    hostname: 'mx.example.test',
    maxSize,
    maxRcpt: 10,
    requireAuth: false,
    handlers: {
      onConnect: async () => true,
      onMailFrom: async () => null,
      onRcptTo: async () => null,
      onMessage: async (raw) => { messages.push(raw); },
    },
  };
  const socket = new FakeSocket();
  const session = new SmtpSession(socket as unknown as net.Socket, config);
  session.start();
  return { socket, messages, session };
}

async function toData(socket: FakeSocket): Promise<void> {
  await socket.waitFor('220');
  socket.feed('EHLO c.example.test\r\n');
  await socket.waitFor('250');
  socket.feed('MAIL FROM:<a@example.test>\r\nRCPT TO:<postmaster@example.test>\r\nDATA\r\n');
  await socket.waitFor('354');
  socket.out = '';
}

describe('incremental CRLF search', () => {
  test('16 MB without CRLF in DATA mode, 16 KiB chunks, is parsed in linear time', async (t) => {
    const { socket } = open(25 * 1024 * 1024);
    t.after(() => socket.emit('close'));
    await toData(socket);
    const chunk = 'x'.repeat(16 * 1024);
    const n = (16 * 1024 * 1024) / chunk.length;
    const start = performance.now();
    for (let i = 0; i < n; i++) socket.feed(chunk);
    const elapsed = performance.now() - start;
    // Before the fix every chunk rescanned the whole buffer: ~3 s here, 2-8 s at 25 MB.
    assert.ok(elapsed < 1000, `took ${elapsed.toFixed(0)} ms`);
    assert.equal(socket.out, '', 'no reply while the line is unterminated');
    assert.equal(socket.destroyed, false);
    // The line still ends normally: the message is accepted (size limit not hit).
    socket.feed('\r\n.\r\n');
    await socket.waitFor('250');
  });

  test('the unterminated-line cap in DATA mode still closes the connection', async (t) => {
    const { socket } = open(256 * 1024);
    t.after(() => socket.emit('close'));
    await toData(socket);
    const chunk = 'y'.repeat(16 * 1024);
    for (let i = 0; i < 17 && socket.writable; i++) socket.feed(chunk);
    assert.match(socket.out, /^500 5\.5\.6 /m);
  });

  test('CRLF split across chunks: CR at chunk end, LF at next chunk start', async (t) => {
    const { socket, messages } = open(1024 * 1024);
    t.after(() => socket.emit('close'));
    await toData(socket);
    socket.feed('Subject: split\r');
    socket.feed('\n');
    socket.feed('\r\n');            // blank line after the header
    socket.feed('body-'.repeat(5000)); // long line, scanned in parts
    socket.feed('end\r');
    socket.feed('\nsecond line\r\n');
    socket.feed('.');
    socket.feed('\r');
    socket.feed('\n');
    await socket.waitFor('250');
    assert.equal(messages.length, 1);
    const raw = messages[0]!.toString('latin1');
    assert.ok(raw.endsWith(`Subject: split\r\n\r\n${'body-'.repeat(5000)}end\r\nsecond line\r\n`), JSON.stringify(raw.slice(-80)));
  });

  test('a lone CR inside a line is not a line end; several lines in one chunk', async (t) => {
    const { socket, messages } = open(1024 * 1024);
    t.after(() => socket.emit('close'));
    await toData(socket);
    socket.feed('a\rb');
    socket.feed('c\r');
    socket.feed('x\r\nl2\r\nl3\r\n.\r\n');
    await socket.waitFor('250');
    assert.equal(messages[0]!.toString('latin1').endsWith('a\rbc\rx\r\nl2\r\nl3\r\n'), true);
  });

  test('commands split across chunks still parse (command mode)', async (t) => {
    const { socket } = open(1024 * 1024);
    t.after(() => socket.emit('close'));
    await socket.waitFor('220');
    socket.feed('EH');
    socket.feed('LO c.example.test\r');
    socket.feed('\nNO');
    socket.feed('OP\r\n');
    await socket.waitFor('250 2\\.0\\.0');
    assert.match(socket.out, /^250-mx\.example\.test/m);
  });
});
