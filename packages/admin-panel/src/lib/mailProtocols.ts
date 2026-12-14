/**
 * 10.9: one certificate per protocol — every certificate has four switches,
 * SMTP, IMAP, POP3 and HTTPS. One certificate can hold all four, or each
 * protocol can use a different one; switching a protocol on takes it away from
 * the certificate that had it (the server keeps exactly one per protocol),
 * switching it off gives it to the self-signed default.
 *
 * API: PUT /admin/certificates/:id { services: SMTP/IMAP/POP3 subset, https }
 * (create requests: services + https likewise). A certificate's state comes
 * from `services` (mail protocols, and the HTTPS claim of a not-yet-issued
 * Let's Encrypt certificate) plus `isActiveHttps`.
 */

export const MAIL_PROTOCOLS = ['SMTP', 'IMAP', 'POP3'] as const;
export type MailProtocol = (typeof MAIL_PROTOCOLS)[number];

export const CERT_PROTOCOLS = ['SMTP', 'IMAP', 'POP3', 'HTTPS'] as const;
export type CertProtocol = (typeof CERT_PROTOCOLS)[number];

/** Label of a switch — just the protocol name ("HTTPS", not the port / services list). */
export function protocolLabel(p: CertProtocol): string {
  return p;
}

/** What a protocol serves (switch tooltip / hint). */
export const PROTOCOL_PURPOSE: Record<CertProtocol, string> = {
  SMTP:  'Mailversand und -empfang (Ports 25/465/587)',
  IMAP:  'Postfachzugriff (Ports 143/993)',
  POP3:  'Postfachabruf (Ports 110/995)',
  HTTPS: 'Webmail, BCP, ActiveSync, Autodiscover (Port 443)',
};

/** True when the services contain any mail protocol. */
export function hasMailProtocols(services: readonly string[] | null | undefined): boolean {
  return (services ?? []).some((s) => (MAIL_PROTOCOLS as readonly string[]).includes(s));
}

export interface ProtocolCert {
  id: string;
  name: string;
  services: readonly string[];
  isActiveHttps?: boolean;
  isActiveProtocol?: boolean;
  /** Newer servers: the protocols the certificate serves or waits for. */
  protocols?: readonly string[];
  /** 10.9.9: the protocols that serve this certificate when a client asks for one of its names (SNI). */
  sniProtocols?: readonly string[];
  /** The certificate's names (for the name hint on the badges). */
  domains?: readonly string[];
}

/** The protocols a certificate holds (serves, or waits for while not issued), canonical order. */
export function protocolsOf(cert: Pick<ProtocolCert, 'services' | 'isActiveHttps' | 'protocols'>): CertProtocol[] {
  const have = new Set<string>(cert.protocols ?? [...cert.services, ...(cert.isActiveHttps ? ['HTTPS'] : [])]);
  return CERT_PROTOCOLS.filter((p) => have.has(p));
}

/** The request body of the four switches: { services: mail protocols, https }. */
export function protocolBody(on: readonly CertProtocol[]): { services: MailProtocol[]; https: boolean } {
  return {
    services: MAIL_PROTOCOLS.filter((p) => on.includes(p)),
    https: on.includes('HTTPS'),
  };
}

/** `list` with `p` switched on or off (canonical order). */
export function toggleProtocol(list: readonly CertProtocol[], p: CertProtocol, on: boolean): CertProtocol[] {
  const next = new Set(list);
  if (on) next.add(p); else next.delete(p);
  return CERT_PROTOCOLS.filter((x) => next.has(x));
}

/**
 * The other certificate that holds `protocol` now (it loses it when the switch
 * is saved as on) — the one serving it first; null when none.
 */
export function protocolHolder(
  certs: ReadonlyArray<ProtocolCert> | undefined, protocol: CertProtocol, currentCertId?: string,
): string | null {
  const others = (certs ?? []).filter((c) => c.id !== currentCertId && protocolsOf(c).includes(protocol));
  const serving = protocol === 'HTTPS'
    ? others.find((c) => c.isActiveHttps)
    : others.find((c) => c.isActiveProtocol);
  return (serving ?? others[0])?.name ?? null;
}

/**
 * The protocols switched on in `on` that another certificate holds now, with
 * that certificate's name — "SMTP, IMAP von „X“" hints in the dialogs.
 */
export function takenFrom(
  certs: ReadonlyArray<ProtocolCert> | undefined, on: readonly CertProtocol[], currentCertId?: string,
): Array<{ holder: string; protocols: CertProtocol[] }> {
  const byHolder = new Map<string, CertProtocol[]>();
  for (const p of on) {
    const holder = protocolHolder(certs, p, currentCertId);
    if (!holder) continue;
    byHolder.set(holder, [...(byHolder.get(holder) ?? []), p]);
  }
  return [...byHolder].map(([holder, protocols]) => ({ holder, protocols }));
}

/** "SMTP, IMAP und HTTPS" */
export function protocolList(list: readonly string[]): string {
  if (list.length <= 1) return list.join('');
  return `${list.slice(0, -1).join(', ')} und ${list[list.length - 1]}`;
}

