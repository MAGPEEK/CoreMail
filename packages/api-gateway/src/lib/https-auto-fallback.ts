/**
 * 10.9: marker `httpsAutoFallbackCertId` — the certificate an automatic path
 * gave HTTPS to as the SELF-SIGNED fallback default (HTTPS switched off, its
 * certificate deleted: fallbackToSelfSigned in lib/protocol-cert-assign.ts).
 *
 * The HTTP → HTTPS redirect (tls-proxy.ts, redirectsToHttps) is skipped only
 * while the certificate holding HTTPS is exactly this one. Any HTTPS assignment
 * by an admin (the same self-signed certificate included) and any automatic
 * switch to a trusted certificate clears it. Installs from before 10.9 have no
 * marker → the redirect stays on for whatever certificate they chose.
 *
 * Storage (no schema change): there is no key-value settings table, so the
 * marker lives in the ServerSettings singleton column `setupCertificateChoice`,
 * which is unused since 10.4.2 (docs/setup-wizard.md) and kept only because
 * schema changes stay additive. The value is stored as
 * `httpsAutoFallbackCertId=<certificate id>`; anything else in the column (the
 * old 10.4 values "letsencrypt" | "proxy" | "later", garbage, null) reads as
 * "no marker", and the first write or clear overwrites it. A marker naming a
 * certificate that does not hold HTTPS skips nothing (redirectsToHttps compares
 * it with the HTTPS holder's id).
 * Written in the same transaction as the HTTPS move (assignProtocolCertHeld).
 */
import { prisma } from '@coremail/storage';

/** The key of the marker (also the prefix of the stored value). */
export const HTTPS_AUTO_FALLBACK_KEY = 'httpsAutoFallbackCertId';
const PREFIX = `${HTTPS_AUTO_FALLBACK_KEY}=`;

/** The ServerSettings delegate — the client itself or a transaction client. */
export type SettingsClient = Pick<typeof prisma, 'serverSettings'>;

/** Pure: the certificate id in a stored value, or null (no marker / a legacy value). */
export function decodeHttpsAutoFallback(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.startsWith(PREFIX)) return null;
  const id = raw.slice(PREFIX.length).trim();
  return id === '' ? null : id;
}

/** Pure: the stored value for a certificate id (null clears the marker). */
export function encodeHttpsAutoFallback(certId: string | null): string | null {
  return certId ? `${PREFIX}${certId}` : null;
}

async function readRaw(client: SettingsClient): Promise<string | null> {
  const s = await client.serverSettings.findUnique({ where: { id: 'singleton' }, select: { setupCertificateChoice: true } });
  return s?.setupCertificateChoice ?? null;
}

/** The current marker (null: none — or not readable; the redirect then stays on). */
export async function readHttpsAutoFallbackCertId(client: SettingsClient = prisma): Promise<string | null> {
  return decodeHttpsAutoFallback(await readRaw(client));
}

/**
 * Sets (certificate id) or clears (null) the marker. Writes whenever the stored
 * value differs from the wanted one — an old 10.4 value ("letsencrypt", …) or
 * garbage counts as different, so the first write or clear overwrites it (a
 * clear stores null). Returns whether the effective marker changed (the caller
 * then publishes a TLS reload, so tls-proxy.ts re-reads it); replacing a legacy
 * value by null changes nothing effective.
 */
export async function writeHttpsAutoFallbackCertId(client: SettingsClient, certId: string | null): Promise<boolean> {
  const raw = await readRaw(client);
  const value = encodeHttpsAutoFallback(certId);
  if (raw === value) return false;
  const changed = decodeHttpsAutoFallback(raw) !== certId;
  await client.serverSettings.upsert({
    where:  { id: 'singleton' },
    create: { id: 'singleton', setupCertificateChoice: value },
    update: { setupCertificateChoice: value },
  });
  return changed;
}
