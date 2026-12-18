import { createLogger } from '@coremail/core';
import { ipCountry } from '@coremail/storage';
import { normalizeSenderIp } from '../dnsbl/answer.js';

const log = createLogger('security-filter:geoip');

export interface CountryConfig {
  mode: 'whitelist' | 'blacklist';
  countries: string[]; // ISO 3166-1 alpha-2
}

export interface GeoipResult {
  allowed: boolean;
  countryCode?: string;
  reason?: string;
}

export async function checkCountry(
  ip: string,
  config: CountryConfig | null,
): Promise<GeoipResult> {
  if (!config || config.countries.length === 0) {
    return { allowed: true };
  }

  // 10.14.0: shared lookup (GEOIP_DB_PATH → GeoLite2 → shipped DB-IP Lite). No database,
  // private/loopback or an unknown range → no country → allowed (fail open, as before).
  const countryCode = ipCountry(normalizeSenderIp(ip));
  if (!countryCode) {
    return { allowed: true };
  }

  const inList = config.countries.includes(countryCode);

  if (config.mode === 'whitelist') {
    const allowed = inList;
    if (!allowed) {
      log.info({ ip, countryCode }, 'GeoIP: country not in whitelist, blocking');
    }
    return {
      allowed,
      countryCode,
      ...(allowed ? {} : { reason: `Country ${countryCode} is not allowed` }),
    };
  } else {
    const allowed = !inList;
    if (!allowed) {
      log.info({ ip, countryCode }, 'GeoIP: country in blacklist, blocking');
    }
    return {
      allowed,
      countryCode,
      ...(allowed ? {} : { reason: `Country ${countryCode} is blocked` }),
    };
  }
}
