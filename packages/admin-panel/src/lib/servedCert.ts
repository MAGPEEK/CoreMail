/**
 * 9.3: the certificate each mail port really serves (GET /admin/certificates/served)
 * — pure helpers for the SSL/TLS page and the dashboard warning (unit-tested).
 * w2b: per-service status chips for the certificate overview (certServiceChips)
 * and, 10.9, the state and explanation of each protocol of a row (protocolBadges).
 */
import {
  CERT_PROTOCOLS, MAIL_PROTOCOLS, protocolHolder, protocolList, protocolLockReason, protocolsOf, type CertProtocol,
  sniNameHint, type LockableCert, type MailProtocol, type ProtocolCert,
} from './mailProtocols.ts';
import type { PublicHttpsResult } from './publicHttps.ts';

export type ServedProblem = 'self-signed' | 'hostname-mismatch' | 'expired' | null;
/**
 * 10.9.2: the port serves a trusted, valid certificate for a protocol host name
 * (imap.<domain> / smtp.<domain>) but not for the public host name — no problem.
 */
export type ServedNote = 'public-hostname-not-covered';

export interface ServedCertInfo {
  subject: string;
  issuer: string;
  commonName: string | null;
  altNames: string[];
  validFrom: string;
  validTo: string;
  fingerprint256: string;
  selfSigned: boolean;
  hostnameMatch: boolean;
  trusted: boolean;
  trustError: string | null;
  expired: boolean;
}

export interface ServedPort {
  /** 'https' = the integrated HTTPS server (ServedReport.https). */
  protocol: 'smtp' | 'imap' | 'pop3' | 'https';
  port: number;
  implicitTls: boolean;
  mode: 'tls' | 'starttls';
  ok: boolean;
  error?: string;
  cert?: ServedCertInfo;
  problem: ServedProblem;
  certId: string | null;
  certName: string | null;
  /** 10.9.2 (mail ports; absent on older servers): the names clients may use — public host name first. */
  names?: string[];
  /** 10.9.2: of `names`, those the served certificate covers / does not cover. */
  coveredNames?: string[];
  uncoveredNames?: string[];
  note?: ServedNote | null;
}

/** A certificate in use whose stored private key cannot be read (w1). */
export interface UnreadableKeyCert {
  id: string;
  name: string;
  /** SMTP/IMAP/POP3 it is assigned to. */
  services: string[];
  /** It is the active HTTPS certificate. */
  https: boolean;
}

export interface ServedReport {
  hostname: string;
  ports: ServedPort[];
  problem: boolean;
  suggestedCert: { id: string; name: string } | null;
  /** Absent on servers before w1. */
  unreadableKeys?: UnreadableKeyCert[];
  /** The integrated HTTPS server; null while it does not listen, absent on servers before w2b. */
  https?: ServedPort | null;
}

/** "IMAP 993 (TLS)" / "SMTP 587 (STARTTLS)". */
export function portLabel(p: Pick<ServedPort, 'protocol' | 'port' | 'mode'>): string {
  return `${p.protocol.toUpperCase()} ${p.port} (${p.mode === 'tls' ? 'TLS' : 'STARTTLS'})`;
}

export function problemText(problem: ServedProblem, hostname: string): string {
  switch (problem) {
    case 'self-signed':       return 'selbstsigniert — Desktop-Mailprogramme und iPhone vertrauen diesem Zertifikat nicht';
    case 'hostname-mismatch': return `passt nicht zu ${hostname}`;
    case 'expired':           return 'abgelaufen';
    default:                  return 'OK';
  }
}

/** Ports with a problem, in display order. */
export function problemPorts(report: ServedReport | null | undefined): ServedPort[] {
  return (report?.ports ?? []).filter((p) => p.problem !== null);
}

