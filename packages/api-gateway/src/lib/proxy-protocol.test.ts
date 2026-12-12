/**
 * 10.9: PROXY protocol parser and trust list (lib/proxy-protocol.ts).
 * Run: node --import tsx --test --test-force-exit src/lib/proxy-protocol.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv } from '../test-support/fake-prisma.js';
import type { ProxyHeader } from './proxy-protocol.js';

setTestEnv(); // @coremail/core validates the environment on import
const {
  parseProxyHeader, detectConnectionStart, effectiveClientAddress, isTrustedProxySource, loadProxyProtocolTrust,
  createLogLimiter, PROXY_V2_MAX_PAYLOAD, PROXY_HEADER_MAX_LENGTH,
} = await import('./proxy-protocol.js');

const V2_SIG = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);

/** v2 header: ver/cmd byte, family/transport byte, payload (addresses + TLVs). */
function v2(verCmd: number, fam: number, payload: Buffer): Buffer {
  const len = Buffer.alloc(2);
  len.writeUInt16BE(payload.length);
  return Buffer.concat([V2_SIG, Buffer.from([verCmd, fam]), len, payload]);
}

function inet(src: number[], dst: number[], sport: number, dport: number): Buffer {
  const b = Buffer.alloc(12);
  Buffer.from(src).copy(b, 0);
  Buffer.from(dst).copy(b, 4);
  b.writeUInt16BE(sport, 8);
  b.writeUInt16BE(dport, 10);
  return b;
}

function ok(r: ReturnType<typeof parseProxyHeader>): { header: ProxyHeader; consumed: number } {
  assert.ok('header' in r, `expected a header, got ${JSON.stringify(r)}`);
  return r;
}

function isError(r: ReturnType<typeof parseProxyHeader>): boolean {
  return 'error' in r;
}

const TLS = Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05]);

// ── Detection ────────────────────────────────────────────────────────────────

test('detectConnectionStart: TLS, v1, v2, partial signatures, other', () => {
  assert.equal(detectConnectionStart(TLS), 'tls');
  assert.equal(detectConnectionStart(Buffer.from('PROXY TCP4')), 'v1');
  assert.equal(detectConnectionStart(V2_SIG), 'v2');
  assert.equal(detectConnectionStart(Buffer.alloc(0)), 'partial');
  assert.equal(detectConnectionStart(Buffer.from('PRO')), 'partial');
  assert.equal(detectConnectionStart(V2_SIG.subarray(0, 7)), 'partial');
  assert.equal(detectConnectionStart(Buffer.from('GET / HTTP/1.1\r\n')), 'other');
  assert.equal(detectConnectionStart(Buffer.from('PROXZ')), 'other');
  assert.equal(detectConnectionStart(Buffer.from('\r\n\r\nX')), 'other');
});

// ── v1 ───────────────────────────────────────────────────────────────────────

test('v1 TCP4: source/destination, consumed = line incl. CRLF, trailing TLS bytes untouched', () => {
  const line = 'PROXY TCP4 203.0.113.7 192.0.2.1 51234 443\r\n';
  const r = ok(parseProxyHeader(Buffer.concat([Buffer.from(line), TLS])));
  assert.equal(r.consumed, line.length);
  assert.deepEqual(r.header, {
    version: 1, command: 'proxy',
    source: { address: '203.0.113.7', port: 51234, family: 4 },
    destination: { address: '192.0.2.1', port: 443, family: 4 },
  });
});

test('v1 TCP6: canonical IPv6, mapped IPv4 source becomes IPv4', () => {
  const r = ok(parseProxyHeader(Buffer.from('PROXY TCP6 2001:DB8:0:0::5 2001:db8::1 1000 443\r\n')));
  assert.deepEqual(r.header.source, { address: '2001:db8::5', port: 1000, family: 6 });
  const m = ok(parseProxyHeader(Buffer.from('PROXY TCP6 ::ffff:198.51.100.4 2001:db8::1 1000 443\r\n')));
  assert.deepEqual(m.header.source, { address: '198.51.100.4', port: 1000, family: 4 });
});

