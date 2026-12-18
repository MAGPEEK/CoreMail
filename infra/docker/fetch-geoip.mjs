#!/usr/bin/env node
/**
 * 10.13.1 — build-time download of the DB-IP "IP to Country Lite" database
 * (CC BY 4.0, https://db-ip.com) for the app image (Dockerfile.app, stage geoip).
 *
 * Tries the month GEOIP_MONTH (YYYY-MM, default: the current UTC month), then
 * the month before (a new month's file is published during the first days).
 * The file must gunzip and carry the MaxMind DB metadata marker. Exits 1 — and
 * fails the image build — only when both months fail.
 *
 *   node fetch-geoip.mjs <output.mmdb>
 *   GEOIP_BASE_URL overrides https://download.db-ip.com/free (tests, mirrors).
 */
import { gunzipSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

const out = process.argv[2] ?? 'dbip-country-lite.mmdb';
const base = (process.env.GEOIP_BASE_URL || 'https://download.db-ip.com/free').replace(/\/+$/, '');
const month = process.env.GEOIP_MONTH || new Date().toISOString().slice(0, 7);
if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
  console.error(`GEOIP_MONTH must be YYYY-MM, got "${month}"`);
  process.exit(1);
}
const [y, m] = month.split('-').map(Number);
const previous = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
// Start of the MaxMind DB metadata section: \xAB\xCD\xEF + "MaxMind.com"
const MARKER = Buffer.concat([Buffer.from([0xab, 0xcd, 0xef]), Buffer.from('MaxMind.com')]);

for (const ym of [month, previous]) {
  const url = `${base}/dbip-country-lite-${ym}.mmdb.gz`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) { console.error(`${url}: HTTP ${res.status}`); continue; }
    const db = gunzipSync(Buffer.from(await res.arrayBuffer()));
    if (db.length === 0 || db.lastIndexOf(MARKER) < 0) { console.error(`${url}: not a MaxMind DB file`); continue; }
    writeFileSync(out, db, { mode: 0o644 });
    console.log(`${url}: ${db.length} bytes → ${out}`);
    process.exit(0);
  } catch (err) {
    console.error(`${url}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
console.error('GeoIP database download failed for both months — image build stops');
process.exit(1);