/** One line for the warning banner: "IMAP 993 (TLS), SMTP 465 (TLS): selbstsigniert (CN=mail.localhost)". */
export function warningSummary(report: ServedReport): string {
  const groups = new Map<string, ServedPort[]>();
  for (const p of problemPorts(report)) {
    const key = `${p.problem}|${p.cert?.commonName ?? ''}`;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  return [...groups.values()].map((ports) => {
    const first = ports[0]!;
    const cn = first.cert?.commonName ? ` (CN=${first.cert.commonName})` : '';
    return `${ports.map(portLabel).join(', ')}: ${problemText(first.problem, report.hostname)}${cn}`;
  }).join(' · ');
}

/**
 * Warning line for a certificate whose private key cannot be read: the mail
 * protocols serve the self-signed replacement, HTTPS skips the certificate.
 */
export function unreadableKeyText(c: UnreadableKeyCert): string {
  const effects = [
    ...(c.services.length > 0 ? ['Mail-Protokolle nutzen das selbstsignierte Ersatzzertifikat'] : []),
    ...(c.https ? ['HTTPS liefert es nicht aus'] : []),
  ];
  return `Privater Schlüssel von ${c.name} nicht lesbar — ${effects.join(', ') || 'das Zertifikat wird nicht verwendet'}; Zertifikat neu ausstellen oder hochladen`;
}

// ── w2b: per-service status chips in the certificate overview ────────────────

export type CertService = (typeof MAIL_PROTOCOLS)[number] | 'HTTPS';
export type ChipState = 'ok' | 'warning' | 'unknown';

export interface ServiceChip {
  service: CertService;
  state: ChipState;
  /** Tooltip lines: one per probed port, or why nothing could be checked. */
  details: string[];
  /** 10.8.2: accessible state text instead of the generic one (chipLabel). */
  stateText?: string;
  /** 10.9.2: info lines (not a warning) — the certificate does not cover the public host name (partialCoverageText). */
  notes?: string[];
}

/** The fields of a certificate row the chips need. */
export interface ChipCert {
  id: string;
  services: readonly string[];
  isActiveHttps: boolean;
}

type PortVerdict = 'ok' | 'problem' | 'other' | 'unreachable';

function portVerdict(p: ServedPort, certId: string): PortVerdict {
  if (!p.ok) return 'unreachable';
  if (p.problem) return 'problem';
  return p.certId === certId ? 'ok' : 'other';
}

function servedName(p: ServedPort): string {
  if (p.certName) return `„${p.certName}“`;
  return p.cert?.commonName ? `CN=${p.cert.commonName}` : 'unbekannt';
}

function portDetail(p: ServedPort, verdict: PortVerdict, hostname: string): string {
  const label = portLabel(p);
  switch (verdict) {
    case 'unreachable': return `${label}: nicht erreichbar (${p.error ?? 'keine Antwort'})`;
    case 'problem':     return `${label}: ${problemText(p.problem, hostname)} (${servedName(p)})`;
    case 'other':       return `${label}: liefert ein anderes Zertifikat (${servedName(p)})`;
    default:            return `${label}: liefert dieses Zertifikat`;
  }
}

/**
 * Chip for one service from its probed ports: any port serving a self-signed,
 * mismatched, expired or another certificate = warning; unreachable ports are
 * listed but do not decide the state (as in the warning banner).
 */
function chipFromPorts(service: CertService, ports: ServedPort[], certId: string, hostname: string): ServiceChip {
  if (ports.length === 0) return { service, state: 'unknown', details: ['Kein aktiver Port gefunden'] };
  const verdicts = ports.map((p) => portVerdict(p, certId));
  const details = ports.map((p, i) => portDetail(p, verdicts[i]!, hostname));
  const state: ChipState = verdicts.some((v) => v === 'problem' || v === 'other') ? 'warning'
    : verdicts.includes('ok') ? 'ok'
    : 'unknown';
  // 10.9.2: this certificate serves a protocol host name only — an info line, the chip stays OK
  const notes = [...new Set(ports.filter((p, i) => verdicts[i] === 'ok' && p.note === 'public-hostname-not-covered')
    .map((p) => partialCoverageText(service, servedProtocolNames(p, hostname), hostname)))];
  return { service, state, details, ...(notes.length > 0 ? { notes } : {}) };
}

function httpsChip(certId: string, report: ServedReport): ServiceChip {
  if (report.https === undefined) return { service: 'HTTPS', state: 'unknown', details: ['Nicht geprüft'] };
  if (report.https === null) {
    return {
      service: 'HTTPS', state: 'warning',
      details: ['Der integrierte HTTPS-Server läuft nicht (Port belegt oder Zertifikat nicht ladbar)'],
    };
  }
  return chipFromPorts('HTTPS', [report.https], certId, report.hostname);
}

/**
 * Status chips for the services a certificate holds — SMTP/IMAP/POP3 from its
 * services, HTTPS when it is the active HTTPS certificate — derived from what
 * the ports really serve. Without a report every chip is "unknown".
 */
export function certServiceChips(cert: ChipCert, report: ServedReport | null | undefined): ServiceChip[] {
  const services: CertService[] = [
    ...MAIL_PROTOCOLS.filter((s) => cert.services.includes(s)),
    ...(cert.isActiveHttps ? ['HTTPS' as const] : []),
  ];
  return services.map((service): ServiceChip => {
    if (!report) return { service, state: 'unknown', details: ['Wird geprüft …'] };
    if (service === 'HTTPS') return httpsChip(cert.id, report);
    const ports = report.ports.filter((p) => p.protocol === service.toLowerCase());
    return chipFromPorts(service, ports, cert.id, report.hostname);
  });
}

const CHIP_STATE_TEXT: Record<ChipState, string> = {
  ok:      'OK, dieses Zertifikat wird ausgeliefert',
  warning: 'Warnung',
  unknown: 'nicht geprüft',
};

/** Accessible name of a chip: "IMAP: Warnung". */
export function chipLabel(chip: ServiceChip): string {
  return `${chip.service}: ${chip.stateText ?? CHIP_STATE_TEXT[chip.state]}`;
}

// ── 10.9.2: fixes move only the warning protocols, and only from the target's row ──

/**
 * A fix: switch `protocols` on for the trusted certificate `id` (each moves away
 * from the certificate that has it now). Only the protocols that warn and that
 * the certificate does not hold already.
 */
export interface ProtocolFix {
  id: string;
  name: string;
  protocols: CertProtocol[];
}

/** The fields of GET /served (10.8.2) the HTTPS fix needs (lib/publicHttps.ts PublicHttpsFields). */
interface HttpsFixFields {
  httpsTrust?: 'ok' | 'problem' | 'unknown';
  httpsHint?: string | null;
  httpsSuggestedCert?: { id: string; name: string; isActiveHttps: boolean } | null;
}

/** Mail protocols with a port that serves a self-signed, name-mismatched or expired certificate (SMTP, IMAP, POP3 order). */
export function warningMailProtocols(report: ServedReport | null | undefined): MailProtocol[] {
  const warn = new Set(problemPorts(report).map((p) => p.protocol.toUpperCase()));
  return MAIL_PROTOCOLS.filter((p) => warn.has(p));
}

/**
 * The certificate HTTPS should move to, or null: the public check is invalid and
 * a trusted certificate for the name is not switched on for HTTPS (hint
 * 'switch-on'). Servers before 10.8.2: the integrated server serves a problem
 * certificate and a trusted one for the name exists.
 */
function httpsFixTarget(report: ServedReport & HttpsFixFields): { id: string; name: string } | null {
  if (report.httpsTrust !== undefined) {
    const s = report.httpsSuggestedCert;
    return report.httpsTrust === 'problem' && report.httpsHint === 'switch-on' && s && !s.isActiveHttps ? s : null;
  }
  return httpsServedProblem(report) ? report.suggestedCert ?? null : null;
}

/**
 * Every fix of the report, one per target certificate: the warning mail
 * protocols to `suggestedCert`, HTTPS to the HTTPS suggestion. Protocols the
 * target holds already (per `allCerts`) are left out; a fix without protocols
 * is dropped.
 */
export function protocolFixes(
  report: (ServedReport & HttpsFixFields) | null | undefined, allCerts?: ReadonlyArray<ProtocolCert>,
): ProtocolFix[] {
  if (!report) return [];
  const out: ProtocolFix[] = [];
  const add = (target: { id: string; name: string } | null | undefined, wanted: readonly CertProtocol[]) => {
    if (!target) return;
    const row = allCerts?.find((c) => c.id === target.id);
    const held = row ? protocolsOf(row) : [];
    const moving = wanted.filter((p) => !held.includes(p));
    if (moving.length === 0) return;
    const fix = out.find((f) => f.id === target.id);
    if (fix) fix.protocols = CERT_PROTOCOLS.filter((p) => fix.protocols.includes(p) || moving.includes(p));
    else out.push({ id: target.id, name: row?.name ?? target.name, protocols: CERT_PROTOCOLS.filter((p) => moving.includes(p)) });
  };
  add(report.suggestedCert, warningMailProtocols(report));
  add(httpsFixTarget(report), ['HTTPS']);
  return out;
}

/** The fix of the mail-port banner: the warning mail protocols to `suggestedCert` only; null when there is none. */
export function mailBannerFix(
  report: ServedReport | null | undefined, allCerts?: ReadonlyArray<ProtocolCert>,
): ProtocolFix | null {
  const fix = protocolFixes(report ? { ...report, httpsTrust: 'ok' } : report, allCerts)
    .find((f) => f.id === report?.suggestedCert?.id);
  const protocols = fix?.protocols.filter((p) => p !== 'HTTPS') ?? [];
  return fix && protocols.length > 0 ? { ...fix, protocols } : null;
}

/**
 * 10.9.2: the PUT body of a fix — only what moves. `https: true` only when the
 * fix moves HTTPS (omitted = unchanged on the server); `services` = the target's
 * current mail protocols (from a fresh certificate list) plus the moving ones,
 * omitted when no mail protocol moves. Never sends possibly stale state for a
 * protocol the fix does not touch.
 */
export function fixBody(
  fix: Pick<ProtocolFix, 'protocols'>, target: Pick<ProtocolCert, 'services' | 'isActiveHttps' | 'protocols'> | null | undefined,
): { services?: MailProtocol[]; https?: true } {
  const body: { services?: MailProtocol[]; https?: true } = {};
  const movingMail = MAIL_PROTOCOLS.filter((p) => fix.protocols.includes(p));
  if (movingMail.length > 0) {
    const current = target ? protocolsOf(target) : [];
    body.services = MAIL_PROTOCOLS.filter((p) => current.includes(p) || movingMail.includes(p));
  }
  if (fix.protocols.includes('HTTPS')) body.https = true;
  return body;
}

/**
 * The fix button of a certificate row: only in the row of the certificate the
 * protocols move to — a row never offers to move its protocols elsewhere.
 */
export function rowFix(certId: string, fixes: readonly ProtocolFix[]): ProtocolFix | null {
  return fixes.find((f) => f.id === certId) ?? null;
}

/** Visible text of the row button: "Für IMAP verwenden". */
export function fixButtonText(fix: ProtocolFix): string {
  return `Für ${protocolList(fix.protocols)} verwenden`;
}

/** Accessible name of the row button and visible text of the banner button: "„mail.example.com“ für IMAP verwenden". */
export function fixActionText(fix: ProtocolFix): string {
  return `„${fix.name}“ für ${protocolList(fix.protocols)} verwenden`;
}

/**
 * Tooltip line of a warning badge whose protocol another certificate's fix
 * moves: "Vorschlag: „X“ für IMAP verwenden (Knopf in dessen Zeile oder oben im
 * Hinweis)" — the banner offers the mail protocols only.
 */
export function fixSuggestionLine(fix: ProtocolFix, protocol: CertProtocol): string {
  const where = protocol === 'HTTPS' ? 'Knopf in dessen Zeile' : 'Knopf in dessen Zeile oder oben im Hinweis';
  return `Vorschlag: ${fixActionText(fix)} (${where})`;
}

/** Success toast of a fix: "IMAP und POP3: jetzt „X“". */
export function fixToast(fix: ProtocolFix, pending = false): string {
  const list = protocolList(fix.protocols);
  return pending ? `${list}: wird nach der Ausstellung „${fix.name}“ zugewiesen` : `${list}: jetzt „${fix.name}“`;
}

// ── w2b: labels of the two switches per certificate ──────────────────────────

/** Short name of the HTTPS switch: "HTTPS (Port 443)". */
export function httpsSwitchName(port: number): string {
  return `HTTPS (Port ${port})`;
}

/** w2b: the integrated HTTPS server when it serves a self-signed / name-mismatched / expired certificate, else null. */
export function httpsServedProblem(report: ServedReport | null | undefined): ServedPort | null {
  const https = report?.https;
  return https && https.problem !== null ? https : null;
}

/** w2b: detail line of the HTTPS warning banner: "HTTPS (Port 443): selbstsigniert … (CN=mail.localhost)". */
export function httpsWarningText(report: ServedReport, https: ServedPort): string {
  const cn = https.cert?.commonName ? ` (CN=${https.cert.commonName})` : '';
  return `${httpsSwitchName(https.port)}: ${problemText(https.problem, report.hostname)}${cn}`;
}

// ── 10.9: the protocol badges of a certificate row are its switches ──────────

/** ok / warning: default (served-state colour); sni: served by name only; off: neither; pending: claimed, not issued yet. */
export type BadgeLook = 'ok' | 'warning' | 'off' | 'pending' | 'sni';
/** 10.9.9: default = the certificate a protocol serves without SNI; sni = served by name only; off = neither. */
export type BadgeState = 'default' | 'sni' | 'off';

export interface ProtocolBadge {
  protocol: CertProtocol;
  /** Default for this protocol (pending claims included). */
  assigned: boolean;
  state: BadgeState;
  /** Off badge only: a name of the certificate that fits the protocol (the certificate does not serve it). */
  nameHint: string | null;
  look: BadgeLook;
  /** Why the switch cannot be changed (same rules as the dialog switches); null = it can. */
  lockReason: string | null;
  /** Explanation lines: state, who holds the protocol now, served-port details, lock reason. */
  lines: string[];
}

/**
 * The four badges of a certificate row — SMTP, IMAP, POP3, HTTPS, always in
 * this order. Assigned protocols take the colour of their served-state chip
 * (`chips`, from certServiceChips / publicHttpsChip): a warning stays amber,
 * everything else is green. A protocol claimed by a Let's Encrypt order that
 * is not issued yet is "pending".
 *
 * 10.9 (`https`): while a proxy terminates HTTPS in front of CoreMail, every HTTPS
 * badge names it (`byProxy`: "HTTPS wird von Traefik bereitgestellt"); the row that
 * holds HTTPS then (`assignedWarning`: front.https_assigned_but_proxy_answers) shows
 * the HTTPS badge in the warning look with that text. Assigning HTTPS stays allowed.
 * 10.9.2 (`fixes`, protocolFixes): a warning badge whose protocol another
 * certificate's fix moves names that fix in its tooltip (fixSuggestionLine).
 */
export function protocolBadges(
  cert: LockableCert, allCerts: ReadonlyArray<ProtocolCert> | undefined,
  chips: readonly ServiceChip[] = [], now: number = Date.now(),
  https: {
    byProxy?: string | null; assignedWarning?: string | null; fixes?: readonly ProtocolFix[];
    /** 10.9.9: the public HTTPS checks per host name (served.httpsNames). */
    httpsNames?: readonly PublicHttpsResult[];
  } = {},
): ProtocolBadge[] {
  const on = protocolsOf(cert);
  return CERT_PROTOCOLS.map((protocol): ProtocolBadge => {
    const assigned = on.includes(protocol);
    const pending = assigned && cert.status === 'PENDING';
    const chip = chips.find((c) => c.service === protocol);
    const proxyWarning = protocol === 'HTTPS' && assigned && !pending ? https.assignedWarning ?? null : null;
    const bySni = !assigned && !!cert.sniProtocols?.includes(protocol);
    const state: BadgeState = assigned ? 'default' : bySni ? 'sni' : 'off';
    const nameHint = state === 'off' ? sniNameHint(cert.domains, protocol) : null;
    const look: BadgeLook = bySni ? 'sni' : !assigned ? 'off' : pending ? 'pending' : chip?.state === 'warning' || proxyWarning ? 'warning' : 'ok';
    const byProxy = protocol === 'HTTPS' ? https.byProxy ?? null : null;
    const holder = assigned && !pending ? cert.name : protocolHolder(allCerts, protocol, cert.id);
    // a served-by-name badge can always be switched off; the others keep the rules of the default switch
    const lockReason = bySni ? null : protocolLockReason(cert, protocol, !!cert.acmeStaging, now);
    // 10.9.2: a warning badge names the fix of another certificate — the button sits in that row, not here
    const fix = look === 'warning' ? https.fixes?.find((f) => f.id !== cert.id && f.protocols.includes(protocol)) : undefined;
    const lines = [
      look === 'pending' ? `${protocol} wird nach der Ausstellung zugewiesen`
        : look === 'sni' ? `${protocol}: wird für die Namen dieses Zertifikats ausgeliefert`
        : look === 'off' ? `${protocol}: nicht diesem Zertifikat zugewiesen`
        : chip ? chipLabel(chip) : `${protocol}: diesem Zertifikat zugewiesen`,
      ...(state === 'default' ? [`Standard für ${protocol} – zum Ändern ${protocol} bei einem anderen Zertifikat als Standard einschalten.`] : []),
      ...(nameHint ? [`Der Name ${nameHint} passt zu ${protocol} – ${protocol} liefert dieses Zertifikat aber nicht aus. Einschalten unter „Ausliefern per Name“.`] : []),
      ...(state !== 'off' ? servedNamesLines(cert, protocol, https.httpsNames) : []),
      ...(fix ? [fixSuggestionLine(fix, protocol)] : []),
      ...(byProxy ? [byProxy] : []),
      ...(proxyWarning ? [proxyWarning] : []),
      holder ? `Zurzeit: „${holder}“` : 'Zurzeit: selbstsigniertes Standard-Zertifikat',
      // 10.9: the proxy line replaces the older "TLS wird vor CoreMail beendet" detail of the HTTPS chip
      ...((look === 'ok' || look === 'warning') && !byProxy ? chip?.details ?? [] : []),
      // 10.9.2: the certificate serves a protocol host name only (info, the badge stays green)
      ...(look === 'ok' || look === 'warning' ? chip?.notes ?? [] : []),
      ...(lockReason ? [lockReason] : []),
    ];
    return {
      protocol, assigned, state, nameHint, look, lockReason, lines,
    };
  });
}

/** Tooltip lines: the names the certificate is served for on `protocol` (HTTPS: the public checks, with a warning per invalid one). */
export function servedNamesLines(
  cert: { id: string; domains?: readonly string[] }, protocol: CertProtocol, httpsNames: readonly PublicHttpsResult[] = [],
): string[] {
  if (protocol !== 'HTTPS') return cert.domains?.length ? [`Ausgeliefert für: ${cert.domains.join(', ')}`] : [];
  const mine = httpsNames.filter((n) => n.certId === cert.id);
  if (mine.length === 0) return [];
  return [
    `Ausgeliefert für: ${mine.map((n) => n.hostname).join(', ')}`,
    ...mine.filter((n) => n.outcome === 'invalid').map((n) => `Warnung: ${n.hostname} – ${n.reason ?? n.detail ?? 'ungültiges Zertifikat'}`),
  ];
}

/** One row of the HTTPS names list: ✓ valid / ⚠ invalid (reason) / – not verifiable. */
export function httpsNameRow(n: PublicHttpsResult): { hostname: string; mark: string; text: string; certName: string; invalid: boolean } {
  const [mark, text] = n.outcome === 'valid' ? ['✓', 'gültig']
    : n.outcome === 'invalid' ? ['⚠', `ungültig${n.reason ? ` (${n.reason})` : ''}`] : ['–', 'nicht prüfbar'];
  return { hostname: n.hostname, mark, text, certName: n.certName ?? '–', invalid: n.outcome === 'invalid' };
}

/**
 * The one-line statement over the HTTPS names. 'ok' only when every name was checked
 * and is valid; null = nothing to claim (no names, or the public check itself is not ok).
 */
export function httpsNamesSummary(
  data: { httpsNames?: readonly PublicHttpsResult[]; httpsNamesTotal?: number; httpsTrust?: 'ok' | 'problem' | 'unknown' } | null | undefined,
): { kind: 'ok'; count: number } | { kind: 'partial'; valid: number; total: number } | null {
  const names = data?.httpsNames ?? [];
  if (names.length === 0) return null;
  const valid = names.filter((n) => n.outcome === 'valid').length;
  const total = Math.max(data?.httpsNamesTotal ?? 0, names.length);
  if (valid < total) return { kind: 'partial', valid, total };
  return data?.httpsTrust && data.httpsTrust !== 'ok' ? null : { kind: 'ok', count: total };
}

// ── 10.9.2: a protocol certificate for imap.<domain> / smtp.<domain> only ────

/** "a", "a und b", "a, b und c". */
function listDe(items: readonly string[]): string {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} und ${items.at(-1)}`;
}

/** The protocol host names a port's certificate covers (its covered names without the public host name). */
function servedProtocolNames(p: ServedPort, hostname: string): string[] {
  return (p.coveredNames ?? []).filter((n) => n !== hostname);
}

/**
 * Info text for a protocol whose certificate covers only its protocol host
 * name(s): "IMAP liefert imap.example.com. Mailprogramme, die mail.example.com als
 * IMAP-Server eingetragen haben, erhalten einen Zertifikatsfehler — für beide Namen
 * ein gemeinsames Zertifikat anfordern (Let's Encrypt mit mail.example.com und imap.example.com)."
 */
export function partialCoverageText(protocol: string, servedNames: readonly string[], hostname: string): string {
  return `${protocol} liefert ${listDe(servedNames)}. Mailprogramme, die ${hostname} als ${protocol}-Server eingetragen haben, `
    + `erhalten einen Zertifikatsfehler — für beide Namen ein gemeinsames Zertifikat anfordern `
    + `(Let's Encrypt mit ${listDe([hostname, ...servedNames])}).`;
}

export interface PartialCoverage {
  protocol: (typeof MAIL_PROTOCOLS)[number];
  /** The protocol host names the certificate covers (not the public host name). */
  names: string[];
  /** The certificates serving it (rows of GET /admin/certificates; unknown ones left out). */
  certIds: string[];
  text: string;
}

/**
 * 10.9.2: per mail protocol, the ports in the note case
 * ('public-hostname-not-covered') — SMTP, IMAP, POP3 order; empty when none.
 */
export function partialCoverageNotes(report: ServedReport | null | undefined): PartialCoverage[] {
  if (!report) return [];
  return MAIL_PROTOCOLS.flatMap((protocol): PartialCoverage[] => {
    const ports = report.ports.filter((p) => p.protocol === protocol.toLowerCase() && p.note === 'public-hostname-not-covered');
    if (ports.length === 0) return [];
    const names = [...new Set(ports.flatMap((p) => servedProtocolNames(p, report.hostname)))];
    const certIds = [...new Set(ports.flatMap((p) => (p.certId ? [p.certId] : [])))];
    return [{ protocol, names, certIds, text: partialCoverageText(protocol, names, report.hostname) }];
  });
}

/** Prefill of the Let's Encrypt dialog. */
export interface AcmePrefill {
  name: string;
  domains: string[];
  protocols: CertProtocol[];
}

/**
 * 10.9.2: "Zertifikat für beide Namen anfordern" — the public host name plus the
 * protocol host names, the protocols that sit on the partial certificates now
 * preselected (at least the protocols in the note case). null without a note.
 */
export function bothNamesPrefill(
  report: ServedReport | null | undefined, allCerts: ReadonlyArray<ProtocolCert> | undefined,
): AcmePrefill | null {
  const notes = partialCoverageNotes(report);
  if (!report || notes.length === 0) return null;
  const certIds = new Set(notes.flatMap((n) => n.certIds));
  const held = (allCerts ?? []).filter((c) => certIds.has(c.id)).flatMap((c) => protocolsOf(c));
  const on = new Set<CertProtocol>([...held, ...notes.map((n) => n.protocol)]);
  return {
    name: report.hostname,
    domains: [...new Set([report.hostname, ...notes.flatMap((n) => n.names)])],
    protocols: CERT_PROTOCOLS.filter((p) => on.has(p)),
  };
}