test('v1 UNKNOWN: accepted, no address (socket address is used)', () => {
  const a = ok(parseProxyHeader(Buffer.from('PROXY UNKNOWN\r\n')));
  assert.deepEqual(a.header, { version: 1, command: 'unknown' });
  assert.equal(a.consumed, 15);
  const b = ok(parseProxyHeader(Buffer.from('PROXY UNKNOWN ffff:f::1 ffff:f::2 1 2\r\n')));
  assert.equal(b.header.command, 'unknown');
  assert.equal(effectiveClientAddress(b.header), null);
});

test('v1 partial buffers → needMore until CRLF', () => {
  const line = 'PROXY TCP4 203.0.113.7 192.0.2.1 51234 443\r\n';
  for (let n = 0; n < line.length; n++) {
    assert.deepEqual(parseProxyHeader(Buffer.from(line.slice(0, n))), { needMore: true }, `prefix ${n}`);
  }
  ok(parseProxyHeader(Buffer.from(line)));
});

test('v1 malformed: wrong family, bad address/port, extra spaces, bare CR, control chars, unknown protocol', () => {
  for (const line of [
    'PROXY TCP4 2001:db8::1 192.0.2.1 1 2\r\n',
    'PROXY TCP6 203.0.113.7 2001:db8::1 1 2\r\n',
    'PROXY TCP4 203.0.113.256 192.0.2.1 1 2\r\n',
    'PROXY TCP4 203.0.113.7 192.0.2.1 65536 443\r\n',
    'PROXY TCP4 203.0.113.7 192.0.2.1 0123 443\r\n',
    'PROXY TCP4 203.0.113.7 192.0.2.1 -1 443\r\n',
    'PROXY TCP4 203.0.113.7  192.0.2.1 1 443\r\n',
    'PROXY TCP4 203.0.113.7 192.0.2.1 1\r\n',
    'PROXY TCP4 203.0.113.7 192.0.2.1 1 2 3\r\n',
    'PROXY TCP4 203.0.113.7 192.0.2.1 1 2\rX',
    'PROXY TCP4 203.0.113.7\t192.0.2.1 1 2\r\n',
    'PROXY UDP4 203.0.113.7 192.0.2.1 1 2\r\n',
    'PROXY \r\n',
  ]) {
    assert.ok(isError(parseProxyHeader(Buffer.from(line))), JSON.stringify(line));
  }
});

test('v1 oversize: no CRLF within 107 bytes → error (never needMore beyond the limit)', () => {
  const long = Buffer.from(`PROXY UNKNOWN ${'a'.repeat(200)}\r\n`);
  assert.ok(isError(parseProxyHeader(long.subarray(0, 107))));
  assert.ok(isError(parseProxyHeader(long)));
  // CR as byte 107 (LF would be byte 108) is too long as well
  const edge = Buffer.from(`PROXY UNKNOWN ${'a'.repeat(106 - 14)}\r\n`);
  assert.equal(edge.length, 108);
  assert.ok(isError(parseProxyHeader(edge)));
  const max = Buffer.from(`PROXY UNKNOWN ${'a'.repeat(105 - 14)}\r\n`);
  assert.equal(max.length, 107);
  assert.equal(ok(parseProxyHeader(max)).consumed, 107);
  assert.deepEqual(parseProxyHeader(max.subarray(0, 106)), { needMore: true });
});

// ── v2 ───────────────────────────────────────────────────────────────────────

