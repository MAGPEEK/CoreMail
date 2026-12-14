/**
 * Central DKIM key resolution for the outbound worker.
 *
 * 10.10.7: producers no longer put the private key into the (Redis) job — the
 * worker always looks it up here, so the key exists only encrypted in the
 * database (enc:v1, private-key-crypto.ts; plain PEM from older versions is
 * still read). d= is the domain of the header From (DMARC alignment: webmail
 * "send as" a shared mailbox of another local domain, read receipts and
 * auto-replies with a null envelope sender), falling back to the envelope-from
 * domain. Rule forwards/redirects and quarantine releases carry someone
 * else's message: only the envelope-from domain signs those, never a local
 * domain named in a foreign From header.
 */
import { prisma } from '@coremail/storage/prisma';
import { decryptPrivateKey, headerFromAddress } from '@coremail/storage';
import { createLogger } from '@coremail/core';

const log = createLogger('smtp:dkim');

export interface DkimFields {
  dkimDomain?:     string;
  dkimSelector?:   string;
  dkimPrivateKey?: string;
}

export interface DomainDkimRow {
  name:           string;
  dkimSelector:   string;
  dkimPrivateKey: string;
}

export interface DkimJob {
  from: string;
  ruleForward?: boolean | undefined;
  ruleRedirect?: boolean | undefined;
  quarantineReleaseId?: string | undefined;
}

/** Lower-cased domain part of an address, '' for `<>`/malformed addresses. */
export function senderDomain(address: string): string {
  const at = address.lastIndexOf('@');
  if (at < 0) return '';
  return address.slice(at + 1).trim().replace(/>$/, '').toLowerCase();
}

/** Domains to try, in order: header From (own messages only), then envelope from. */
export function dkimCandidateDomains(job: DkimJob, raw: Buffer): string[] {
  const own = !job.ruleForward && !job.ruleRedirect && !job.quarantineReleaseId;
  const names = [own ? senderDomain(headerFromAddress(raw) ?? '') : '', senderDomain(job.from)];
  return [...new Set(names.filter(Boolean))];
}

/** Signing fields from a domain row; {} when it has no usable key. */
export function pickDkim(domain: DomainDkimRow | null): DkimFields {
  if (!domain || domain.dkimPrivateKey.trim() === '' || !domain.dkimSelector) return {};
  try {
    return { dkimDomain: domain.name, dkimSelector: domain.dkimSelector, dkimPrivateKey: decryptPrivateKey(domain.dkimPrivateKey) };
  } catch (err) {
    // Unreadable key (MFA_ENCRYPTION_KEY / JWT_SECRET+PEPPER changed): send unsigned, never fail the mail.
    // error, not warn: unsigned mail from a DMARC p=reject domain bounces — the admin must regenerate the key
    log.error({ domain: domain.name, reason: (err as Error).message }, 'DKIM key cannot be decrypted — sending UNSIGNED; regenerate the key in the admin panel');
    return {};
  }
}

/** Resolve the DKIM fields for an outbound job from the database. */
export async function resolveJobDkim(job: DkimJob, raw: Buffer): Promise<DkimFields> {
  for (const name of dkimCandidateDomains(job, raw)) {
    const picked = pickDkim(await prisma.domain.findUnique({
      where:  { name },
      select: { name: true, dkimSelector: true, dkimPrivateKey: true },
    }));
    if (picked.dkimPrivateKey) return picked;
  }
  return {};
}