// ── 10.9: which switches can be changed (expanded row, edit dialog, list badges) ──

/** The certificate fields the lock rules need. */
export interface LockableCert extends ProtocolCert {
  type: string;
  status: string;
  expiresAt: string | null;
  acmeStaging?: boolean;
}

/**
 * Usable for HTTPS / protocol activation: the server checks the PEM validity
 * (v6), so an EXPIRING cert or one whose renewal failed (ERROR/RENEWING) but
 * whose PEM is still valid can be activated.
 */
export function isCertUsable(status: string, expiresAt: string | null, now: number = Date.now()): boolean {
  if (status === 'ACTIVE' || status === 'EXPIRING') return true;
  if (status === 'ERROR' || status === 'RENEWING') {
    if (!expiresAt) return false;
    return Math.floor((new Date(expiresAt).getTime() - now) / 86_400_000) >= 0;
  }
  return false;
}

/** A Let's Encrypt staging certificate (never used for SMTP/IMAP/POP3). */
export function isStagingCert(cert: Pick<LockableCert, 'type' | 'acmeStaging'>, staging = !!cert.acmeStaging): boolean {
  return cert.type === 'LETSENCRYPT' && staging;
}

/**
 * Why the switch of `p` cannot be changed on this certificate, or null: a
 * protocol the self-signed default serves (switch it on elsewhere instead),
 * mail protocols of a staging certificate, and switching on a certificate that
 * is neither valid nor a pending Let's Encrypt order.
 */
export function protocolLockReason(
  cert: LockableCert, p: CertProtocol, staging = !!cert.acmeStaging, now: number = Date.now(),
): string | null {
  if (protocolsOf(cert).includes(p)) {
    const serving = p === 'HTTPS' ? cert.isActiveHttps : cert.isActiveProtocol;
    return cert.type === 'SELF_SIGNED' && serving
      ? `${p} braucht immer ein Zertifikat — zum Ausschalten bei einem anderen Zertifikat einschalten.`
      : null;
  }
  if (p !== 'HTTPS' && isStagingCert(cert, staging)) return 'Staging-Zertifikate werden nie für SMTP/IMAP/POP3 verwendet.';
  if (!isCertUsable(cert.status, cert.expiresAt, now) && cert.status !== 'PENDING') {
    return 'Zertifikat ist nicht gültig (abgelaufen oder Ausstellung fehlgeschlagen) — kann nicht zugewiesen werden.';
  }
  return null;
}

/** The switches that cannot be changed (see protocolLockReason). */
export function protocolSwitchesLocked(cert: LockableCert, staging = !!cert.acmeStaging, now: number = Date.now()): CertProtocol[] {
  return CERT_PROTOCOLS.filter((p) => protocolLockReason(cert, p, staging, now) !== null);
}

/**
 * Success toast of one switch: "IMAP: jetzt „X“ (vorher „Y“)",
 * "IMAP: zurück auf das selbstsignierte Zertifikat", or — Let's Encrypt not
 * issued yet — "IMAP: wird nach der Ausstellung „X“ zugewiesen".
 */
export function protocolMoveToast(
  p: CertProtocol, value: boolean, certName: string, previous: string | null, pending = false,
): string {
  if (!value) return `${p}: zurück auf das selbstsignierte Zertifikat`;
  if (pending) return `${p}: wird nach der Ausstellung „${certName}“ zugewiesen`;
  return `${p}: jetzt „${certName}“${previous && previous !== certName ? ` (vorher „${previous}“)` : ''}`;
}

// ── 10.9.9: served by name (SNI) — client-side copy of the server's pre-selection ──

/** The protocols a host name points at: imap. → IMAP, smtp. → SMTP, pop./pop3. → POP3, any other name → all four. */
export function nameProtocols(name: string): CertProtocol[] {
  const first = name.trim().toLowerCase().split('.')[0];
  if (first === 'imap') return ['IMAP'];
  if (first === 'smtp') return ['SMTP'];
  if (first === 'pop' || first === 'pop3') return ['POP3'];
  return [...CERT_PROTOCOLS];
}

/** Pre-selection of "Ausliefern per Name (SNI)": the union over all names (none for an empty list). */
export function sniPreselect(names: readonly string[]): CertProtocol[] {
  const on = new Set(names.filter((n) => n.trim()).flatMap(nameProtocols));
  return CERT_PROTOCOLS.filter((p) => on.has(p));
}

/** The first name of `names` that fits protocol `p` (same rule as the pre-selection), or null. */
export function sniNameHint(names: readonly string[] | undefined, p: CertProtocol): string | null {
  return (names ?? []).find((n) => n.trim() && nameProtocols(n).includes(p)) ?? null;
}

/** The protocols a certificate is served for by name (SNI), canonical order. */
export function sniOf(cert: Pick<ProtocolCert, 'sniProtocols'>): CertProtocol[] {
  return CERT_PROTOCOLS.filter((p) => cert.sniProtocols?.includes(p));
}