test('v2 PROXY INET/STREAM: addresses and ports; TLVs skipped; consumed = 16 + length', () => {
  const tlv = Buffer.from([0x04, 0x00, 0x03, 0x61, 0x62, 0x63, 0x20, 0x00, 0x00]); // NOOP + empty SSL TLV
  const hdr = v2(0x21, 0x11, Buffer.concat([inet([198, 51, 100, 9], [192, 0, 2, 1], 40000, 443), tlv]));
  const r = ok(parseProxyHeader(Buffer.concat([hdr, TLS])));
  assert.equal(r.consumed, hdr.length);
  assert.deepEqual(r.header, {
    version: 2, command: 'proxy',
    source: { address: '198.51.100.9', port: 40000, family: 4 },
    destination: { address: '192.0.2.1', port: 443, family: 4 },
  });
});

test('v2 PROXY INET6/STREAM: canonical IPv6; mapped IPv4 becomes IPv4', () => {
  const body = Buffer.alloc(36);
  Buffer.from('20010db8000000000000000000000042', 'hex').copy(body, 0);
  Buffer.from('20010db8000000000000000000000001', 'hex').copy(body, 16);
  body.writeUInt16BE(5555, 32);
  body.writeUInt16BE(443, 34);
  const r = ok(parseProxyHeader(v2(0x21, 0x21, Buffer.concat([body, Buffer.from([0x04, 0x00, 0x00])]))));
  assert.deepEqual(r.header.source, { address: '2001:db8::42', port: 5555, family: 6 });
  assert.deepEqual(r.header.destination, { address: '2001:db8::1', port: 443, family: 6 });

  Buffer.from('00000000000000000000ffffcb007107', 'hex').copy(body, 0);
  assert.deepEqual(ok(parseProxyHeader(v2(0x21, 0x21, body))).header.source, { address: '203.0.113.7', port: 5555, family: 4 });
});

test('v2 LOCAL: accepted with any family, no address (socket address is used)', () => {
  const a = ok(parseProxyHeader(v2(0x20, 0x00, Buffer.alloc(0))));
  assert.deepEqual(a.header, { version: 2, command: 'local' });
  assert.equal(a.consumed, 16);
  const b = ok(parseProxyHeader(v2(0x20, 0x11, inet([1, 2, 3, 4], [5, 6, 7, 8], 1, 2))));
  assert.equal(b.header.command, 'local');
  assert.equal(effectiveClientAddress(b.header), null);
});

test('v2 PROXY with AF_UNSPEC: accepted as unknown (socket address)', () => {
  const r = ok(parseProxyHeader(v2(0x21, 0x00, Buffer.alloc(0))));
  assert.equal(r.header.command, 'unknown');
  assert.equal(effectiveClientAddress(r.header), null);
});

test('v2 partial buffers → needMore (signature, fixed part, payload)', () => {
  const hdr = v2(0x21, 0x11, inet([198, 51, 100, 9], [192, 0, 2, 1], 40000, 443));
  for (let n = 0; n < hdr.length; n++) {
    assert.deepEqual(parseProxyHeader(hdr.subarray(0, n)), { needMore: true }, `prefix ${n}`);
  }
  ok(parseProxyHeader(hdr));
});

test('v2 oversize: length above the cap is refused as soon as the fixed part is in', () => {
  const big = v2(0x21, 0x11, Buffer.alloc(PROXY_V2_MAX_PAYLOAD + 1));
  assert.ok(isError(parseProxyHeader(big.subarray(0, 16))));
  assert.ok(isError(parseProxyHeader(big)));
  const max = v2(0x21, 0x11, Buffer.concat([inet([1, 2, 3, 4], [5, 6, 7, 8], 1, 2), Buffer.alloc(PROXY_V2_MAX_PAYLOAD - 12)]));
  assert.equal(ok(parseProxyHeader(max)).consumed, 16 + PROXY_V2_MAX_PAYLOAD);
  const huge = Buffer.concat([V2_SIG, Buffer.from([0x21, 0x11, 0xff, 0xff])]);
  assert.ok(isError(parseProxyHeader(huge)));
});

