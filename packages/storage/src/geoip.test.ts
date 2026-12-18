/**
 * 10.14.0 IP → country (geoip.ts): normalisation, private/invalid addresses,
 * code validation, missing/unreadable database, path order. The reader is
 * faked through globalThis.__geoipReader (no MMDB fixture in the repo).
 * Run: node --import tsx --test src/geoip.test.ts  (in packages/storage)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, writeFileSync } from 'node:fs';

process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'test-jwt-secret-0123456789abcdef0123456789';
process.env['PEPPER'] ??= 'test-pepper-0123456789abcdef0123456789abcd';
(globalThis as Record<string, unknown>)['__prisma'] = { $on: () => undefined };

const { geoipDbPath, ipCountry, siteCountry, GEOIP_DEFAULT_PATHS } = await import('./geoip.js');

type G = typeof globalThis & { __geoipReader?: { get(ip: string): unknown } | null };
const g = globalThis as G;

function withReader(map: Record<string, unknown>, fn: () => void): void {
  g.__geoipReader = { get: (ip: string) => { if (ip === '198.51.100.99') throw new Error('boom'); return map[ip] ?? null; } };
  try { fn(); } finally { delete g.__geoipReader; }
}

test('ipCountry: ISO code of a public IPv4/IPv6 address (IPv4-mapped normalised)', () => {
  withReader({
    '8.8.8.8': { country: { iso_code: 'US' } },
    '2a00:1450::1': { country: { iso_code: 'DE' } },
  }, () => {
    assert.equal(ipCountry('8.8.8.8'), 'US');
    assert.equal(ipCountry('::ffff:8.8.8.8'), 'US');
    assert.equal(ipCountry(' 2a00:1450::1 '), 'DE');
  });
});

test('ipCountry: private / loopback / invalid / unknown / ZZ / reader error → null', () => {
  withReader({
    '10.1.2.3': { country: { iso_code: 'US' } }, // never asked: private
    '203.0.113.5': { country: { iso_code: 'ZZ' } },
    '192.0.2.7': { continent: { code: 'EU' } },
    '198.18.0.1': { country: { iso_code: 'de' } },
  }, () => {
    for (const ip of ['10.1.2.3', '192.168.1.1', '127.0.0.1', '::1', 'fe80::1', '100.64.0.1', '-', '', 'not-an-ip', '203.0.113.5', '192.0.2.7', '198.18.0.1', '198.51.100.99', '1.1.1.1']) {
      assert.equal(ipCountry(ip), null, ip);
    }
    assert.equal(ipCountry(null), null);
    assert.equal(ipCountry(undefined), null);
  });
});

test('ipCountry: no database → null (never throws)', () => {
  g.__geoipReader = null;
  try { assert.equal(ipCountry('8.8.8.8'), null); } finally { delete g.__geoipReader; }
});

test('geoipDbPath: first existing of GEOIP_DB_PATH, GeoLite2, DB-IP Lite; a missing env path falls through', () => {
  const dir = mkdtempSync(join(tmpdir(), 'geoip-'));
  const file = join(dir, 'x.mmdb');
  writeFileSync(file, 'x');
  assert.equal(geoipDbPath({ GEOIP_DB_PATH: file }), file);
  assert.deepEqual(GEOIP_DEFAULT_PATHS, ['/usr/share/GeoIP/GeoLite2-Country.mmdb', '/usr/share/dbip/dbip-country-lite.mmdb']);
  const fallThrough = geoipDbPath({ GEOIP_DB_PATH: join(dir, 'missing.mmdb') });
  assert.ok(fallThrough === null || GEOIP_DEFAULT_PATHS.includes(fallThrough));
});

test('ipCountry: an unreadable database file → null, logged once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'geoip-'));
  const file = join(dir, 'broken.mmdb');
  writeFileSync(file, 'not an mmdb');
  const before = process.env['GEOIP_DB_PATH'];
  process.env['GEOIP_DB_PATH'] = file;
  delete g.__geoipReader;
  try {
    assert.equal(ipCountry('8.8.8.8'), null);
    assert.equal(g.__geoipReader, null); // cached: not reopened per lookup
  } finally {
    if (before === undefined) delete process.env['GEOIP_DB_PATH']; else process.env['GEOIP_DB_PATH'] = before;
    delete g.__geoipReader;
  }
});

test('siteCountry: an IP, an IPv4 /32 or an IPv6 /64+ — wider ranges and garbage null', () => {
  withReader({
    '203.0.113.7': { country: { iso_code: 'NL' } },
    '2001:db8:1:2::': { country: { iso_code: 'FR' } },
  }, () => {
    assert.equal(siteCountry('203.0.113.7'), 'NL');
    assert.equal(siteCountry('203.0.113.7/32'), 'NL');
    assert.equal(siteCountry('2001:db8:1:2::/64'), 'FR');
    assert.equal(siteCountry('2001:db8:1:2::9/128'), null); // its own lookup: unknown
    for (const x of ['203.0.113.0/24', '2001:db8::/48', 'nope', '', null, undefined, '-']) assert.equal(siteCountry(x), null, String(x));
  });
});

// ── A real MaxMind DB file (minimal writer: IPv4, 1 node, 24-bit records) ──────
const str = (s: string) => { const b = Buffer.from(s); return Buffer.concat([Buffer.from([(2 << 5) | b.length]), b]); };
const map = (o: Record<string, Buffer>) => Buffer.concat([Buffer.from([(7 << 5) | Object.keys(o).length]), ...Object.entries(o).flatMap(([k, v]) => [str(k), v])]);
const u16 = (n: number) => Buffer.from([(5 << 5) | 2, n >> 8, n & 255]);
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return Buffer.concat([Buffer.from([(6 << 5) | 4]), b]); };
const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return Buffer.concat([Buffer.from([8, 9 - 7]), b]); };
const arr = (items: Buffer[]) => Buffer.concat([Buffer.from([items.length, 11 - 7]), ...items]);
/** 0.0.0.0/1 → { country: { iso_code } }, 128.0.0.0/1 → not found. */
function tinyCountryMmdb(isoCode: string): Buffer {
  const nodeCount = 1;
  const rec = (v: number) => Buffer.from([(v >> 16) & 255, (v >> 8) & 255, v & 255]);
  const tree = Buffer.concat([rec(nodeCount + 16 + 0), rec(nodeCount)]); // left → data offset 0, right → empty
  const data = map({ country: map({ iso_code: str(isoCode) }) });
  const meta = map({
    node_count: u32(nodeCount), record_size: u16(24), ip_version: u16(4),
    database_type: str('DBIP-Country-Lite'), languages: arr([str('en')]),
    binary_format_major_version: u16(2), binary_format_minor_version: u16(0),
    build_epoch: u64(1_765_000_000), description: map({ en: str('test') }),
  });
  return Buffer.concat([tree, Buffer.alloc(16), data, Buffer.from([0xab, 0xcd, 0xef]), Buffer.from('MaxMind.com'), meta]);
}

test('ipCountry: reads a real MMDB file through GEOIP_DB_PATH (DB-IP database type accepted)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'geoip-'));
  const file = join(dir, 'tiny.mmdb');
  writeFileSync(file, tinyCountryMmdb('US'));
  const before = process.env['GEOIP_DB_PATH'];
  process.env['GEOIP_DB_PATH'] = file;
  delete g.__geoipReader;
  try {
    assert.equal(ipCountry('8.8.8.8'), 'US');
    assert.equal(ipCountry('::ffff:8.8.4.4'), 'US');
    assert.equal(ipCountry('203.0.113.5'), null); // right half of the tree: not in the database
    assert.equal(ipCountry('10.0.0.1'), null);
    assert.doesNotThrow(() => ipCountry('2001:db8::1')); // IPv6 on an IPv4-only test file (real files are IPv6)
  } finally {
    if (before === undefined) delete process.env['GEOIP_DB_PATH']; else process.env['GEOIP_DB_PATH'] = before;
    delete g.__geoipReader;
  }
});
