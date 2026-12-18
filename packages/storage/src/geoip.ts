/**
 * 10.13.1 — IP → country (ISO 3166-1 alpha-2) from a local MMDB country database.
 * Shared by the api-gateway (attack protection page) and the security-filter
 * (country filter). docs/attack-protection.md.
 *
 * Database: the first existing file of GEOIP_DB_PATH, a mounted GeoLite2
 * Country file, the DB-IP "IP to Country Lite" file shipped in the app image
 * (CC BY 4.0, https://db-ip.com). Opened lazily on the first lookup and kept
 * for the life of the process. Never throws: private / loopback / invalid
 * addresses, a missing or unreadable database and unknown ranges → null.
 */
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { Reader, type CountryResponse } from 'mmdb-lib';
import { createLogger } from '@coremail/core';
import { isPrivateOrLoopbackIp, normalizeIp } from './mail-auth-core.js';
import { parseCidr } from './ip-access.js';

const log = createLogger('storage:geoip');

/** Default locations after GEOIP_DB_PATH: a mounted GeoLite2 file wins over the shipped DB-IP file. */
export const GEOIP_DEFAULT_PATHS: readonly string[] = [
  '/usr/share/GeoIP/GeoLite2-Country.mmdb',
  // Not under /usr/share/GeoIP: the compose geoip profile mounts a volume there.
  '/usr/share/dbip/dbip-country-lite.mmdb',
];

interface CountryReader { get(ip: string): CountryResponse | null }

type GeoipGlobal = typeof globalThis & { __geoipReader?: CountryReader | null };
const g = globalThis as GeoipGlobal;

/** The database file a lookup would open (first existing candidate), or null. */
export function geoipDbPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [env['GEOIP_DB_PATH'], ...GEOIP_DEFAULT_PATHS].filter((p): p is string => !!p && p.trim() !== '');
  return candidates.find((p) => existsSync(p)) ?? null;
}

// Test seam: tests set globalThis.__geoipReader (null = no database); undefined = open lazily.
function reader(): CountryReader | null {
  if (g.__geoipReader !== undefined) return g.__geoipReader;
  g.__geoipReader = null;
  const path = geoipDbPath();
  if (!path) {
    log.info('no GeoIP country database found — IP countries are not shown, country filtering is off');
    return null;
  }
  try {
    const r = new Reader<CountryResponse>(readFileSync(path));
    g.__geoipReader = r;
    log.info({ path, type: r.metadata.databaseType, built: new Date(r.metadata.buildEpoch).toISOString() }, 'GeoIP country database loaded');
  } catch (err) {
    log.warn({ err, path }, 'GeoIP country database unreadable — IP countries are not shown');
  }
  return g.__geoipReader;
}

/** ISO 3166-1 alpha-2 country of a public IP address, or null. Never throws. */
export function ipCountry(raw: string | null | undefined): string | null {
  const ip = normalizeIp(raw);
  if (isIP(ip) === 0 || isPrivateOrLoopbackIp(ip)) return null;
  try {
    const code = reader()?.get(ip)?.country?.iso_code;
    return typeof code === 'string' && /^[A-Z]{2}$/.test(code) && code !== 'ZZ' ? code : null;
  } catch {
    return null;
  }
}

/**
 * Country of one address or one site — an IP, an IPv4 /32 or an IPv6 /64 or
 * longer (IPv6 locks and automatic block list entries are per /64). A wider
 * range (e.g. a /24) gets null: it may span countries. Never throws.
 */
export function siteCountry(text: string | null | undefined): string | null {
  const c = text ? parseCidr(text) : null;
  return c && c.prefix >= (c.family === 4 ? 32 : 64) ? ipCountry(c.address) : null;
}