test('v2 TLVs up to 2 KiB (HAProxy send-proxy-v2-ssl-cn, cloud load balancers): accepted; larger refused', () => {
  assert.equal(PROXY_V2_MAX_PAYLOAD, 216 + 2048);
  assert.equal(PROXY_HEADER_MAX_LENGTH, 16 + 216 + 2048);
  // SSL TLV (0x20) with a ~1.5 KiB client-certificate CN sub-TLV, plus a Unique-ID TLV (0x05)
  const cn = Buffer.alloc(1_480, 0x61);
  const sub = Buffer.concat([Buffer.from([0x22, cn.length >> 8, cn.length & 0xff]), cn]);
  const sslValue = Buffer.concat([Buffer.from([0x01, 0, 0, 0, 0]), sub]);
  const ssl = Buffer.concat([Buffer.from([0x20, sslValue.length >> 8, sslValue.length & 0xff]), sslValue]);
  const uid = Buffer.concat([Buffer.from([0x05, 0x00, 0x20]), Buffer.alloc(32, 0x42)]);
  const tlvs = Buffer.concat([ssl, uid]);
  assert.ok(tlvs.length > 1_500 && tlvs.length < 1_600, `TLV block of ${tlvs.length} bytes`);
  const hdr = v2(0x21, 0x11, Buffer.concat([inet([198, 51, 100, 9], [192, 0, 2, 1], 40000, 443), tlvs]));
  const r = ok(parseProxyHeader(Buffer.concat([hdr, TLS])));
  assert.equal(r.consumed, hdr.length);
  assert.equal(r.header.source?.address, '198.51.100.9');
  // incomplete → needMore (never beyond the bound), complete → parsed
  assert.deepEqual(parseProxyHeader(hdr.subarray(0, hdr.length - 1)), { needMore: true });
  // address block + TLVs one byte over 216 + 2048 → refused from the fixed part alone
  const over = v2(0x21, 0x11, Buffer.concat([inet([198, 51, 100, 9], [192, 0, 2, 1], 40000, 443), Buffer.alloc(PROXY_V2_MAX_PAYLOAD - 12 + 1)]));
  assert.deepEqual(parseProxyHeader(over.subarray(0, 16)), { error: 'v2 header too large' });
  assert.ok(isError(parseProxyHeader(over)));
});

test('v2 malformed: version, command, family, transport, short address block', () => {
  const addr = inet([1, 2, 3, 4], [5, 6, 7, 8], 1, 2);
  assert.ok(isError(parseProxyHeader(v2(0x11, 0x11, addr))), 'version 1 in binary');
  assert.ok(isError(parseProxyHeader(v2(0x31, 0x11, addr))), 'version 3');
  assert.ok(isError(parseProxyHeader(v2(0x22, 0x11, addr))), 'command 2');
  assert.ok(isError(parseProxyHeader(v2(0x21, 0x12, addr))), 'INET over DGRAM');
  assert.ok(isError(parseProxyHeader(v2(0x21, 0x31, Buffer.alloc(216)))), 'AF_UNIX');
  assert.ok(isError(parseProxyHeader(v2(0x21, 0x41, addr))), 'family 4');
  assert.ok(isError(parseProxyHeader(v2(0x21, 0x11, addr.subarray(0, 11)))), 'INET block too short');
  assert.ok(isError(parseProxyHeader(v2(0x21, 0x21, Buffer.alloc(35)))), 'INET6 block too short');
});

test('bad signature / not a PROXY header → error', () => {
  assert.ok(isError(parseProxyHeader(TLS)));
  assert.ok(isError(parseProxyHeader(Buffer.from('GET / HTTP/1.1\r\n'))));
  const bad = Buffer.from(V2_SIG);
  bad[11] = 0x0b;
  assert.ok(isError(parseProxyHeader(Buffer.concat([bad, Buffer.alloc(8)]))));
});

// ── Effective client address ─────────────────────────────────────────────────

