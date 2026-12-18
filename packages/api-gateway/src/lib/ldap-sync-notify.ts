/**
 * 10.12.1: admin notice for an LDAP sync run that was blocked because it would
 * deactivate too many accounts (@coremail/auth-ldap MAX_DEACTIVATION_SHARE).
 * Reuses the admin-notice mail path of the attack protection (same recipients
 * and delivery as self-registration-notify.ts). The sync sends one notice when
 * a domain's sync becomes blocked, not one per scheduled run. Never throws.
 */
import { createLogger } from '@coremail/core';
import { attackNoticeRecipients, loadAttackProtectionSettings, prisma, getProductName, brandDisplayName } from '@coremail/storage';
import { setLdapSyncBlockedNotifier, type LdapSyncBlockedNotice } from '@coremail/auth-ldap';

const log = createLogger('ldap-sync-notify');

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Pure: the German notice text (like the other admin notices). */
export function buildLdapSyncBlockedNotice(n: LdapSyncBlockedNotice, opts: { host: string; product: string }): { subject: string; text: string; html: string } {
  const link = `https://${opts.host}/bcp/ldap`;
  const subject = `[${opts.product}] LDAP-Synchronisation gestoppt: ${n.domainName}`;
  const lines = [
    `Die LDAP-Synchronisation der Domain ${n.domainName} hätte ${n.wouldDeactivate} von ${n.activeLdapUsers} aktiven LDAP-Konten deaktiviert (mehr als 25 %).`,
    'Zum Schutz vor einer fehlerhaften Verzeichnis-Konfiguration wurde in diesem Lauf niemand deaktiviert.',
    '',
    `Prüfen Sie Verzeichnis, Benutzer-DN und Gruppenfilter. Ist die Änderung gewollt: BCP → Authentifizierung → LDAP-Verzeichnis → Synchronisation → „Trotzdem synchronisieren“ — ${link}`,
    '',
  ];
  const html = [
    `<p>${esc(lines[0]!)}</p>`,
    `<p>${esc(lines[1]!)}</p>`,
    `<p style="font-size:12px">${esc(lines[3]!)}</p>`,
  ].join('\n');
  return { subject, text: lines.join('\n'), html };
}

async function notifyLdapSyncBlocked(n: LdapSyncBlockedNotice): Promise<void> {
  const settings = await loadAttackProtectionSettings();
  const recipients = [...new Set((await attackNoticeRecipients(settings)).map((r) => r.trim().toLowerCase()).filter(Boolean))];
  if (recipients.length === 0) { log.warn('LDAP sync notice dropped — no recipient'); return; }
  const s = await prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: { publicHostname: true, orgName: true } });
  const notice = buildLdapSyncBlockedNotice(n, {
    host: s?.publicHostname || 'mail.local',
    product: brandDisplayName(await getProductName(), s?.orgName),
  });
  const { deliverAttackNotice } = await import('./attack-protection-worker.js');
  for (const rcpt of recipients) {
    await deliverAttackNotice(rcpt, notice).catch((err: unknown) => log.warn({ err, rcpt }, 'LDAP sync notice could not be delivered'));
  }
}

/** Registers the notice with the LDAP sync. Call once at startup, before the scheduler starts. */
export function registerLdapSyncNotifier(): void {
  setLdapSyncBlockedNotifier(notifyLdapSyncBlocked);
}