test('effectiveClientAddress: proxy source; loopback / unspecified sources are never adopted', () => {
  const src = (address: string) => ok(parseProxyHeader(Buffer.from(`PROXY TCP${address.includes(':') ? 6 : 4} ${address} ${address.includes(':') ? '::2' : '10.0.0.2'} 1 2\r\n`))).header;
  assert.deepEqual(effectiveClientAddress(src('203.0.113.7')), { address: '203.0.113.7', port: 1, family: 4 });
  assert.deepEqual(effectiveClientAddress(src('2001:db8::7')), { address: '2001:db8::7', port: 1, family: 6 });
  for (const a of ['127.0.0.1', '127.9.9.9', '::1', '0.0.0.0', '::', '::ffff:127.0.0.1']) {
    assert.equal(effectiveClientAddress(src(a)), null, a);
  }
});

// ── Trust list ───────────────────────────────────────────────────────────────

test('isTrustedProxySource: IPv4 CIDR, IPv6 CIDR, plain addresses, mapped IPv4 peers', () => {
  const list = ['10.0.0.0/8', '2001:db8:1::/48', '192.0.2.10'];
  assert.equal(isTrustedProxySource('10.1.2.3', list), true);
  assert.equal(isTrustedProxySource('::ffff:10.1.2.3', list), true);
  assert.equal(isTrustedProxySource('11.0.0.1', list), false);
  assert.equal(isTrustedProxySource('2001:db8:1:ffff::1', list), true);
  assert.equal(isTrustedProxySource('2001:db8:2::1', list), false);
  assert.equal(isTrustedProxySource('192.0.2.10', list), true);
  assert.equal(isTrustedProxySource('::ffff:192.0.2.10', list), true);
  assert.equal(isTrustedProxySource('192.0.2.11', list), false);
  assert.equal(isTrustedProxySource('', list), false);
  assert.equal(isTrustedProxySource(undefined, list), false);
  assert.equal(isTrustedProxySource('2001:db8::1', ['2001:db8::1']), true);
  assert.equal(isTrustedProxySource('::ffff:10.0.0.1', '10.0.0.0/8'), true);
});

test('isTrustedProxySource: empty list trusts nobody — not even loopback', () => {
  assert.equal(isTrustedProxySource('127.0.0.1', []), false);
  assert.equal(isTrustedProxySource('::1', ''), false);
  assert.equal(isTrustedProxySource('10.0.0.1', ' , '), false);
});

test('loadProxyProtocolTrust: env off by default; invalid entries reported and ignored, never widening', () => {
  const off = loadProxyProtocolTrust({});
  assert.deepEqual(off.entries, []);
  assert.equal(off.isTrusted('127.0.0.1'), false);

  const t = loadProxyProtocolTrust({ HTTPS_PROXY_PROTOCOL_FROM: '10.0.0.0/8, nonsense, 192.0.2.1/33 2001:db8::/32,0.0.0.0/x,*' });
  assert.deepEqual(t.entries, ['10.0.0.0/8', '2001:db8::/32']);
  assert.deepEqual(t.invalid, ['nonsense', '192.0.2.1/33', '0.0.0.0/x', '*']);
  assert.equal(t.isTrusted('10.9.9.9'), true);
  assert.equal(t.isTrusted('192.0.2.1'), false);
  assert.equal(t.isTrusted('203.0.113.1'), false);

  const onlyInvalid = loadProxyProtocolTrust({ HTTPS_PROXY_PROTOCOL_FROM: 'garbage' });
  assert.deepEqual(onlyInvalid.entries, []);
  assert.equal(onlyInvalid.isTrusted('203.0.113.1'), false);
});

test('createLogLimiter: one line per key and window, suppressed count reported', () => {
  let now = 0;
  const limit = createLogLimiter(1000, () => now);
  assert.equal(limit('a'), 0);
  assert.equal(limit('a'), null);
  assert.equal(limit('a'), null);
  assert.equal(limit('b'), 0);
  now = 1000;
  assert.equal(limit('a'), 2);
});
